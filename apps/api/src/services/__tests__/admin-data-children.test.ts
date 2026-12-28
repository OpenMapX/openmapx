import { itemAt } from "@openmapx/core/item-at";
import { afterEach, expect, it, vi } from "vitest";
import { previewUpdatePlan } from "../admin-update-plan";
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
const missing = async () =>
  Response.json(
    { error: "Execution identity is unknown", code: "DATA_EXECUTION_NOT_FOUND" },
    { status: 404 },
  );
async function restartBeforePost() {
  const fixture = interruptedSubmission();
  const { ctx, send, resume } = fixture;
  const checkpoint = ctx.checkpoint;
  ctx.checkpoint = async (value) => {
    ctx.checkpointResult = structuredClone(value);
    throw Error("process stopped");
  };
  await expect(resume()).rejects.toThrow("process stopped");
  expect(send).not.toHaveBeenCalled();
  ctx.checkpoint = checkpoint;
  return fixture;
}
it("replays a checkpointed but unsent step under the original identity", async () => {
  const { send, resume, receipt } = await restartBeforePost();
  const { operationKey, deadlineAt } = receipt();
  send
    .mockImplementationOnce(missing)
    .mockImplementationOnce(async () => Response.json(receipt(), { status: 202 }))
    .mockImplementationOnce(async () =>
      Response.json({ ...receipt(), status: "succeeded", publication: "committed" }),
    );
  await resume();
  expect(send).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining("/executions"),
    expect.objectContaining({
      method: "POST",
      body: expect.stringContaining(String(operationKey)),
    }),
  );
  expect(receipt().deadlineAt).toBe(deadlineAt);
  expect(send).toHaveBeenNthCalledWith(
    3,
    expect.stringContaining(receipt().id),
    expect.objectContaining({ method: "GET" }),
  );
});
const expired = async () =>
  Response.json({ error: "Expired", code: "DATA_EXECUTION_EXPIRED" }, { status: 404 });
