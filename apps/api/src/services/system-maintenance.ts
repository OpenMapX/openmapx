import { DIAGNOSTICS_REPORT_MAX_BYTES, trimDiagnosticsReport } from "@openmapx/core/diagnostics";
import { executeAdminJobOperation } from "./admin-job-ops";
import { collectDiagnosticsReport, storedReportBytes } from "./diagnostics-report";
import { summarizeDiagnosticsReport } from "./diagnostics-report-summary";
import type { JobContext } from "./job-runner";
export async function handleSystemUpdateJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as {
    operation?: "check" | "apply" | "finish";
    createBackup?: boolean;
    releaseId?: string;
    expectedDigest?: string;
  };
  // A check reads only the small release manifest. Images are downloaded by
  // an update, while the running services keep serving.
  if (payload.operation === "check") {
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
  if (payload.operation === "finish") {
    const { runSystemUpdateFinish } = await import("./system-revert");
    return runSystemUpdateFinish(ctx);
  }
  if (payload.operation !== "apply") throw new Error("Unsupported system update operation");

  if (
    !payload.releaseId ||
    typeof payload.expectedDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(payload.expectedDigest)
  )
    throw new Error("Check a release before applying it");
  const { runGuardedSystemRelease } = await import("./system-release-application");
  return runGuardedSystemRelease(ctx);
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
