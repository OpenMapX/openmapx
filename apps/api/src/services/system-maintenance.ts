import { DIAGNOSTICS_REPORT_MAX_BYTES, trimDiagnosticsReport } from "@openmapx/core/diagnostics";
import { executeAdminJobOperation } from "./admin-job-ops";
import { collectDiagnosticsReport, storedReportBytes } from "./diagnostics-report";
import { summarizeDiagnosticsReport } from "./diagnostics-report-summary";
import type { JobContext } from "./job-runner";
import { parseSystemUpdateCheck } from "./system-update-request";

/** `system.update`: reads the release channel. It accepts only a check; the host applies updates. */
export async function handleSystemUpdateJob(ctx: JobContext): Promise<Record<string, unknown>> {
  parseSystemUpdateCheck(ctx.payload);
  // A check reads only the small release manifest and the running release.
  await ctx.setProgress(10);
  const release = await executeAdminJobOperation(
    ctx,
    { kind: "release.resolve" },
    "admin-job.release.resolve",
  );
  await ctx.setProgress(60);
  const inspection = await executeAdminJobOperation(
    ctx,
    { kind: "release.inspect" },
    "admin-job.release.inspect",
  );
  await ctx.setProgress(100);
  return { operation: "check", release: release.releaseId, ...inspection };
}

export async function handleSystemDiagnosticsJob(
  ctx: JobContext,
): Promise<Record<string, unknown>> {
  await ctx.log("Running deep service and in-network probes…");
  if ((ctx.payload as { report?: boolean })?.report === true) {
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
  const result = await executeAdminJobOperation(
    ctx,
    { kind: "system.diagnostics" },
    "admin-job.system.diagnostics",
  );
  return { operation: "diagnostics", ok: result.ok, checks: result.checks };
}