it("retains a missing attempt until Data Manager confirms expiry under its admission guard", async () => {
  const { ctx, send } = await restartBeforePost();
  send.mockImplementationOnce(missing).mockImplementationOnce(expired);
  const cancel = () =>
    cancelAdminDataChildren(ctx.checkpointResult, {
      jobId: ctx.jobId,
      onEvidence: async (patch) => {
        ctx.checkpointResult = { ...ctx.checkpointResult, ...patch };
      },
    });
  expect(await cancel()).toBe("pending");
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(true);
  expect(await cancel()).toBe("canceled");
  expect(send).toHaveBeenCalledTimes(2);
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
});
it("keeps a competing submission through a cancellation miss and cancels the original once visible", async () => {
  const { ctx, send, resume, receipt } = await restartBeforePost();
  const original = receipt();
  send
    .mockImplementationOnce(missing)
    .mockImplementationOnce(async () =>
      Response.json({ error: "Busy", code: "DATA_ADMISSION_IN_PROGRESS" }, { status: 409 }),
    )
    .mockImplementationOnce(missing)
    .mockImplementationOnce(async () => Response.json(original))
    .mockImplementationOnce(async () => Response.json({ ...original, status: "cancelled" }));
  await expect(resume()).rejects.toMatchObject({ reason: "transport" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(await cancelAdminDataChildren(ctx.checkpointResult, { jobId: ctx.jobId })).toBe("pending");
  expect(receipt()).toEqual(original);
  expect(await cancelAdminDataChildren(ctx.checkpointResult, { jobId: ctx.jobId })).toBe(
    "canceled",
  );
  expect(send).toHaveBeenLastCalledWith(
    expect.stringContaining(original.id),
    expect.objectContaining({ method: "POST" }),
  );
});
it("ends recovery without resubmitting an expired attempt", async () => {
  const { ctx, send, resume } = await restartBeforePost();
  send.mockImplementationOnce(expired);
  await expect(resume()).rejects.toThrow("expired before admission");
  expect(send).toHaveBeenCalledTimes(1);
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
});
it("does not interpret a generic 404 as permission to resubmit", async () => {
  const { ctx, send, resume } = await restartBeforePost();
  send.mockImplementationOnce(async () => Response.json({ error: "Not found" }, { status: 404 }));
  await expect(resume()).rejects.toMatchObject({ reason: "transport" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(true);
});
it("bounds observation without discarding a running identity", async () => {
  const { ctx, send, resume, receipt } = await restartBeforePost();
  const now = vi.spyOn(Date, "now").mockReturnValue(Number(receipt().deadlineAt) + 1000);
  try {
    send.mockImplementationOnce(async () => Response.json(receipt()));
    await expect(resume()).rejects.toMatchObject({ reason: "transport" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(true);
  } finally {
    now.mockRestore();
  }
});
it("keeps an ambiguous 503 fenced and observes its admitted execution", async () => {
  const { ctx, send, resume, receipt } = interruptedSubmission();
  send
    .mockImplementationOnce(async () =>
      Response.json({ error: "Execution ownership lost" }, { status: 503 }),
    )
    .mockImplementationOnce(async () =>
      Response.json({ ...receipt(), publication: "unknown", status: "interrupted" }),
    );
  await expect(resume()).rejects.toMatchObject({ reason: "transport" });
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(true);
  expect(send).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining(String(receipt().operationKey)),
    expect.objectContaining({ method: "GET" }),
  );
  send.mockImplementationOnce(async () =>
    Response.json({ ...receipt(), status: "succeeded", publication: "committed" }),
  );
  await resume();
  expect(send).toHaveBeenCalledTimes(4);
});
it("logs the execution and a sanitized failure reason", async () => {
  const { ctx, send, resume, receipt } = interruptedSubmission();
  ctx.log = vi.fn(async () => {});
  send.mockImplementationOnce(async () =>
    Response.json(
      {
        ...receipt(),
        status: "failed",
        diagnostics: {
          tail: [
            {
              stream: "stderr",
              message: "Cannot sync /Users/private/account password=private-secret",
            },
          ],
          truncated: false,
        },
      },
      { status: 202 },
    ),
  );
  await expect(resume()).rejects.toThrow("Data operation failed");
  expect(ctx.log).toHaveBeenCalledWith(
    expect.stringContaining(receipt().id),
    "stderr",
    expect.anything(),
  );
  expect(ctx.log).toHaveBeenCalledWith(
    expect.stringContaining("Cannot sync [host-path]"),
    "stderr",
    expect.anything(),
  );
  expect(ctx.log).not.toHaveBeenCalledWith(
    expect.stringContaining("private-secret"),
    "stderr",
    expect.anything(),
  );
});
it("reports an explicit pre-admission 503 without retaining the attempted child", async () => {
  const { ctx, send, resume } = interruptedSubmission();
  ctx.log = vi.fn(async () => {});
  send.mockImplementationOnce(async () =>
    Response.json(
      {
        error:
          "Durable data execution receiver is unavailable /Users/private/account password=private-secret",
        code: "DATA_RECEIVER_UNAVAILABLE",
      },
      { status: 503 },
    ),
  );
  await expect(resume()).rejects.toThrow("HTTP 503");
  expect(ctx.log).toHaveBeenCalledWith(
    expect.stringContaining("receiver is unavailable [host-path]"),
    "stderr",
  );
  expect(ctx.log).not.toHaveBeenCalledWith(expect.stringContaining("private-secret"), "stderr");
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
});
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
      jobId: ctx.jobId,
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
  send.mockImplementationOnce(async () =>
    Response.json(
      { error: "Conflict", message: "configuration_maintenance_busy" },
      { status: 409 },
    ),
  );
  await expect(resume()).rejects.toThrow(
    /HTTP 409\).*: another data job or a configuration change is in progress\. Try again/,
  );
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(false);
});
function updateFixture() {
  const { ctx, send, receipt } = interruptedSubmission();
  const evidence = {
    applied: {
      revisionId: `cfg1_${"a".repeat(43)}`,
      facts: {
        version: 1,
        enabled: ["regol-server", "geors"],
        region: "europe/germany",
        countries: [],
        basemap: "hosted",
        streetConsumer: true,
      },
    },
    allowedRegions: ["europe/germany"],
    allowedCountries: [],
    existingExtracts: [],
  };
  const operation = { kind: "update" } as const;
  const { update } = previewUpdatePlan(operation, evidence);
  ctx.payload = { version: 2, previewDigest: update.digest };
  const facts = async () => Response.json(evidence);
  const completed = (region = evidence.applied.facts.region) => ({
    ...receipt(),
    kind: "download-osm",
    status: "succeeded",
    publication: "committed",
    result: { kind: "download-osm", region, sizeBytes: 12 },
  });
  const execute = () => runAdminDataOperation(ctx, operation);
  return { ctx, send, receipt, evidence, facts, completed, execute };
}

it("will not link an update whose published region differs from the requested one", async () => {
  const { send, facts, completed, execute } = updateFixture();
  send
    .mockImplementationOnce(facts)
    .mockImplementationOnce(facts)
    .mockImplementationOnce(async () => Response.json(completed("europe/france"), { status: 202 }));
  await expect(execute()).rejects.toThrow("did not confirm");
  expect(send).toHaveBeenCalledTimes(3);
});
it("links just the selected street data without transit countries", async () => {
  const { ctx, send, evidence, facts, completed, execute } = updateFixture();
  send
    .mockImplementationOnce(facts)
    .mockImplementationOnce(facts)
    .mockImplementationOnce(async () => Response.json(completed(), { status: 202 }))
    .mockImplementationOnce(facts)
    .mockImplementationOnce(async () => {
      const saved = (ctx.checkpointResult?._dataExecutions as Record<string, unknown>[])[1];
      return Response.json(
        {
          ...completed(),
          operationKey: saved?.operationKey,
          fingerprint: saved?.fingerprint,
          deadlineAt: saved?.deadlineAt,
          id: child(2).id,
          kind: "link-current",
          result: {
            kind: "link-current",
            hardlinks: {
              applied: true,
              entries: 1,
              linked: 1,
              skipped: 0,
              pruned: 0,
              via: "data-manager",
            },
          },
        },
        { status: 202 },
      );
    });
  await expect(execute()).resolves.toMatchObject({ steps: ["osm"], builds: [], links: ["osm"] });
  expect(send).toHaveBeenLastCalledWith(
    expect.stringContaining("/executions"),
    expect.objectContaining({ body: expect.stringContaining('"sources":["osm"]') }),
  );
  expect(ctx.checkpointResult?._dataUpdate).toMatchObject({
    evidence: {
      applied: evidence.applied,
      policyFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  });
  expect(ctx.checkpointResult?._dataStepCount).toBe(2);
});
it("blocks a queued update whose policy changed, before creating children", async () => {
  const { ctx, send, evidence, facts, execute } = updateFixture();
  evidence.allowedRegions.push("europe/france");
  send.mockImplementationOnce(facts);
  await expect(execute()).rejects.toThrow("plan changed");
  expect(ctx.checkpointResult?._dataExecutions).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
});
it("names the setting that keeps a region or country out of a refresh", () => {
  const { evidence } = updateFixture();
  expect(() => previewUpdatePlan({ kind: "update", countries: ["FR"] }, evidence)).toThrow(
    "OPENMAPX_ALLOWED_COUNTRIES or the timetable selection (TRANSITOUS_COUNTRIES or MOTIS_FEED_ALLOW_LIST) does not allow FR",
  );
  evidence.allowedRegions.length = 0;
  expect(() => previewUpdatePlan({ kind: "update" }, evidence)).toThrow(
    "OPENMAPX_ALLOWED_REGIONS does not allow europe/germany",
  );
});
it("observes an earlier attempt with the original identity but blocks a subsequent stale link", async () => {
  const { ctx, send, evidence, facts, completed, execute } = updateFixture();
  send.mockImplementationOnce(facts).mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "transport" });
  evidence.applied.revisionId = `cfg1_${"b".repeat(43)}`;
  send
    .mockClear()
    .mockImplementationOnce(async () => Response.json(completed()))
    .mockImplementationOnce(facts);
  await expect(execute()).rejects.toThrow("plan changed");
  expect(send).toHaveBeenCalledTimes(2);
  expect(ctx.checkpointResult?._dataExecutions).toMatchObject([
    { state: "terminal", publication: "committed" },
  ]);
  expect(ctx.checkpointResult?._dataUpdate).toMatchObject({
    plan: { revisionId: `cfg1_${"a".repeat(43)}` },
  });
});
it("retains a missed attempt without replay when permissions changed", async () => {
  const { ctx, send, evidence, facts, execute } = updateFixture();
  send.mockImplementationOnce(facts).mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "transport" });
  evidence.allowedRegions.length = 0;
  send.mockClear().mockImplementationOnce(missing).mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "recovery_required" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)).toBe(true);
});
it("rejects a replaced checkpoint or surplus child without dispatch", async () => {
  const { ctx, send, facts, execute } = updateFixture();
  send.mockImplementationOnce(facts).mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "transport" });
  send.mockClear();
  const saved = ctx.checkpointResult;
  const children = saved?._dataExecutions as unknown[];
  ctx.checkpointResult = { ...saved, _dataExecutions: [...children, ...children, ...children] };
  await expect(execute()).rejects.toMatchObject({ reason: "invalid_identity" });
  ctx.checkpointResult = { ...saved, _dataUpdate: { version: 99 } };
  await expect(execute()).rejects.toMatchObject({ reason: "invalid_identity" });
  expect(send).not.toHaveBeenCalled();
});
it.each(["regol-server", "nominatim"])(
  "refuses ambiguous %s inputs and scopes links away from unfinished builds",
  (service) => {
    const { evidence } = updateFixture();
    evidence.applied.facts.enabled = [service];
    expect(() =>
      previewUpdatePlan({ kind: "update" }, { ...evidence, existingExtracts: ["wrong.osm.pbf"] }),
    ).toThrow(/matching street/);
    evidence.applied.facts.enabled.push("osrm");
    expect(previewUpdatePlan({ kind: "update" }, evidence).inputs).toEqual([
      { kind: "download-osm", region: "europe/germany" },
    ]);
  },
);
it("observes a version 1 checkpoint but never starts its next legacy step", async () => {
  const { ctx, send, facts, completed, execute } = updateFixture();
  send.mockImplementationOnce(facts).mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "transport" });
  ctx.payload = { version: 1 };
  ctx.checkpointResult = {
    _dataDefaults: {
      revisionId: `cfg1_${"a".repeat(43)}`,
      region: "europe/germany",
      countries: ["DE"],
    },
    _dataStepCount: 4,
    _dataExecutions: ctx.checkpointResult?._dataExecutions,
  };
  send.mockClear().mockImplementationOnce(async () => Response.json(completed()));
  await expect(execute()).rejects.toThrow(/plan changed/);
  expect(send).toHaveBeenCalledTimes(1);
  expect(ctx.checkpointResult?._dataExecutions).toMatchObject([{ state: "terminal" }]);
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

