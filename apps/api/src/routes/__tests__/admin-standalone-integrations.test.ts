import { httpError } from "@openmapx/integration-framework";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers";

const { requireAdmin, writeAuditLog } = installAdminRouteMocks();
// Any job-runner member a handler touches is recorded, so a retired producer
// cannot reach the runner through a method this test does not know about.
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
const executeAndWait = vi.fn();
vi.mock("../../services/ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: () => "key",
  executeAndWait: (...args: unknown[]) => executeAndWait(...args),
}));
const standaloneInventory = vi.fn();
vi.mock("../../services/standalone-integrations/ownership", () => ({
  standaloneInventory: () => standaloneInventory(),
}));

const digest = "a".repeat(64);
const idempotency = { "idempotency-key": "standalone:1c8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70" };
// Bodies the retired contract accepted, so a 404 is not a validation refusal.
const retired = [
  [
    "/api/admin/standalone-integrations/preview",
    { source: { kind: "artifact", url: "https://example.org/fixture.tgz", sha256: digest } },
  ],
  [
    "/api/admin/standalone-integrations/preview",
    {
      source: {
        kind: "uploaded-artifact",
        stageId: "2b3c4d5e-6f70-4c7b-8f4a-1c8e9b2f3e5d",
        expectedSha256: digest,
      },
    },
  ],
  [
    "/api/admin/standalone-integrations/install",
    { inspectionId: "2b3c4d5e-6f70-4c7b-8f4a-1c8e9b2f3e5d", expectedContentDigest: digest },
  ],
  ["/api/admin/standalone-integrations/fixture/remove", { expectedContentDigest: digest }],
  ["/api/admin/standalone-integrations/fixture/remove", { expectedContentDigest: null }],
] as const;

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

  it.each(retired)(
    "does not serve POST %s, even to an authenticated administrator",
    async (url, payload) => {
      expect(app.findRoute({ method: "POST", url })).toBeNull();
      const response = await app.inject({ method: "POST", url, headers: idempotency, payload });
      expect(response.statusCode).toBe(404);
      expect(runnerCalls).not.toHaveBeenCalled();
      expect(executeAndWait).not.toHaveBeenCalled();
      expect(standaloneInventory).not.toHaveBeenCalled();
      expect(writeAuditLog).not.toHaveBeenCalled();
    },
  );

  it("serves no route but the inventory list", () => {
    const routes = app.printRoutes({ commonPrefix: false });
    expect(routes).toContain("/api/admin/standalone-integrations (GET, HEAD)");
    expect(routes).not.toContain("POST");
  });

  it("still lists the inventory to an administrator", async () => {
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
