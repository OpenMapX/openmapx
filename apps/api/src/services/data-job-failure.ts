import { sql } from "drizzle-orm";

/**
 * Why a row of `data_manager.job` failed: the reason a restore gave, else the
 * last message the job reported. Show it through `dataJobMessage` only.
 */
export const dataJobFailureReason = sql<
  string | null
>`coalesce(metadata ->> 'failureReason', CASE WHEN status = 'failed' THEN execution_state #>> '{diagnostics,tail,-1,message}' END)`;