it("never relinks after failed source publication", async () => {
  const { send, facts, completed, execute } = updateFixture();
  send
    .mockImplementationOnce(facts)
    .mockImplementationOnce(facts)
    .mockImplementationOnce(async () =>
      Response.json(
        { ...completed(), status: "failed", publication: "not_started", result: undefined },
        { status: 202 },
      ),
    );
  await expect(execute()).rejects.toThrow("Data operation failed.");
  expect(send).toHaveBeenCalledTimes(3);
});

it("keeps the largest policy and inventory out of the private checkpoint", () => {
  const { evidence } = updateFixture();
  const enabled = Array.from(
    { length: 256 },
    (_, index) => "a".repeat(61) + String(index).padStart(3, "0"),
  );
  enabled[0] = "motis";
  const allowedRegions = Array.from(
    { length: 255 },
    (_, index) => "a".repeat(125) + String(index).padStart(3, "0"),
  );
  const allowedCountries = Array.from({ length: 256 }, (_, index) =>
    String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26)),
  );
  const existingExtracts = Array.from(
    { length: 256 },
    (_, index) => `${"a".repeat(245)}${index}.pbf`,
  );
  const plan = previewUpdatePlan(
    { kind: "update" },
    {
      applied: {
        ...evidence.applied,
        facts: {
          ...evidence.applied.facts,
          enabled,
          countries: allowedCountries,
          glyphConsumer: true,
        },
      },
      allowedRegions: [...allowedRegions, "europe/germany"],
      allowedCountries,
      existingExtracts,
    },
  );
  expect(plan.update.steps).toEqual(["osm", "transit", "fonts"]);
  expect(Buffer.byteLength(JSON.stringify(plan.checkpoint))).toBeLessThan(48 * 1024);
});

