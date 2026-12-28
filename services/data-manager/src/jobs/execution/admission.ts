import { DATA_ADVISORY_LOCKS } from "@openmapx/core/data-manager-sdk";
import type postgres from "postgres";
import type { DataConfigurationMaintenance } from "./configuration-maintenance.js";

/** A scheduled tick can be skipped before there is a job to observe or settle. */
export class ScheduledJobDeferred extends Error {
  constructor(kind: string, reason = "a host change holds a required target") {
    super(`${kind} deferred until the next scheduled run because ${reason}`);
  }
}

/** Whether new data work was refused because another data job or a host update
 * has the data plane. The job store and the configuration fence each throw an
 * error class of their own with this message. */
export function isDataAdmissionBusy(error: unknown): boolean {
  return error instanceof Error && error.message === "configuration_maintenance_busy";
}

let maintenance: DataConfigurationMaintenance | undefined;
/** Installed once by the assembled service before startup writers or cron. */
export function installDataMutationAdmission(value: DataConfigurationMaintenance): void {
  if (maintenance && maintenance !== value) throw Error("Data admission adapter already installed");
  maintenance = value;
}
export async function assertDataMutationAdmission(tx: postgres.TransactionSql): Promise<void> {
  if (!maintenance)
    throw Object.assign(Error("Data admission prerequisites are unavailable"), { statusCode: 503 });
  // Shared: ordinary writers only need configuration maintenance and execution
  // admission kept out, which both take this lock exclusively. An exclusive
  // lock here turned concurrent writers away from each other as "busy".
  const [namespace, key] = DATA_ADVISORY_LOCKS.dataAdmission;
  const lock = await tx`SELECT pg_try_advisory_xact_lock_shared(${namespace},${key}) AS held`;
  if (lock[0]?.held !== true)
    throw Object.assign(Error("configuration_maintenance_busy"), { statusCode: 409 });
  await maintenance.assertAdmission(tx);
}
