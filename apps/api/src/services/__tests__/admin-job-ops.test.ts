import {
  createControlRootOperationKey,
  OpsClientError,
  type OpsOperation,
  parseControlRootOperationKey,
} from "@openmapx/core/ops";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cancelAdminJobOperations,
  executeAdminJobOperation,
  NEVER_ADMITTED_GRACE_MS,
  readProjection,
  resumeAdminJobObservation,
  settleRemainingAdminJobOperations,
} from "../admin-job-ops";
import type { AdminJobProtocol } from "../admin-job-state";
import type { JobContext } from "../job-runner";

vi.mock("../extension-state", async (original) => ({
  ...(await original<typeof import("../extension-state")>()),
  withExtensionAdmission: (owners: string[], admit: (allowed: boolean) => Promise<unknown>) =>
    admit(!owners.includes("maps")),
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => [
      { manifest: { id: "photon", container: {} } },
      { manifest: { id: "valhalla", container: {} } },
      {
        manifest: { id: "reader", container: { dependsOn: [{ service: "map-cache" }] } },
        extension: { id: "reader-pack" },
      },
      { manifest: { id: "map-cache", container: {} }, extension: { id: "maps" } },
    ],
  }),
}));

const previousAuthSecret = vi.hoisted(() => {
  const previous = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET ??= "task012-unit-only-synthetic-auth-secret";
  return { previous };
});
afterAll(() => {
  if (previousAuthSecret.previous === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = previousAuthSecret.previous;
});

let fixtureRoot: string, previousToken: string | undefined;
beforeAll(async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises"),
    { join } = await import("node:path"),
    { tmpdir } = await import("node:os");
  fixtureRoot = await mkdtemp(join(tmpdir(), "omx-api-broker-"));
  const file = join(fixtureRoot, "api-token");
  await writeFile(file, Buffer.alloc(32, 7).toString("base64url"), { mode: 0o600 });
  previousToken = process.env.OPS_AGENT_TOKEN_FILE;
  process.env.OPS_AGENT_TOKEN_FILE = file;
});
afterAll(async () => {
  if (previousToken === undefined) delete process.env.OPS_AGENT_TOKEN_FILE;
  else process.env.OPS_AGENT_TOKEN_FILE = previousToken;
  await (await import("node:fs/promises")).rm(fixtureRoot, { recursive: true, force: true });
});
function context(): JobContext {
  const ctx: JobContext = {
    jobId: "1d2b29cd-23de-4b19-8c32-86c196833b79",
    execution: { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 1 },
    payload: {},
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn(async (value, _progress, _key, _address, operations) => {
      ctx.checkpointResult = structuredClone(value);
      if (operations) ctx.protocol = { ...ctx.protocol, operations: structuredClone(operations) };
    }),
  };
  return ctx;
}
// The execution identity every admission and status carries.
const identity = {
  version: 1 as const,
  admittedAt: 0,
  deadlineAt: 3_600_000,
  fingerprint: "a".repeat(64),
};
function seedProjection(ctx: JobContext, key: string, kind: OpsOperation["kind"], id?: string) {
  ctx.protocol = {
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [key]: {
          kind,
          operationKey: key,
          ...(id ? { operationId: id } : {}),
          phase: id ? "observing" : "admitting",
          operation: kind === "backup.delete" ? { kind, backupId: "nightly" } : undefined,
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: false,
        },
      },
    },
  };
}