it("never looks up or cancels another job's saved execution", async () => {
  const { ctx, send } = await restartBeforePost();
  expect(await cancelAdminDataChildren(ctx.checkpointResult, { jobId: "different-job" })).toBe(
    "pending",
  );
  expect(send).not.toHaveBeenCalled();
});

it("refuses a replaced street input before admitting dependent transit work", async () => {
  const { ctx, send, completed, execute, evidence } = updateFixture();
  const response = {
    ...evidence,
    allowedCountries: ["DE"],
    applied: {
      ...evidence.applied,
      facts: { ...evidence.applied.facts, enabled: ["motis"], countries: ["DE"] },
    },
    osmIdentity: "b".repeat(64),
  };
  ctx.payload.previewDigest = previewUpdatePlan({ kind: "update" }, response).update.digest;
  const facts = async () => Response.json(response);

  send
    .mockImplementationOnce(facts)
    .mockImplementationOnce(facts)
    .mockImplementationOnce(async () => {
      const result = completed();
      return Response.json(
        { ...result, result: { ...result.result, sourceIdentity: "a".repeat(64) } },
        { status: 202 },
      );
    })
    .mockImplementationOnce(facts);
  await expect(execute()).rejects.toThrow("Street input changed");
  expect(send).toHaveBeenCalledTimes(4);
});

