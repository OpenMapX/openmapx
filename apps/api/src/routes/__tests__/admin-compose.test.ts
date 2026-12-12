import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  start: vi.fn(),
  enqueue: vi.fn(),
  inspect: vi.fn(),
  build: vi.fn(),
  render: vi.fn(),
}));
const adminA = { user: { id: "admin-a" } };
vi.mock("@openmapx/core/server", () => ({
  repoPaths: () => ({ infraDir: "/trusted/infra" }),
  services: {
    renderConfiguration: (...args: unknown[]) => f.render(...args),
    readExtensionsSubnet: (env: Record<string, string | undefined>) =>
      env.OPENMAPX_EXTENSIONS_SUBNET ?? "10.231.0.0/24",
  },
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    startImmediateCompose: (...args: unknown[]) => f.start(...args),
    enqueueMaintenance: f.enqueue,
  },
}));
vi.mock("../../services/ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: () => `opk1_${"p".repeat(43)}`,
  executeAndWait: (...args: unknown[]) => f.inspect(...args),
}));
vi.mock("../../services/desired-selection", () => ({
  readDesiredSelection: async () => ({ roots: ["alpha"], source: "file" }),
}));
vi.mock("../../services/trusted-config-operations", () => ({
  buildConfigurationInput: (...args: unknown[]) => f.build(...args),
  integrationSchemas: () => new Map(),
}));
vi.mock("../../services/service-registry", () => ({
  getServiceRegistry: () => ({ list: () => [] }),
}));
vi.mock("../../utils/docker-compose", () => ({
  STACK_STOP_GUIDANCE:
    "Stack shutdown is unavailable from the web API because it would stop the operations agent. Run the documented host shutdown command instead.",
}));
vi.mock("../../utils/require-admin", () => ({
  requireAdmin: vi.fn().mockResolvedValue(adminA),
  getAdminSession: () => adminA,
}));
vi.mock("../../utils/route-auth", () => ({ declareRouteAuth: vi.fn() }));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  f.start.mockResolvedValue({
    ok: true,
    stdout: "",
    hardlinks: { applied: true, linked: 0, skipped: 0, pruned: 0, entries: 0 },
  });
});
async function app() {
  const a = Fastify({ logger: false });
  const { registerAdminComposeRoutes } = await import("../admin-compose.js");
  await a.register(registerAdminComposeRoutes, { prefix: "/api" });
  return a;
}
describe("admin Compose routes", () => {
  it("queues render-only with an explicit original revision and require-running mode", async () => {
    const a = await app(),
      body = { expectedCurrentRevisionId: null, confirmed: true },
      headers = { "idempotency-key": "render-only-retained-request-001" };
    f.enqueue.mockResolvedValueOnce("render-job");
    try {
      const response = await a.inject({
        method: "POST",
        url: "/api/admin/compose/render",
        headers,
        payload: body,
      });
      expect(response.statusCode).toBe(202);
      expect(f.enqueue).toHaveBeenCalledWith(
        "compose.render",
        { ...body, coordinatorMode: "require-running" },
        adminA.user.id,
        headers["idempotency-key"],
      );
      expect(f.start).not.toHaveBeenCalled();
      expect(
        (
          await a.inject({
            method: "POST",
            url: "/api/admin/compose/render",
            headers,
            payload: { ...body, confirmed: false },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await a.close();
    }
  });
  it("requires caller-retained idempotency and retains the original job intent across an ambiguous retry", async () => {
    const a = await app();
    try {
      expect((await a.inject({ method: "POST", url: "/api/admin/compose/up" })).statusCode).toBe(
        400,
      );
      expect(f.start).not.toHaveBeenCalled();
      const headers = { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" };
      f.start.mockRejectedValueOnce(Error("synthetic response loss"));
      expect(
        (await a.inject({ method: "POST", url: "/api/admin/compose/up", headers })).statusCode,
      ).toBe(500);
      expect(
        (await a.inject({ method: "POST", url: "/api/admin/compose/up", headers })).statusCode,
      ).toBe(200);
      const original = f.start.mock.calls[0]?.[0];
      expect(original).toMatchObject({
        actorId: "admin-a",
        operationKey: expect.stringMatching(/^opk1_[A-Za-z0-9_-]{43}$/),
      });
      expect(f.start.mock.calls[1]?.[0]).toEqual(original);
    } finally {
      await a.close();
    }
  });
  it("answers starting the stack with 409 while an update is open", async () => {
    const { UpdateOpenConflict, UpdateOpenUnknown } = await import(
      "../../services/open-update-guard.js"
    );
    const a = await app();
    try {
      const headers = { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab2" };
      f.start.mockRejectedValueOnce(
        new UpdateOpenConflict("0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f", "1.0.0", "1.1.0"),
      );
      const open = await a.inject({ method: "POST", url: "/api/admin/compose/up", headers });
      expect(open.statusCode).toBe(409);
      expect(open.json()).toEqual({
        error: "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
      });
      f.start.mockRejectedValueOnce(new UpdateOpenUnknown());
      const unknown = await a.inject({ method: "POST", url: "/api/admin/compose/up", headers });
      expect(unknown.statusCode).toBe(409);
      expect(unknown.json()).toEqual({
        error: "The operations agent did not report whether an update is open; try again.",
      });
    } finally {
      await a.close();
    }
  });
  it("refuses stack shutdown and never queues a job", async () => {
    const a = await app();
    try {
      const response = await a.inject({ method: "POST", url: "/api/admin/compose/down" });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: expect.stringContaining("host shutdown") });
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      await a.close();
    }
  });
  it("uses read-only platform inspection for preview without allocating a source witness", async () => {
    const platform = { version: 1, domain: { source: "database", value: "adopted.example.test" } };
    f.inspect.mockResolvedValue({ revisionId: null, integrationConfigDigests: [], platform });
    f.build.mockResolvedValue({
      domain: "adopted.example.test",
      platform,
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    });
    f.render.mockReturnValue({ rendered: { composeYaml: "services: {}\n" } });
    const a = await app();
    try {
      vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "  ");
      vi.stubEnv("OSM_QUERY_PRIMARY_ENGINE", "  ");
      const response = await a.inject("/api/admin/compose/preview");
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("services: {}\n");
      expect(response.headers["x-openmapx-current-configuration"]).toBe("none");
      expect(f.inspect.mock.calls[0]?.[1]).toEqual({ kind: "configuration.inspect" });
      expect(f.build).toHaveBeenCalledWith(undefined, platform);
      expect(f.render.mock.calls[0]?.[0]).toMatchObject({
        osmQueryAllowPublicOverpassOverride: "",
        osmQueryPrimaryEngineOverride: "",
      });
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await a.close();
    }
  });
  it("checks granted host paths in the preview against the host's checkout", async () => {
    vi.stubEnv("OPENMAPX_HOST_DIR", "/opt/openmapx");
    vi.stubEnv("OPENMAPX_EXTENSIONS_SUBNET", "10.99.0.0/24");
    vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "false");
    vi.stubEnv("OSM_QUERY_PRIMARY_ENGINE", "overpass");
    f.inspect.mockResolvedValue({ revisionId: null, integrationConfigDigests: [], platform: null });
    f.build.mockResolvedValue({ domain: "example.test", serviceConfigs: [] });
    f.render.mockReturnValue({ rendered: { composeYaml: "services: {}\n" } });
    const a = await app();
    try {
      expect((await a.inject("/api/admin/compose/preview")).statusCode).toBe(200);
      expect(f.render.mock.calls[0]?.[0]).toMatchObject({
        infraDir: "/trusted/infra",
        checkoutInfraDir: "/opt/openmapx/infra/docker",
        extensionsSubnet: "10.99.0.0/24",
        osmQueryAllowPublicOverpassOverride: "false",
        osmQueryPrimaryEngineOverride: "overpass",
      });
    } finally {
      await a.close();
      vi.unstubAllEnvs();
    }
    const { previewCheckoutInfraDir } = await import("../admin-compose.js");
    expect(previewCheckoutInfraDir({})).toEqual({});
    expect(previewCheckoutInfraDir({ OPENMAPX_HOST_DIR: "relative" })).toEqual({});
  });
});