describe("administrative job operations broker", () => {
  it.each([
    ["service.start", "service.start", "map-cache"],
    ["service.apply", "service.recreate", "map-cache"],
    ["service.batch.run", "service.start", "reader"],
    ["service.restart", "service.restart", "map-cache"],
  ] as const)(
    "rechecks the extension before a queued %s can dispatch",
    async (type, kind, serviceId) => {
      const ctx = context();
      ctx.jobType = type;
      const client = { execute: vi.fn().mockRejectedValue(new OpsClientError("validation", 400)) };
      const operation =
        kind === "service.restart"
          ? { kind, serviceId }
          : { kind, serviceId, expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}` };
      await expect(
        executeAdminJobOperation(ctx, operation, "admin-job.service.test", {
          client: client as never,
        }),
      ).rejects.toMatchObject({ errorClass: "authorization" });
      expect(client.execute).not.toHaveBeenCalled();
      expect(Object.values(readProjection(ctx.protocol).operations)).toEqual([
        expect.objectContaining({ phase: "refused", terminal: true, errorClass: "authorization" }),
      ]);
    },
  );

  it.each([
    ["extension.install", "map-cache", "maps", true],
    ["extension.install", "map-cache", undefined, false],
    ["extension.install", "map-cache", "different", false],
    ["extension.install", "reader", "reader-pack", false],
    ["extension.enable", "map-cache", undefined, false],
    ["extension.enable", "reader", undefined, false],
    ["extension.enable", "photon", undefined, true],
    ["service.start", "map-cache", "maps", false],
  ] as const)(
    "limits the forward install exception for %s of %s to its own owner %s (allowed=%s)",
    async (jobType, serviceId, installingExtensionId, allowed) => {
      const ctx = context();
      ctx.jobType = jobType;
      const client = { execute: vi.fn().mockRejectedValue(new OpsClientError("validation", 400)) };
      await expect(
        executeAdminJobOperation(
          ctx,
          {
            kind: "service.start",
            serviceId,
            expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          },
          "admin-job.service.start",
          { client: client as never, installingExtensionId },
        ),
      ).rejects.toMatchObject({ errorClass: allowed ? "validation" : "authorization" });
      expect(client.execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );

  it("checks the candidate's targets before allowing a configuration maintenance to apply", async () => {
    const ctx = context();
    ctx.jobType = "platform.apply";
    const client = { execute: vi.fn().mockRejectedValue(new OpsClientError("validation", 400)) };
    await expect(
      executeAdminJobOperation(
        ctx,
        {
          kind: "configurationMaintenance.apply",
          maintenanceId: ctx.jobId,
        },
        "configuration-maintenance.apply",
        {
          client: client as never,
          maintenanceServiceIds: ["reader"],
        },
      ),
    ).rejects.toMatchObject({ errorClass: "authorization" });
    expect(client.execute).not.toHaveBeenCalled();
  });

  it.each(["found", "missing"])(
    "looks up an interrupted restart after disable without reissuing it (%s)",
    async (state) => {
      const ctx = context();
      ctx.jobType = "service.restart";
      const operationKey = createControlRootOperationKey({
        nonce: Buffer.alloc(16, 5),
        notAfter: Date.now() + 60_000,
      });
      const operation = { kind: "service.restart", serviceId: "map-cache" } as const;
      seedProjection(ctx, operationKey, operation.kind);
      const projection = readProjection(ctx.protocol);
      const entry = projection.operations[operationKey];
      assert(entry);
      entry.operation = operation;
      ctx.protocol = { operations: projection };
      const receipt = {
        ...identity,
        kind: operation.kind,
        operationKey,
        operationId: "job1_abcdefghijklmnop",
        state: "succeeded",
        result: { changed: true },
      };
      const client = {
        execute: vi.fn().mockRejectedValue(new OpsClientError("validation", 400)),
        lookup:
          state === "found"
            ? vi.fn().mockResolvedValue(receipt)
            : vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
        status: vi.fn().mockResolvedValue(receipt),
        events: vi.fn().mockResolvedValue({ events: [], nextCursor: 0, terminal: true }),
      };
      const result = executeAdminJobOperation(ctx, operation, "admin-job.service.restart", {
        operationKey,
        client: client as never,
      });
      if (state === "found") await expect(result).resolves.toEqual(receipt.result);
      else await expect(result).rejects.toMatchObject({ reason: "transport" });
      expect(client.lookup).toHaveBeenCalled();
      expect(client.execute).not.toHaveBeenCalled();
    },
  );

  it("submits an exact typed operation under a deterministic durable key", async () => {
    const ctx = context();
    const operation = { kind: "backup.list" } as const;
    const execute = vi.fn().mockResolvedValue({
      execution: "sync",
      kind: operation.kind,
      value: { backups: [], warningCount: 0 },
    });

    await expect(
      executeAdminJobOperation(ctx, operation, "admin-job.backup.create", {
        client: { execute } as never,
      }),
    ).resolves.toEqual({ backups: [], warningCount: 0 });

    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[0]).toEqual(operation);
    expect(execute.mock.calls[0]?.[1]).toMatchObject({
      operationKey: expect.stringMatching(/^opk1_t1_/),
      signal: expect.any(AbortSignal),
      execution: { requestedDeadlineAt: expect.any(Number) },
      parentAssertion: expect.any(String),
    });
  });

  it("retains the original attempted body before a lost admission and restart", async () => {
    const operation = { kind: "backup.delete", backupId: "original" } as const;
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    const ctx = context();
    let durable: Record<string, unknown> | undefined;
    let durableProtocol: AdminJobProtocol | undefined;
    ctx.checkpoint = vi.fn(async (value, _progress, _key, _address, operations) => {
      durable = structuredClone(value);
      if (operations) durableProtocol = { operations: structuredClone(operations) };
      ctx.checkpointResult = structuredClone(value);
      if (operations) ctx.protocol = { ...ctx.protocol, operations: structuredClone(operations) };
    });
    const client = {
      execute: vi.fn(async (_operation: OpsOperation) => {
        throw new OpsClientError("timeout");
      }),
      lookup: vi.fn(async (..._args: unknown[]) => {
        throw new OpsClientError("authorization");
      }),
      status: vi.fn(),
      events: vi.fn(),
      cancel: vi.fn(),
    };
    await executeAdminJobOperation(ctx, operation, "admin-job.backup.delete", {
      client: client as never,
      operationKey,
      pollIntervalMs: 1,
    }).catch(() => undefined);
    const saved = (await import("../admin-job-ops")).readProjection(durableProtocol),
      mapping = saved.steps[operationKey];
    if (!mapping) throw Error("Missing stable fixture mapping");
    const finalKey = mapping.operationKey;
    expect(saved).toMatchObject({
      version: 1,
      operations: { [finalKey]: { operation, phase: "admitting", operationKey: finalKey } },
    });
    const restarted = context();
    restarted.checkpointResult = durable;
    restarted.protocol = durableProtocol;
    const status = {
      version: 1,
      admittedAt: mapping.requestedDeadlineAt - 300000,
      deadlineAt: mapping.requestedDeadlineAt,
      fingerprint: "a".repeat(64),
      operationId,
      operationKey: finalKey,
      kind: operation.kind,
      resourceId: "original",
      state: "succeeded",
      result: { backupId: "original" },
      submittedAt: "2026-10-23T00:00:00.000Z",
      updatedAt: "2026-10-23T00:00:01.000Z",
    };
    client.lookup.mockResolvedValue(status as never);
    client.status.mockResolvedValue(status);
    client.events.mockResolvedValue({
      version: 1,
      operationId,
      terminal: true,
      events: [],
      nextCursor: 0,
      truncated: false,
    });
    await expect(
      executeAdminJobOperation(
        restarted,
        { ...operation, backupId: "newer-desired-state" },
        "admin-job.backup.delete",
        {
          client: client as never,
          operationKey,
          pollIntervalMs: 1,
        },
      ),
    ).resolves.toEqual({ backupId: "original" });
    expect(
      client.execute.mock.calls.filter(([operation]) => operation.kind === "backup.delete"),
    ).toHaveLength(1);
    expect(client.lookup.mock.calls.at(-1)?.[0]).toEqual(operation);
    expect(restarted.protocol).toMatchObject({
      operations: {
        operations: {
          [finalKey]: { operation, operationId, phase: "terminal" },
        },
      },
    });
  });

  it("retains the host-update failure code in the durable admin job", async () => {
    const ctx = context();
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    seedProjection(ctx, operationKey, "release.resolve", operationId);
    const client = {
      execute: vi.fn().mockResolvedValue({
        execution: "async",
        ...identity,
        kind: "release.resolve",
        operationId,
        operationKey,
        state: "queued",
      }),
      status: vi.fn().mockResolvedValue({
        ...identity,
        operationId,
        operationKey,
        kind: "release.resolve",
        resourceId: "release-123",
        state: "failed",
        errorClass: "host_update_required",
        submittedAt: "2026-10-19T00:00:00.000Z",
        updatedAt: "2026-10-19T00:00:01.000Z",
      }),
      events: vi.fn().mockResolvedValue({
        version: 1,
        operationId,
        nextCursor: 0,
        terminal: true,
        truncated: false,
        events: [],
      }),
      lookup: vi.fn(),
      cancel: vi.fn(),
    };
    await expect(
      executeAdminJobOperation(ctx, { kind: "release.resolve" }, "admin-job.release.resolve", {
        client: client as never,
        operationKey,
        pollIntervalMs: 1,
      }),
    ).rejects.toMatchObject({
      errorClass: "host_update_required",
      message: expect.stringContaining("host"),
    });
    expect(ctx.checkpointResult).toMatchObject({ errorCode: "HOST_UPDATE_REQUIRED" });
    expect(vi.mocked(ctx.checkpoint).mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ errorCode: "HOST_UPDATE_REQUIRED" }),
    );
  });

  it.each([
    ["ends its job with that error code", undefined],
    ["ends its job after the job's configuration candidate applied", "generation_applied"],
    ["stays with an open configuration candidate's own recovery", "rows_saved"],
  ])("an agent operation that ended recovery_required %s", async (_name, phase) => {
    const ctx = context();
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    seedProjection(ctx, operationKey, "backup.delete", operationId);
    if (phase)
      ctx.protocol = {
        ...ctx.protocol,
        candidate: { phase } as NonNullable<NonNullable<JobContext["protocol"]>["candidate"]>,
      };
    const candidate = phase === "rows_saved";
    const terminal = {
      ...identity,
      operationId,
      operationKey,
      kind: "backup.delete",
      resourceId: "nightly",
      state: "failed",
      errorClass: "recovery_required",
      submittedAt: "2026-10-19T00:00:00.000Z",
      updatedAt: "2026-10-19T00:00:01.000Z",
    };
    const client = {
      execute: vi.fn(),
      status: vi.fn().mockResolvedValue(terminal),
      events: vi.fn().mockResolvedValue({
        version: 1,
        operationId,
        nextCursor: 0,
        terminal: true,
        truncated: false,
        events: [],
      }),
      lookup: vi.fn(),
      cancel: vi.fn(),
    };
    const observed = executeAdminJobOperation(
      ctx,
      { kind: "backup.delete", backupId: "nightly" },
      "admin-job.backup.delete",
      { client: client as never, operationKey, pollIntervalMs: 1 },
    );
    if (candidate) {
      await expect(observed).rejects.toMatchObject({ reason: "recovery_required" });
      expect(ctx.checkpointResult).not.toHaveProperty("errorCode");
      return;
    }
    await expect(observed).rejects.toMatchObject({
      name: "ApiOpsError",
      errorClass: "recovery_required",
    });
    expect(ctx.checkpointResult).toMatchObject({ errorCode: "RECOVERY_REQUIRED" });
    expect(readProjection(ctx.protocol).operations[operationKey]).toMatchObject({
      terminal: true,
      phase: "terminal",
      errorClass: "recovery_required",
    });
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
  });

  it("settles a finished configuration apply that another release's agent recorded", async () => {
    const ctx = context();
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    seedProjection(ctx, operationKey, "configurationMaintenance.apply", operationId);
    const otherRelease = () =>
      Object.assign(new OpsClientError("other_release", 409), {
        settlement: {
          outcome: "committed" as const,
          summary: {
            revisionId: `cfg1_${"e".repeat(43)}`,
            enabledServiceIds: ["api", "web"],
            followUp: "complete" as const,
            cleanupFailed: false,
          },
        },
      });
    const client = {
      execute: vi.fn(),
      status: vi.fn(async () => {
        throw otherRelease();
      }),
      events: vi.fn(async () => {
        throw otherRelease();
      }),
      lookup: vi.fn(),
      cancel: vi.fn(),
    };
    const observed = executeAdminJobOperation(
      ctx,
      {
        kind: "configurationMaintenance.apply",
        maintenanceId: "0c8d7f4e-1c42-4b77-9f0e-0f1a2b3c4d5e",
      },
      "configuration-maintenance.apply",
      { client: client as never, operationKey, pollIntervalMs: 1 },
    );
    const configuration = {
      outcome: "committed",
      revisionId: `cfg1_${"e".repeat(43)}`,
      enabledServiceIds: ["api", "web"],
      followUp: "complete",
      cleanupFailed: false,
    };
    await expect(observed).rejects.toMatchObject({
      name: "OpsSettledByOtherRelease",
      configuration,
    });
    expect(ctx.checkpointResult).toMatchObject({ configuration });
    expect(readProjection(ctx.protocol).operations[operationKey]).toMatchObject({
      terminal: true,
      phase: "terminal",
    });
    expect(readProjection(ctx.protocol).operations[operationKey]).not.toHaveProperty("outcome");
    expect(readProjection(ctx.protocol).operations[operationKey]?.settlement).toMatchObject({
      outcome: "committed",
    });

    // A rerun after the agent pruned the row settles from the projection alone.
    client.status.mockImplementation(async () => {
      throw new OpsClientError("not_found", 404);
    });
    const statusReads = client.status.mock.calls.length;
    await expect(
      executeAdminJobOperation(
        ctx,
        {
          kind: "configurationMaintenance.apply",
          maintenanceId: "0c8d7f4e-1c42-4b77-9f0e-0f1a2b3c4d5e",
        },
        "configuration-maintenance.apply",
        { client: client as never, operationKey, pollIntervalMs: 1 },
      ),
    ).rejects.toMatchObject({ name: "OpsSettledByOtherRelease", configuration });
    expect(client.status.mock.calls.length).toBe(statusReads);
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
  });

  it("mirrors bounded durable agent events without cancelling a running operation", async () => {
    const ctx = context();
    const operation: Extract<OpsOperation, { kind: "backup.delete" }> = {
      kind: "backup.delete",
      backupId: "nightly",
    };
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    seedProjection(ctx, operationKey, operation.kind, operationId);
    const cancel = vi.fn();
    const client = {
      execute: vi.fn().mockResolvedValue({
        execution: "async",
        ...identity,
        kind: operation.kind,
        operationId,
        operationKey,
        state: "queued",
      }),
      lookup: vi.fn(),
      status: vi.fn().mockResolvedValue({
        ...identity,
        kind: operation.kind,
        operationId,
        operationKey,
        resourceId: "nightly",
        state: "succeeded",
        submittedAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:01.000Z",
        result: { backupId: "nightly" },
      }),
      events: vi.fn().mockResolvedValue({
        version: 1,
        operationId,
        nextCursor: 1,
        terminal: true,
        truncated: false,
        events: [{ cursor: 1, type: "log", stream: "stdout", message: "done" }],
      }),
      cancel,
    };

    await expect(
      executeAdminJobOperation(ctx, operation, "admin-job.backup.delete", {
        client: client as never,
        operationKey,
        pollIntervalMs: 1,
      }),
    ).resolves.toEqual({ backupId: "nightly" });

    expect(ctx.log).toHaveBeenCalledWith("done", "stdout", `ops:${operationId}:1`);
    expect(client.events).toHaveBeenCalledWith(operationId, {
      after: 0,
      limit: 100,
      signal: expect.any(AbortSignal),
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(ctx.protocol).toEqual(
      expect.objectContaining({
        operations: expect.objectContaining({
          version: 1,
          eventTotal: 1,
          byteTotal: 4,
          operations: expect.objectContaining({
            [operationKey]: expect.objectContaining({
              operationId,
              cursor: 1,
              terminal: true,
            }),
          }),
        }),
      }),
    );
  });

  it("reconstructs admission and resumes after the persisted cursor without duplicate logs", async () => {
    const operation = { kind: "backup.delete", backupId: "nightly" } as const;
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    const ctx = context();
    ctx.protocol = {
      operations: {
        version: 1,
        steps: {},
        eventTotal: 1,
        byteTotal: 4,
        truncated: false,
        operations: {
          [operationKey]: {
            kind: operation.kind,
            operationKey,
            operationId,
            phase: "observing",
            cursor: 1,
            events: 1,
            bytes: 4,
            truncated: false,
            terminal: false,
          },
        },
      },
    };
    const execute = vi.fn();
    const events = vi.fn().mockResolvedValue({
      version: 1,
      operationId,
      nextCursor: 2,
      terminal: true,
      truncated: false,
      events: [{ cursor: 2, type: "log", stream: "stdout", message: "next" }],
    });
    const client = {
      execute,
      lookup: vi.fn().mockResolvedValue({
        ...identity,
        operationId,
        operationKey,
        kind: operation.kind,
        resourceId: "nightly",
        state: "running",
        submittedAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:01.000Z",
      }),
      status: vi.fn().mockResolvedValue({
        ...identity,
        operationId,
        operationKey,
        kind: operation.kind,
        resourceId: "nightly",
        state: "succeeded",
        submittedAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:02.000Z",
        result: { backupId: "nightly" },
      }),
      events,
      cancel: vi.fn(),
    };
    await executeAdminJobOperation(ctx, operation, "admin-job.backup.delete", {
      client: client as never,
      operationKey,
      pollIntervalMs: 1,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(events).toHaveBeenCalledWith(operationId, {
      after: 1,
      limit: 100,
      signal: expect.any(AbortSignal),
    });
    expect(ctx.log).toHaveBeenCalledTimes(1);
    expect(ctx.log).toHaveBeenCalledWith("next", "stdout", `ops:${operationId}:2`);
  });

  it("requests exact agent cancellation and treats response loss as pending until terminal", async () => {
    const operationId = "job1_abcdefghijklmnop";
    const projection = {
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          opk1_abcdefghijklmnop: {
            kind: "system.diagnostics",
            operationKey: "opk1_abcdefghijklmnop",
            operationId,
            phase: "observing",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: false,
          },
        },
      },
    };
    const client = {
      cancel: vi.fn().mockRejectedValue(new Error("response lost")),
      status: vi
        .fn()
        .mockResolvedValueOnce({
          state: "termination_pending",
          kind: "system.diagnostics",
          operationId,
          operationKey: "opk1_abcdefghijklmnop",
        })
        .mockResolvedValueOnce({
          state: "failed",
          kind: "system.diagnostics",
          operationId,
          operationKey: "opk1_abcdefghijklmnop",
          errorClass: "runtime",
        }),
    };
    const ctx = context();
    ctx.protocol = structuredClone(projection);
    await expect(
      cancelAdminJobOperations({}, projection, client as never, {
        context: ctx,
        pollIntervalMs: 1,
        sleep: async () => undefined,
      }),
    ).resolves.toBe("canceled");
    expect(client.cancel).toHaveBeenCalledWith(operationId, {
      signal: expect.any(AbortSignal),
    });
    expect(client.status).toHaveBeenCalledTimes(2);
    expect(readProjection(ctx.protocol).operations.opk1_abcdefghijklmnop).toMatchObject({
      terminal: true,
      phase: "terminal",
      errorClass: "runtime",
    });
  });

  it("keeps a read operation's cancellation pending when its terminal cannot be checkpointed", async () => {
    const operationId = "job1_abcdefghijklmnop";
    const projection = {
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          opk1_abcdefghijklmnop: {
            kind: "system.diagnostics",
            operationKey: "opk1_abcdefghijklmnop",
            operationId,
            phase: "observing",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: false,
          },
        },
      },
    };
    const terminal = {
      state: "failed",
      kind: "system.diagnostics",
      operationId,
      operationKey: "opk1_abcdefghijklmnop",
      errorClass: "runtime",
      terminationRequestedAt: "2026-08-25T00:00:00.000Z",
    };
    const client = { cancel: vi.fn(), status: vi.fn().mockResolvedValue(terminal) };
    const options = { pollIntervalMs: 1, sleep: async () => undefined };
    // Without a context nothing can be checkpointed.
    await expect(
      cancelAdminJobOperations({}, structuredClone(projection), client as never, options),
    ).resolves.toBe("pending");
    const ctx = context();
    ctx.protocol = structuredClone(projection);
    ctx.checkpoint = vi.fn().mockRejectedValue(new Error("CAS lost"));
    await expect(
      cancelAdminJobOperations({}, structuredClone(projection), client as never, {
        ...options,
        context: ctx,
      }),
    ).resolves.toBe("pending");
  });

  it("reports containment when one operation is canceled alongside a succeeded sibling", async () => {
    const succeededId = "job1_abcdefghijklmnop";
    const canceledId = "job1_bbbbbbbbbbbbbbbb";
    const projection = {
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          opk1_abcdefghijklmnop: {
            kind: "system.diagnostics",
            operationKey: "opk1_abcdefghijklmnop",
            operationId: succeededId,
            phase: "observing",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: false,
          },
          opk1_bbbbbbbbbbbbbbbb: {
            kind: "system.diagnostics",
            operationKey: "opk1_bbbbbbbbbbbbbbbb",
            operationId: canceledId,
            phase: "observing",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: false,
          },
        },
      },
    };
    const client = {
      cancel: vi.fn(async (operationId: string) =>
        operationId === succeededId
          ? {
              state: "succeeded",
              kind: "system.diagnostics",
              operationId: succeededId,
              operationKey: "opk1_abcdefghijklmnop",
              result: {},
            }
          : {
              state: "failed",
              kind: "system.diagnostics",
              operationId: canceledId,
              operationKey: "opk1_bbbbbbbbbbbbbbbb",
              errorClass: "runtime",
              terminationRequestedAt: "2026-08-25T00:00:00.000Z",
            },
      ),
      status: vi.fn(),
    };

    client.status.mockImplementation((_kind: string, id: string) => client.cancel(id));

    // A succeeded sibling must not mask the operation this request contained:
    // reporting "completed" would restore the job to running.
    const ctx = context();
    ctx.protocol = structuredClone(projection);
    await expect(
      cancelAdminJobOperations({}, projection, client as never, {
        context: ctx,
        pollIntervalMs: 1,
        sleep: async () => undefined,
      }),
    ).resolves.toBe("canceled");
  });

  it("does not claim a cancellation for a failure that predates the request", async () => {
    const operationId = "job1_abcdefghijklmnop";
    const projection = {
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          opk1_abcdefghijklmnop: {
            kind: "system.diagnostics",
            operationKey: "opk1_abcdefghijklmnop",
            operationId,
            phase: "observing",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: false,
          },
        },
      },
    };
    // The agent returns an already-terminal job unchanged, so there is no
    // `termination_pending` transition and no durable marker.
    const client = {
      cancel: vi.fn().mockResolvedValue({
        state: "failed",
        kind: "system.diagnostics",
        operationId,
        operationKey: "opk1_abcdefghijklmnop",
        errorClass: "runtime",
      }),
      status: vi.fn(),
    };

    client.status.mockImplementation(client.cancel);
    const ctx = context();
    ctx.protocol = structuredClone(projection);
    await expect(
      cancelAdminJobOperations({}, projection, client as never, {
        context: ctx,
        pollIntervalMs: 1,
        sleep: async () => undefined,
      }),
    ).resolves.toBe("already_terminal");
  });

  it("counts a synchronous operation's recorded answer as its terminal without asking the agent", async () => {
    // A release update's job: the running release was read synchronously, then
    // the maintenance's apply returned while the release helper still runs.
    const applyId = "job1_maintenanceapply0001";
    const terminalEntry = {
      phase: "terminal",
      cursor: 0,
      events: 0,
      bytes: 0,
      truncated: false,
      terminal: true,
    };
    const projection = (inspect: Record<string, unknown>) => ({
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
            ...terminalEntry,
            ...inspect,
          },
          opk1_maintenanceapply0001: {
            kind: "configurationMaintenance.apply",
            operationKey: "opk1_maintenanceapply0001",
            operationId: applyId,
            ...terminalEntry,
            result: { outcome: "running" },
          },
        },
      },
    });
    const client = {
      cancel: vi.fn(),
      // The agent keeps no record of a synchronous operation.
      lookup: vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
      status: vi.fn().mockResolvedValue({
        state: "succeeded",
        kind: "configurationMaintenance.apply",
        operationId: applyId,
        operationKey: "opk1_maintenanceapply0001",
        result: { outcome: "running" },
      }),
    };
    const cancel = async (inspect: Record<string, unknown>) => {
      const ctx = context();
      ctx.protocol = structuredClone(projection(inspect));
      return cancelAdminJobOperations({}, projection(inspect), client as never, {
        context: ctx,
        pollIntervalMs: 1,
        sleep: async () => undefined,
      });
    };
    await expect(cancel({ result: { currentReleaseId: "1.0.0" } })).resolves.toBe("completed");
    await expect(cancel({ errorClass: "runtime" })).resolves.toBe("already_terminal");
    expect(client.lookup).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
  });
});

it("refuses admission when the write-ahead checkpoint fails", async () => {
  const ctx = context();
  ctx.checkpoint = vi.fn().mockRejectedValue(new Error("CAS lost"));
  const execute = vi.fn();
  await expect(
    executeAdminJobOperation(
      ctx,
      { kind: "backup.delete", backupId: "nightly" },
      "admin-job.backup.delete",
      { client: { execute } as never },
    ),
  ).rejects.toThrow("CAS lost");
  expect(execute).not.toHaveBeenCalled();
});

it("retains a service workflow parent budget beyond its short render child", async () => {
  const { prepareApiJobChildAttempt } = await import("../admin-job-parent");
  const { opsExecutionBudget } = await import("@openmapx/core/ops");
  const ctx = context();
  ctx.jobType = "service.start";
  ctx.execution = { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 1 };
  const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    const render = prepareApiJobChildAttempt(
      ctx,
      {
        kind: "stack.render",
        revisionId: `cfg1_${"a".repeat(43)}`,
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        expectedCurrentRevisionId: null,
        expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
        coordinatorMode: "ensure-running",
      },
      "opk1_renderAttempt12345",
    );
    if (!render) throw Error("Missing retained parent fixture");
    ctx.checkpointResult = {
      _parentExecution: {
        operationKey: render.parentOperationKey,
        fingerprint: render.parentFingerprint,
        deadlineAt: render.parentDeadlineAt,
      },
    };
    now.mockReturnValue(1_800_000_000_000 + opsExecutionBudget("stack.render").processMs);
    const start = prepareApiJobChildAttempt(
      ctx,
      {
        kind: "service.start",
        serviceId: "tileserver",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      "opk1_serviceAttempt1234",
    );
    expect(start?.parentDeadlineAt).toBe(render?.parentDeadlineAt);
    expect(start?.requestedDeadlineAt).toBe(
      Date.now() + opsExecutionBudget("service.start").processMs,
    );
  } finally {
    now.mockRestore();
  }
});

it("validates a resumed operation identity before reading its event stream", async () => {
  const ctx = context();
  const operationKey = "opk1_abcdefghijklmnop";
  const operationId = "job1_abcdefghijklmnop";
  ctx.protocol = {
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [operationKey]: {
          kind: "backup.delete",
          operationKey,
          operationId,
          phase: "observing",
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: false,
        },
      },
    },
  };
  const client = {
    execute: vi.fn(),
    cancel: vi.fn(),
    lookup: vi.fn(),
    status: vi.fn().mockResolvedValue({
      kind: "backup.delete",
      operationId,
      operationKey: "opk1_foreignOperation12",
      state: "succeeded",
      result: { backupId: "foreign" },
    }),
    events: vi.fn().mockResolvedValue({
      version: 1,
      operationId,
      nextCursor: 1,
      terminal: true,
      truncated: false,
      events: [{ cursor: 1, type: "log", stream: "stdout", message: "foreign log" }],
    }),
  };
  await expect(
    executeAdminJobOperation(
      ctx,
      { kind: "backup.delete", backupId: "nightly" },
      "admin-job.backup.delete",
      { client: client as never, operationKey },
    ),
  ).rejects.toMatchObject({ reason: "invalid_identity" });
  expect(client.events).not.toHaveBeenCalled();
  expect(ctx.log).not.toHaveBeenCalled();
  expect(client.execute).not.toHaveBeenCalled();
});

it.each([false, true])(
  "observes one real journal admission across lost response and both restarts (failure=%s)",
  async (failed) => {
    const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { OpsClient } = await import("@openmapx/core/ops");
    const { buildOpsAgentServer } = await import("../../../../ops-agent/src/server");
    const { openOpsJobJournal } = await import("../../../../ops-agent/src/journal");
    const { OpsExecutionFailure } = await import("../../../../ops-agent/src/runtime");
    const root = await mkdtemp(join(tmpdir(), "task022-admission-"));
    const control = await import("@openmapx/core/build-artifacts");
    await mkdir(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const installation = control.openControlInstallation({
      infraDir: root,
      role: "ops-agent",
      serviceIds: ["motis"],
    });
    const token = Buffer.alloc(32, 7).toString("base64url");
    const tokenFile = join(root, "token");
    await writeFile(tokenFile, token, { mode: 0o600 });
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", tokenFile);
    const path = join(root, "journal", "jobs.json");
    const journal = await openOpsJobJournal(path);
    const dispatch = vi.fn(async () => {
      if (failed)
        throw new OpsExecutionFailure("runtime", {
          diagnostics: {
            truncated: false,
            tail: [{ stream: "stderr", message: "final diagnostic" }],
          },
        });
      return { backupId: "original" };
    });
    let app = buildOpsAgentServer({
      tokens: {
        api: token,
        "data-manager": Buffer.alloc(32, 8).toString("base64url"),
      },
      journal,
      controlInstallation: installation,
      dispatch,
      resourcePolicy: { allowBackup: () => true },
    });
    const controller = new AbortController();
    let loseResponse = true;
    let posts = 0;
    const responses: unknown[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const response = await app.inject({
        method: (init?.method as "GET" | "POST" | "DELETE") ?? "GET",
        url: url.pathname + url.search,
        headers: Object.fromEntries(new Headers(init?.headers)),
        payload: init?.body as string,
      });
      responses.push({ path: url.pathname, status: response.statusCode, body: response.body });
      if (init?.method === "POST") {
        posts++;
        if (loseResponse) {
          controller.abort();
          throw new TypeError("Response dropped after admission");
        }
      }
      return new Response(response.body, {
        status: response.statusCode,
        headers: { "content-type": "application/json" },
      });
    };
    const client = () =>
      new OpsClient({ baseUrl: "http://openmapx-ops-agent:4300", tokenFile, fetch: fetcher });
    let durable: Record<string, unknown> | undefined;
    let durableProtocol: AdminJobProtocol | undefined;
    const first = context();
    first.signal = controller.signal;
    first.execution = { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 3 };
    first.checkpoint = async (value, _progress, _key, _address, operations) => {
      durable = structuredClone(value);
      if (operations) durableProtocol = { operations: structuredClone(operations) };
      first.checkpointResult = structuredClone(value);
      if (operations)
        first.protocol = { ...first.protocol, operations: structuredClone(operations) };
    };
    const key = "opk1_restartAccepted1234";
    try {
      const initial = await executeAdminJobOperation(
        first,
        { kind: "backup.delete", backupId: "original" },
        "admin-job.backup.delete",
        { client: client(), operationKey: key, pollIntervalMs: 1 },
      ).catch((error) => error);
      expect(initial, JSON.stringify(responses)).toMatchObject({ name: "OpsObservationPending" });
      await vi.waitFor(() =>
        expect(journal.records()[0]?.state).toBe(failed ? "failed" : "succeeded"),
      );
      const admitted = journal.records()[0];
      if (!admitted) throw new Error("Missing retained admission");
      if (admitted.parent?.issuer !== "api") throw Error("Missing exact API parent");
      expect(admitted.parent?.apiJobId).toBe(first.jobId);
      expect(admitted.parent?.apiOwnerVersion).toBe(3);
      expect(admitted.operation).toEqual({ kind: "backup.delete", backupId: "original" });
      await app.close();
      const reloaded = await openOpsJobJournal(path);
      app = buildOpsAgentServer({
        tokens: {
          api: token,
          "data-manager": Buffer.alloc(32, 8).toString("base64url"),
        },
        journal: reloaded,
        controlInstallation: installation,
        dispatch,
      });
      loseResponse = false;
      const restarted = context();
      restarted.checkpointResult = durable;
      restarted.protocol = durableProtocol;
      restarted.checkpoint = async (value, _progress, _key, _address, operations) => {
        durable = structuredClone(value);
        if (operations) durableProtocol = { operations: structuredClone(operations) };
        restarted.checkpointResult = structuredClone(value);
        if (operations)
          restarted.protocol = { ...restarted.protocol, operations: structuredClone(operations) };
      };
      restarted.execution = { owner: "5c0c9623-252c-41b6-8f99-41915ad38b12", version: 4 };
      const observation = executeAdminJobOperation(
        restarted,
        { kind: "backup.delete", backupId: "newer-state" },
        "admin-job.backup.delete",
        { client: client(), operationKey: key, pollIntervalMs: 1 },
      );
      if (failed)
        await expect(observation).rejects.toMatchObject({
          name: "ApiOpsError",
          failureResult: {
            diagnostics: { tail: [{ stream: "stderr", message: "final diagnostic" }] },
          },
        });
      else await expect(observation).resolves.toEqual({ backupId: "original" });
      vi.stubEnv("OPS_AGENT_URL", "http://openmapx-ops-agent:4300");
      vi.stubGlobal("fetch", fetcher);
      const reconciled = context();
      reconciled.jobType = "backup.operation.run";
      reconciled.observationOnly = true;
      reconciled.payload = { name: "newer-state" };
      reconciled.checkpointResult = durable;
      reconciled.protocol = durableProtocol;
      const recovery = resumeAdminJobObservation(reconciled);
      if (failed)
        await expect(recovery).rejects.toMatchObject({
          name: "AdminJobFailure",
          result: { diagnostics: { tail: [{ stream: "stderr", message: "final diagnostic" }] } },
        });
      else await expect(recovery).resolves.toMatchObject({ backupId: "original" });
      expect(posts).toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(reloaded.records()[0]?.fingerprint).toBe(admitted.fingerprint);
      expect(restarted.protocol).toMatchObject({
        operations: {
          operations: {
            [admitted.operationKey]: {
              operationId: admitted.operationId,
              fingerprint: admitted.fingerprint,
              phase: "terminal",
              attempt: { apiOwnerVersion: 3 },
            },
          },
        },
      });
      const events = await client().events(admitted.operationId, { after: 100, limit: 10 });
      expect(events.truncated).toBe(true);
      expect(events.events).toEqual([]);
      for (const path of [
        `/v1/operations/${admitted.operationId}`,
        `/v1/operations/${admitted.operationId}/events`,
        `/v1/operation-keys/${admitted.operationKey}`,
      ]) {
        const denied = await app.inject({
          method: "GET",
          url: path,
          headers: {
            authorization: `Bearer ${Buffer.alloc(32, 8).toString("base64url")}`,
            "x-ops-protocol-version": "1",
          },
        });
        expect(denied.statusCode).toBe(404);
      }
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/v1/operations/${admitted.operationId}`,
            headers: {
              authorization: `Bearer ${Buffer.alloc(32, 8).toString("base64url")}`,
              "x-ops-protocol-version": "1",
            },
          })
        ).statusCode,
      ).toBe(404);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      control.closeControlInstallation(installation);
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("does not read or cancel an attempted child belonging to another API job", async () => {
  const ctx = context();
  const key = "opk1_foreignAttempt1234";
  const { opsOperationFingerprint } = await import("@openmapx/core/ops");
  ctx.protocol = {
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [key]: {
          kind: "backup.delete",
          operationKey: key,
          operationId: "job1_foreignAttempt1234",
          operation: { kind: "backup.delete", backupId: "nightly" },
          phase: "observing",
          cursor: 0,
          events: 0,
          bytes: 0,
          terminal: false,
          truncated: false,
          attempt: {
            version: 1,
            apiJobId: "4c0c9623-252c-41b6-8f99-41915ad38b12",
            apiOwnerVersion: 1,
            parentOperationKey: "opk1_parentAttempt12345",
            parentFingerprint: "a".repeat(64),
            parentDeadlineAt: 2000000000000,
            childOperationKey: key,
            childOperationFingerprint: opsOperationFingerprint({
              kind: "backup.delete",
              backupId: "nightly",
            }),
            requestedDeadlineAt: 2000000000000,
            attemptId: "5c0c9623-252c-41b6-8f99-41915ad38b12",
          },
        },
      },
    },
  };
  const client = {
    status: vi.fn().mockRejectedValue(new Error("unavailable")),
    execute: vi.fn(),
    lookup: vi.fn(),
    events: vi.fn(),
    cancel: vi.fn(),
  };
  await executeAdminJobOperation(
    ctx,
    { kind: "backup.delete", backupId: "nightly" },
    "admin-job.backup.delete",
    { client: client as never, operationKey: key },
  ).catch(() => undefined);
  expect(client.status).not.toHaveBeenCalled();
  expect(client.events).not.toHaveBeenCalled();
  expect(client.cancel).not.toHaveBeenCalled();
});

