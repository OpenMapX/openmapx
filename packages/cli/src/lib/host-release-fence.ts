/**
 * A host update's data admission fence: the data-manager's configuration
 * fence (`data_manager.configuration_fence`) held for one host update. While
 * its row is prepared, data-manager admits no data job, traffic run or
 * offline package. The host CLI writes the row itself with fixed SQL through
 * `psql` in the database container, so an update can be fenced, checked and
 * released with the API or Data Manager stopped. Nothing
 * here depends on whether data-manager is enabled.
 *
 * The row is an ordinary fence row. The update id is its maintenance and
 * candidate id, the update's host lease owner is its owner (and its fence id
 * and operation key), the configuration generation the update started from is
 * its revision, and the release manifest's digest is its plan digest.
 *
 * Every write takes data admission's advisory lock exclusively in a statement
 * of its own. Under read committed, each later statement of the transaction
 * then reads with a snapshot taken after the lock was granted, so it sees
 * every admission committed before. Each call reads the update's row back
 * after its transaction committed and succeeds only on that explicit answer.
 */
import {
  type DataConfigurationFencePrepare,
  dataConfigurationFencePrepareSchema,
} from "@openmapx/core/data-manager-contracts";
import { canonicalJson, type ExecutionRef, executionRefSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import { databaseClientExec } from "./database-session";
import { withLocalDeadline } from "./execution-deadline";
import {
  BUSY_TOKEN,
  prepareFenceSql,
  readFenceSql,
  settleFenceSql,
  VERDICT,
} from "./host-release-fence-sql";
import { cliComposeRunner } from "./rollback";

/** The fence of `updateId`, owned by its host lease owner. */
interface HostReleaseFenceIdentity {
  rootDir?: string;
  updateId: string;
  owner: ExecutionRef;
  fromRevisionId: string;
  manifestDigest: string;
}

export interface HostReleaseFence {
  /**
   * Prepares the update's fence. Refused, with nothing changed, while another
   * fence is prepared, a data job is unfinished or has an unknown publication,
   * or an offline package is being prepared: such a refusal has
   * `statusCode` 409. A repeat with the identical owner and payload succeeds
   * again. A prepare that throws otherwise may still have prepared the fence:
   * repeat it, or settle the update as `unused` with the same identity.
   * `signal` ends a wait between repeats, not a request to the database.
   */
  prepare(input: HostReleaseFenceIdentity, signal?: AbortSignal): Promise<void>;
  /** Succeeds only while the update's own fence is prepared for this release manifest. */
  verify(input: { rootDir?: string; updateId: string; manifestDigest: string }): Promise<void>;
  /**
   * Settles the update's own prepared fence once; a repeat with the same
   * outcome succeeds. While a data job is unfinished or has an unknown
   * publication the fence stays prepared and this answers busy (409).
   * `unused` also settles an update that never prepared a fence: it records
   * the update's fence as settled, so a prepare of it that arrives late is
   * refused. That record needs the identity the prepare used.
   */
  settle(
    input:
      | { rootDir?: string; updateId: string; outcome: "applied" | "contained" }
      | (HostReleaseFenceIdentity & { outcome: "unused" }),
  ): Promise<void>;
}

/** The bound of one `psql` run; a prepare can commit only within it. */
const PROCESS_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^(?:sha256:)?([a-f0-9]{64})$/;
const rowSchema = z.strictObject({
  maintenance_id: z.string(),
  fence_id: z.string(),
  operation_key: z.string(),
  candidate_id: z.string(),
  plan_digest: z.string(),
  input: z.unknown(),
  status: z.enum(["prepared", "settled", "refused"]),
  outcome: z.enum(["applied", "unused", "contained"]).nullable(),
});
const verdictSchema = z.strictObject({
  row: rowSchema.nullable(),
  otherPrepared: z.boolean(),
  identityInUse: z.boolean(),
  activeJob: z.boolean(),
  preparingPackage: z.boolean(),
  expired: z.boolean(),
});
type Verdict = z.infer<typeof verdictSchema>;
type HostRow = Pick<z.infer<typeof rowSchema>, "status" | "outcome"> & {
  input: DataConfigurationFencePrepare;
};

/** A refusal that changed nothing; the same request can be repeated later. */
function busy(detail: string): Error {
  return Object.assign(Error(`configuration_maintenance_busy: ${detail}`), { statusCode: 409 });
}

function updateIdOf(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value) || !z.uuid().safeParse(value).success)
    throw Error("A host update id is a lowercase UUID");
  return value;
}

