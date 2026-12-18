import { AsyncLocalStorage } from "node:async_hooks";
import type { DataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { opsExecutionBudget } from "@openmapx/core/ops";

// Restriction only. These values authenticate no principal, parent, role or lease.
const deadlines = new AsyncLocalStorage<{ deadlineAt: number; signal: AbortSignal }>();

export class LocalDeadlineExceededError extends Error {
  constructor() {
    super("Execution deadline elapsed");
  }
}

/** Bounds local work and its child processes without extending an inherited deadline. */
export async function withLocalDeadline<T>(ms: number, run: () => Promise<T>): Promise<T> {
  const parent = deadlines.getStore();
  const deadlineAt = Math.min(Date.now() + ms, parent?.deadlineAt ?? Infinity);
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent.signal, controller.signal]) : controller.signal;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const timer = setTimeout(
    () => controller.abort(new LocalDeadlineExceededError()),
    Math.max(0, deadlineAt - Date.now()),
  );
  try {
    if (signal.aborted) throw signal.reason;
    if (deadlineAt <= Date.now()) throw new LocalDeadlineExceededError();
    return await deadlines.run({ deadlineAt, signal }, () => Promise.race([run(), aborted]));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function localBudget(args: readonly string[]): number {
  const [group, action] = args;
  const kind =
    group === "services" && action === "logs"
      ? "service.logs.follow"
      : group === "services" && action === "update"
        ? "system.update"
        : group === "data"
          ? "data.update"
          : group === "check"
            ? "system.diagnostics"
            : "backup.create";
  return opsExecutionBudget(kind).processMs;
}
export async function withCliExecutionDeadline<T>(
  args: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const inherited = process.env.OPENMAPX_CLI_DEADLINE_AT;
  if (inherited === undefined) return run();
  if (
    inherited !== undefined &&
    (!/^\d{1,16}$/.test(inherited) || !Number.isSafeInteger(Number(inherited)))
  )
    throw Error("Invalid execution deadline");
  const deadlineAt = Math.min(
    Number(inherited),
    Date.now() + localBudget(args),
    deadlines.getStore()?.deadlineAt ?? Infinity,
  );
  if (deadlineAt <= Date.now()) throw Error("Execution deadline elapsed");
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(Error("Execution deadline elapsed")),
    deadlineAt - Date.now(),
  );
  timer.unref();
  try {
    return await deadlines.run({ deadlineAt, signal: controller.signal }, run);
  } finally {
    clearTimeout(timer);
  }
}
export function assertCliExecutionAvailable(): void {
  const context = deadlines.getStore();
  if (context && (context.signal.aborted || Date.now() >= context.deadlineAt))
    throw Error("Execution deadline elapsed");
}
export function cliProcessOptions(phaseTimeoutMs?: number) {
  assertCliExecutionAvailable();
  const context = deadlines.getStore();
  if (!context) return phaseTimeoutMs === undefined ? {} : { timeout: phaseTimeoutMs };
  return {
    timeout: Math.max(1, Math.min(phaseTimeoutMs ?? Infinity, context.deadlineAt - Date.now())),
    cancelSignal: context.signal,
    forceKillAfterDelay: 2000,
    env: {
      OPENMAPX_CONTROL_EXECUTION: undefined,
      OPENMAPX_CONTROL_CHILD: undefined,
      OPENMAPX_CLI_DEADLINE_AT: String(context.deadlineAt),
    },
  };
}
export function cliAcquisitionOptions(): { signal?: AbortSignal; requestTimeoutMs?: number } {
  assertCliExecutionAvailable();
  const context = deadlines.getStore();
  return context
    ? { signal: context.signal, requestTimeoutMs: Math.min(15000, context.deadlineAt - Date.now()) }
    : {};
}
/** Remote mutations need a receiver-retained deadline. The CLI's own metadata cannot supply it. */
export function constrainCliDataManagerTransport(
  transport: DataManagerTransport,
): DataManagerTransport {
  return {
    request(operationId, url, options) {
      assertCliExecutionAvailable();
      if (
        deadlines.getStore() &&
        !["GET", "HEAD"].includes((options?.method ?? "GET").toUpperCase()) &&
        !["startDataExecution", "cancelDataExecution", "link"].includes(operationId)
      )
        throw Error("Managed data-manager execution requires a deadline-aware receiver upgrade");
      return transport.request(operationId, url, options);
    },
  };
}
