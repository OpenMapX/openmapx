import { SERVICE_ACTIONS } from "@openmapx/core/ops";
import { afterEach, expect, it, vi } from "vitest";
import { serviceFixture } from "../../routes/__tests__/helpers/service-admin-fixtures";

const inspect = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
vi.mock("../ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: () => "read",
  executeAndWait: inspect,
}));
vi.mock("../service-registry", () => ({ getServiceRegistry: () => ({ list }) }));
const { readServiceInventory: readSharedInventory } = await import("../service-inventory");
const { resetAgentReadCacheForTests } = await import("../agent-read-cache");
/** Each read in these cases asks the agent afresh; the shared read has its own case. */
const readServiceInventory = () => {
  resetAgentReadCacheForTests();
  return readSharedInventory();
};
const { hostControlConfigured, isSelfHostedDeployment } = await import("../deployment-mode");
afterEach(() => vi.unstubAllEnvs());
it("keeps known rows unknown and every action unavailable on acquisition failure", async () => {
  list.mockReturnValue([serviceFixture("motis"), serviceFixture("valhalla")]);
  inspect.mockRejectedValue(new Error("unavailable"));
  const result = await readServiceInventory();
  expect(result.acquisition).toEqual({ state: "unavailable", reason: "ops_unavailable" });
  expect(result.summary).toEqual({ running: 0, stopped: 0, unverified: 0, unknown: 2, total: 2 });
  for (const service of result.services) {
    expect(service.status).toBe("unknown");
    expect(Object.keys(service.actions)).toHaveLength(SERVICE_ACTIONS.length);
    expect(Object.values(service.actions).every((action) => !action.available)).toBe(true);
  }
});
it("distinguishes successful empty inventory from a failure and preserves unknown state", async () => {
  list.mockReturnValue([serviceFixture("motis")]);
  inspect.mockResolvedValue({ services: [] });
  expect(await readServiceInventory()).toMatchObject({
    acquisition: { state: "available" },
    summary: { stopped: 1, unknown: 0 },
    services: [{ status: "not-running" }],
  });
  inspect.mockResolvedValue({ services: [{ serviceId: "motis", state: "unverified" }] });
  expect((await readServiceInventory()).summary).toMatchObject({ stopped: 0, unverified: 1 });
  inspect.mockResolvedValue({ services: [{ serviceId: "motis", state: "unknown" }] });
  expect(await readServiceInventory()).toMatchObject({
    acquisition: { state: "available" },
    summary: { stopped: 0, unknown: 1 },
    services: [{ status: "unknown" }],
  });
});
it.each(["created", "restarting", "paused", "stopped"])("counts %s as stopped", async (state) => {
  list.mockReturnValue([serviceFixture("motis")]);
  inspect.mockResolvedValue({ services: [{ serviceId: "motis", state }] });
  expect((await readServiceInventory()).summary).toEqual({
    running: 0,
    stopped: 1,
    unverified: 0,
    unknown: 0,
    total: 1,
  });
});
it("takes a running container's health from the service inspection, and unknown otherwise", async () => {
  list.mockReturnValue([serviceFixture("demo")]);
  const read = async (entry: Record<string, unknown>) => {
    inspect.mockResolvedValue({ services: [{ serviceId: "demo", ...entry }] });
    return (await readServiceInventory()).services[0];
  };
  expect(await read({ state: "running", health: "unhealthy" })).toMatchObject({
    status: "running",
    health: "unhealthy",
  });
  // A stopped container may still carry its last health status.
  expect(await read({ state: "stopped", health: "unhealthy" })).toMatchObject({
    status: "not-running",
    health: "unknown",
  });
  expect(await read({ state: "running" })).toMatchObject({ health: "unknown" });
  inspect.mockRejectedValue(new Error("unavailable"));
  const failed = await readServiceInventory();
  expect(failed.services.map(({ status, health }) => ({ status, health }))).toEqual([
    { status: "unknown", health: "unknown" },
  ]);
  // The inventory reads one operation; it never joins stack.status.
  expect(inspect.mock.calls.length).toBeGreaterThan(0);
  for (const [, operation] of inspect.mock.calls)
    expect(operation).toEqual({ kind: "services.inspect" });
});
it("reports configured deployment intent independently of live agent acquisition or host paths", () => {
  vi.stubEnv("OPS_AGENT_URL", "");
  vi.stubEnv("OPS_AGENT_TOKEN_FILE", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "");
  expect(hostControlConfigured()).toBe(false);
  vi.stubEnv("OPS_AGENT_URL", "http://ops-agent:3000");
  vi.stubEnv("OPS_AGENT_TOKEN_FILE", "/unavailable/token");
  expect(hostControlConfigured()).toBe(true);
  expect(isSelfHostedDeployment()).toBe(true);
});

it("separates known vocabulary from every custom capability's owning service", async () => {
  const a = serviceFixture("motis"),
    b = serviceFixture("valhalla");
  a.manifest.provides = ["routing-engine", "vendor/custom"];
  b.manifest.provides = ["vendor/custom", "misspelled"];
  list.mockReturnValue([a, b]);
  inspect.mockResolvedValue({ services: [] });
  const inventory = (await readServiceInventory()).capabilityInventory;
  expect(inventory.recognized).toContain("routing-engine");
  expect(inventory.unrecognized).toEqual([
    { capability: "misspelled", serviceIds: ["valhalla"] },
    { capability: "vendor/custom", serviceIds: ["motis", "valhalla"] },
  ]);
});

const allUnavailable = Object.fromEntries(
  SERVICE_ACTIONS.map((action) => [
    action,
    { available: false, execution: "direct", reason: "unavailable", workflow: null },
  ]),
);

it("passes the agent's runtime facts through and shows an unverified container", async () => {
  list.mockReturnValue([
    serviceFixture("motis"),
    serviceFixture("valhalla"),
    serviceFixture("photon"),
  ]);
  inspect.mockResolvedValue({
    services: [
      {
        serviceId: "motis",
        state: "running",
        actions: allUnavailable,
        health: "healthy",
        restartCount: 2,
        startedAt: "2026-11-25T09:00:00.000Z",
        containerId: "a".repeat(64),
        leasedUntil: "2026-11-25T10:00:00.000Z",
        drift: "image",
      },
      { serviceId: "valhalla", state: "unverified", actions: allUnavailable, health: "healthy" },
      { serviceId: "photon", state: "running", actions: allUnavailable },
    ],
  });
  const [motis, valhalla, photon] = (await readServiceInventory()).services;
  expect(motis).toMatchObject({
    status: "running",
    restartCount: 2,
    startedAt: "2026-11-25T09:00:00.000Z",
    drift: "image",
  });
  expect(motis).not.toHaveProperty("leasedUntil");
  expect(motis).not.toHaveProperty("containerId");
  expect(valhalla).toMatchObject({
    status: "unverified",
    health: "unknown",
    restartCount: null,
    startedAt: null,
    drift: null,
  });
  expect(photon).toMatchObject({ restartCount: null, startedAt: null, drift: null });
  inspect.mockRejectedValue(new Error("unavailable"));
  expect((await readServiceInventory()).services[0]).toMatchObject({
    status: "unknown",
    restartCount: null,
    startedAt: null,
    drift: null,
  });
});

it("shares one agent inspection between requests that arrive together", async () => {
  resetAgentReadCacheForTests();
  list.mockReturnValue([serviceFixture("motis")]);
  inspect.mockClear();
  inspect.mockResolvedValue({ services: [] });
  await Promise.all([readSharedInventory(), readSharedInventory()]);
  await readSharedInventory();
  expect(inspect).toHaveBeenCalledTimes(1);
});
