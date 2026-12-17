import { readFileSync } from "node:fs";
import { diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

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
const { handleSystemDiagnosticsJob } = await import("../system-maintenance");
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
describe("system maintenance jobs", () => {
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
