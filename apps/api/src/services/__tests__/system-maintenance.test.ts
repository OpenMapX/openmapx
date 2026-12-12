import { readFileSync } from "node:fs";
import { diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const executeAdminOperation = vi.fn(async (_ctx: JobContext, operation: { kind: string }) => {
  if (operation.kind === "system.diagnostics") return { ok: true, checks: [] };
  if (operation.kind === "release.inspect")
    return { currentReleaseId: "release-old", availableReleaseId: "release-123" };
  return { releaseId: "release-123" };
});
const guardedRelease = vi.fn(async (_ctx: JobContext) => ({ phase: "complete" }));
const builtReport = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../packages/core/src/diagnostics/__fixtures__/report-v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const collectReport = vi.fn(async () => structuredClone(builtReport));
const storedBytes = vi.fn(async () => 4321);
vi.mock("../diagnostics-report", () => ({
  collectDiagnosticsReport: collectReport,
  storedReportBytes: storedBytes,
}));
vi.mock("../admin-job-ops", () => ({ executeAdminJobOperation: executeAdminOperation }));
vi.mock("../system-release-application", () => ({ runGuardedSystemRelease: guardedRelease }));
const { handleSystemDiagnosticsJob, handleSystemUpdateJob } = await import("../system-maintenance");
const { JobObservationPending } = await import("../admin-job-failure");
function context(payload: Record<string, unknown>): JobContext {
  return {
    jobId: "job-1",
    payload,
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn().mockResolvedValue(undefined),
  };
}
beforeEach(() => vi.clearAllMocks());
const applyPayload = {
  operation: "apply",
  createBackup: true,
  releaseId: "release-checked",
  expectedDigest: "a".repeat(64),
};
describe("guarded system maintenance routing", () => {
  it("checks only the release manifest and inspection", async () => {
    await expect(handleSystemUpdateJob(context({ operation: "check" }))).resolves.toEqual({
      operation: "check",
      release: "release-123",
      currentReleaseId: "release-old",
      availableReleaseId: "release-123",
    });
    expect(executeAdminOperation.mock.calls.map((call) => call[1].kind)).toEqual([
      "release.resolve",
      "release.inspect",
    ]);
    expect(guardedRelease).not.toHaveBeenCalled();
  });
  it("delegates a checked update to the fixed configuration producer", async () => {
    const ctx = context({ ...applyPayload, workflow: "guarded-release" });
    await expect(handleSystemUpdateJob(ctx)).resolves.toEqual({ phase: "complete" });
    expect(guardedRelease).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(executeAdminOperation).not.toHaveBeenCalled();
  });
  it.each([
    { ...applyPayload, expectedDigest: "bad" },
    { ...applyPayload, releaseId: undefined },
  ])("refuses an unchecked release", async (payload) => {
    await expect(
      handleSystemUpdateJob(context({ ...payload, workflow: "guarded-release" })),
    ).rejects.toThrow("Check a release");
    expect(guardedRelease).not.toHaveBeenCalled();
  });
  it("does not fall back to legacy updates after a guarded failure", async () => {
    guardedRelease.mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(
      handleSystemUpdateJob(context({ ...applyPayload, workflow: "guarded-release" })),
    ).rejects.toBeInstanceOf(JobObservationPending);
    expect(executeAdminOperation).not.toHaveBeenCalled();
  });
  it("uses the kind-only diagnostic operation", async () => {
    const ctx = context({ argv: ["--verbose"] });
    await expect(handleSystemDiagnosticsJob(ctx)).resolves.toEqual({
      operation: "diagnostics",
      ok: true,
      checks: [],
    });
    expect(executeAdminOperation).toHaveBeenCalledWith(
      ctx,
      { kind: "system.diagnostics" },
      "admin-job.system.diagnostics",
    );
  });
  it("leaves the report out when it was not requested", async () => {
    const result = await handleSystemDiagnosticsJob(context({ report: false }));
    expect(result).toEqual({ operation: "diagnostics", ok: true, checks: [] });
    expect(collectReport).not.toHaveBeenCalled();
  });
  it("collects a report only when requested and stores its summary", async () => {
    const result = await handleSystemDiagnosticsJob(context({ report: true }));
    expect(diagnosticsReportSchema.safeParse(result.report).success).toBe(true);
    expect(result).toMatchObject({
      operation: "diagnostics",
      ok: false,
      checks: builtReport.checks,
      reportSummary: {
        bytes: 4321,
        omitted: builtReport.omitted,
        logServices: Object.keys(builtReport.logs.services),
      },
    });
    expect(collectReport).toHaveBeenCalledOnce();
    expect(executeAdminOperation).not.toHaveBeenCalled();
  });
  it("shortens an oversized stored encoding and reports the final byte count", async () => {
    const oversized = structuredClone(builtReport);
    oversized.logs.services.valhalla[0] = "x".repeat(1024);
    oversized.omitted.unshift("logs.services.valhalla: shortened from 4 to 2 lines to fit 2 MiB");
    collectReport.mockResolvedValueOnce(oversized);
    storedBytes.mockResolvedValueOnce(2 * 1024 * 1024 + 1).mockResolvedValueOnce(1_900_000);
    const result = await handleSystemDiagnosticsJob(context({ report: true }));
    const report = diagnosticsReportSchema.parse(result.report);
    expect(report.logs.services.valhalla).toEqual(builtReport.logs.services.valhalla.slice(-1));
    expect(result.reportSummary).toMatchObject({ bytes: 1_900_000 });
    expect(report.omitted).toEqual([
      "logs.services.valhalla: shortened from 4 to 1 lines to fit 2 MiB",
      ...builtReport.omitted,
    ]);
  });

  it("fails a cancelled collection instead of storing its degraded report", async () => {
    const controller = new AbortController();
    collectReport.mockImplementationOnce(async () => {
      controller.abort();
      return structuredClone(builtReport);
    });
    await expect(
      handleSystemDiagnosticsJob({ ...context({ report: true }), signal: controller.signal }),
    ).rejects.toThrow();
  });
});
