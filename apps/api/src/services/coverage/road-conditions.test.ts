import { itemAt } from "@openmapx/core/item-at";
import { describe, expect, it } from "vitest";
import { attemptOutcomeOf, roadConditionStreams } from "./road-conditions.js";

const feed = {
  sourceId: "wzdx-kansas",
  parentSourceId: "us-wzdx",
  lastAttemptAt: "2026-09-11T12:00:00Z",
  lastOutcome: "skipped_cadence",
  lastSuccessfulCheckAt: "2026-09-11T11:59:00Z",
  lastPublicationAt: "2026-09-11T11:58:00Z",
  publicationRevision: "p1",
  upstreamAsOf: null,
  freshUntil: "2026-09-11T12:10:00Z",
  expectedIntervalSeconds: 300,
  activeEventCount: 42,
  changedCount: 0,
  rejectedCount: 0,
  consecutiveFailures: 0,
  error: null,
  bindingCounts: { exact: 40, unresolved: 2 },
  graph: { generation: null, status: "missing" as const, regions: ["US-KS"] },
  status: "skipped_cadence",
  action: "Import selected graph",
};
describe("road-condition operational evidence adapter", () => {
  it.each([
    ["changed", "succeeded"],
    ["complete_empty", "succeeded"],
    ["validated_unchanged", "unchanged"],
    ["partial", "partial"],
    ["failed", "failed"],
    ["skipped_overlap", "skipped"],
    ["held", "skipped"],
    ["missing_configuration", "skipped"],
    [null, "unknown"],
  ])("reads the poll outcome %s as %s", (outcome, expected) => {
    expect(attemptOutcomeOf(outcome)).toBe(expected);
  });
  it("keeps event stock and successful network check distinct from cadence skips", () => {
    const stream = itemAt(
      roadConditionStreams("oc", {
        schemaVersion: 1,
        instanceId: "i1",
        collectedAt: "2026-09-11T12:00:00Z",
        feeds: [feed],
      }),
      0,
    );
    expect(stream.count?.value).toBe(42);
    expect(stream.lastSuccessfulCheckAt).toBe("2026-09-11T11:59:00Z");
    expect(stream.roadConditions?.graph.status).toBe("missing");
    expect(stream.roadConditions?.bindingCounts).toEqual({ exact: 40, unresolved: 2 });
    expect(stream.sourceId).toBe("wzdx-kansas");
  });
  it("carries why bindings were not routed, and none where the provider gave none", () => {
    const bindingReasons = [
      { status: "ambiguous", reason: "direction_undecided", situations: 4, effects: 9 },
    ];
    const streams = roadConditionStreams("oc", {
      schemaVersion: 1,
      instanceId: "i1",
      collectedAt: "2026-09-11T12:00:00Z",
      feeds: [
        { ...feed, bindingReasons },
        { ...feed, sourceId: "wzdx-iowa" },
      ],
    });
    expect(itemAt(streams, 0).roadConditions?.bindingReasons).toEqual(bindingReasons);
    expect(itemAt(streams, 1).roadConditions).not.toHaveProperty("bindingReasons");
  });
  it("does not expose upstream URL credentials in errors or invent counts", () => {
    const stream = itemAt(
      roadConditionStreams("oc", {
        schemaVersion: 1,
        instanceId: "i1",
        collectedAt: "2026-09-11T12:00:00Z",
        feeds: [
          {
            ...feed,
            activeEventCount: null,
            error: "Failed https://user:secret@host/path?token=secret",
          },
        ],
      }),
      0,
    );
    expect(stream.count).toBeUndefined();
    expect(JSON.stringify(stream)).not.toContain("secret");
  });
});