function digestOf(value: unknown): string {
  const digest = typeof value === "string" ? DIGEST.exec(value)?.[1] : undefined;
  if (!digest) throw Error("A release manifest digest is 64 lowercase hex digits");
  return digest;
}

/** The prepare payload of the update's fence, from its identity. */
function fenceInput(value: HostReleaseFenceIdentity): DataConfigurationFencePrepare {
  const updateId = updateIdOf(value.updateId);
  const owner = executionRefSchema.safeParse(value.owner);
  if (
    !owner.success ||
    owner.data.executor !== "host-cli" ||
    owner.data.principal !== "host-cli" ||
    !UUID.test(owner.data.executionId)
  )
    throw Error("The fence of a host update is owned by that update's host-cli lease owner");
  const input = dataConfigurationFencePrepareSchema.safeParse({
    maintenanceId: updateId,
    candidateId: updateId,
    ownerPrepare: owner.data,
    planDigest: digestOf(value.manifestDigest),
    revisionId: value.fromRevisionId,
    hardlinkPlanDigest: null,
    serviceIds: ["data-manager"],
    coordinatorMode: "require-running",
  });
  if (!input.success) throw Error(`The fence of host update ${updateId} cannot be recorded`);
  return input.data;
}

/** The update's row, read as this host update's fence, or an error naming why it is not. */
function hostRow(row: NonNullable<Verdict["row"]>, updateId: string): HostRow {
  const parsed = dataConfigurationFencePrepareSchema.safeParse(row.input);
  const input = parsed.success ? parsed.data : undefined;
  const owner = input?.ownerPrepare;
  if (
    !input ||
    !owner ||
    row.maintenance_id !== updateId ||
    row.candidate_id !== updateId ||
    input.maintenanceId !== updateId ||
    input.candidateId !== updateId ||
    owner.executor !== "host-cli" ||
    owner.principal !== "host-cli" ||
    row.fence_id !== owner.executionId ||
    row.operation_key !== owner.operationKey ||
    row.plan_digest !== input.planDigest ||
    input.hardlinkPlanDigest !== null ||
    canonicalJson(input.serviceIds) !== canonicalJson(["data-manager"]) ||
    input.coordinatorMode !== "require-running" ||
    (row.status === "settled") !== (row.outcome !== null)
  )
    throw Error(
      `The data admission fence recorded for update ${updateId} is not this host update's fence; it was left unchanged`,
    );
  return { input, status: row.status, outcome: row.outcome };
}

function parseVerdict(stdout: string): Verdict {
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  let value: unknown;
  try {
    if (line.includes("\n") || !line.startsWith(VERDICT)) throw Error("unexpected output");
    value = JSON.parse(line.slice(VERDICT.length));
  } catch {
    throw Error("The database did not confirm the host release fence: unexpected answer");
  }
  const verdict = verdictSchema.safeParse(value);
  if (!verdict.success)
    throw Error("The database did not confirm the host release fence: unexpected answer");
  return verdict.data;
}

/** Runs `statements` with one bounded `psql` in the database container; its last one answers. */
async function run(rootDir: string | undefined, statements: readonly string[]): Promise<Verdict> {
  const compose = cliComposeRunner(rootDir);
  let stdout: string;
  try {
    ({ stdout } = await withLocalDeadline(PROCESS_MS, () =>
      compose(
        [
          ...databaseClientExec(services.CORE_SERVICE_ID.postgis),
          "psql",
          "-X",
          "-q",
          "-w",
          "-U",
          "postgres",
          "-d",
          "openmapx",
          "-v",
          "ON_ERROR_STOP=1",
          "-v",
          "VERBOSITY=terse",
          "-v",
          "SHOW_CONTEXT=never",
          "-At",
          ...statements.flatMap((statement) => ["-c", statement]),
        ],
        {},
      ),
    ));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Raised only while waiting for the lock, before any write.
    if (
      message.trimEnd().endsWith(BUSY_TOKEN) &&
      /ERROR:\s*$/.test(message.trimEnd().slice(0, -BUSY_TOKEN.length))
    )
      throw busy("data admission stayed locked; nothing changed");
    throw Error(
      `The database has not confirmed the host release fence: ${message}; postgis must be running`,
      { cause: error },
    );
  }
  return parseVerdict(stdout);
}

