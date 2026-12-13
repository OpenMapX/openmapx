import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminJobFailure } from "../admin-job-failure";

const store = vi.hoisted(() => ({
  inserts: [] as unknown[],
  transactions: 0,
  rows: [] as unknown[],
}));
const readReleaseStatus = vi.hoisted(() => vi.fn());
vi.mock("../release-status", () => ({ readReleaseStatus }));
vi.mock("../../db", () => {
  const insert = () => ({
    values: (values: unknown) => {
      store.inserts.push(values);
      return { returning: async () => [{ id: "1d2b29cd-23de-4b19-8c32-86c196833b79" }] };
    },
  });
  const select = () => ({
    from: () => ({ where: () => ({ limit: async () => store.rows }) }),
  });
  return {
    db: {
      insert,
      select,
      transaction: async () => {
        store.transactions += 1;
        throw new Error("no transaction expected");
      },
    },
  };
});

const { jobRunner } = await import("../job-runner");
const { UpdateOpenConflict, UpdateOpenUnknown } = await import("../open-update-guard");

const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const openUpdate = {
  update: { updateId, from: { releaseId: "1.0.0" }, to: { releaseId: "1.1.0" } },
  progress: null,
  open: true,
};

beforeEach(() => {
  store.inserts = [];
  store.transactions = 0;
  store.rows = [];
  vi.spyOn(jobRunner, "wake").mockImplementation(() => {});
  vi.spyOn(jobRunner as unknown as { schedulePump(): void }, "schedulePump").mockImplementation(
    () => {},
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  readReleaseStatus.mockReset();
});

describe.each(["update", "pull", "stage", "apply"])("a forged %s batch", (action) => {
  const payload = { action, serviceIds: ["data-manager"] };
  it("is refused before checking the host or recording a job", async () => {
    readReleaseStatus.mockResolvedValue({ open: false });
    await expect(jobRunner.enqueue("service.batch.run", payload, "admin")).rejects.toThrow(
      "Unsupported bulk service action",
    );
    expect(readReleaseStatus).not.toHaveBeenCalled();
    expect(store.inserts).toEqual([]);
  });

  it("is refused before taking a maintenance request lock", async () => {
    await expect(
      jobRunner.enqueueMaintenance("service.batch.run", payload, "admin", "invalid-batch-key-01"),
    ).rejects.toThrow("Unsupported bulk service action");
    expect(store.transactions).toBe(0);
    expect(store.inserts).toEqual([]);
  });
});

describe.each([
  ["open", () => readReleaseStatus.mockResolvedValue(openUpdate), UpdateOpenConflict],
  ["unknown", () => readReleaseStatus.mockResolvedValue({ unavailable: true }), UpdateOpenUnknown],
] as const)("while an update is %s", (_state, arrange, refusal) => {
  it("enqueue refuses a route's host change and writes nothing", async () => {
    arrange();
    await expect(jobRunner.enqueue("service.restart", {}, "admin")).rejects.toBeInstanceOf(refusal);
    expect(store.inserts).toEqual([]);
  });

  it("enqueue given a caller's transaction writes in it without asking the agent", async () => {
    arrange();
    const inserted: unknown[] = [];
    const transaction = {
      insert: () => ({
        values: (values: unknown) => {
          inserted.push(values);
          return { returning: async () => [{ id: "a4f1c2d3-0000-4000-8000-000000000001" }] };
        },
      }),
    };
    await expect(
      jobRunner.enqueue(
        "service.apply",
        {},
        "admin",
        transaction as unknown as Parameters<typeof jobRunner.enqueue>[3],
      ),
    ).resolves.toBe("a4f1c2d3-0000-4000-8000-000000000001");
    expect(readReleaseStatus).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(1);
  });

  it("an immediate host change is refused before its transaction opens", async () => {
    arrange();
    await expect(
      jobRunner.applyImmediateConfiguration({
        kind: "vault.apply",
        followUp: "service-apply",
        actorId: "admin",
        operationKey: "opk1_render",
      }),
    ).rejects.toBeInstanceOf(refusal);
    expect(store.transactions).toBe(0);
  });

  it("an immediate request already recorded is observed without asking the agent", async () => {
    arrange();
    store.rows = [{ id: "retained", type: "platform.apply", protocol: {} }];
    await expect(
      jobRunner.applyImmediateConfiguration({
        kind: "vault.apply",
        followUp: "service-apply",
        actorId: "admin",
        operationKey: "opk1_render",
      }),
    ).rejects.toBeInstanceOf(AdminJobFailure);
    expect(readReleaseStatus).not.toHaveBeenCalled();
    expect(store.transactions).toBe(0);
  });
});
