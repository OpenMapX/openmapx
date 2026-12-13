import { createApiClient } from "@openmapx/core";
import { getAdminActivityJob, listAdminActivityJobs } from "@openmapx/core/api-admin-sdk";
import { adminJobStreamEventSchemas } from "@openmapx/core/api-contracts";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import Fastify from "fastify";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { adminJob } from "../../db/schema";
import { installAdminRouteMocks } from "./admin-test-helpers";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const authSecret = vi.hoisted(() => {
  const previous = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET ??= "cancel-pending-unit-only-secret";
  return { previous };
});
afterAll(() => {
  if (authSecret.previous === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = authSecret.previous;
});
const mocks = installAdminRouteMocks();
const cancelOperations = vi.fn();
vi.mock("../../services/admin-job-ops", () => ({
  cancelAdminJobOperations: (...args: unknown[]) => cancelOperations(...args),
}));

afterEach(() => vi.unstubAllGlobals());

it("refuses running reload cancellation and exposes pending data operations through Fastify and the SDK", async () => {
  const at = "2026-10-19 10:00:00+00"; // PostgreSQL timestamptz driver value in a UTC session.
  const row = {
    id: "0193e4a0-0000-7000-8001-000000000005",
    type: "integration.reload",
    status: "running",
    payload: { operation: "link" },
    result: {},
    protocol: {
      handler: { _dataExecutions: [] as { state: string }[] },
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {},
      },
    },
    error: null,
    progress: 10,
    createdByUserId: null,
    createdAt: at,
    startedAt: at,
    finishedAt: null,
  };
  // Only the persistence boundary is replaced. Real Drizzle queries, projections,
  // runner, event bus, routes, serializers and generated SDK all execute.
  const updates: unknown[] = [];
  const database = drizzle(async (sql, params) => {
    if (sql.startsWith('update "admin_job"')) {
      updates.push(params[0]);
      if (params[0] === "cancelled") return { rows: [] }; // The row is running, not queued.
      if (params[0] !== "cancel_pending") throw new Error(`Unexpected update: ${sql}`);
      if (row.type === "integration.reload" && params.includes(row.type)) return { rows: [] };
      row.status = "cancel_pending";
      return {
        rows: [Object.keys(getTableColumns(adminJob)).map((key) => row[key as keyof typeof row])],
      };
    }
    if (sql.startsWith('select "id" from "admin_job"'))
      return {
        rows:
          params.includes(row.type) &&
          (row.type === "integration.reload" || row.type.startsWith("extension."))
            ? [[row.id]]
            : [],
      };
    if (sql.startsWith('select "status", "result"')) return { rows: [[row.status, row.result]] };
    if (sql.includes("union all")) {
      const included = !sql.includes('"admin_job"."status" in') || params.includes(row.status);
      return {
        rows: included
          ? [
              [
                "application",
                row.id,
                row.type,
                row.status,
                row.payload,
                row.error,
                row.progress,
                row.createdByUserId,
                null,
                null,
                null,
                row.createdAt,
                row.startedAt,
                row.finishedAt,
                false,
              ],
            ]
          : [],
      };
    }
    if (sql.startsWith("select count(*)")) {
      const included =
        sql.includes('from "admin_job"') && (!params.length || params.includes(row.status));
      return { rows: [[included ? 1 : 0]] };
    }
    if (sql.includes('from "admin_job_log"')) return { rows: [] };
    if (sql.includes('from "admin_job"')) {
      return {
        rows: [Object.keys(getTableColumns(adminJob)).map((key) => row[key as keyof typeof row])],
      };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  vi.doMock("../../db", () => ({ db: database }));

  const { jobEventBus } = await import("../../services/job-events");
  const { adminActivityRoute } = await import("../admin-activity");
  const app = Fastify();
  await app.register(adminActivityRoute, { prefix: "/api" });
  vi.stubGlobal("fetch", administrationSdkFetch(app));
  const client = createApiClient({ baseUrl: "https://app.test", credentials: "include" });
  const events: unknown[] = [];
  const unsubscribe = jobEventBus.subscribe(row.id, (stored) => events.push(stored.event));
  try {
    cancelOperations.mockResolvedValue("pending");
    const cancel = () =>
      app.inject({
        method: "POST",
        url: `/api/admin/jobs/${row.id}/cancel?source=application`,
      });
    const refused = await cancel();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: "A running integration reload cannot be canceled" });
    expect(row.status).toBe("running");
    expect(events).toEqual([]);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(await getAdminActivityJob(row.id, { source: "application" }, { client })).toMatchObject({
      data: { cancelable: false },
    });

    // A host decision or local safety disable has no creator; only the host may
    // end it. Admin refuses before any write, signal, agent request or audit.
    row.type = "extension.disable";
    row.payload = { id: "demo", actorId: null, reason: "incompatible" } as never;
    updates.length = 0;
    const hostOwned = await cancel();
    expect(hostOwned.statusCode).toBe(409);
    expect(hostOwned.json()).toEqual({
      error: "This extension change belongs to the host operator and cannot be canceled here",
      code: "JOB_HOST_OWNED",
    });
    expect(row.status).toBe("running");
    expect(updates).toEqual([]);
    expect(events).toEqual([]);
    expect(cancelOperations).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(await getAdminActivityJob(row.id, { source: "application" }, { client })).toMatchObject({
      data: { cancelable: false },
    });

    row.type = "data.operation.run";
    row.payload = { operation: "link" };
    row.protocol.handler._dataExecutions.push({ state: "running" });
    const response = await cancel();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "job.cancel", targetId: row.id }),
    );
    expect(row.status).toBe("cancel_pending");
    expect(events).toEqual([{ type: "status", status: "cancel_pending" }]);
    expect.soft(adminJobStreamEventSchemas.status.safeParse(events[0]).success).toBe(true);
    expect(adminJobStreamEventSchemas.end.safeParse({ status: row.status }).success).toBe(false);
    for (const params of [undefined, { status: "active" as const }]) {
      expect.soft(await listAdminActivityJobs(params, { client })).toMatchObject({
        status: 200,
        data: { total: 1, jobs: [{ id: row.id, status: "cancel_pending", cancelable: false }] },
      });
    }
    const { protocol: _protocol, createdByUserId: createdBy, ...publicRow } = row;
    const detail = await getAdminActivityJob(row.id, { source: "application" }, { client });
    // The runner's protocol state is never public Activity data.
    expect(JSON.stringify(detail)).not.toContain('"protocol"');
    expect.soft(detail).toMatchObject({
      status: 200,
      data: {
        ...publicRow,
        createdBy,
        result: {},
        createdAt: "2026-10-19T10:00:00.000Z",
        startedAt: "2026-10-19T10:00:00.000Z",
        source: "application",
        cancelable: false,
        logs: [],
        stages: [],
      },
    });
  } finally {
    unsubscribe();
    await app.close();
    vi.doUnmock("../../db");
  }
});
