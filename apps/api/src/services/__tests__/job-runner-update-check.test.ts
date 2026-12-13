import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// UNIT boundary test: Drizzle-shaped persistence, the checkpoint writer, the
// release status and the operations agent's client are replaced. The job
// runner's admission and its restart observation are the real modules.
const state = vi.hoisted(() => ({
  row: undefined as
    | {
        id: string;
        type: string;
        status: string;
        error: string | null;
        payload: Record<string, unknown>;
        result: Record<string, unknown>;
        protocol: Record<string, unknown>;
      }
    | undefined,
  statuses: [] as string[],
  inserts: [] as unknown[],
}));
const database = vi.hoisted(() => {
  const returning = (value: Record<string, unknown>) => async () => {
    const row = state.row;
    if (!row) return [];
    if (typeof value.status === "string") {
      const active = row.status === "running" || row.status === "cancel_pending";
      if (!active) return [];
      row.status = value.status;
      if (value.error !== undefined) row.error = value.error as string | null;
      state.statuses.push(value.status);
    }
    return [{ ...row }];
  };
  return {
    insert: vi.fn(() => ({
      values: (values: unknown) => {
        state.inserts.push(values);
        return { returning: async () => [{ id: "a4f1c2d3-0000-4000-8000-000000000001" }] };
      },
    })),
    update: vi.fn(() => ({
      set: vi.fn((value: Record<string, unknown>) => ({
        where: vi.fn(() => ({
          returning: vi.fn(returning(value)),
          // biome-ignore lint/suspicious/noThenProperty: the Drizzle query builder is thenable.
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
        })),
      })),
    })),
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => (state.row ? [{ ...state.row }] : [])),
        })),
      })),
    })),
    transaction: vi.fn(async () => {
      throw new Error("no transaction expected");
    }),
  };
});
const agent = vi.hoisted(() => ({ lookup: vi.fn(), cancel: vi.fn(), status: vi.fn() }));
const readReleaseStatus = vi.hoisted(() => vi.fn());

vi.mock("../../db", () => ({ db: database }));
vi.mock("../release-status", () => ({ readReleaseStatus }));
vi.mock("../admin-job-checkpoint", () => ({
  checkpointOwnedAdminJob: vi.fn(
    async (_id: string, _execution: unknown, result: Record<string, unknown>, operations) => ({
      result,
      protocol: { ...state.row?.protocol, operations },
    }),
  ),
}));
vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient: () => agent,
}));

const { INTERRUPTED_BY_RESTART_ERROR, jobRunner } = await import("../job-runner");
const { OpsClientError } = await import("@openmapx/core/ops");

const JOB_ID = "1d2b29cd-23de-4b19-8c32-86c196833b79";
const terminal = {
  phase: "terminal",
  cursor: 0,
  events: 0,
  bytes: 0,
  truncated: false,
  terminal: true,
};
const releasePayload = {
  operation: "apply",
  workflow: "guarded-release",
  releaseId: "crash-release-n1",
  createBackup: false,
  expectedDigest: "e".repeat(64),
};
const refused = [
  releasePayload,
  { operation: "finish", updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" },
  { operation: "check", releaseId: "crash-release-n1" },
  {},
];

beforeEach(() => {
  vi.clearAllMocks();
  state.statuses.length = 0;
  state.inserts.length = 0;
  state.row = undefined;
  readReleaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
  agent.lookup.mockRejectedValue(new OpsClientError("not_found", 404));
  vi.spyOn(jobRunner as unknown as { schedulePump(): void }, "schedulePump").mockImplementation(
    () => {},
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  jobRunner.stopPumping();
  (jobRunner as unknown as { pumpStopped: boolean }).pumpStopped = false;
});

describe("admitting a system update", () => {
  it("queues an update check", async () => {
    await expect(jobRunner.enqueue("system.update", { operation: "check" }, "admin")).resolves.toBe(
      "a4f1c2d3-0000-4000-8000-000000000001",
    );
    expect(state.inserts).toEqual([
      expect.objectContaining({ type: "system.update", payload: { operation: "check" } }),
    ]);
  });

  it.each(refused)("refuses %j before asking the agent and writes nothing", async (payload) => {
    await expect(jobRunner.enqueue("system.update", payload, "admin")).rejects.toThrow(
      "Unsupported system update operation",
    );
    const transaction = { insert: database.insert };
    await expect(
      jobRunner.enqueue(
        "system.update",
        payload,
        "admin",
        transaction as unknown as Parameters<typeof jobRunner.enqueue>[3],
      ),
    ).rejects.toThrow("Unsupported system update operation");
    expect(readReleaseStatus).not.toHaveBeenCalled();
    expect(state.inserts).toEqual([]);
  });
});

describe("a system update interrupted by a restart", () => {
  it.each([
    ["a release update", releasePayload],
    ["an update check", { operation: "check" }],
  ])("ends %s as interrupted without running its handler", async (_name, payload) => {
    state.row = {
      id: JOB_ID,
      type: "system.update",
      status: "running",
      error: null,
      payload,
      result: {},
      protocol: {
        execution: { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 1 },
        operations: {
          version: 1,
          steps: {},
          eventTotal: 0,
          byteTotal: 0,
          truncated: false,
          operations: {
            opk1_releaseresolve00001: {
              kind: "release.resolve",
              operationKey: "opk1_releaseresolve00001",
              operation: { kind: "release.resolve" },
              ...terminal,
              result: { releaseId: "crash-release-n1" },
            },
            opk1_releaseinspect00001: {
              kind: "release.inspect",
              operationKey: "opk1_releaseinspect00001",
              operation: { kind: "release.inspect" },
              ...terminal,
              result: { currentReleaseId: "crash-release-n" },
            },
          },
        },
      },
    };
    const handler = vi.fn(async () => ({ phase: "complete" }));
    jobRunner.register("system.update", handler);
    const row = state.row;
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      JOB_ID,
      "system.update",
      payload,
      row.result,
      row.protocol,
      new AbortController().signal,
      true,
    );
    expect(handler).not.toHaveBeenCalled();
    expect(state.statuses).toEqual(["failed"]);
    expect(state.row).toMatchObject({ status: "failed", error: INTERRUPTED_BY_RESTART_ERROR });
  });
});
