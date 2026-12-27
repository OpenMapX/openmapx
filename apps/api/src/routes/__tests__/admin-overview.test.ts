import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { session } from "../../db/schema";
import { installAdminRouteMocks } from "./admin-test-helpers";

installAdminRouteMocks();

const conditions = new Map<unknown, SQL>();

function rows(result: unknown[]) {
  let table: unknown;
  const query = {
    from: (source: unknown) => {
      table = source;
      return query;
    },
    where: (condition: SQL) => {
      conditions.set(table, condition);
      return query;
    },
    orderBy: () => query,
    limit: () => query,
    // biome-ignore lint/suspicious/noThenProperty: stands in for a Drizzle query, which is awaited
    then: (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject),
  };
  return query;
}

vi.mock("../../db/index.js", () => ({
  db: { select: (fields?: object) => rows(fields ? [{ total: 0 }] : []) },
}));
vi.mock("../../services/activity-jobs.js", () => ({
  listActivityJobs: async () => ({ jobs: [] }),
}));
vi.mock("../../services/attention.js", () => ({ listAttention: async () => [] }));
vi.mock("../../services/deployment-mode.js", () => ({ isSelfHostedDeployment: () => false }));
vi.mock("../../services/service-inventory.js", () => ({ readServiceInventory: async () => null }));
vi.mock("../../services/integration-credential-status.js", () => ({
  listIntegrationCredentials: async () => new Map(),
}));
vi.mock("../../services/integration-health.js", () => ({
  getCachedHealthStatus: (id: string) => (id === "down" ? { status: "down", error: "500" } : null),
}));

const integration = (
  id: string,
  fields: { enabled: boolean; loadState: string; config?: Record<string, unknown> },
) => ({
  id,
  manifest: { id, name: id, healthCheck: { kind: "http" } },
  config: {},
  ...fields,
});

vi.mock("../../integration-host.js", () => ({
  getAllIntegrations: () => [
    integration("up", { enabled: true, loadState: "loaded" }),
    integration("down", { enabled: true, loadState: "loaded" }),
    // The host clears `enabled` when the code fails to load; the operator's switch stays on.
    integration("broken", { enabled: false, loadState: "failed" }),
    // Neither safe mode nor a release that cannot run it is the operator's switch or a failure.
    integration("stale", { enabled: false, loadState: "incompatible" }),
    integration("safe", { enabled: false, loadState: "safe-mode" }),
    integration("safe-off", { enabled: false, loadState: "safe-mode", config: { enabled: false } }),
    integration("held", { enabled: false, loadState: "disabled" }),
    integration("off", { enabled: false, loadState: "loaded", config: { enabled: false } }),
  ],
}));

const { adminOverviewRoute } = await import("../admin-overview");
const app = Fastify({ logger: false });

beforeAll(async () => {
  await app.register(adminOverviewRoute, { prefix: "/api" });
  await app.ready();
});
afterAll(() => app.close());

describe("admin overview integration counts", () => {
  it("counts an integration whose code failed to load as switched on and unhealthy, as the list does", async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/overview" });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.integrations).toEqual({ total: 8, enabled: 5, unhealthy: 2, unconfigured: 0 });
    // Health follows the stored items, which the operations sweep raises after
    // sustained readings; none is stored here.
    expect(body.systemHealth).toEqual({ status: "pass", unhealthyCount: 0 });
  });
});

describe("admin overview session count", () => {
  it("counts every session that has not expired, however long ago it started", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-20T12:00:00Z") });
    try {
      await app.inject({ method: "GET", url: "/api/admin/overview" });
      expect(new PgDialect().sqlToQuery(conditions.get(session) as SQL)).toMatchObject({
        sql: '"session"."expires_at" > $1',
        params: ["2026-10-20T12:00:00.000Z"],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
