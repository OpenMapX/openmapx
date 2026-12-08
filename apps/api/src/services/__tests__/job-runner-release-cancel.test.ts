import { afterEach, beforeEach, expect, it, vi } from "vitest";

// UNIT boundary test: Drizzle-shaped persistence, the checkpoint writer and the
// operations agent's client are replaced. The job runner's observation of a
// cancelled job and the operations' cancellation reconciliation are the real modules.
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
  };
});
const agent = vi.hoisted(() => ({
  lookup: vi.fn(),
  cancel: vi.fn(),
  status: vi.fn(),
}));

vi.mock("../../db", () => ({ db: database }));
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

const { jobRunner } = await import("../job-runner");
const { AdminJobFailure } = await import("../admin-job-failure");
const { OpsClientError } = await import("@openmapx/core/ops");

const JOB_ID = "1d2b29cd-23de-4b19-8c32-86c196833b79";
const APPLY_ID = "job1_maintenanceapply0001";
const APPLY_KEY = "opk1_maintenanceapply0001";
const payload = {
  operation: "apply",
  workflow: "guarded-release",
  releaseId: "crash-release-n1",
  createBackup: false,
  expectedDigest: "e".repeat(64),
};
const terminal = {
  phase: "terminal",
  cursor: 0,
  events: 0,
  bytes: 0,
  truncated: false,
  terminal: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.statuses.length = 0;
  // The update was cancelled while the release helper replaced the services:
  // the running release was read synchronously, and the maintenance's apply
  // returned once the helper was launched.
  state.row = {
    id: JOB_ID,
    type: "system.update",
    status: "cancel_pending",
    error: null,
    payload,
    result: {},
    protocol: {
      execution: { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 1 },
      cancelRequestedAt: "2026-12-08T02:51:30.000Z",
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          opk1_releaseinspect00001: {
            kind: "release.inspect",
            operationKey: "opk1_releaseinspect00001",
            operation: { kind: "release.inspect" },
            ...terminal,
            result: { currentReleaseId: "crash-release-n" },
          },
          [APPLY_KEY]: {
            kind: "configurationMaintenance.apply",
            operationKey: APPLY_KEY,
            operationId: APPLY_ID,
            ...terminal,
            result: { outcome: "running" },
          },
        },
      },
    },
  };
  // The agent keeps no record of a synchronous read.
  agent.lookup.mockRejectedValue(new OpsClientError("not_found", 404));
  agent.status.mockResolvedValue({
    state: "succeeded",
    kind: "configurationMaintenance.apply",
    operationId: APPLY_ID,
    operationKey: APPLY_KEY,
    result: { outcome: "running" },
  });
});

afterEach(() => {
  jobRunner.stopPumping();
  (jobRunner as unknown as { pumpStopped: boolean }).pumpStopped = false;
});

it("resumes a cancelled release update once its operations ended and ends it with the helper's outcome", async () => {
  const handler = vi.fn(async () => {
    // The resumed handler reads the settled maintenance: the helper rolled back.
    throw new AdminJobFailure("The update was rolled back", {
      operation: "apply",
      outcome: "rolled_back",
    });
  });
  jobRunner.register("system.update", handler);
  const row = state.row;
  if (!row) throw Error("No job row");
  await (
    jobRunner as unknown as {
      executeJob(...args: unknown[]): Promise<void>;
    }
  ).executeJob(
    JOB_ID,
    "system.update",
    payload,
    row.result,
    row.protocol,
    new AbortController().signal,
    true,
  );
  expect(agent.lookup).not.toHaveBeenCalled();
  expect(handler).toHaveBeenCalledOnce();
  expect(state.statuses).toEqual(["running", "failed"]);
  expect(state.row).toMatchObject({ status: "failed", error: "The update was rolled back" });
});
