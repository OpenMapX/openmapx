import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers.js";
import { serviceFixture } from "./helpers/service-admin-fixtures";

const { requireAdmin } = installAdminRouteMocks();

const registry = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(() => []) }));
vi.mock("../../services/service-registry.js", () => ({
  getServiceRegistry: () => registry,
}));
const readCachedServicesStats = vi.hoisted(() => vi.fn());
vi.mock("../../services/agent-read-cache.js", async (original) => ({
  ...(await original<typeof import("../../services/agent-read-cache")>()),
  readCachedServicesStats,
}));

const AT = Date.parse("2026-12-11T10:00:00.000Z");
const STATS = {
  host: { cpus: 4, memoryBytes: 8_160_437_862, dockerVersion: "27.3.1" },
  services: [
    {
      serviceId: "valhalla",
      cpuPercent: 12.5,
      memoryBytes: 536_870_912,
      memoryLimitBytes: 2_147_483_648,
    },
    { serviceId: "photon", cpuPercent: 0.1, memoryBytes: 10_485_760, memoryLimitBytes: null },
  ],
  at: AT,
};

let app: FastifyInstance;
beforeAll(async () => {
  const { adminServicesRoute } = await import("../admin-services.js");
  app = await createAdminTestApp(adminServicesRoute);
});
afterAll(() => app?.close());
afterEach(() => {
  vi.clearAllMocks();
  registry.get.mockReset();
  readCachedServicesStats.mockReset();
});

const stats = (id: string) => app.inject({ method: "GET", url: `/admin/services/${id}/stats` });

describe("GET /admin/services/:id/stats", () => {
  it("answers the service's sample and when it was taken", async () => {
    registry.get.mockReturnValue(serviceFixture("valhalla"));
    readCachedServicesStats.mockResolvedValue(STATS);
    const response = await stats("valhalla");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      cpuPercent: 12.5,
      memoryBytes: 536_870_912,
      memoryLimitBytes: 2_147_483_648,
      at: "2026-12-11T10:00:00.000Z",
    });
    expect(registry.get).toHaveBeenCalledWith("valhalla");
  });

  it("answers a container without a limit with a null limit", async () => {
    registry.get.mockReturnValue(serviceFixture("photon"));
    readCachedServicesStats.mockResolvedValue(STATS);
    expect((await stats("photon")).json()).toMatchObject({ memoryLimitBytes: null });
  });

  it("answers 404 for an unknown service without asking the agent", async () => {
    registry.get.mockReturnValue(undefined);
    const response = await stats("unknown");
    expect(response.statusCode).toBe(404);
    expect(readCachedServicesStats).not.toHaveBeenCalled();
  });

  it("answers 404 for a known service without a sample, such as a stopped one", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    readCachedServicesStats.mockResolvedValue(STATS);
    expect((await stats("motis")).statusCode).toBe(404);
  });

  it("answers 503 when the agent cannot sample", async () => {
    registry.get.mockReturnValue(serviceFixture("valhalla"));
    readCachedServicesStats.mockResolvedValue(null);
    const response = await stats("valhalla");
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: expect.any(String) });
  });

  it("refuses a non-admin", async () => {
    requireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Admin access required"), { statusCode: 403 }),
    );
    const response = await stats("valhalla");
    expect(response.statusCode).toBe(403);
    expect(readCachedServicesStats).not.toHaveBeenCalled();
  });
});
