import { DIAGNOSTICS_REPORT_MAX_BYTES, trimDiagnosticsReport } from "@openmapx/core/diagnostics";
import { collectDiagnosticsReport, storedReportBytes } from "./diagnostics-report";
import { summarizeDiagnosticsReport } from "./diagnostics-report-summary";
import type { JobContext } from "./job-runner";

export async function handleSystemDiagnosticsJob(
  ctx: JobContext,
): Promise<Record<string, unknown>> {
  await ctx.log("Collecting the diagnostics report…");
  let report = await collectDiagnosticsReport(ctx);
  // A cancelled collection degrades its sections instead of throwing; keep
  // that partial report out of a succeeded job.
  ctx.signal.throwIfAborted();
  let bytes = await storedReportBytes(report);
  while (bytes > DIAGNOSTICS_REPORT_MAX_BYTES) {
    ctx.signal.throwIfAborted();
    const excess = bytes - DIAGNOSTICS_REPORT_MAX_BYTES;
    report = trimDiagnosticsReport(report, Buffer.byteLength(JSON.stringify(report)) - excess);
    bytes = await storedReportBytes(report);
  }
  return {
    operation: "diagnostics",
    ok: Array.isArray(report.checks) && report.checks.every((check) => check.status !== "fail"),
    checks: Array.isArray(report.checks) ? report.checks : [],
    report,
    reportSummary: summarizeDiagnosticsReport(report, bytes),
  };
}
