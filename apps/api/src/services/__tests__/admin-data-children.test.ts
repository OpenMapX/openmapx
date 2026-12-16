import { itemAt } from "@openmapx/core/item-at";
import { afterEach, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const fixture = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  batches: [] as Record<string, unknown>[][],
}));
vi.mock("../../db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => fixture.batches.shift() ?? fixture.rows,
        }),
      }),
    }),
  },
}));

import { cancelDataManagerActivityJob } from "../activity-jobs";
import { cancelAdminDataChildren, runAdminDataOperation } from "../admin-data-children";
import { type AdminJobProtocol, hasUnsettledManagedOperation } from "../admin-job-state";

const key = "opk1_abcdefghijklmnop",
  at = Date.now(),
  deadline = at + 60000;
function child(index: number) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    operationKey: `opk1_abcdefghijklmnop${index}`,
    fingerprint: String(index).repeat(64),
    parentAgentOperationKey: key,
    kind: "download-fonts" as const,
    admittedAt: at,
    deadlineAt: deadline,
    cancellationRequestedAt: null,
    state: "observing" as const,
    status: "running" as const,
    publication: "not_started" as const,
  };
}
function context(result: Record<string, unknown>, protocol: AdminJobProtocol = {}): JobContext {
  return {
    jobId: "fixture-job",
    payload: {},
    signal: new AbortController().signal,
    checkpointResult: result,
    protocol,
    log: async () => {},
    setProgress: async () => {},
    checkpoint: async function (value) {
      this.checkpointResult = value;
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fixture.rows = [];
  fixture.batches = [];
});
it("keeps an interrupted unknown durable Activity execution explicitly cancelable", async () => {
  vi.stubEnv("DATA_MANAGER_URL", "https://synthetic-dm.test");
  const owned = child(1);
  fixture.rows = [
    {
      id: owned.id,
      kind: owned.kind,
      status: "interrupted",
      finishedAt: null,
      executionState: { publication: "unknown" },
      executionInput: { kind: "download-fonts" },
      operationKey: owned.operationKey,
      executionFingerprint: owned.fingerprint,
    },
  ];
  const sent = vi.fn(async () =>
    Response.json({
      id: owned.id,
      operationKey: owned.operationKey,
      fingerprint: owned.fingerprint,
      kind: owned.kind,
      status: "cancel_pending",
      admittedAt: at,
      deadlineAt: deadline,
      cancellationRequestedAt: new Date().toISOString(),
      progress: null,
      diagnostics: { tail: [], truncated: false },
      publication: "unknown",
    }),
  );
  vi.stubGlobal("fetch", sent);
  expect(await cancelDataManagerActivityJob(owned.id)).toBe(true);
  expect(sent).toHaveBeenCalledTimes(1);
  // Once it settled, it is no longer cancelable.
  Object.assign(itemAt(fixture.rows, 0), { status: "error", finishedAt: new Date() });
  expect(await cancelDataManagerActivityJob(owned.id)).toBe(false);
  expect(sent).toHaveBeenCalledTimes(1);
});
function interruptedSubmission() {
  vi.stubEnv("DATA_MANAGER_URL", "https://synthetic-dm.test");
  const ctx = context({});
  const send = vi.fn(async (): Promise<Response> => {
    throw Error("Lost response");
  });
  vi.stubGlobal("fetch", send);
  const resume = () => runAdminDataOperation(ctx, { kind: "download-fonts" });
  const receipt = () => {
    const [saved] = ctx.checkpointResult?._dataExecutions as Record<string, unknown>[];
    return {
      id: child(1).id,
      operationKey: saved?.operationKey,
      fingerprint: saved?.fingerprint,
      kind: "download-fonts",
      admittedAt: at,
      deadlineAt: saved?.deadlineAt,
      cancellationRequestedAt: null,
      progress: null,
      diagnostics: { tail: [], truncated: false },
      status: "running",
      publication: "not_started",
    };
  };
  return { ctx, send, resume, receipt };
}
it("observes a lost admission by key on recovery and never posts the same step again", async () => {
  const { ctx, send, resume, receipt } = interruptedSubmission();
  await expect(resume()).rejects.toMatchObject({ reason: "transport" });
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(true);
  send
    .mockClear()
    .mockImplementationOnce(async () =>
      Response.json({ ...receipt(), status: "succeeded", publication: "committed" }),
    );
  await resume();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(
    expect.stringContaining(String(receipt().operationKey)),
    expect.objectContaining({ method: "GET" }),
  );
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
});
it("requires a matching receipt and settled publication before releasing cancellation", async () => {
  const { ctx, send, resume, receipt } = interruptedSubmission();
  await expect(resume()).rejects.toMatchObject({ reason: "transport" });
  const cancel = () =>
    cancelAdminDataChildren(ctx.checkpointResult, {
      onEvidence: async (value) => {
        ctx.checkpointResult = { ...ctx.checkpointResult, ...value };
      },
    });
  send
    .mockClear()
    .mockImplementationOnce(async () =>
      Response.json({ ...receipt(), fingerprint: "a".repeat(64) }),
    );
  await expect(cancel()).rejects.toMatchObject({ reason: "invalid_identity" });
  expect(send).toHaveBeenCalledTimes(1);
  send.mockImplementationOnce(async () => Response.json(receipt()));
  expect(await cancel()).toBe("pending");
  send
    .mockImplementationOnce(async () => Response.json(receipt()))
    .mockImplementationOnce(async () => Response.json({ ...receipt(), status: "cancelled" }));
  expect(await cancel()).toBe("canceled");
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
});
it("does not reserve a job for a refused request", async () => {
  const { ctx, send, resume } = interruptedSubmission();
  send.mockImplementationOnce(async () => Response.json({ error: "busy" }, { status: 409 }));
  await expect(resume()).rejects.toThrow("HTTP 409");
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
});
it("will not link an update whose published region differs from the requested one", async () => {
  const { ctx, send, receipt } = interruptedSubmission();
  send
    .mockImplementationOnce(async () =>
      Response.json({
        revisionId: "cfg1_" + "a".repeat(43),
        region: "europe/germany",
        countries: ["DE"],
        allowedCountries: ["DE"],
      }),
    )
    .mockImplementationOnce(async () =>
      Response.json(
        {
          ...receipt(),
          kind: "download-osm",
          status: "succeeded",
          publication: "committed",
          result: { kind: "download-osm", region: "europe/france", sizeBytes: 12 },
        },
        { status: 202 },
      ),
    );
  await expect(runAdminDataOperation(ctx, { kind: "update" })).rejects.toThrow("did not confirm");
  expect(send).toHaveBeenCalledTimes(2);
});
it("keeps malformed or unknown backend terminal metadata behind the finalization fence", () => {
  expect(
    hasUnsettledManagedOperation(
      {
        _dataExecutions: [{ ...child(1), state: "terminal", publication: undefined }],
      },
      {},
    ),
  ).toBe(true);
  expect(
    hasUnsettledManagedOperation(
      {
        _dataExecutions: [
          { ...child(1), state: "terminal", publication: "committed", status: "running" },
        ],
      },
      {},
    ),
  ).toBe(true);
});
