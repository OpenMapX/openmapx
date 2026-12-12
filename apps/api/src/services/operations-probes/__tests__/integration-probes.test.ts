import { describe, expect, it, vi } from "vitest";
import { createSweepHarness } from "../../__tests__/sweep-harness";
import {
  createIntegrationProbe,
  type IntegrationProbeInput,
  integrationReadings,
} from "../integration-probes";

const host = vi.hoisted(() => ({
  activeIntegrationTasks: vi.fn<() => Map<string, Set<string>> | undefined>(),
  getProviderOrder: vi.fn(() => ["selected"]),
  getIntegrationsByDomain: vi.fn(() => [
    { id: "other", providers: new Map([["geocoding", [{}]]]) },
  ]),
  getAllIntegrations: vi.fn(() => [{ id: "demo", enabled: true }]),
  taskRuns: [] as Array<{ integration_id: string; task_name: string; statuses: string[] }>,
}));

vi.mock("../../../integration-host", () => ({
  getProviderOrder: host.getProviderOrder,
  getIntegrationsByDomain: host.getIntegrationsByDomain,
  activeIntegrationTasks: host.activeIntegrationTasks,
  getAllIntegrations: host.getAllIntegrations,
}));
vi.mock("../../integration-health", () => ({ getCachedHealthStatus: () => undefined }));
vi.mock("../../../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../db")>()),
  db: { execute: async () => host.taskRuns },
}));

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
  it("gathers only loaded geocoders in the selection", async () => {
    const probe = createIntegrationProbe();
    const harness = createSweepHarness();
    const integrations = [
      { id: "geocoding", enabled: true },
      { id: "selected", enabled: false },
      { id: "other", enabled: true },
    ];
    host.getAllIntegrations.mockReturnValueOnce(integrations).mockReturnValueOnce(integrations);
    await harness.run([probe]);
    expect(harness.raised.map((item) => item.key)).toEqual(["geocoding-empty"]);
    host.getProviderOrder.mockReturnValueOnce(["other"]);
    await harness.run([probe]);
    expect(harness.resolved).toEqual(["geocoding-empty"]);
  });

  it("links an incompatible integration to its detail page", async () => {
    const probe = createIntegrationProbe(async () =>
      base({ integrations: [{ id: "demo", enabled: false, loadState: "incompatible" }] }),
    );
    const harness = createSweepHarness();
    await harness.run([probe]);
    expect(harness.raised).toMatchObject([
      { key: "integration-load-failed:demo", action: { href: "/admin/integrations/demo" } },
    ]);
  });

  it("raises load and selection failures and clears both on recovery", async () => {
    let failed = true;
    const probe = createIntegrationProbe(async () =>
      base({
        integrations: [{ id: "demo", enabled: !failed, loadState: failed ? "failed" : "loaded" }],
        geocodingEmpty: failed,
      }),
    );
    const harness = createSweepHarness();
    await harness.run([probe]);
    const keys = ["integration-load-failed:demo", "geocoding-empty"];
    expect(harness.raised.map((item) => item.key)).toEqual(keys);
    failed = false;
    await harness.run([probe]);
    expect(harness.resolved.sort()).toEqual(keys.sort());
  });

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

  it("keeps task items while the scheduler is not known yet", async () => {
    const stored = "integration-task-failing:demo:nightly-sync";
    const failing = ["failed", "failed", "failed"];
    host.taskRuns = [{ integration_id: "demo", task_name: "nightly-sync", statuses: failing }];
    host.activeIntegrationTasks.mockReturnValue(undefined);
    const before = createSweepHarness({ items: [stored] });
    await before.run([createIntegrationProbe()]);
    expect(before.resolved).toEqual([]);
    expect(before.raised.map((item) => item.key)).toEqual([stored]);

    host.activeIntegrationTasks.mockReturnValue(new Map([["demo", new Set(["refresh"])]]));
    const after = createSweepHarness({ items: [stored] });
    await after.run([createIntegrationProbe()]);
    expect(after.resolved).toEqual([stored]);
  });

  it("knows no declared tasks before the scheduler exists", async () => {
    const actual = await vi.importActual<typeof import("../../../integration-host")>(
      "../../../integration-host",
    );
    expect(actual.activeIntegrationTasks()).toBeUndefined();
  });
});
