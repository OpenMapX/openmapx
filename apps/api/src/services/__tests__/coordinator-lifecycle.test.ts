import type { PreparedConfigurationRecord } from "@openmapx/core/ops";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { adminJob } from "../../db/schema";
import type { AdministrativeConfigurationWriter } from "../administrative-configuration-writer-owner";
import type { JobContext } from "../job-runner";

type Row = typeof adminJob.$inferSelect;
const fixture = vi.hoisted(() => ({
  rows: [] as unknown[],
  owner: undefined as unknown,
}));
// Only the database rows and the writer's job binding are substituted; the
// lifecycle checks run unchanged against them.
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => fixture.rows }) }) },
}));
vi.mock("../administrative-configuration-writer-owner", () => ({
  administrativeConfigurationState: () => fixture.owner,
}));

const {
  assertCoordinatorLifecycleIntent,
  assertRetainedCoordinatorLifecycleProvenance,
  coordinatorLifecycleOperationKey,
  prepareCoordinatorLifecycleIntent,
} = await import("../coordinator-lifecycle");
const { createDurableOpsKey } = await import("../ops-client");

const jobId = "11111111-1111-4111-8111-111111111111";
const execution = { owner: "22222222-2222-4222-8222-222222222222", version: 1 };
const apply = { service: "data-manager" };
const update = { action: "update", serviceIds: ["data-manager"] };

function row(type: string, payload: Record<string, unknown>): Row {
  return { id: jobId, type, payload, createdByUserId: "admin-a" } as unknown as Row;
}
function bind(type: string, payload: Record<string, unknown>, operationKey: string) {
  const job = { jobId, jobType: type, payload, execution } as unknown as JobContext;
  const writer = {
    actorId: jobId,
    operationKey,
    integrationIds: [],
  } as unknown as AdministrativeConfigurationWriter;
  fixture.owner = { job, participant: undefined, transactionActive: false };
  fixture.rows = [row(type, payload)];
  return writer;
}
function record(
  lifecycle: Record<string, unknown>,
  apiFollowUp: string,
): PreparedConfigurationRecord {
  return {
    apiJobId: jobId,
    actorId: jobId,
    apiFollowUp,
    maintenanceId: "33333333-3333-4333-8333-333333333333",
    prepareOperationKey: "opk1_prepare-operation-key",
    affectedServiceIds: ["data-manager"],
    privateOverlay: { purpose: "render", coordinatorMode: "ensure-running", changes: [] },
    privateCoordinatorLifecycle: lifecycle,
  } as unknown as PreparedConfigurationRecord;
}
const applyLifecycle = {
  version: 1,
  serviceId: "data-manager",
  action: "apply",
  originalOrdinal: null,
  noDeps: false,
};

beforeEach(() => {
  fixture.rows = [];
  fixture.owner = undefined;
});

describe("coordinator lifecycle provenance", () => {
  it("keeps the original Apply step address, so a retained Apply job resumes its own step", () => {
    expect(coordinatorLifecycleOperationKey(jobId)).toBe(
      createDurableOpsKey("configuration.coordinator-lifecycle", `${jobId}:apply`),
    );
  });

  it("issues an intent only for the original queued data-manager Apply", async () => {
    const writer = bind("service.apply", apply, coordinatorLifecycleOperationKey(jobId));
    const intent = await prepareCoordinatorLifecycleIntent(writer);
    await expect(assertCoordinatorLifecycleIntent(intent, writer)).resolves.toMatchObject({
      writer,
      candidateId: expect.any(String),
    });
  });

  it.each([
    ["a bulk Update of data-manager", "service.batch.run", update],
    ["an Apply of another service", "service.apply", { service: "motis" }],
    ["an Apply with extra fields", "service.apply", { ...apply, noDeps: true }],
  ])("refuses %s before minting a candidate", async (_name, type, payload) => {
    const writer = bind(type, payload, coordinatorLifecycleOperationKey(jobId));
    await expect(prepareCoordinatorLifecycleIntent(writer)).rejects.toThrow(
      "Original coordinator lifecycle job required",
    );
  });

  it("refuses the step address a bulk Update used", async () => {
    const writer = bind(
      "service.apply",
      apply,
      createDurableOpsKey("configuration.coordinator-lifecycle", `${jobId}:0`),
    );
    await expect(prepareCoordinatorLifecycleIntent(writer)).rejects.toThrow(
      "Original coordinator lifecycle job required",
    );
  });

  it("accepts a retained Apply candidate from its own Apply job", () => {
    expect(
      assertRetainedCoordinatorLifecycleProvenance(
        row("service.apply", apply),
        record(applyLifecycle, "coordinator-apply"),
      ),
    ).toEqual(applyLifecycle);
  });

  it("refuses a retained coordinator Update candidate, even from its own Update job", () => {
    // The record schema or the provenance check refuses it, whichever reads it first.
    expect(() =>
      assertRetainedCoordinatorLifecycleProvenance(
        row("service.batch.run", update),
        record(
          {
            version: 1,
            serviceId: "data-manager",
            action: "update",
            originalOrdinal: 0,
            noDeps: false,
          },
          "coordinator-update",
        ),
      ),
    ).toThrow();
  });

  it("refuses a retained Apply candidate whose job is a bulk Update", () => {
    expect(() =>
      assertRetainedCoordinatorLifecycleProvenance(
        row("service.batch.run", update),
        record(applyLifecycle, "coordinator-apply"),
      ),
    ).toThrow("Original coordinator lifecycle job required");
  });
});
