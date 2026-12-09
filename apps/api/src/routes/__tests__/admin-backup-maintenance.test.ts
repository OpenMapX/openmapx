import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers";

const auth = installAdminRouteMocks();
const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(async () => "prune-job"),
  findActive: vi.fn(async (_type: string): Promise<{ id: string } | null> => null),
  preview: vi.fn(),
  lookup: vi.fn(async (): Promise<string | null> => null),
  releaseStatus: vi.fn(
    async (): Promise<unknown> => ({ open: false, update: null, progress: null }),
  ),
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: { enqueueMaintenance: mocks.enqueue, findActive: mocks.findActive },
}));
vi.mock("../../services/release-status", () => ({ readReleaseStatus: mocks.releaseStatus }));
vi.mock("../../services/retained-maintenance-job", async (original) => ({
  ...(await original<typeof import("../../services/retained-maintenance-job")>()),
  lookupMaintenanceJob: mocks.lookup,
}));
vi.mock("../../services/ops-client", () => ({
  createApiOpsClient: () => ({}),
  executeAndWait: mocks.preview,
  createDurableOpsKey: () => "opk1_prunePreview001",
}));
const proof = {
    inventoryDigest: "a".repeat(64),
    policyRevision: "b".repeat(64),
    previewedAt: "2026-10-30T10:00:00.000Z",
    expiresAt: "2026-10-30T10:15:00.000Z",
    authenticator: "c".repeat(64),
  },
  key = { "idempotency-key": "backup-prune-retained-intent-001" },
  body = { proof, confirmation: "PRUNE EXPIRED BACKUPS" };
let app: FastifyInstance;
beforeAll(async () => {
  const { adminBackupMaintenanceRoute } = await import("../admin-backup-maintenance");
  app = await createAdminTestApp(adminBackupMaintenanceRoute, { prefix: "/api" });
});
afterAll(() => app?.close());
afterEach(() => vi.clearAllMocks());
it("serializes a read-only preview without enqueuing a mutation", async () => {
  mocks.preview.mockResolvedValueOnce({
    proof,
    cutoff: "2026-09-30T10:00:00.000Z",
    retentionDays: 30,
    policySource: "host",
    candidates: [],
    retainedCount: 2,
    corruptBackups: [],
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/services/backups/prune/preview",
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ proof, retainedCount: 2 });
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it("retains the exact proof, confirmation and actor key for the queued mutation", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/services/backups/prune",
    headers: key,
    payload: body,
  });
  expect(response.statusCode).toBe(202);
  expect(mocks.enqueue).toHaveBeenCalledWith(
    "backup.prune",
    body,
    auth.getAdminSession.mock.results.at(-1)?.value.user.id,
    key["idempotency-key"],
  );
});
it("refuses a prune while an update is open and enqueues nothing", async () => {
  mocks.releaseStatus.mockResolvedValueOnce({
    open: true,
    progress: null,
    update: {
      updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f",
      from: { releaseId: "1.0.0" },
      to: { releaseId: "1.1.0" },
    },
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/services/backups/prune",
    headers: key,
    payload: body,
  });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({
    error: "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
  });
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it.each([
  { holder: "backup.schedule.run", label: "A scheduled backup" },
  { holder: "backup.verify.run", label: "A backup verification" },
])("refuses a prune behind $holder with a 409 naming it", async ({ holder, label }) => {
  mocks.findActive.mockImplementation(async (type) =>
    type === holder ? { id: "holder-job" } : null,
  );
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/admin/services/backups/prune",
      headers: key,
      payload: body,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: `${label} is running; try again when it has finished`,
      jobId: "holder-job",
    });
    expect(mocks.releaseStatus).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  } finally {
    mocks.findActive.mockImplementation(async () => null);
  }
});
it("refuses a prune when the agent cannot say whether an update is open", async () => {
  mocks.releaseStatus.mockResolvedValueOnce({ unavailable: true });
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/services/backups/prune",
    headers: key,
    payload: body,
  });
  expect(response.statusCode).toBe(409);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it("returns a recorded prune's job without asking whether an update is open", async () => {
  mocks.lookup.mockResolvedValueOnce("recorded-job");
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/services/backups/prune",
    headers: key,
    payload: body,
  });
  expect(response.statusCode).toBe(202);
  expect(response.json()).toEqual({ ok: true, jobId: "recorded-job" });
  expect(mocks.releaseStatus).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it.each([
  { ...body, confirmation: "yes" },
  { ...body, directory: "/caller/path" },
  { ...body, proof: { ...proof, inventoryDigest: "invalid" } },
  {},
])("rejects invalid prune input %j without a job", async (payload) => {
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/services/backups/prune",
    headers: key,
    payload,
  });
  expect(response.statusCode).toBe(400);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it("requires a retained key and administrator session", async () => {
  expect(
    (await app.inject({ method: "POST", url: "/api/admin/services/backups/prune", payload: body }))
      .statusCode,
  ).toBe(400);
  auth.requireAdmin.mockRejectedValueOnce(
    Object.assign(Error("Administrator required"), { statusCode: 403 }),
  );
  expect(
    (await app.inject({ method: "POST", url: "/api/admin/services/backups/prune/preview" }))
      .statusCode,
  ).toBe(403);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
