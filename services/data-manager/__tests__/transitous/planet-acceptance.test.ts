import { describe, expect, it } from "vitest";
import {
  evaluatePlanetAcceptance,
  type PlanetBenchmarkRun,
} from "../../src/jobs/transitous/planet-acceptance.js";

const slo = {
  maximumBuildDurationMs: 24 * 60 * 60 * 1000,
  maximumDatasetAgeMs: 2 * 60 * 60 * 1000,
  maximumQueryP95Ms: 1_500,
  maximumRollbackDurationMs: 5 * 60 * 1000,
  maximumFailedFeedPercent: 2,
  minimumDiskHeadroomPercent: 20,
};

function run(
  day: number,
  inputClass: PlanetBenchmarkRun["inputClass"] = "planet",
): PlanetBenchmarkRun {
  const date = `2026-07-0${day}T`;
  return {
    outcome: "completed",
    id: `run-${day}`,
    inputClass,
    pinsHash: "a".repeat(64),
    host: { cpu: "test", cores: 16, memoryGb: 128, disk: "nvme" },
    datasetAt: `${date}00:00:00Z`,
    startedAt: `${date}00:01:00Z`,
    finishedAt: `${date}01:01:00Z`,
    downloadBytes: 1000,
    buildDurationMs: 3_600_000,
    peakRssBytes: 1000,
    peakCpuPercent: 800,
    temporaryDiskBytes: 1000,
    finalDiskBytes: 900,
    providerCount: 1,
    firstQueryMs: 100,
    queryP95Ms: 500,
    probeDurationMs: 100,
    failedFeedPercent: 0,
    finalDiskHeadroomPercent: 40,
  };
}

const fixtures = [run(1, "small-region"), run(2, "large-country"), run(3, "multi-continent")].map(
  (run) => ({ ...run, rollbackDurationMs: 1_200, forcedRollbackPassed: true }),
);
const rollback = { ...run(5), rollbackDurationMs: 30_000, forcedRollbackPassed: true };
function evaluate(...runs: PlanetBenchmarkRun[]) {
  return evaluatePlanetAcceptance({ runs: [...fixtures, ...runs], slo });
}

describe("offline planet qualification", () => {
  it("uses completion time, not input order, and reports only the latest pair", () => {
    expect(evaluate(rollback, { ...run(3), id: "old" }, run(4))).toEqual({
      meetsCriteria: true,
      blockers: [],
      acceptedBuildIds: ["run-4", "run-5"],
    });
  });
  it("requires the fixture matrix and two distinct full builds", () => {
    expect(evaluatePlanetAcceptance({ runs: [run(4), rollback], slo }).meetsCriteria).toBe(false);
    expect(evaluate(rollback).meetsCriteria).toBe(false);
    expect(evaluate(rollback, rollback).meetsCriteria).toBe(false);
    expect(evaluate(rollback, { ...rollback, id: "alias" }).meetsCriteria).toBe(false);
  });
  it("requires a measured, successful rollback for each fixture class", () => {
    for (const result of [undefined, false]) {
      const fixture = {
        ...run(1, "small-region"),
        forcedRollbackPassed: result,
        rollbackDurationMs: result === undefined ? undefined : 1200,
      };
      expect(
        evaluatePlanetAcceptance({ runs: [fixture, ...fixtures.slice(1), run(4), rollback], slo })
          .meetsCriteria,
      ).toBe(false);
    }
  });
  it("records early failures without requiring post-build measurements", () => {
    const { id, inputClass, pinsHash, host, startedAt, finishedAt } = run(6);
    const failed = { id, inputClass, pinsHash, host, startedAt, finishedAt, outcome: "failed" };
    expect(
      evaluatePlanetAcceptance({ runs: [...fixtures, run(4), rollback, failed], slo }).blockers,
    ).toEqual(["One of the latest planet attempts failed"]);
  });
  it("cannot use an older passing rollback or skip a newer miss", () => {
    expect(evaluate(rollback, run(6), run(7)).meetsCriteria).toBe(false);
    expect(evaluate({ ...run(6), queryP95Ms: 2_000 }, run(4), rollback).meetsCriteria).toBe(false);
  });
  it.each([
    { pinsHash: "b".repeat(64) },
    { host: { ...rollback.host, cores: 64 } },
    { queryP95Ms: 2_000 },
    { datasetAt: "2026-07-04T00:00:00Z" },
    { datasetAt: "2026-07-06T00:00:00Z" },
    { rollbackDurationMs: 310_000 },
    { forcedRollbackPassed: false },
    { rollbackDurationMs: undefined },
    { failedFeedPercent: 3 },
    { finalDiskHeadroomPercent: 19 },
    { buildDurationMs: 86_400_001 },
    { buildDurationMs: 1 },
    { providerCount: 0 },
    { peakCpuPercent: -5 },
    { pinsHash: "moving" },
    { finishedAt: "invalid" },
    { finishedAt: "2026-07-05T00:00:01Z" },
    { finishedAt: "2999-01-01T00:00:00Z" },
  ])("rejects incomplete or inconsistent evidence %j", (change) => {
    expect(evaluate(run(4), { ...rollback, ...change }).meetsCriteria).toBe(false);
  });
  it("does not pass on absent or invalid thresholds", () => {
    expect(evaluatePlanetAcceptance({}).meetsCriteria).toBe(false);
    expect(
      evaluatePlanetAcceptance({
        runs: [...fixtures, run(4), rollback],
        slo: { ...slo, maximumFailedFeedPercent: 101 },
      }).meetsCriteria,
    ).toBe(false);
  });
});
