import {
  dataExecutionDiagnostic,
  MAX_DIAGNOSTIC_LINE_LENGTH,
  normalizeDiagnosticLine,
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
  // One line before anything is redacted: a line break can stand between a credential
  // and its name, or within the name.
  const lines = message.slice(0, MAX_DIAGNOSTIC_LINE_LENGTH).replace(/[\r\n]\s*/g, "\n");
  const joined = normalizeDiagnosticLine(lines);
  const line = dataExecutionDiagnostic(joined.replace(/\s+/g, " ")).message;
  return scrubPersonalData(safeProcessDiagnostic(line), {}).trim().slice(0, 1024);
}
