import { AsyncLocalStorage } from "node:async_hooks";
import type postgres from "postgres";
import type { DataExecutionContext } from "./runtime.js";

const workers = new AsyncLocalStorage<DataExecutionContext>();
/** How long a cancelled worker's transactions may take to roll back before their connections close. */
const SETTLEMENT_SECONDS = 30;
export function dataExecutionWorkerContext(): DataExecutionContext | undefined {
  return workers.getStore();
}
export function withDataExecutionScope<T>(
  context: DataExecutionContext,
  run: () => Promise<T>,
): Promise<T> {
  return workers.run(context, run);
}
export function dataWorkerSignal(signal?: AbortSignal): AbortSignal | undefined {
  const owned = workers.getStore()?.signal;
  return signal && owned && signal !== owned ? AbortSignal.any([signal, owned]) : (signal ?? owned);
}
export function dataWorkerDeadline(): number | undefined {
  return workers.getStore()?.execution.deadlineAt;
}
export async function assertDataPublication(): Promise<void> {
  await workers.getStore()?.assertForward();
}
export async function retainDataPublication(): Promise<void> {
  await workers.getStore()?.checkpoint({ publication: "committed" });
}
export class DataPublicationUnknown extends Error {
  constructor(original: unknown) {
    super(original instanceof Error ? original.message : "Data publication remains unknown", {
      cause: original,
    });
  }
}
/** Errors of transactions that ended before their COMMIT was sent. */
const rolledBack = new WeakSet<object>();
/** The marker precedes the actual live write. A lost commit/rename response
 * keeps publication unknown; a transaction that ended before its COMMIT was
 * sent restores the prior publication. Only the static worker consumers call
 * this local scope. */
export async function publishDataChange<T>(run: () => Promise<T> | T): Promise<T> {
  const context = workers.getStore();
  if (!context) return run();
  await context.assertForward();
  const previous = (await context.record()).status.publication;
  await context.checkpoint({ publication: "unknown" });
  await context.assertForward();
  try {
    const value = await run();
    await context.checkpoint({ publication: "committed" });
    return value;
  } catch (error) {
    if (typeof error === "object" && error !== null && rolledBack.has(error)) {
      await context.checkpoint({ publication: previous });
      throw error;
    }
    throw new DataPublicationUnknown(error);
  }
}
/** A worker's own database connections. */
export interface CancellableSql {
  readonly sql: postgres.Sql;
  /** Ends the connections once their queries settle. */
  close(): Promise<void>;
}
/** The application name of one execution's worker connections. */
const workerSessions = (executionId: string) => `openmapx-data-worker-${executionId}`;
/** `url` whose sessions carry `name`, also when it brings an `application_name`
 * of its own: PostgreSQL clients prefer the one in the URL over an option. */
export function namedDatabaseUrl(url: string, name: string): string {
  const [address, query] = url.split(/\?(.*)/s),
    parameters = new URLSearchParams(query);
  parameters.set("application_name", name);
  // DuckDB's client does not read `+` as a space.
  return `${address}?${parameters.toString().replaceAll("+", "%20")}`;
}
/** `url` for a tool that connects to PostgreSQL itself, so that its sessions count as the worker's. */
export function workerDatabaseUrl(url: string): string {
  const context = workers.getStore();
  return context ? namedDatabaseUrl(url, workerSessions(context.execution.executionId)) : url;
}
/** Ends the database sessions named `name`, except the one `control` uses.
 * PostgreSQL finishes a running statement even when the client of its session
 * is gone. */
export async function endSessions(control: postgres.Sql, name: string): Promise<void> {
  await control`SELECT pg_terminate_backend(pid,5000) FROM pg_stat_activity WHERE application_name=${name} AND pid<>pg_backend_pid()`;
  const left =
    await control`SELECT pid FROM pg_stat_activity WHERE application_name=${name} AND pid<>pg_backend_pid()`;
  if (left.length) throw Error("An earlier database session has not ended");
}
/** Ends the database sessions an execution's worker left behind. */
export function endWorkerSessions(control: postgres.Sql, executionId: string): Promise<void> {
  return endSessions(control, workerSessions(executionId));
}
/** How often a cancelled worker's connections are swept until the handle has ended. */
const CANCEL_SWEEP_MS = 250;
/**
 * Opens a worker's database handle: a pool of its own whose connections carry
 * one application name, so the control pool can find them. When the signal
 * aborts, the handle refuses new queries and the statements on its connections
 * are cancelled, again every 250 ms until the handle has ended: a statement
 * that was queued for a connection starts once one frees and is cancelled by
 * the next sweep, so it runs for at most that interval and only one that
 * finishes within it can still complete. A transaction keeps its connection to
 * roll back, for at most the settlement time; then the connection closes,
 * which rolls it back too.
 */
export function openCancellableSql(
  connect: (applicationName: string) => postgres.Sql,
  control: postgres.Sql,
  signal: AbortSignal,
  executionId: string,
): CancellableSql {
  const applicationName = workerSessions(executionId),
    sql = connect(applicationName);
  const cancel = () => {
    const sweep = () =>
      control`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name=${applicationName}`.catch(
        () => {},
      );
    const sweeping = setInterval(sweep, CANCEL_SWEEP_MS);
    sweeping.unref?.();
    sql
      .end({ timeout: SETTLEMENT_SECONDS })
      .catch(() => {})
      .finally(() => clearInterval(sweeping));
    void sweep();
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  return {
    sql,
    async close() {
      signal.removeEventListener("abort", cancel);
      await sql.end({ timeout: SETTLEMENT_SECONDS });
    },
  };
}
/**
 * Runs `work` in a transaction on a connection reserved for it. Inside a
 * worker, the worker's handle cancels the transaction's statements, and
 * nothing commits once the worker was cancelled or its deadline passed. A
 * failure before COMMIT was sent rolls the transaction back, so it cannot have
 * committed: publishDataChange then restores the prior publication. A COMMIT
 * that fails or is cancelled leaves the publication unknown. Every worker
 * transaction goes through here; errors keep their type.
 */
export async function cancellableTransaction<T>(
  sql: postgres.Sql,
  work: (transaction: postgres.TransactionSql) => Promise<T>,
  isolation = "",
): Promise<T> {
  const context = workers.getStore();
  if (!context) return (await sql.begin(isolation, work)) as T;
  let committing = false;
  try {
    context.signal.throwIfAborted();
    return (await sql.begin(isolation, async (transaction) => {
      const result = await work(transaction);
      context.signal.throwIfAborted();
      if (Date.now() >= context.execution.deadlineAt)
        throw new DOMException("Execution deadline elapsed", "AbortError");
      committing = true;
      return result;
    })) as T;
  } catch (error) {
    if (committing) throw error;
    // The signal's reason is shared by every abort, so it is never marked itself.
    const marked =
      typeof error === "object" && error !== null && error !== context.signal.reason
        ? error
        : new DOMException("Data transaction rolled back", "AbortError");
    rolledBack.add(marked);
    throw marked;
  }
}
