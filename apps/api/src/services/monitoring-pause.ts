import { MONITORING_PAUSE_JOB_TYPES, pausesMonitoring } from "@openmapx/core/jobs";
import { and, inArray } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import type { MonitoringPause } from "./operations-sweep";

interface PauseCandidateRow {
  type: string;
  status: string;
  payload: unknown;
  result: unknown;
  startedAt: Date | null;
  createdAt: Date;
}

/** The pause the given active jobs cause, decided by `pausesMonitoring`. */
export function monitoringPauseOf(jobs: readonly PauseCandidateRow[]): MonitoringPause {
  let since: Date | null = null;
  for (const job of jobs) {
    if (!pausesMonitoring(job)) continue;
    const started = job.startedAt ?? job.createdAt;
    if (!since || started < since) since = started;
  }
  return { paused: since !== null, since };
}

/** Whether a running or cancel-pending job pauses monitoring now. Queued jobs never do. */
export async function readMonitoringPause(database: typeof db = db): Promise<MonitoringPause> {
  const rows = await database
    .select({
      type: adminJob.type,
      status: adminJob.status,
      payload: adminJob.payload,
      result: adminJob.result,
      startedAt: adminJob.startedAt,
      createdAt: adminJob.createdAt,
    })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.status, ["running", "cancel_pending"]),
        inArray(adminJob.type, [...MONITORING_PAUSE_JOB_TYPES]),
      ),
    );
  return monitoringPauseOf(rows);
}