/** The update's row, read without a write. */
function readRow(rootDir: string | undefined, updateId: string): Promise<Verdict> {
  return run(rootDir, readFenceSql(updateId));
}

function refusal(verdict: Verdict): Error {
  const reason = verdict.otherPrepared
    ? "another configuration maintenance is fenced"
    : verdict.activeJob
      ? "a data job is unfinished or its publication is unknown"
      : verdict.preparingPackage
        ? "an offline package is being prepared"
        : "data admission changed during the request";
  return busy(`${reason}; nothing was prepared`);
}

export const hostReleaseFence: HostReleaseFence = {
  async prepare(value) {
    const expected = fenceInput(value);
    const { maintenanceId: updateId, ownerPrepare: owner } = expected;
    if (owner.deadlineAt <= Date.now())
      throw Error(`The lease of host update ${updateId} has expired; no fence was prepared`);
    // A delayed request cannot fence after this: not past its own bound nor
    // past its owner's deadline.
    const notAfter = Math.min(owner.deadlineAt, Date.now() + PROCESS_MS);
    const verdict = await run(value.rootDir, prepareFenceSql(expected, notAfter));
    if (verdict.row) {
      const saved = hostRow(verdict.row, updateId);
      if (saved.status === "settled")
        throw Error(
          `The fence of host update ${updateId} was already settled as ${saved.outcome}; a settled update is not fenced again`,
        );
      if (saved.status !== "prepared" || canonicalJson(saved.input) !== canonicalJson(expected))
        throw Error(
          `Host update ${updateId} holds a fence of another owner or payload; it was left unchanged`,
        );
      return;
    }
    if (verdict.expired)
      throw Error(
        `The fence request for host update ${updateId} reached the database after its time; nothing was prepared`,
      );
    if (verdict.identityInUse)
      throw Error(
        `The owner of host update ${updateId} already names another fence; nothing was prepared`,
      );
    throw refusal(verdict);
  },

  async verify(value) {
    const updateId = updateIdOf(value.updateId);
    const digest = digestOf(value.manifestDigest);
    const verdict = await readRow(value.rootDir, updateId);
    if (!verdict.row) throw Error(`Host update ${updateId} holds no data admission fence`);
    const saved = hostRow(verdict.row, updateId);
    if (saved.status !== "prepared")
      throw Error(
        `The fence of host update ${updateId} is ${saved.status}${saved.outcome ? ` as ${saved.outcome}` : ""}, not prepared`,
      );
    if (saved.input.planDigest !== digest)
      throw Error(`The fence of host update ${updateId} belongs to another release manifest`);
  },

  async settle(value) {
    const updateId = updateIdOf(value.updateId);
    const outcome = z.enum(["applied", "unused", "contained"]).parse(value.outcome);
    let expected: DataConfigurationFencePrepare;
    if (value.outcome === "unused") {
      // Without a row, the settled record needs the identity the prepare used.
      expected = fenceInput(value);
    } else {
      const current = await readRow(value.rootDir, updateId);
      if (!current.row)
        throw Error(
          `Host update ${updateId} never prepared a data admission fence; only "unused" settles an update without one`,
        );
      const saved = hostRow(current.row, updateId);
      if (saved.status === "settled") {
        if (saved.outcome === outcome) return;
        throw Error(`The fence of host update ${updateId} was already settled as ${saved.outcome}`);
      }
      if (saved.status !== "prepared")
        throw Error(`The fence of host update ${updateId} was refused; there is nothing to settle`);
      expected = saved.input;
    }
    const verdict = await run(value.rootDir, settleFenceSql(expected, outcome));
    if (!verdict.row) {
      if (verdict.identityInUse)
        throw Error(
          `The owner of host update ${updateId} already names another fence; nothing was settled`,
        );
      throw Error(`The fence of host update ${updateId} was not recorded as settled`);
    }
    const saved = hostRow(verdict.row, updateId);
    if (canonicalJson(saved.input) !== canonicalJson(expected))
      throw Error(
        `Host update ${updateId} holds a fence of another owner or payload; it was left unchanged`,
      );
    if (saved.status === "settled") {
      if (saved.outcome === outcome) return;
      throw Error(`The fence of host update ${updateId} was already settled as ${saved.outcome}`);
    }
    if (saved.status === "prepared" && verdict.activeJob)
      throw busy(
        "a data job is unfinished or its publication is unknown; the fence stays prepared",
      );
    throw Error(`The fence of host update ${updateId} was not settled; it stays ${saved.status}`);
  },
};