it.each(["log", "checkpoint", "output"])(
  "retires ownership loss but tolerates ordinary %s projection failure without backend cancel",
  async (edge) => {
    const { JobOwnershipLost } = await import("../admin-job-state");
    const ctx = context();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let writes = 0;
    ctx.checkpoint = async (value, _progress, _key, _address, operations) => {
      writes++;
      if (edge === "checkpoint" && writes >= 3) {
        entered.resolve();
        await resume.promise;
        throw new JobOwnershipLost();
      }
      ctx.checkpointResult = structuredClone(value);
      if (operations) ctx.protocol = { ...ctx.protocol, operations: structuredClone(operations) };
    };
    if (edge === "log" || edge === "output")
      ctx.log = async () => {
        entered.resolve();
        await resume.promise;
        throw edge === "log" ? new JobOwnershipLost() : new Error("output unavailable");
      };
    const key = "opk1_displacedObserver1";
    const id = "job1_displacedObserver1";
    seedProjection(ctx, key, "backup.delete");
    const client = {
      execute: vi.fn().mockResolvedValue({
        execution: "async",
        ...identity,
        kind: "backup.delete",
        operationKey: key,
        operationId: id,
        state: "queued",
      }),
      status: vi.fn(async () => {
        await resume.promise;
        return {
          ...identity,
          kind: "backup.delete",
          operationId: id,
          operationKey: key,
          state: "succeeded",
          result: { backupId: "nightly" },
        };
      }),
      events: vi.fn().mockResolvedValue({
        version: 1,
        operationId: id,
        terminal: true,
        truncated: false,
        nextCursor: 1,
        events: [{ cursor: 1, type: "log", stream: "stdout", message: "old owner" }],
      }),
      cancel: vi.fn(),
      lookup: vi.fn().mockResolvedValue({
        ...identity,
        kind: "backup.delete",
        operationId: id,
        operationKey: key,
        state: "queued",
      }),
    };
    const result = executeAdminJobOperation(
      ctx,
      { kind: "backup.delete", backupId: "nightly" },
      "admin-job.backup.delete",
      { client: client as never, operationKey: key },
    );
    const outcome = result.then(
      () => "fulfilled",
      (error) => error,
    );
    await entered.promise;
    resume.resolve();
    if (edge === "output") expect(await outcome).toBe("fulfilled");
    else expect(await outcome).toBeInstanceOf(JobOwnershipLost);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(client.execute).not.toHaveBeenCalled();
  },
);

