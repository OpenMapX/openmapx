import { httpError } from "@openmapx/integration-framework";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers";

const { requireAdmin, writeAuditLog } = installAdminRouteMocks();
// Reading the inventory must never dispatch a job.
const runnerCalls = vi.fn();
vi.mock("../../services/job-runner", () => ({
  jobRunner: new Proxy(
    {},
    {
      get:
        (_target, member) =>
        (...args: unknown[]) =>
          runnerCalls(String(member), ...args),
    },
  ),
}));
const standaloneInventory = vi.fn();
vi.mock("../../services/standalone-integrations/ownership", () => ({
  standaloneInventory: () => standaloneInventory(),
}));

const digest = "a".repeat(64);
describe("admin standalone integrations", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    const { adminStandaloneIntegrationsRoute } = await import("../admin-standalone-integrations");
    app = await createAdminTestApp(adminStandaloneIntegrationsRoute, { prefix: "/api" });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    standaloneInventory.mockResolvedValue({ entries: [] });
  });

  it("lists the inventory to an administrator", async () => {
    const entries = [
      {
        integrationId: "fixture",
        version: "1.0.0",
        contentDigest: digest,
        denialReason: null,
        ownership: "unmanaged",
        extensionId: null,
        provenance: null,
        removable: true,
      },
    ];
    standaloneInventory.mockResolvedValue({ entries });
    const response = await app.inject({
      method: "GET",
      url: "/api/admin/standalone-integrations",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ entries });
    expect(standaloneInventory).toHaveBeenCalledOnce();
    expect(runnerCalls).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("refuses the inventory to a non-administrator", async () => {
    requireAdmin.mockRejectedValueOnce(httpError(403, "Admin access required"));
    const response = await app.inject({
      method: "GET",
      url: "/api/admin/standalone-integrations",
    });
    expect(response.statusCode).toBe(403);
    expect(standaloneInventory).not.toHaveBeenCalled();
  });
});
