import { describe, expect, it } from "vitest";
import { createSweepHarness } from "../../__tests__/sweep-harness";
import {
  createIntegrationProbe,
  type IntegrationProbeInput,
  integrationReadings,
} from "../integration-probes";

type Gathered = Omit<IntegrationProbeInput, "storedKeys">;

const base = (over: Partial<Gathered> = {}): Gathered => ({
  integrations: [{ id: "demo", enabled: true }],
  health: () => undefined,
  taskRuns: [],
  ...over,
});

describe("integrationReadings", () => {
  it("reads down as bad, up as good and anything else as no reading", () => {
    const read = (status: string) =>
      integrationReadings({ ...base({ health: () => ({ status }) }), storedKeys: new Set() })
        .readings;
    expect(read("down")).toEqual([
      expect.objectContaining({
        key: "integration-unhealthy:demo",
        kind: "bad",
        rule: { raiseAfter: 5, clearAfter: 3 },
        item: expect.objectContaining({
          severity: "info",
          source: "operations",
          title: "Integration demo is unreachable",
          action: { label: "Open integration", href: "/admin/integrations/demo" },
        }),
      }),
    ]);
    expect(read("up")).toEqual([
      expect.objectContaining({ key: "integration-unhealthy:demo", kind: "good" }),
    ]);
    expect(read("degraded")).toEqual([]);
    expect(read("unconfigured")).toEqual([]);
    expect(integrationReadings({ ...base(), storedKeys: new Set() }).readings).toEqual([]);
  });

  it("raises a task after three failed runs and clears it after one success", () => {
    const read = (statuses: string[]) =>
      integrationReadings({
        ...base({ taskRuns: [{ integrationId: "demo", taskName: "nightly-sync", statuses }] }),
        storedKeys: new Set(),
      }).readings;
    expect(read(["failed", "failed", "failed"])).toEqual([
      expect.objectContaining({
        key: "integration-task-failing:demo:nightly-sync",
        kind: "bad",
        rule: { raiseAfter: 1, clearAfter: 1 },
        item: expect.objectContaining({
          severity: "warning",
          title: "Task nightly-sync of demo keeps failing",
          action: {
            label: "Open runs",
            href: "/admin/activity?tab=jobs&source=integration-task",
          },
        }),
      }),
    ]);
    expect(read(["failed", "failed"])).toEqual([]);
    expect(read(["failed", "succeeded", "failed"])).toEqual([]);
    expect(read(["succeeded", "failed", "failed"])).toEqual([
      expect.objectContaining({ key: "integration-task-failing:demo:nightly-sync", kind: "good" }),
    ]);
  });

  it("forgets the keys of a disabled or removed integration", () => {
    const out = integrationReadings({
      integrations: [
        { id: "demo", enabled: false },
        { id: "kept", enabled: true },
      ],
      health: () => ({ status: "down" }),
      taskRuns: [
        {
          integrationId: "demo",
          taskName: "nightly-sync",
          statuses: ["failed", "failed", "failed"],
        },
      ],
      storedKeys: new Set([
        "integration-unhealthy:demo",
        "integration-task-failing:demo:nightly-sync",
        "integration-unhealthy:gone",
        "integration-task-failing:gone:refresh",
        "integration-unhealthy:kept",
      ]),
    });
    expect(out.gone).toEqual([
      "integration-unhealthy:demo",
      "integration-task-failing:demo:nightly-sync",
      "integration-unhealthy:gone",
      "integration-task-failing:gone:refresh",
    ]);
    expect(out.readings.map((r) => r.key)).toEqual(["integration-unhealthy:kept"]);
  });

  it("forgets a task with no runs left, or one its integration no longer declares", () => {
    const failing = ["failed", "failed", "failed"];
    const out = integrationReadings({
      ...base({
        taskRuns: [
          { integrationId: "demo", taskName: "nightly-sync", statuses: failing },
          { integrationId: "demo", taskName: "renamed", statuses: failing },
          { integrationId: "demo", taskName: "mixed", statuses: ["failed", "succeeded", "failed"] },
        ],
      }),
      declaredTasks: new Map([["demo", new Set(["nightly-sync", "mixed", "pruned"])]]),
      storedKeys: new Set([
        "integration-task-failing:demo:nightly-sync",
        "integration-task-failing:demo:renamed",
        "integration-task-failing:demo:mixed",
        "integration-task-failing:demo:pruned",
      ]),
    });
    expect(out.readings.map((r) => [r.key, r.kind])).toEqual([
      ["integration-task-failing:demo:nightly-sync", "bad"],
    ]);
    expect(out.gone).toEqual([
      "integration-task-failing:demo:renamed",
      "integration-task-failing:demo:pruned",
    ]);
    const undeclaredKnown = integrationReadings({
      ...base({
        taskRuns: [{ integrationId: "demo", taskName: "renamed", statuses: failing }],
      }),
      storedKeys: new Set(["integration-task-failing:demo:renamed"]),
    });
    expect(undeclaredKnown.gone).toEqual([]);
  });

  it("skips an id that cannot form an attention key", () => {
    const out = integrationReadings({
      ...base({ integrations: [{ id: "Odd", enabled: true }], health: () => ({ status: "down" }) }),
      storedKeys: new Set(),
    });
    expect(out).toEqual({ readings: [], gone: [] });
  });
});

describe("createIntegrationProbe", () => {
  it("raises after five down readings and resolves after three up readings", async () => {
    let status = "down";
    const probe = createIntegrationProbe(async () => base({ health: () => ({ status }) }));
    const harness = createSweepHarness();
    await harness.runTimes(4, [probe]);
    expect(harness.raised).toEqual([]);
    await harness.run([probe]);
    expect(harness.raised.map((item) => [item.key, item.severity])).toEqual([
      ["integration-unhealthy:demo", "info"],
    ]);
    status = "degraded";
    await harness.runTimes(3, [probe]);
    expect(harness.resolved).toEqual([]);
    status = "up";
    await harness.runTimes(2, [probe]);
    expect(harness.resolved).toEqual([]);
    await harness.run([probe]);
    expect(harness.resolved).toEqual(["integration-unhealthy:demo"]);
  });

  it("resolves the items of a disabled integration at once", async () => {
    const probe = createIntegrationProbe(async () =>
      base({ integrations: [{ id: "demo", enabled: false }] }),
    );
    const harness = createSweepHarness({
      items: ["integration-unhealthy:demo", "integration-task-failing:demo:nightly-sync"],
    });
    await harness.run([probe]);
    expect(harness.resolved).toEqual([
      "integration-unhealthy:demo",
      "integration-task-failing:demo:nightly-sync",
    ]);
  });
});