describe("a cancel that aborts the job while it reserves an operation", () => {
  const maintenanceId = "6379840b-1fb1-41bc-a590-66c13de8b60d";
  function agentClient(kind: OpsOperation["kind"]) {
    let admitted: { operationKey: string; operationId: string } | undefined;
    return {
      execute: vi.fn(async (_operation: unknown, options: { operationKey: string }) => {
        admitted = { operationKey: options.operationKey, operationId: "job1_reservedSettlement1" };
        return { execution: "async", ...identity, kind, ...admitted, state: "queued" };
      }),
      status: vi.fn(async () => ({ ...identity, kind, ...admitted, state: "running" })),
      events: vi.fn(async () => ({
        version: 1,
        operationId: admitted?.operationId,
        nextCursor: 0,
        terminal: false,
        truncated: false,
        events: [],
      })),
      lookup: vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
      cancel: vi.fn(),
    };
  }
  function abortedContext() {
    const ctx = context();
    const controller = new AbortController();
    ctx.signal = controller.signal;
    // The cancel aborts the job's run while it writes the reservation.
    ctx.checkpoint = vi.fn(async (value, _progress, _key, _address, operations) => {
      controller.abort();
      ctx.checkpointResult = structuredClone(value);
      if (operations) ctx.protocol = { ...ctx.protocol, operations: structuredClone(operations) };
    });
    return ctx;
  }

  it("still sends the job's reserved maintenance settlement, so its cancellation can observe it", async () => {
    const ctx = abortedContext();
    const client = agentClient("configurationMaintenance.settle");
    await expect(
      executeAdminJobOperation(
        ctx,
        { kind: "configurationMaintenance.settle", maintenanceId, outcome: "complete" },
        "configuration-maintenance.settle",
        { client: client as never, pollIntervalMs: 1 },
      ),
    ).rejects.toBeDefined();
    expect(client.execute).toHaveBeenCalledOnce();
    const reserved = Object.values(readProjection(ctx.protocol, ctx.checkpointResult).operations);
    expect(reserved).toEqual([
      expect.objectContaining({
        kind: "configurationMaintenance.settle",
        operationId: "job1_reservedSettlement1",
      }),
    ]);
    // The cancellation waits for the settlement. Stopping it here could
    // report a committed configuration as cancelled and lose its outcome.
    await expect(
      cancelAdminJobOperations(ctx.checkpointResult, ctx.protocol, client as never, {
        context: ctx,
        pollIntervalMs: 1,
      }),
    ).resolves.toBe("pending");
    expect(client.status).toHaveBeenCalledWith(
      "configurationMaintenance.settle",
      "job1_reservedSettlement1",
      expect.anything(),
    );
    expect(client.cancel).not.toHaveBeenCalled();
  });

  it.each(["complete", "abandon"] as const)(
    "observes settlement (%s) reserved after claim and keeps it open past its deadline",
    async (outcome) => {
      const ctx = context();
      const client = agentClient("configurationMaintenance.settle");
      const save = ctx.checkpoint;
      ctx.checkpoint = async (...args) => {
        await save(...args);
        throw Error("process stopped after reservation");
      };
      await expect(
        executeAdminJobOperation(
          ctx,
          { kind: "configurationMaintenance.settle", maintenanceId, outcome },
          "configuration-maintenance.settle",
          { client: client as never, durableIdentity: maintenanceId },
        ),
      ).rejects.toThrow();
      ctx.checkpoint = vi.mocked(save).mockClear();
      const [reserved] = Object.values(readProjection(ctx.protocol).operations);
      assert(reserved?.attempt && !reserved.operationId);
      const deadline = reserved.attempt.requestedDeadlineAt;
      // The cancellation reserved its settlement after the observer claimed
      // the job. Only the newly read row contains the reservation and cancel.
      const current = {
        ...ctx.protocol,
        cancelRequestedAt: new Date().toISOString(),
        candidate: { maintenanceId: ctx.jobId } as AdminJobProtocol["candidate"],
      };
      ctx.protocol = {};
      const cancel = (now: number) =>
        cancelAdminJobOperations(ctx.checkpointResult, current, client as never, {
          context: ctx,
          now: () => now,
        });
      await expect(cancel(deadline - 1)).rejects.toMatchObject({ reason: "recovery_required" });
      expect(client.execute).not.toHaveBeenCalled();
      client.lookup.mockClear();
      current.candidate = { maintenanceId } as AdminJobProtocol["candidate"];
      // The agent can receive the retry after its deadline even when the API
      // starts it just before. A lost reply leaves the same key observable.
      client.execute.mockRejectedValueOnce(new OpsClientError("timeout"));
      await expect(cancel(deadline - 1)).resolves.toBe("pending");
      expect(client.lookup).toHaveBeenCalledTimes(1);
      expect(client.execute).toHaveBeenCalledWith(
        reserved.operation,
        expect.objectContaining({
          operationKey: reserved.operationKey,
          execution: { requestedDeadlineAt: deadline },
        }),
      );
      await expect(cancel(deadline)).resolves.toBe("pending");
      await expect(cancel(deadline + NEVER_ADMITTED_GRACE_MS)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(readProjection(current).operations[reserved.operationKey]).toEqual(reserved);
      expect(ctx.checkpoint).not.toHaveBeenCalled();
      expect(client.cancel).not.toHaveBeenCalled();
      expect(client.execute).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a settlement open after an agent recovery refusal and key expiry", async () => {
    const ctx = context();
    const client = agentClient("configurationMaintenance.settle");
    client.execute.mockRejectedValueOnce(new OpsClientError("recovery_required", 409));
    await expect(
      executeAdminJobOperation(
        ctx,
        { kind: "configurationMaintenance.settle", maintenanceId, outcome: "complete" },
        "configuration-maintenance.settle",
        { client: client as never, durableIdentity: maintenanceId },
      ),
    ).rejects.toMatchObject({ reason: "recovery_required" });
    const [reserved] = Object.values(readProjection(ctx.protocol).operations);
    expect(reserved).toMatchObject({ phase: "admitting", terminal: false });
    const deadline = reserved?.attempt?.requestedDeadlineAt;
    assert(deadline);
    await settleRemainingAdminJobOperations(ctx, client as never, {
      now: () => deadline + NEVER_ADMITTED_GRACE_MS,
      recoveryTimeoutMs: 1,
    });
    expect(readProjection(ctx.protocol).operations[reserved.operationKey]).toEqual(reserved);
  });

  it("sends no other operation the job reserved before the abort", async () => {
    const ctx = abortedContext();
    const client = agentClient("backup.delete");
    await expect(
      executeAdminJobOperation(
        ctx,
        { kind: "backup.delete", backupId: "nightly" },
        "admin-job.backup.delete",
        { client: client as never, pollIntervalMs: 1 },
      ),
    ).rejects.toBeDefined();
    expect(client.execute).not.toHaveBeenCalled();
  });

  /** A `backup.delete` the job reserved but never sent, and its requested deadline. */
  async function unsent() {
    const ctx = abortedContext();
    const client = agentClient("backup.delete");
    await expect(
      executeAdminJobOperation(
        ctx,
        { kind: "backup.delete", backupId: "nightly" },
        "admin-job.backup.delete",
        { client: client as never, pollIntervalMs: 1 },
      ),
    ).rejects.toBeDefined();
    const [reserved] = Object.values(readProjection(ctx.protocol, ctx.checkpointResult).operations);
    assert(reserved && !reserved.operationId);
    const deadlineAt =
      reserved.attempt?.requestedDeadlineAt ??
      parseControlRootOperationKey(reserved.operationKey).notAfter;
    return { ctx, client, reserved, deadlineAt };
  }

  it("ignores an unrelated cancellation marker on a busy refusal", async () => {
    const { ctx, client, reserved } = await unsent();
    const projection = readProjection(ctx.protocol, ctx.checkpointResult);
    projection.operations[reserved.operationKey] = {
      ...reserved,
      phase: "refused",
      terminal: true,
      errorClass: "busy",
      canceledBeforeAdmission: true,
    };
    await expect(
      cancelAdminJobOperations({}, { operations: projection }, client as never),
    ).resolves.toBe("already_terminal");
  });

  it("does not claim an expired refusal that predates cancellation", async () => {
    const { ctx, client, reserved } = await unsent();
    const projection = readProjection(ctx.protocol, ctx.checkpointResult);
    projection.operations[reserved.operationKey] = {
      ...reserved,
      phase: "refused",
      terminal: true,
      errorClass: "expired",
    };
    await expect(
      cancelAdminJobOperations({}, { operations: projection }, client as never),
    ).resolves.toBe("already_terminal");
  });

  it("ends the cancel once the deadline of a reservation the agent never admitted has passed", async () => {
    const { ctx, client, reserved, deadlineAt } = await unsent();
    const cancel = (now: number) =>
      cancelAdminJobOperations(ctx.checkpointResult, ctx.protocol, client as never, {
        context: ctx,
        pollIntervalMs: 1,
        now: () => now,
      });
    // Until the deadline and its grace have passed, the agent may still record it.
    await expect(cancel(deadlineAt)).resolves.toBe("pending");
    await expect(cancel(deadlineAt + NEVER_ADMITTED_GRACE_MS - 1)).resolves.toBe("pending");
    await expect(cancel(deadlineAt + NEVER_ADMITTED_GRACE_MS)).resolves.toBe("canceled");
    expect(
      readProjection(ctx.protocol, ctx.checkpointResult).operations[reserved.operationKey],
    ).toMatchObject({ phase: "refused", terminal: true, errorClass: "expired" });
    // A restart between the projection checkpoint and the final job write.
    await expect(cancel(deadlineAt + NEVER_ADMITTED_GRACE_MS)).resolves.toBe("canceled");
    expect(client.cancel).not.toHaveBeenCalled();
  });

  it("still observes and cancels a reservation the agent admitted late, after its deadline", async () => {
    const { ctx, client, reserved, deadlineAt } = await unsent();
    const late = {
      ...identity,
      kind: "backup.delete" as const,
      operationKey: reserved.operationKey,
      operationId: "job1_admittedLate00000001",
    };
    client.lookup.mockResolvedValue({ ...late, state: "running" });
    client.status.mockResolvedValue({ ...late, state: "running" });
    client.cancel.mockResolvedValue({ ...late, state: "termination_pending" });
    // Its stop is observed like any admitted operation's, so the cancel waits for it.
    await expect(
      cancelAdminJobOperations(ctx.checkpointResult, ctx.protocol, client as never, {
        context: ctx,
        pollIntervalMs: 1,
        now: () => deadlineAt + NEVER_ADMITTED_GRACE_MS + 60_000,
      }),
    ).resolves.toBe("pending");
    expect(client.cancel).toHaveBeenCalledWith("job1_admittedLate00000001", expect.anything());
    const entry = readProjection(ctx.protocol, ctx.checkpointResult).operations[
      reserved.operationKey
    ];
    expect(entry?.terminal).toBe(false);
    expect(entry?.phase).not.toBe("refused");
  });
});

describe("settleRemainingAdminJobOperations", () => {
  it("polls multiple expired never-admitted entries concurrently under one recovery window", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = Date.parse("2026-12-06T12:00:00.000Z");
      vi.setSystemTime(baseTime);
      const expired = baseTime - 30_000;
      const revision = `cfg1_${"r".repeat(43)}`;
      const keys = [1, 2, 3].map((index) =>
        createControlRootOperationKey({ notAfter: expired, nonce: Buffer.alloc(16, index) }),
      );
      const ctx = context();
      ctx.protocol = {
        operations: {
          version: 1,
          steps: {},
          eventTotal: 0,
          byteTotal: 0,
          truncated: false,
          operations: Object.fromEntries(
            keys.map((key, index) => [
              key,
              {
                kind: "service.start",
                operationKey: key,
                operation: {
                  kind: "service.start",
                  serviceId: `svc-${index + 1}`,
                  expectedConfigurationRevisionId: revision,
                },
                phase: "admitting",
                outcome: "unknown",
                cursor: 0,
                events: 0,
                bytes: 0,
                truncated: false,
                terminal: false,
              },
            ]),
          ),
        },
      };
      const execute = vi.fn();
      const lookup = vi.fn().mockRejectedValue(new OpsClientError("not_found", 404));
      const client = { execute, lookup, status: vi.fn(), events: vi.fn(), cancel: vi.fn() };
      let settled = false;
      const run = settleRemainingAdminJobOperations(ctx, client as never, {
        recoveryTimeoutMs: 500,
        pollIntervalMs: 100,
      }).then(() => {
        settled = true;
      });
      // Advance just past one recovery window (not 3 x 500ms = 1500ms).
      await vi.advanceTimersByTimeAsync(600);
      await run;
      expect(settled).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      const projection = readProjection(ctx.protocol, ctx.checkpointResult);
      for (const key of keys) {
        expect(projection.operations[key]).toMatchObject({
          phase: "refused",
          terminal: true,
          errorClass: "expired",
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes an expired admitting entry when lookup discovers it mid-window", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = Date.parse("2026-12-06T12:00:00.000Z");
      vi.setSystemTime(baseTime);
      const expired = baseTime - 30_000;
      const key = createControlRootOperationKey({ notAfter: expired, nonce: Buffer.alloc(16, 4) });
      const operationId = "job1_discoveredMidWindow01";
      const fingerprint = "c".repeat(64);
      const ctx = context();
      ctx.protocol = {
        operations: {
          version: 1,
          steps: {},
          eventTotal: 0,
          byteTotal: 0,
          truncated: false,
          operations: {
            [key]: {
              kind: "system.diagnostics",
              operationKey: key,
              operation: { kind: "system.diagnostics" },
              phase: "admitting",
              outcome: "unknown",
              cursor: 0,
              events: 0,
              bytes: 0,
              truncated: false,
              terminal: false,
            },
          },
        },
      };
      const statusResponse = {
        version: 1,
        operationId,
        operationKey: key,
        kind: "system.diagnostics",
        resourceId: "system",
        state: "succeeded",
        admittedAt: "2026-12-06T11:59:00.000Z",
        submittedAt: "2026-12-06T11:59:00.000Z",
        updatedAt: "2026-12-06T11:59:05.000Z",
        fingerprint,
        deadlineAt: expired,
        result: { ok: true, checks: [] },
      };
      const lookup = vi
        .fn()
        .mockRejectedValueOnce(new OpsClientError("not_found", 404))
        .mockResolvedValueOnce(statusResponse);
      const client = {
        execute: vi.fn(),
        lookup,
        status: vi.fn().mockResolvedValue(statusResponse),
        events: vi.fn().mockResolvedValue({
          version: 1,
          operationId,
          nextCursor: 0,
          terminal: true,
          truncated: false,
          events: [],
        }),
        cancel: vi.fn(),
      };
      const run = settleRemainingAdminJobOperations(ctx, client as never, {
        recoveryTimeoutMs: 500,
        pollIntervalMs: 50,
      });
      await vi.advanceTimersByTimeAsync(150);
      await run;
      const entry = readProjection(ctx.protocol, ctx.checkpointResult).operations[key];
      expect(entry).toMatchObject({
        operationId,
        phase: "terminal",
        terminal: true,
      });
      expect(client.execute).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps concurrent closer lookups at 8 when many never-admitted entries are unsettled", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = Date.parse("2026-12-06T12:00:00.000Z");
      vi.setSystemTime(baseTime);
      const expired = baseTime - 30_000;
      const revision = `cfg1_${"r".repeat(43)}`;
      const keys = Array.from({ length: 12 }, (_, index) =>
        createControlRootOperationKey({ notAfter: expired, nonce: Buffer.alloc(16, index + 10) }),
      );
      const ctx = context();
      ctx.protocol = {
        operations: {
          version: 1,
          steps: {},
          eventTotal: 0,
          byteTotal: 0,
          truncated: false,
          operations: Object.fromEntries(
            keys.map((key, index) => [
              key,
              {
                kind: "service.start",
                operationKey: key,
                operation: {
                  kind: "service.start",
                  serviceId: `svc-${index + 1}`,
                  expectedConfigurationRevisionId: revision,
                },
                phase: "admitting",
                outcome: "unknown",
                cursor: 0,
                events: 0,
                bytes: 0,
                truncated: false,
                terminal: false,
              },
            ]),
          ),
        },
      };
      let inFlight = 0;
      let maxInFlight = 0;
      const lookup = vi.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        throw new OpsClientError("not_found", 404);
      });
      const client = {
        execute: vi.fn(),
        lookup,
        status: vi.fn(),
        events: vi.fn(),
        cancel: vi.fn(),
      };
      const run = settleRemainingAdminJobOperations(ctx, client as never, {
        recoveryTimeoutMs: 120,
        pollIntervalMs: 40,
      });
      await vi.advanceTimersByTimeAsync(500);
      await run;
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(8);
      const projection = readProjection(ctx.protocol, ctx.checkpointResult);
      for (const key of keys) {
        expect(projection.operations[key]).toMatchObject({
          phase: "refused",
          terminal: true,
          errorClass: "expired",
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("resumed single-effect backup jobs", () => {
  function resumed(
    jobType: JobContext["jobType"],
    result: Record<string, unknown> | null,
  ): JobContext {
    const key = "opk1_scheduledBackup00001";
    const ctx = context();
    ctx.jobType = jobType;
    ctx.observationOnly = true;
    ctx.payload = { slot: "2026-12-01T04:23:00.000Z" };
    ctx.protocol = {
      execution: ctx.execution,
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          [key]: {
            kind: "backup.create",
            operationKey: key,
            operationId: "job1_scheduledBackup00001",
            fingerprint: "f".repeat(64),
            deadlineAt: Date.now() + 60_000,
            phase: "terminal",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: true,
            ...(result ? { result } : { errorClass: "runtime", failureResult: { detail: "late" } }),
          },
        },
      },
    } as unknown as AdminJobProtocol;
    return ctx;
  }

  it("logs a newly observed failure without replacing the settled outcome", async () => {
    const ops = await import("../ops-client");
    const ctx = context();
    const operationKey = "opk1_abcdefghijklmnop";
    const operationId = "job1_abcdefghijklmnop";
    seedProjection(ctx, operationKey, "backup.delete", operationId);
    ctx.observationOnly = true;
    ctx.checkpointResult = { _settled: { status: "succeeded", result: { detail: "original" } } };
    const client = vi.spyOn(ops, "createApiOpsClient").mockReturnValue({
      status: vi.fn().mockResolvedValue({
        ...identity,
        operationKey,
        operationId,
        kind: "backup.delete",
        state: "failed",
        errorClass: "runtime",
      }),
      events: vi.fn().mockResolvedValue({ events: [], nextCursor: 0, terminal: true }),
    } as never);
    try {
      await expect(resumeAdminJobObservation(ctx)).resolves.toMatchObject({ detail: "original" });
      expect(ctx.log).toHaveBeenCalledWith("backup.delete failed after job settlement (runtime).");
    } finally {
      client.mockRestore();
    }
  });

  it("keeps the handler outcome when the closer recorded a late failure", async () => {
    vi.stubEnv("OPS_AGENT_URL", "http://openmapx-ops-agent:4300");
    try {
      const ctx = resumed("backup.operation.run", null);
      ctx.checkpointResult = { _settled: { status: "succeeded", result: { detail: "original" } } };
      await expect(resumeAdminJobObservation(ctx)).resolves.toMatchObject({ detail: "original" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the retained result of a resumed backup.operation.run with one backup.create entry", async () => {
    vi.stubEnv("OPS_AGENT_URL", "http://openmapx-ops-agent:4300");
    try {
      await expect(
        resumeAdminJobObservation(resumed("backup.operation.run", { backupId: "s1" })),
      ).resolves.toMatchObject({ backupId: "s1" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it.each(["found", "missing", "grace", "unknown"])(
  "observes a watchdog reservation without resending (%s)",
  async (state) => {
    const ops = await import("../ops-client");
    const ctx = context();
    ctx.jobType = "service.restart";
    ctx.payload = { initiator: "watchdog" };
    ctx.observationOnly = true;
    const operationKey = createControlRootOperationKey({
      nonce: Buffer.alloc(16, 5),
      notAfter: Date.now() - (state === "grace" ? 1000 : NEVER_ADMITTED_GRACE_MS + 1000),
    });
    const kind = "service.restart";
    seedProjection(ctx, operationKey, kind);
    const projection = readProjection(ctx.protocol);
    const entry = projection.operations[operationKey];
    assert(entry);
    entry.operation = { kind, serviceId: "valhalla" };
    ctx.protocol = { operations: projection };
    const receipt = {
      ...identity,
      operationKey,
      operationId: "job1_abcdefghijklmnop",
      kind,
      state: "succeeded",
      result: { changed: true },
    };
    const client = {
      execute: vi.fn().mockRejectedValue(new OpsClientError("timeout")),
      lookup:
        state === "found"
          ? vi.fn().mockResolvedValue(receipt)
          : vi
              .fn()
              .mockRejectedValue(
                new OpsClientError(state === "unknown" ? "authorization" : "not_found"),
              ),
      status: vi.fn().mockResolvedValue(receipt),
      events: vi.fn().mockResolvedValue({ events: [], nextCursor: 0, terminal: true }),
    };
    const spy = vi.spyOn(ops, "createApiOpsClient").mockReturnValue(client as never);
    try {
      const outcome = await resumeAdminJobObservation(ctx).catch((error) => error);
      expect(client.execute).not.toHaveBeenCalled();
      expect(client.lookup).toHaveBeenCalled();
      if (state === "found") expect(outcome).toMatchObject(receipt.result);
      else if (state === "missing")
        expect(outcome).toMatchObject({
          name: "AdminJobFailure",
          message: "interrupted by restart",
        });
      else
        expect(outcome).toMatchObject({ reason: state === "grace" ? "transport" : "unavailable" });
    } finally {
      spy.mockRestore();
    }
  },
);

it("excludes a fresh watchdog 409 busy refusal from the budget and identifies its notice", async () => {
  const { countWatchdogRestarts } = await import("../operations-watchdog");
  const ctx = context();
  ctx.jobType = "service.restart";
  ctx.payload = { initiator: "watchdog", service: "photon" };
  const client = {
    execute: vi.fn().mockRejectedValue(new OpsClientError("busy", 409)),
    lookup: vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
  };
  await expect(
    executeAdminJobOperation(
      ctx,
      { kind: "service.restart", serviceId: "photon" },
      "admin-job.service.restart",
      { client: client as never, durableIdentity: "photon" },
    ),
  ).rejects.toMatchObject({ name: "ApiOpsError", errorClass: "busy" });
  expect(client.execute).toHaveBeenCalledOnce();
  expect(Object.values(readProjection(ctx.protocol).operations)).toEqual([
    expect.objectContaining({ phase: "refused", terminal: true, errorClass: "busy" }),
  ]);
  expect(countWatchdogRestarts([{ id: ctx.jobId, protocol: ctx.protocol }])).toEqual({
    counted: 0,
    busyJobIds: [ctx.jobId],
  });
});