it("binds a recovered street acquisition to the transit request and retries its original identity", async () => {
  const { ctx, send, completed, execute, evidence } = updateFixture();
  const response = {
    ...evidence,
    allowedCountries: ["DE"],
    applied: {
      ...evidence.applied,
      facts: { ...evidence.applied.facts, enabled: ["motis"], countries: ["DE"] },
    },
    osmIdentity: "c".repeat(64),
  };
  ctx.payload.previewDigest = previewUpdatePlan({ kind: "update" }, response).update.digest;
  const facts = async () => Response.json(response);
  const downloaded = () => {
    const result = completed();
    return { ...result, result: { ...result.result, sourceIdentity: response.osmIdentity } };
  };
  send
    .mockImplementationOnce(facts)
    .mockImplementationOnce(facts)
    .mockImplementationOnce(async () => Response.json(downloaded(), { status: 202 }))
    .mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "transport" });
  const [osm, transit] = ctx.checkpointResult?._dataExecutions as ReturnType<typeof child>[];
  const post = expect.objectContaining({
    method: "POST",
    body: expect.stringContaining(
      JSON.stringify({
        revisionId: response.applied.revisionId,
        osmOperationKey: osm?.operationKey,
      }),
    ),
  });
  expect(send).toHaveBeenNthCalledWith(5, expect.stringContaining("/executions"), post);
  send
    .mockClear()
    .mockImplementationOnce(async () => Response.json(downloaded()))
    .mockImplementationOnce(missing)
    .mockImplementationOnce(facts);
  await expect(execute()).rejects.toMatchObject({ reason: "transport" });
  expect(send).toHaveBeenNthCalledWith(4, expect.stringContaining("/executions"), post);
  expect(send).toHaveBeenNthCalledWith(
    4,
    expect.stringContaining("/executions"),
    expect.objectContaining({ body: expect.stringContaining(String(transit?.operationKey)) }),
  );
});
