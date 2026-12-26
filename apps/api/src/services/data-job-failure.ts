import {
  dataExecutionDiagnostic,
  safeProcessDiagnostic,
  scrubPersonalData,
} from "@openmapx/core/diagnostics";
import { sql } from "drizzle-orm";

/**
 * Why a row of `data_manager.job` failed: the reason a restore gave, else the
 * last message the job reported. Show it through `dataJobMessage` only.
 */
export const dataJobFailureReason = sql<
  string | null
>`coalesce(metadata ->> 'failureReason', CASE WHEN status = 'failed' THEN execution_state #>> '{diagnostics,tail,-1,message}' END)`;

/** One line of a data job's message that is safe to show: it can quote the output of a script. */
export function dataJobMessage(message: string): string {
  // One line before anything is redacted: a credential can stand on the line after its name.
  const line = dataExecutionDiagnostic(message.replace(/\s+/g, " ")).message;
  return scrubPersonalData(safeProcessDiagnostic(line), {}).trim().slice(0, 1024);
}
