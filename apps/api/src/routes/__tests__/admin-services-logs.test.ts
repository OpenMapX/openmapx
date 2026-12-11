import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serviceLogDownloadLimit } from "../../utils/rate-limit";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers.js";
import { serviceFixture } from "./helpers/service-admin-fixtures";

const { requireAdmin, writeAuditLog } = installAdminRouteMocks();

const registry = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(() => []) }));
vi.mock("../../services/service-registry.js", () => ({
  getServiceRegistry: () => registry,
}));
// The agent's snapshot, already redacted there, as the route writes it.
const dockerComposeLogs = vi.hoisted(() =>
  vi.fn(async (_id: string, out: ServerResponse) => {
    out.write("2026-12-11T10:00:00Z started\n");
    out.write("2026-12-11T10:00:01Z token=[REDACTED]\n");
    out.end();
  }),
);
const dockerComposeLogSnapshot = vi.hoisted(() =>
  vi.fn(async () => ({
    lines: ["2026-12-11T10:00:00Z started", "2026-12-11T10:00:01Z token=[REDACTED]"],
    truncated: false,
  })),
);
vi.mock("../../utils/docker-compose.js", () => ({ dockerComposeLogs, dockerComposeLogSnapshot }));

const AT = new Date("2026-12-11T10:15:30.123Z");
const IDEMPOTENCY = { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" };

let app: FastifyInstance;
beforeAll(async () => {
  const { adminServicesRoute } = await import("../admin-services.js");
  app = await createAdminTestApp(adminServicesRoute);
});
afterAll(() => app?.close());
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  registry.get.mockReset();
  serviceLogDownloadLimit.reset();
});

const logs = (query: string) =>
  app.inject({ method: "GET", url: `/admin/services/motis/logs?${query}`, headers: IDEMPOTENCY });

describe("GET /admin/services/:id/logs?download=true", () => {
  it("answers the agent's snapshot as an attachment named after the service and the UTC time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AT);
    registry.get.mockReturnValue(serviceFixture("motis"));

    const response = await logs("download=true&follow=false&lines=500");

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="motis-20261211T101530Z.log"',
    );
    expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toBe(
      "2026-12-11T10:00:00Z started\n2026-12-11T10:00:01Z token=[REDACTED]\n",
    );
    expect(dockerComposeLogSnapshot).toHaveBeenCalledWith("motis", 500);
    expect(writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: "motis", action: "service.log.read" }),
    );
  });

  it("answers a failed snapshot with an error and no attachment", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    dockerComposeLogSnapshot.mockRejectedValueOnce(new Error("Agent unavailable"));

    const response = await logs("download=true&follow=false");

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Service log snapshot is not available" });
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect(response.headers["content-type"]).toContain("application/json");
  });

  it("marks a truncated snapshot in the downloaded file", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    dockerComposeLogSnapshot.mockResolvedValueOnce({ lines: ["last line"], truncated: true });

    const response = await logs("download=true&follow=false");

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("last line\nLog snapshot truncated.\n");
  });

  it.each(["download=true&follow=true", "download=true"])(
    "refuses %s because a download is a snapshot",
    async (query) => {
      registry.get.mockReturnValue(serviceFixture("motis"));
      const response = await logs(query);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "Download needs follow=false" });
      expect(dockerComposeLogs).not.toHaveBeenCalled();
      expect(writeAuditLog).not.toHaveBeenCalled();
    },
  );

  it("keeps the panel's snapshot inline", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    for (const query of ["follow=false", "download=false&follow=false"]) {
      const response = await logs(query);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-disposition"]).toBeUndefined();
    }
  });

  it("refuses a download value that is not a boolean", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    expect((await logs("download=yes&follow=false")).statusCode).toBe(400);
    expect(dockerComposeLogs).not.toHaveBeenCalled();
  });

  it("limits downloads but not the panel's reads", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    for (let attempt = 0; attempt < 12; attempt += 1)
      expect((await logs("download=true&follow=false")).statusCode).toBe(200);
    const limited = await logs("download=true&follow=false");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toEqual(expect.any(String));
    expect((await logs("follow=false")).statusCode).toBe(200);
  });

  it("refuses a non-admin before asking the agent", async () => {
    registry.get.mockReturnValue(serviceFixture("motis"));
    requireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Admin access required"), { statusCode: 403 }),
    );
    expect((await logs("download=true&follow=false")).statusCode).toBe(403);
    expect(dockerComposeLogs).not.toHaveBeenCalled();
  });
});
