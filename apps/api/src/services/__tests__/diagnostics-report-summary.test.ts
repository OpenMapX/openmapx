import { describe, expect, it } from "vitest";
import { activityAdminJobResult, summarizeDiagnosticsReport } from "../diagnostics-report-summary";
import { JobEventBus } from "../job-events";

const report = {
  instance: { unavailable: "offline" },
  services: [],
  logs: { services: { valhalla: ["Failure"] }, api: [] },
  omitted: ["instance unavailable"],
};
describe("diagnostics public projection", () => {
  it("measures UTF-8 bytes and lists section availability and collected log services", () => {
    expect(summarizeDiagnosticsReport(report)).toEqual({
      bytes: Buffer.byteLength(JSON.stringify(report)),
      sections: { instance: "unavailable", services: "available" },
      omitted: ["instance unavailable"],
      logServices: ["valhalla"],
    });
  });
  it("keeps full bytes in storage input and exposes only the precomputed summary", () => {
    const stored = { report, reportSummary: summarizeDiagnosticsReport(report), checks: [] };
    expect(activityAdminJobResult(stored)).toEqual({
      reportSummary: stored.reportSummary,
      checks: [],
    });
    expect(stored.report).toBe(report);
    const bus = new JobEventBus();
    const event = bus.publish("job", { type: "status", status: "succeeded", result: stored });
    expect(event.event).toEqual({
      type: "status",
      status: "succeeded",
      result: { reportSummary: stored.reportSummary, checks: [] },
    });
  });
});
