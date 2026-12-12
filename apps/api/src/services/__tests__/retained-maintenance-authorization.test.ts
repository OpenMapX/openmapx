import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { publicAdminJobPayload } from "../admin-job-failure";
import type { JobContext } from "../job-runner";

const effect = vi.hoisted(() =>
  vi.fn(async () => ({ deleted: [], retainedCount: 0, inventoryDigest: "a".repeat(64) })),
);
vi.mock("../admin-job-ops", () => ({ executeAdminJobOperation: effect }));
vi.mock("../administrative-configuration-writer", () => ({
  withAdministrativeConfigurationJob: (_ctx: unknown, run: () => unknown) => run(),
  withAdministrativeConfigurationWriter: (_ctx: unknown, run: () => unknown) => run(),
}));
const { handleBackupPruneJob } = await import("../admin-backup-maintenance");
const body = {
  confirmation: "PRUNE EXPIRED BACKUPS",
  proof: {
    inventoryDigest: "a".repeat(64),
    policyRevision: "b".repeat(64),
    previewedAt: "2026-10-01T04:00:00.000Z",
    expiresAt: "2026-10-01T04:05:00.000Z",
    authenticator: "c".repeat(64),
  },
};
beforeEach(() => {
  effect.mockClear();
});
function context(
  request: unknown = {
    actorId: "admin-a",
    key: "retained-maintenance-source-key-001",
    digest: "b".repeat(64),
  },
) {
  return {
    jobId: randomUUID(),
    jobType: "backup.prune",
    payload: { ...body, _maintenanceRequest: request },
    signal: new AbortController().signal,
  } as unknown as JobContext;
}
it("runs a queued maintenance request through its typed operation", async () => {
  await handleBackupPruneJob(context());
  expect(effect).toHaveBeenCalledTimes(1);
});
it.each([
  ["no request record", null],
  ["a malformed key", { actorId: "admin-a", key: "short", digest: "b".repeat(64) }],
  [
    "a malformed digest",
    { actorId: "admin-a", key: "retained-maintenance-source-key-001", digest: "x" },
  ],
])("refuses a job with %s before any operation", async (_name, request) => {
  await expect(handleBackupPruneJob(context(request))).rejects.toThrow();
  expect(effect).not.toHaveBeenCalled();
});
it("omits the maintenance request record from public Activity payloads", () => {
  expect(publicAdminJobPayload("backup.prune", context().payload)).toEqual(body);
});
