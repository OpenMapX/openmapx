/** Fixed PostgreSQL commands issued by the host CLI in a single session. */
import type { DataConfigurationFencePrepare } from "@openmapx/core/data-manager-contracts";
import { DATA_ADVISORY_LOCKS } from "@openmapx/core/data-manager-sdk";
import { canonicalJson } from "@openmapx/core/ops";

const LOCK_WAIT = "10s";
const STATEMENT_WAIT = "15s";
export const VERDICT = "openmapx-host-release-fence ";
export const BUSY_TOKEN = "openmapx_host_fence_busy";
/** Every value spliced into the SQL is drawn from this alphabet: no quote, backslash or space. */
const SQL_VALUE = /^[A-Za-z0-9_.:+/=-]*$/;
const FENCE = "data_manager.configuration_fence";
const ACTIVE_JOB =
  "SELECT 1 FROM data_manager.job WHERE finished_at IS NULL OR execution_state->>'publication'='unknown'";
const PREPARING_PACKAGE = "SELECT 1 FROM data_manager.offline_package_job WHERE status='preparing'";

function literal(value: string): string {
  if (!SQL_VALUE.test(value)) throw Error("Refusing a value outside the fence's SQL alphabet");
  return `'${value}'`;
}
function integer(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw Error("Refusing a non-integer SQL value");
  return String(value);
}
/** The payload as base64 text the database decodes: no JSON text reaches the SQL. */
function jsonb(value: DataConfigurationFencePrepare): string {
  const encoded = Buffer.from(canonicalJson(value), "utf8").toString("base64");
  return `convert_from(decode(${literal(encoded)},'base64'),'UTF8')::jsonb`;
}
function at(milliseconds: number): string {
  return `to_timestamp(${integer(milliseconds)}/1000.0)`;
}

/** The columns that name a fence, each compared with the update's payload. */
function sameFence(input: DataConfigurationFencePrepare): string {
  const { ownerPrepare: owner } = input;
  return [
    `maintenance_id=${literal(input.maintenanceId)}::uuid`,
    `candidate_id=${literal(input.candidateId)}::uuid`,
    `fence_id=${literal(owner.executionId)}::uuid`,
    `operation_key=${literal(owner.operationKey)}`,
    `plan_digest=${literal(input.planDigest)}`,
    `input=${jsonb(input)}`,
  ].join(" AND ");
}
/** The values of a fence row with `input`, in column order. */
function fenceValues(input: DataConfigurationFencePrepare): string {
  return [
    `${literal(input.maintenanceId)}::uuid`,
    `${literal(input.ownerPrepare.executionId)}::uuid`,
    literal(input.ownerPrepare.operationKey),
    `${literal(input.candidateId)}::uuid`,
    literal(input.planDigest),
    jsonb(input),
  ].join(",");
}
/** Another update's row already names this owner as its fence. */
function ownerInUse(input: DataConfigurationFencePrepare | null): string {
  if (!input) return "false";
  return `EXISTS(SELECT 1 FROM ${FENCE} WHERE maintenance_id<>${literal(input.maintenanceId)}::uuid AND (fence_id=${literal(input.ownerPrepare.executionId)}::uuid OR operation_key=${literal(input.ownerPrepare.operationKey)}))`;
}

const SESSION = [
  "SET search_path TO pg_catalog",
  `SET statement_timeout TO '${STATEMENT_WAIT}'`,
  `SET lock_timeout TO '${LOCK_WAIT}'`,
  `SET idle_in_transaction_session_timeout TO '${STATEMENT_WAIT}'`,
];

/** One read-committed transaction that holds data admission's lock exclusively. */
function exclusively(statements: readonly string[]): string[] {
  const [namespace, key] = DATA_ADVISORY_LOCKS.dataAdmission;
  return [
    "BEGIN ISOLATION LEVEL READ COMMITTED",
    `DO $$BEGIN PERFORM pg_advisory_xact_lock(${integer(namespace)},${integer(key)}); EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION '${BUSY_TOKEN}'; END$$`,
    ...statements,
    "COMMIT",
  ];
}

/** The update's row and what would refuse a fence now, as one line. */
function verdictQuery(
  updateId: string,
  options: { owner?: DataConfigurationFencePrepare; notAfter?: number } = {},
): string {
  const id = `${literal(updateId)}::uuid`;
  const row = `(SELECT jsonb_build_object('maintenance_id',f.maintenance_id,'fence_id',f.fence_id,'operation_key',f.operation_key,'candidate_id',f.candidate_id,'plan_digest',f.plan_digest,'input',f.input,'status',f.status,'outcome',f.outcome) FROM ${FENCE} f WHERE f.maintenance_id=${id})`;
  return `SELECT '${VERDICT}'||jsonb_build_object('row',${row},'otherPrepared',EXISTS(SELECT 1 FROM ${FENCE} WHERE status='prepared' AND maintenance_id<>${id}),'identityInUse',${ownerInUse(options.owner ?? null)},'activeJob',EXISTS(${ACTIVE_JOB}),'preparingPackage',EXISTS(${PREPARING_PACKAGE}),'expired',${options.notAfter === undefined ? "false" : `clock_timestamp()>=${at(options.notAfter)}`})::text`;
}

export function readFenceSql(updateId: string): string[] {
  return [
    ...SESSION,
    "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
    verdictQuery(updateId),
    "COMMIT",
  ];
}
export function prepareFenceSql(
  expected: DataConfigurationFencePrepare,
  notAfter: number,
): string[] {
  const { maintenanceId: updateId, ownerPrepare: owner } = expected;
  return [
    ...SESSION,
    ...exclusively([
      `INSERT INTO ${FENCE}(maintenance_id,fence_id,operation_key,candidate_id,plan_digest,input,status) SELECT ${fenceValues(expected)},'prepared' WHERE clock_timestamp()<${at(notAfter)} AND NOT EXISTS(SELECT 1 FROM ${FENCE} WHERE status='prepared' OR maintenance_id=${literal(updateId)}::uuid OR fence_id=${literal(owner.executionId)}::uuid OR operation_key=${literal(owner.operationKey)}) AND NOT EXISTS(${ACTIVE_JOB}) AND NOT EXISTS(${PREPARING_PACKAGE})`,
    ]),
    verdictQuery(updateId, { owner: expected, notAfter }),
  ];
}
export function settleFenceSql(
  expected: DataConfigurationFencePrepare,
  outcome: "unused" | "applied" | "contained",
): string[] {
  const { maintenanceId: updateId } = expected;
  return [
    ...SESSION,
    ...exclusively([
      `UPDATE ${FENCE} SET status='settled',outcome=${literal(outcome)},settled_at=now() WHERE ${sameFence(expected)} AND status='prepared' AND NOT EXISTS(${ACTIVE_JOB})`,
      ...(outcome === "unused"
        ? [
            `INSERT INTO ${FENCE}(maintenance_id,fence_id,operation_key,candidate_id,plan_digest,input,status,outcome,settled_at) SELECT ${fenceValues(expected)},'settled','unused',now() WHERE NOT EXISTS(SELECT 1 FROM ${FENCE} WHERE maintenance_id=${literal(updateId)}::uuid OR fence_id=${literal(expected.ownerPrepare.executionId)}::uuid OR operation_key=${literal(expected.ownerPrepare.operationKey)})`,
          ]
        : []),
    ]),
    verdictQuery(updateId, { owner: expected }),
  ];
}
