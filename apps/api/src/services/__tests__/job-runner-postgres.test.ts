import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpsJobStatus, OpsOperation } from "@openmapx/core/ops";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schema";
import { processLogger } from "../../process-logger";
import type { ApiJobChildAttempt } from "../admin-job-parent";
import type { JobContext } from "../job-runner";
import type { ApiOpsClient } from "../ops-client";

const state = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof drizzle<typeof schema>>,
  client: null as unknown as ApiOpsClient,
  /** How many agent clients the code under test asked for. */
  opsClients: 0,
}));
vi.mock("../../db", () => ({
  get db() {
    return state.db;
  },
}));
vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient: () => {
    state.opsClients += 1;
    return state.client;
  },
}));
const { jobRunner } = await import("../job-runner");
const {
  claimAdminJob,
  hasUnsettledManagedOperation,
  noUnsettledManagedOperation,
  renewAdminJobClaim,
  readJobExecution,
  JobOwnershipLost,
} = await import("../admin-job-state");
const { executeAdminJobOperation, prepareAdminJobOperationRoot, readProjection } = await import(
  "../admin-job-ops"
);
const { jobEventBus } = await import("../job-events");
const { OpsClientError } = await import("@openmapx/core/ops");
const { adminJob, adminJobLog } = schema;
const runner = jobRunner as unknown as {
  executeJob(...args: unknown[]): Promise<void>;
  launchJob(...args: unknown[]): Promise<void>;
};

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw Error("Missing fixture value");
  return value;
}
function checkedCheckpoint(
  job: { result: unknown; protocol: unknown } | undefined,
): Record<string, unknown> & { operations: ReturnType<typeof readProjection> } {
  const value = job?.result;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Missing fixture checkpoint");
  return { ...value, operations: readProjection(job.protocol, value) };
}
// Explicit opt-in connection supplied only after the task launcher verifies the
// synthetic container's exact ID/owner. No migrations or table-wide cleanup.
describe.skipIf(
  !process.env.OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL &&
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1",
)("admin job PostgreSQL ownership/recovery", () => {
  let client: ReturnType<typeof postgres>;
  let root: string;
  const ids: string[] = [];
  beforeAll(async () => {
    holdPump();
    const connectionUrl = process.env.OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL;
    if (!connectionUrl) throw new Error("Explicit synthetic DB required");
    client = postgres(connectionUrl, {
      max: 4,
      connection: { statement_timeout: 5000 },
    });
    state.db = drizzle(client, { schema });
    const active = await state.db
      .select()
      .from(adminJob)
      .where(inArray(adminJob.status, ["queued", "running", "cancel_pending"]));
    expect(active).toEqual([]); // Never adopt another fixture's work.
    root = await mkdtemp(join(tmpdir(), "task022-fix1-"));
    const tokenFile = join(root, "api-token");
    await writeFile(tokenFile, Buffer.alloc(32, 7).toString("base64url"), { mode: 0o600 });
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", tokenFile);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    // The pump stays held across the whole file, with no await between the
    // restore and the new spy. A pump timer one case scheduled would
    // otherwise fire between cases, and a real pump keeps reading queued rows
    // until none is left: it claims the next case's jobs and, with no
    // handler registered here, fails them at once.
    holdPump();
    vi.useRealTimers();
    if (ids.length) await state.db.delete(adminJob).where(inArray(adminJob.id, ids.splice(0)));
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await client?.end({ timeout: 2 });
    if (root) await rm(root, { recursive: true });
    vi.unstubAllEnvs();
  });
  async function seed(
    type: (typeof adminJob.$inferInsert)["type"] = "data.operation.run",
    result: Record<string, unknown> = {},
    status: (typeof adminJob.$inferInsert)["status"] = "running",
  ) {
    const id = randomUUID();
    ids.push(id);
    const execution = { owner: randomUUID(), version: 1 };
    // A fixture's recorded agent operations belong in the protocol column.
    const { operations, ...rest } = result;
    const [job] = await state.db
      .insert(adminJob)
      .values({
        id,
        type,
        status,
        payload: {},
        result: rest,
        protocol: { execution, ...(operations ? { operations } : {}) },
      })
      .returning();
    return required(job);
  }
  const row = async (id: string) =>
    required((await state.db.select().from(adminJob).where(eq(adminJob.id, id)))[0]);
  const run = (job: typeof adminJob.$inferSelect, observe = false) =>
    runner.executeJob(
      job.id,
      job.type,
      {},
      job.result,
      job.protocol,
      new AbortController().signal,
      observe,
    );
  const holdPump = () =>
    vi.spyOn(jobRunner as unknown as { pump(): Promise<void> }, "pump").mockResolvedValue();
  it("wakes the API worker for a host extension request committed by another process", async () => {
    const wake = vi.spyOn(jobRunner, "wake");
    const controller = new AbortController();
    controller.abort();
    await jobRunner.reconcile();
    expect(wake).not.toHaveBeenCalled();
    const job = await seed("integration.reload", {}, "queued");
    await jobRunner.reconcile({}, controller.signal);
    expect(wake).not.toHaveBeenCalled();
    await jobRunner.reconcile();
    expect(wake).toHaveBeenCalledTimes(1);
    // Only the ordinary pump may claim it. Reconciliation never dispatches a
    // fresh request as though it were a resumed, interrupted job.
    expect((await row(job.id)).status).toBe("queued");
    await state.db.update(adminJob).set({ status: "succeeded" }).where(eq(adminJob.id, job.id));
    await jobRunner.reconcile();
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("wakes the API worker for any job a serve-only API process queued", async () => {
    const wake = vi.spyOn(jobRunner, "wake");
    // A request to a serve-only process, whose own runner never pumps.
    const job = await seed("integration.reload", {}, "queued");
    await jobRunner.reconcile();
    expect(wake).toHaveBeenCalledTimes(1);
    expect((await row(job.id)).status).toBe("queued");
    // A host's receipt of its own work is never claimed, so it wakes nothing.
    await state.db.update(adminJob).set({ status: "succeeded" }).where(eq(adminJob.id, job.id));
    await seed("backup.schedule.run", {}, "queued");
    await jobRunner.reconcile();
    expect(wake).toHaveBeenCalledTimes(1);
  });

  const jobsMarked = async (marker: string) => {
    const found = await state.db
      .select()
      .from(adminJob)
      .where(sql`${adminJob.payload}->>'admissionMarker' = ${marker}`);
    ids.push(...found.map((job) => job.id));
    return found;
  };
  // An update check's payload is exactly this and carries no marker, so a case
  // finds the checks it made as the ones that were not there before it.
  const CHECK = { operation: "check" } as const;
  const updateChecks = async () =>
    new Set(
      (
        await state.db
          .select({ id: adminJob.id })
          .from(adminJob)
          .where(eq(adminJob.type, "system.update"))
      ).map((job) => job.id),
    );
  const checksAfter = async (before: ReadonlySet<string>) => {
    const found = [...(await updateChecks())].filter((id) => !before.has(id));
    ids.push(...found);
    return found;
  };
  /** An agent client that fails every request, as an unreachable agent does. */
  const unreachableAgent = () =>
    new Proxy({} as ApiOpsClient, {
      get(_target, member) {
        if (member === "then") return undefined;
        throw Error("Agent unreachable in this fixture");
      },
    });
  const forgedUpdatePayloads = [
    [
      "a guarded release apply",
      {
        operation: "apply",
        workflow: "guarded-release",
        createBackup: false,
        releaseId: "forged-release",
        expectedDigest: "a".repeat(64),
      },
    ],
    ["an update finish", { operation: "finish" }],
    ["an update revert", { operation: "revert", updateId: "00000000-0000-4000-8000-000000000000" }],
    [
      "a check carrying a release",
      { operation: "check", releaseId: "forged-release", expectedDigest: "a".repeat(64) },
    ],
    ["a check carrying a request key", { operation: "check", idempotencyKey: "forged-key" }],
    ["no operation", {}],
  ] as const;

  it("admits a new update check once the previous one ends, with no retained request to replay", async () => {
    const before = await updateChecks();
    const first = await jobRunner.enqueue("system.update", { ...CHECK }, null);
    const { ActiveMaintenanceConflict } = await import("../active-maintenance-conflict");
    await expect(jobRunner.enqueue("system.update", { ...CHECK }, null)).rejects.toBeInstanceOf(
      ActiveMaintenanceConflict,
    );
    await state.db.update(adminJob).set({ status: "succeeded" }).where(eq(adminJob.id, first));
    const second = await jobRunner.enqueue("system.update", { ...CHECK }, null);
    expect(second).not.toBe(first);
    expect((await checksAfter(before)).sort()).toEqual([first, second].sort());
    expect((await row(second)).payload).toEqual(CHECK);
  });

  it.each(forgedUpdatePayloads)(
    "refuses %s before asking the agent or writing a job",
    async (_name, payload) => {
      const { UnsupportedSystemUpdateOperation } = await import("../system-update-request");
      const { UpdateOpenUnknown } = await import("../open-update-guard");
      const actor = randomUUID();
      state.client = unreachableAgent();
      const before = await updateChecks(),
        clients = state.opsClients;
      // Control: the same actor's plain check does reach the agent's open-update probe.
      await expect(jobRunner.enqueue("system.update", { ...CHECK }, actor)).rejects.toBeInstanceOf(
        UpdateOpenUnknown,
      );
      expect(state.opsClients).toBe(clients + 1);
      await expect(
        jobRunner.enqueue("system.update", structuredClone(payload), actor),
      ).rejects.toBeInstanceOf(UnsupportedSystemUpdateOperation);
      // A caller's transaction receives no insert either.
      const insert = vi.fn();
      await expect(
        jobRunner.enqueue("system.update", structuredClone(payload), actor, {
          insert,
        } as unknown as Parameters<typeof jobRunner.enqueue>[3]),
      ).rejects.toBeInstanceOf(UnsupportedSystemUpdateOperation);
      expect(insert).not.toHaveBeenCalled();
      expect(state.opsClients).toBe(clients + 1);
      expect(await checksAfter(before)).toEqual([]);
    },
  );

  it("fails an interrupted update check on restart, which frees the slot for the next check", async () => {
    state.client = unreachableAgent();
    const before = await updateChecks();
    const interrupted = await jobRunner.enqueue("system.update", { ...CHECK }, null);
    await state.db
      .update(adminJob)
      .set({ status: "running", protocol: { execution: { owner: randomUUID(), version: 1 } } })
      .where(eq(adminJob.id, interrupted));
    const { ActiveMaintenanceConflict } = await import("../active-maintenance-conflict");
    await expect(jobRunner.enqueue("system.update", { ...CHECK }, null)).rejects.toBeInstanceOf(
      ActiveMaintenanceConflict,
    );
    await jobRunner.initialize();
    const failed = await row(interrupted);
    expect(failed).toMatchObject({
      status: "failed",
      error: "interrupted by restart",
      finishedAt: expect.any(Date),
    });
    expect(failed.result).not.toHaveProperty("observation");
    const next = await jobRunner.enqueue("system.update", { ...CHECK }, null);
    expect((await row(next)).status).toBe("queued");
    expect((await checksAfter(before)).sort()).toEqual([interrupted, next].sort());
  });

  it.each(["system.update", "system.diagnostics.collect"] as const)(
    "two concurrent %s requests create exactly one job",
    async (type) => {
      const admissionMarker = randomUUID();
      const before = await updateChecks();
      const payload = () => (type === "system.update" ? { ...CHECK } : { admissionMarker });
      const outcomes = await Promise.allSettled([
        jobRunner.enqueue(type, payload(), null),
        jobRunner.enqueue(type, payload(), null),
      ]);
      const created =
        type === "system.update"
          ? await checksAfter(before)
          : (await jobsMarked(admissionMarker)).map((job) => job.id);
      expect(created).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const rejected = outcomes.find((outcome) => outcome.status === "rejected");
      const { ActiveMaintenanceConflict } = await import("../active-maintenance-conflict");
      expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(
        ActiveMaintenanceConflict,
      );
    },
  );

  it("reconciles a direct cancellation before admission but keeps unknown children pending", async () => {
    jobRunner.register("data.operation.run", async () => {
      throw Error("Unexpected dispatch");
    });
    const data = await seed("data.operation.run", {}, "cancel_pending");
    const uncertain = await seed(
      "data.operation.run",
      { _dataExecutions: [{ state: "running" }] },
      "cancel_pending",
    );
    await jobRunner.reconcile();
    expect((await row(data.id)).status).toBe("cancelled");
    expect((await row(uncertain.id)).status).toBe("cancel_pending");
  });

  it.each(["admitted", "missing", "cancel"] as const)(
    "resumes a direct data job from its private checkpoint (%s)",
    async (mode) => {
      const job = await seed();
      const { handleDataOperationJob } = await import("../admin-job-handlers");
      jobRunner.register(job.type, handleDataOperationJob);
      const payload = { operation: "download-fonts", version: 1, input: {} };
      const before = state.opsClients;
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("Lost admission reply"));
      await runner.executeJob(
        job.id,
        job.type,
        payload,
        {},
        job.protocol,
        new AbortController().signal,
      );
      const pending = await row(job.id);
      expect(pending.status).toBe("running");
      const { jobCheckpoint } = await import("../admin-job-state");
      const checkpoint = jobCheckpoint(pending.result, pending.protocol);
      const [saved] = checkpoint?._dataExecutions as Record<string, unknown>[];
      expect(saved).toMatchObject({ state: "attempted" });
      fetch.mockClear();
      const missing = () =>
        Response.json(
          { error: "Execution identity is unknown", code: "DATA_EXECUTION_NOT_FOUND" },
          { status: 404 },
        );
      if (mode === "cancel") {
        const deadlineAt = Number(saved?.deadlineAt);
        fetch.mockImplementation(async (url) => {
          if (!String(url).includes("/executions/by-key/")) throw Error("Unexpected request");
          return Date.now() >= deadlineAt
            ? Response.json({ error: "Expired", code: "DATA_EXECUTION_EXPIRED" }, { status: 404 })
            : missing();
        });
        expect(await jobRunner.requestCancellation(job.id)).toBe("pending");
        expect((await row(job.id)).status).toBe("cancel_pending");
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(deadlineAt + 1);
        await jobRunner.reconcile();
        expect((await row(job.id)).status).toBe("cancelled");
        const lookup = [
          expect.stringContaining(String(saved?.operationKey)),
          expect.objectContaining({ method: "GET" }),
        ];
        expect(fetch.mock.calls).toEqual([lookup, lookup]);
        return;
      }
      if (mode === "missing") fetch.mockImplementationOnce(async () => missing());
      fetch.mockImplementationOnce(async () =>
        Response.json(
          {
            operationKey: saved?.operationKey,
            fingerprint: saved?.fingerprint,
            kind: "download-fonts",
            id: randomUUID(),
            admittedAt: Date.now(),
            deadlineAt: saved?.deadlineAt,
            status: "succeeded",
            publication: "committed",
            cancellationRequestedAt: null,
            progress: 1,
            diagnostics: { tail: [], truncated: false },
          },
          { status: mode === "admitted" ? 200 : 202 },
        ),
      );
      await runner.executeJob(
        job.id,
        job.type,
        payload,
        checkpoint,
        pending.protocol,
        new AbortController().signal,
        true,
      );
      expect(fetch).toHaveBeenCalledTimes(mode === "admitted" ? 1 : 2);
      if (mode === "missing")
        expect(fetch).toHaveBeenLastCalledWith(
          expect.stringContaining("/executions"),
          expect.objectContaining({
            method: "POST",
            body: expect.stringContaining(String(saved?.operationKey)),
          }),
        );
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining(String(saved?.operationKey)),
        expect.objectContaining({ method: "GET" }),
      );
      expect(await row(job.id)).toMatchObject({
        status: "succeeded",
        progress: 100,
        result: { operation: "download-fonts" },
      });
      expect((await row(job.id)).result).not.toHaveProperty("_dataExecutions");
      expect(state.opsClients).toBe(before);
    },
  );

  it("only allows queued integration reloads to be canceled", async () => {
    const queued = await seed("integration.reload", {}, "queued");
    expect(await jobRunner.requestCancellation(queued.id)).toBe(true);
    const running = await seed("integration.reload");
    expect(await jobRunner.requestCancellation(running.id)).toBe("running-reload");
    expect((await row(running.id)).status).toBe("running");
    const { listActivityJobs, getActivityJob } = await import("../activity-jobs");
    const list = await listActivityJobs({ source: "application", limit: 10, offset: 0 });
    expect(list.jobs.find((job) => job.id === running.id)?.cancelable).toBe(false);
    expect((await getActivityJob(running.id, "application"))?.cancelable).toBe(false);
  });

  it("releases diagnostics only after the abandoned claim expires", async () => {
    const job = await seed("system.diagnostics.collect");
    const claimed = required(await claimAdminJob(job));
    await jobRunner.reconcile();
    expect((await row(job.id)).status).toBe("running");
    await state.db
      .update(adminJob)
      .set({ protocol: { ...claimed.protocol, observationLeaseUntil: "2020-01-01T00:00:00.000Z" } })
      .where(eq(adminJob.id, job.id));
    await jobRunner.reconcile();
    expect((await row(job.id)).status).toBe("failed");
    expect(await jobRunner.findActive("system.diagnostics.collect")).toBeNull();
  });

  it("serializes diagnostics requests until the active diagnostics job is terminal", async () => {
    const admissionMarker = randomUUID();
    const first = await jobRunner.enqueue("system.diagnostics.collect", { admissionMarker }, null);
    await expect(
      jobRunner.enqueue("system.diagnostics.collect", { admissionMarker }, null),
    ).rejects.toThrow(/already active/);
    await state.db.update(adminJob).set({ status: "cancel_pending" }).where(eq(adminJob.id, first));
    await expect(
      jobRunner.enqueue("system.diagnostics.collect", { admissionMarker }, null),
    ).rejects.toThrow(/already active/);
    for (const terminal of ["succeeded", "failed", "cancelled"] as const) {
      await state.db.update(adminJob).set({ status: terminal }).where(eq(adminJob.id, first));
      const next = await jobRunner.enqueue("system.diagnostics.collect", { admissionMarker }, null);
      await state.db.update(adminJob).set({ status: terminal }).where(eq(adminJob.id, next));
    }
    expect((await jobsMarked(admissionMarker)).length).toBe(4);
  });

  it("admits an update check beside queued, running and cancelling diagnostics", async () => {
    const admissionMarker = randomUUID();
    const before = await updateChecks();
    try {
      const diagnostics = await jobRunner.enqueue(
        "system.diagnostics.collect",
        { admissionMarker },
        null,
      );
      for (const status of ["queued", "running", "cancel_pending"] as const) {
        await state.db.update(adminJob).set({ status }).where(eq(adminJob.id, diagnostics));
        const check = await jobRunner.enqueue("system.update", { ...CHECK }, null);
        await state.db.update(adminJob).set({ status: "succeeded" }).where(eq(adminJob.id, check));
      }
    } finally {
      await jobsMarked(admissionMarker);
      await checksAfter(before);
    }
    expect(await jobsMarked(admissionMarker)).toHaveLength(1);
    expect(await checksAfter(before)).toHaveLength(3);
  });

  it("does not serialize other job types behind an active update", async () => {
    const admissionMarker = randomUUID();
    const before = await updateChecks();
    await jobRunner.enqueue("system.update", { ...CHECK }, null);
    const others = await Promise.all([
      jobRunner.enqueue("integration.reload", { admissionMarker }, null),
      jobRunner.enqueue("integration.reload", { admissionMarker }, null),
      jobRunner.enqueue("data.operation.run", { admissionMarker }, null),
    ]);
    expect(new Set(others).size).toBe(3);
    expect(await jobsMarked(admissionMarker)).toHaveLength(3);
    expect(await checksAfter(before)).toHaveLength(1);
  });

  const hostRun = (admissionMarker: string) =>
    state.db
      .insert(adminJob)
      .values({
        type: "backup.schedule.run",
        status: "running",
        startedAt: new Date(),
        payload: { slot: new Date().toISOString(), admissionMarker },
      })
      .onConflictDoNothing()
      .returning();

  /** A restart `openmapx services recover-due` records while it runs on the host. */
  const watchdogRestart = async () => {
    const [job] = await state.db
      .insert(adminJob)
      .values({
        type: "service.restart",
        status: "running",
        startedAt: new Date(),
        payload: { service: "photon", initiator: "watchdog", containerId: "a".repeat(64) },
      })
      .returning();
    if (!job) throw new Error("no receipt");
    ids.push(job.id);
    return job;
  };

  it.each([
    ["a queued scheduled backup", () => seed("backup.schedule.run", {}, "queued")],
    ["a running scheduled backup", () => seed("backup.schedule.run", {}, "running")],
    ["a running watchdog restart", watchdogRestart],
  ] as const)("leaves %s to the host", async (_label, create) => {
    const job = await create();
    await expect(
      jobRunner.enqueue(job.type, job.payload as Record<string, unknown>, null),
    ).rejects.toThrow(/host/);
    await expect(jobRunner.requestCancellation(job.id)).resolves.toBe("host-owned");
    // Let the real pump inspect this fixture once. Restore the suite's hold
    // before another case can enqueue work.
    const target = jobRunner as unknown as { pump(): Promise<void> };
    vi.mocked(target.pump).mockRestore();
    const pump = vi.spyOn(target, "pump");
    try {
      await jobRunner.initialize();
      expect(pump).toHaveBeenCalledOnce();
      await pump.mock.results[0]?.value;
      await jobRunner.reconcile();
      expect(await row(job.id)).toEqual(job);
    } finally {
      pump.mockRestore();
      holdPump();
    }
  });

  it("refuses update writes as unsupported, not busy, while a scheduled backup holds the slot", async () => {
    const admissionMarker = randomUUID();
    const before = await updateChecks();
    await hostRun(admissionMarker);
    const { UnsupportedSystemUpdateOperation } = await import("../system-update-request");
    for (const operation of ["apply", "finish"])
      await expect(jobRunner.enqueue("system.update", { operation }, null)).rejects.toBeInstanceOf(
        UnsupportedSystemUpdateOperation,
      );
    expect(await hostRun(admissionMarker)).toHaveLength(0);
    expect(await jobsMarked(admissionMarker)).toHaveLength(1);
    expect(await checksAfter(before)).toEqual([]);
  });

  it.each([
    ["diagnostics", "after"],
    ["diagnostics", "before"],
    ["an update check", "after"],
    ["an update check", "before"],
  ] as const)("admits %s beside a scheduled backup, enqueued %s it", async (reader, order) => {
    const admissionMarker = randomUUID();
    const before = await updateChecks();
    const enqueueBackup = () => hostRun(admissionMarker);
    const enqueueReader = () =>
      reader === "diagnostics"
        ? jobRunner.enqueue("system.diagnostics.collect", { admissionMarker }, null)
        : jobRunner.enqueue("system.update", { ...CHECK }, null);
    try {
      if (order === "after") {
        await enqueueBackup();
        await enqueueReader();
      } else {
        await enqueueReader();
        await enqueueBackup();
      }
    } finally {
      // Registers every job this case made for removal, whatever happened.
      await jobsMarked(admissionMarker);
      await checksAfter(before);
    }
    expect((await jobsMarked(admissionMarker)).length + (await checksAfter(before)).length).toBe(2);
  });

  it("admits one copy at a time, beside a scheduled backup", async () => {
    const admissionMarker = randomUUID();
    await jobRunner.enqueue("backup.copy.run", { name: "older", admissionMarker }, null);
    await expect(
      jobRunner.enqueue("backup.copy.run", { name: "nightly", admissionMarker }, null),
    ).rejects.toThrow(/already active/);
    await hostRun(admissionMarker);
    expect(await jobsMarked(admissionMarker)).toHaveLength(2);
  });

  it("answers a retained copy request that meets an active copy as an active-maintenance conflict", async () => {
    const admissionMarker = randomUUID();
    const actor = `synthetic-${admissionMarker}`;
    // Not an administrator: deleting the last one is refused, and the
    // database records only who requested the job.
    await state.db.insert(schema.user).values({
      id: actor,
      email: `${actor}@example.test`,
      name: "Synthetic requester",
      role: "user",
    });
    try {
      await jobRunner.enqueue("backup.copy.run", { name: "older", admissionMarker }, null);
      const { ActiveMaintenanceConflict } = await import("../active-maintenance-conflict");
      await expect(
        jobRunner.enqueueMaintenance(
          "backup.copy.run",
          { name: "nightly", admissionMarker },
          actor,
          `copy-request-${admissionMarker}`,
        ),
      ).rejects.toBeInstanceOf(ActiveMaintenanceConflict);
      expect(await jobsMarked(admissionMarker)).toHaveLength(1);
    } finally {
      await jobsMarked(admissionMarker);
      await state.db.delete(schema.user).where(eq(schema.user.id, actor));
    }
  });

  it("rejects a resumed old owner's log before insert/publication and stops forward work", async () => {
    const job = await seed("integration.reload");
    const ready = Promise.withResolvers<JobContext>();
    const resume = Promise.withResolvers<void>();
    const after = vi.fn();
    jobRunner.register(job.type, async (ctx) => {
      ready.resolve(ctx);
      await resume.promise;
      await ctx.log("stale");
      after();
      return {};
    });
    const logs: unknown[] = [];
    const stop = jobEventBus.subscribe(job.id, ({ event }) => {
      if (event.type === "log") logs.push(event);
    });
    const running = run(job);
    const ctx = await ready.promise;
    await claimAdminJob(job);
    resume.resolve();
    await running;
    stop();
    expect(await state.db.select().from(adminJobLog).where(eq(adminJobLog.jobId, job.id))).toEqual(
      [],
    );
    expect(logs).toEqual([]);
    expect(after).not.toHaveBeenCalled();
    expect(ctx.signal.aborted).toBe(true);
  });

  it("publishes a source event once when its atomic insert is deduplicated", async () => {
    const job = await seed("integration.reload");
    jobRunner.register(job.type, async (ctx) => {
      await ctx.log("once", "stdout", `${job.id}:event`);
      await ctx.log("once", "stdout", `${job.id}:event`);
      return {};
    });
    const logs: unknown[] = [];
    const stop = jobEventBus.subscribe(job.id, ({ event }) => {
      if (event.type === "log") logs.push(event);
    });
    await run(job);
    stop();
    expect(
      await state.db.select().from(adminJobLog).where(eq(adminJobLog.jobId, job.id)),
    ).toHaveLength(1);
    expect(logs).toHaveLength(1);
  });

  it("keeps the lines of agent operations whose cursors coincide, in the order written", async () => {
    const job = await seed("integration.reload");
    jobRunner.register(job.type, async (ctx) => {
      await ctx.log("first operation", "stdout", "ops:job1_first:1");
      await ctx.log("local");
      await ctx.log("second operation", "stderr", "ops:job1_second:1");
      return {};
    });
    const published: unknown[] = [];
    const stop = jobEventBus.subscribe(job.id, ({ event }) => {
      if (event.type === "log") published.push({ seq: event.seq, line: event.line });
    });
    await run(job);
    stop();
    const lines = await state.db
      .select({ seq: adminJobLog.seq, line: adminJobLog.line })
      .from(adminJobLog)
      .where(eq(adminJobLog.jobId, job.id))
      .orderBy(adminJobLog.seq);
    expect(lines).toEqual([
      { seq: 0, line: "first operation" },
      { seq: 1, line: "local" },
      { seq: 2, line: "second operation" },
    ]);
    expect(published).toEqual(lines);
  });

  it("rechecks ownership after waiting behind a concurrent replacement's row lock", async () => {
    const job = await seed("integration.reload");
    const ready = Promise.withResolvers<JobContext>();
    const resume = Promise.withResolvers<void>();
    jobRunner.register(job.type, async (ctx) => {
      ready.resolve(ctx);
      await resume.promise;
      await ctx.log("blocked stale log");
      return {};
    });
    const running = run(job);
    await ready.promise;
    const locked = Promise.withResolvers<number>();
    const commit = Promise.withResolvers<void>();
    const replacement = client.begin(async (tx) => {
      await tx`UPDATE admin_job SET protocol = protocol || ${JSON.stringify({ execution: { owner: randomUUID(), version: 2 } })}::jsonb WHERE id = ${job.id}`;
      const [backend] = await tx`SELECT pg_backend_pid() AS pid`;
      locked.resolve(required(backend).pid);
      await commit.promise;
    });
    const pid = await locked.promise;
    try {
      resume.resolve();
      await vi.waitFor(
        async () => {
          const [waiting] =
            await client`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`;
          expect(waiting?.n).toBe(1);
        },
        { timeout: 2000, interval: 10 },
      );
    } finally {
      commit.resolve();
      await replacement;
      await running;
    }
    expect(await state.db.select().from(adminJobLog).where(eq(adminJobLog.jobId, job.id))).toEqual(
      [],
    );
  });

  it("preserves a renewed live lease through checkpoints and rejects a stale due-row claim", async () => {
    const job = await seed("integration.reload");
    const claimed = await claimAdminJob(job);
    const ready = Promise.withResolvers<JobContext>();
    const resume = Promise.withResolvers<void>();
    jobRunner.register(job.type, async (ctx) => {
      ready.resolve(ctx);
      await resume.promise;
      return {};
    });
    if (!claimed) throw new Error("Missing claim");
    const work = run(claimed);
    const ctx = await ready.promise;
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    try {
      vi.setSystemTime(start + 40_000);
      await renewAdminJobClaim(job.id, ctx.execution);
      const live = (await row(job.id)).protocol as Record<string, unknown>;
      await ctx.checkpoint({ phase: "still working" });
      expect((await row(job.id)).protocol).toHaveProperty(
        "observationLeaseUntil",
        live.observationLeaseUntil,
      );
      vi.setSystemTime(start + 65_000); // Original snapshot expired, renewed owner is live.
      expect(await claimAdminJob(claimed, {}, true)).toBeUndefined();
      expect(readJobExecution((await row(job.id)).protocol)).toEqual(ctx.execution);
      vi.setSystemTime(start + 105_000);
      await expect(renewAdminJobClaim(job.id, ctx.execution)).rejects.toBeInstanceOf(
        JobOwnershipLost,
      );
    } finally {
      resume.resolve();
      await work;
    }
  });

  it.each([
    ["pending", false],
    ["finalization", false],
    ["pending", true],
    ["finalization", true],
  ] as const)(
    "recovers a %s write outage without restart or another POST (backendFailed=%s)",
    async (failure, backendFailed) => {
      const job = await seed();
      const claimed = await claimAdminJob(job);
      let offline = false;
      const update = state.db.update.bind(state.db);
      vi.spyOn(state.db, "update").mockImplementation((...args) => {
        if (offline) throw new Error("synthetic database unavailable");
        return update(...args);
      });
      const key = "opk1_fixround1recover12";
      const opId = "job1_fixround1recover12";
      const terminal: OpsJobStatus = {
        version: 1,
        admittedAt: Date.now(),
        deadlineAt: Date.now() + 300000,
        fingerprint: "a".repeat(64),
        operationId: opId,
        operationKey: key,
        kind: "service.logs.follow",
        resourceId: "nightly",
        ...(backendFailed
          ? {
              state: "failed",
              errorClass: "runtime",
              failureResult: {
                diagnostics: {
                  truncated: false,
                  tail: [{ stream: "stderr", message: "retained failure" }],
                },
              },
            }
          : { state: "succeeded", result: { lines: "nightly".length, truncated: false } }),
        submittedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const execute = vi.fn(
        async (
          _operation: OpsOperation,
          options: NonNullable<Parameters<ApiOpsClient["execute"]>[1]>,
        ) => {
          if (!options.operationKey || !options.execution)
            throw Error("Missing durable fixture root");
          terminal.operationKey = options.operationKey;
          terminal.deadlineAt = options.execution.requestedDeadlineAt;
          return {
            execution: "async",
            kind: "service.logs.follow",
            operationId: opId,
            operationKey: terminal.operationKey,
            fingerprint: terminal.fingerprint,
            deadlineAt: terminal.deadlineAt,
            state: "queued",
          };
        },
      );
      const status = vi.fn(async () => {
        offline = true;
        if (failure === "pending") throw new OpsClientError("authorization");
        return terminal;
      });
      state.client = {
        execute,
        status,
        events: vi.fn().mockResolvedValue({
          version: 1,
          operationId: opId,
          events: [],
          nextCursor: 0,
          terminal: true,
          truncated: false,
        }),
        cancel: vi.fn(),
        lookup: vi.fn().mockResolvedValue(terminal),
      } as unknown as ApiOpsClient;
      jobRunner.register(job.type, async (ctx) => {
        await executeAdminJobOperation(
          ctx,
          { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: "nightly" },
          "admin-job.networks.remove",
          { client: state.client, operationKey: key },
        );
        return { lines: "nightly".length, truncated: false };
      });
      const outcomes: string[] = [];
      const stop = jobEventBus.subscribe(job.id, ({ event }) => {
        if (event.type === "status") outcomes.push(event.status);
      });
      const errors = vi.spyOn(processLogger, "error").mockImplementation(() => undefined);
      await runner.launchJob(claimed);
      offline = false;
      expect((await row(job.id)).status).toBe("running");
      expect(outcomes).not.toContain("failed");
      expect(outcomes).not.toContain("cancelled");
      status.mockResolvedValue(terminal);
      // The abandoned claim must become due without initialize() or an unknown write.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 65_000);
      await jobRunner.reconcile();
      expect((await row(job.id)).status).toBe(backendFailed ? "failed" : "succeeded");
      if (backendFailed)
        expect((await row(job.id)).result).toHaveProperty(
          "diagnostics.tail.0.message",
          "retained failure",
        );
      expect(
        execute.mock.calls.filter(([operation]) => operation.kind === "service.logs.follow"),
      ).toHaveLength(1);
      expect(state.client.cancel).not.toHaveBeenCalled();
      if (!backendFailed) expect(outcomes).not.toContain("failed");
      expect(outcomes).not.toContain("cancelled");
      stop();
      errors.mockRestore();
    },
  );

  it("never converts repeated success-finalization outages into a handler failure", async () => {
    const job = await seed();
    const claimed = await claimAdminJob(job);
    let failures = 0;
    const update = state.db.update.bind(state.db);
    vi.spyOn(state.db, "update").mockImplementation((...args) => {
      if (failures-- > 0) throw new Error("synthetic DB outage");
      return update(...args);
    });
    jobRunner.register(job.type, async () => {
      failures = 2;
      return { completed: true };
    });
    vi.spyOn(processLogger, "error").mockImplementation(() => undefined);
    await runner.launchJob(claimed);
    expect((await row(job.id)).status).toBe("running");
  });

  describe.each(["system.diagnostics", "service.logs.follow"] as const)(
    "cancellation of a running %s operation",
    (kind) => {
      const key = "opk1_readcancelsettle1234";
      const operationId = "job1_readcancelsettle1234";
      const diagnostics = { truncated: false, tail: [{ stream: "stderr", message: "retained" }] };
      async function seedObserved(status: "running" | "cancel_pending") {
        const job = await seed(
          "configuration.apply",
          {
            observation: {
              state: "unknown",
              reason: "transport",
              nextCheckAt: new Date(0).toISOString(),
            },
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
          },
          status,
        );
        jobRunner.register(job.type, async () => {
          throw Error("A canceled job must not run its handler");
        });
        return job;
      }
      const agentStatus = (state: string) => ({
        version: 1,
        kind,
        operationKey: key,
        operationId,
        state,
        ...(state === "failed"
          ? {
              errorClass: "runtime",
              terminationRequestedAt: new Date().toISOString(),
              diagnostics,
            }
          : {}),
      });

      it.each([false, true])(
        "settles canceled once the agent reports it stopped (reconcile=%s)",
        async (reconcile) => {
          const job = await seedObserved(reconcile ? "cancel_pending" : "running");
          state.client = {
            status: vi.fn().mockResolvedValue(agentStatus("failed")),
            cancel: vi.fn(),
            lookup: vi.fn(),
          } as unknown as ApiOpsClient;
          const events: unknown[] = [];
          const stop = jobEventBus.subscribe(job.id, ({ event }) => {
            if (event.type === "status" && event.status === "cancelled") events.push(event.result);
          });
          if (reconcile) await jobRunner.reconcile();
          else expect(await jobRunner.cancel(job.id)).toBe(true);
          stop();
          const finished = await row(job.id);
          expect(finished.status).toBe("cancelled");
          expect(finished.finishedAt).not.toBeNull();
          expect(finished.result).not.toHaveProperty("observation");
          expect(finished.result).toHaveProperty("diagnostics", diagnostics);
          expect(checkedCheckpoint(finished).operations.operations[key]).toMatchObject({
            terminal: true,
            phase: "terminal",
            errorClass: "runtime",
          });
          expect(events).toEqual([expect.objectContaining({ diagnostics })]);
          expect(state.client.cancel).not.toHaveBeenCalled();
        },
      );

      it("stays cancel_pending while the agent may still run it", async () => {
        const job = await seedObserved("running");
        state.client = {
          status: vi.fn().mockResolvedValue(agentStatus("termination_pending")),
          cancel: vi.fn().mockResolvedValue(agentStatus("termination_pending")),
          lookup: vi.fn(),
        } as unknown as ApiOpsClient;
        expect(await jobRunner.cancel(job.id)).toBe(false);
        const pending = await row(job.id);
        expect(pending.status).toBe("cancel_pending");
        expect(pending.finishedAt).toBeNull();
        expect(checkedCheckpoint(pending).operations.operations[key]).toMatchObject({
          terminal: false,
          phase: "observing",
        });
        expect(state.client.cancel).toHaveBeenCalledTimes(1);
      });
    },
  );

  async function checkpointContexts(job: typeof adminJob.$inferSelect, n = 2) {
    const found: JobContext[] = [],
      ready = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    jobRunner.register(job.type, async (ctx) => {
      found.push(ctx);
      if (found.length === n) ready.resolve();
      await release.promise;
      throw new (await import("../admin-job-failure")).JobObservationPending("transport");
    });
    const runs = Array.from({ length: n }, () => run(job));
    await ready.promise;
    return {
      contexts: found,
      finish: async () => {
        release.resolve();
        await Promise.all(runs);
      },
    };
  }
  function successfulClient() {
    const statuses = new Map<string, OpsJobStatus>();
    let mutations = 0;
    const execute = vi.fn(
      async (
        operation: OpsOperation,
        options: NonNullable<Parameters<ApiOpsClient["execute"]>[1]>,
      ) => {
        if (operation.kind !== "service.logs.follow" || !options.operationKey || !options.execution)
          throw Error("Unsupported fixture operation");
        mutations++;
        const id = `job1_${randomUUID().replaceAll("-", "")}`,
          at = Date.now();
        const status: OpsJobStatus = {
          version: 1,
          kind: operation.kind,
          operationId: id,
          operationKey: options.operationKey,
          resourceId: operation.serviceId,
          state: "succeeded",
          admittedAt: at,
          deadlineAt: options.execution.requestedDeadlineAt,
          fingerprint: "a".repeat(64),
          result: { lines: operation.serviceId.length, truncated: false },
          submittedAt: new Date(at).toISOString(),
          updatedAt: new Date(at).toISOString(),
        };
        statuses.set(id, status);
        return { execution: "async", ...status, state: "queued" };
      },
    );
    const client = {
      execute,
      status: vi.fn(async (_kind: string, id: string) => {
        const value = statuses.get(id);
        if (!value) throw new OpsClientError("runtime");
        return value;
      }),
      lookup: vi.fn(async (_op: OpsOperation, key: string) => {
        const value = [...statuses.values()].find((s) => s.operationKey === key);
        if (!value) throw new OpsClientError("runtime");
        return value;
      }),
      events: vi.fn(async (id: string) => ({
        version: 2,
        operationId: id,
        terminal: true,
        events: [],
        nextCursor: 0,
        truncated: false,
      })),
      cancel: vi.fn(),
    } as unknown as ApiOpsClient;
    return { client, counts: () => ({ mutations }), statuses };
  }
  function retainedParent(id: string) {
    return {
      operationKey: `opk1_parent${id.replaceAll("-", "")}`,
      fingerprint: "b".repeat(64),
      deadlineAt: Date.now() + 3600_000,
    };
  }
  async function seedCapacity(count: number, mixed = false) {
    const job = await seed("integration.reload"),
      execution = required(readJobExecution(job.protocol));
    const parent = retainedParent(job.id),
      operations: ReturnType<typeof readProjection>["operations"] = {},
      steps: ReturnType<typeof readProjection>["steps"] = {};
    const { createControlRootOperationKey, controlTerminalReceiptDigest } = await import(
      "@openmapx/core/ops"
    );
    for (let n = 0; n < count; n++) {
      const address = `opk1_legacyfixture${String(n).padStart(16, "0")}`,
        deadlineAt = parent.deadlineAt;
      const key =
        mixed && n % 2 === 0
          ? address
          : createControlRootOperationKey({
              notAfter: deadlineAt,
              nonce: Buffer.from(n.toString(16).padStart(32, "0"), "hex"),
            });
      const operation = {
        kind: "service.logs.follow" as const,
        tail: 1,
        maxDurationSeconds: 30,
        serviceId: `old-${n}`,
      };
      const attempt: ApiJobChildAttempt | undefined =
        mixed && n % 2 === 0
          ? undefined
          : {
              version: 1,
              apiJobId: job.id,
              apiOwnerVersion: execution.version,
              parentOperationKey: parent.operationKey,
              parentFingerprint: parent.fingerprint,
              parentDeadlineAt: parent.deadlineAt,
              childOperationKey: key,
              childOperationFingerprint: (
                await import("@openmapx/core/ops")
              ).opsOperationFingerprint(operation),
              requestedDeadlineAt: deadlineAt,
              attemptId: randomUUID(),
            };
      const status = {
        version: 1 as const,
        operationId: `job1_fixture${String(n).padStart(16, "0")}`,
        operationKey: key,
        kind: operation.kind,
        resourceId: operation.serviceId,
        state: "succeeded" as const,
        result: { lines: operation.serviceId.length, truncated: false },
        admittedAt: deadlineAt - 3600_000,
        deadlineAt,
        fingerprint: "a".repeat(64),
        submittedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      operations[key] = {
        kind: operation.kind,
        operationKey: key,
        operationId: status.operationId,
        operation,
        attempt,
        phase: "terminal",
        terminal: true,
        result: status.result,
        fingerprint: status.fingerprint,
        deadlineAt,
        cursor: 0,
        events: 0,
        bytes: 0,
        truncated: false,
        ...(attempt
          ? {
              receiptDelivery: {
                terminalCopyId: randomUUID(),
                checkpointOwnerVersion: 1,
                terminalDigest: controlTerminalReceiptDigest(status),
                terminalReceipt: status,
              },
            }
          : {}),
      };
      if (attempt) steps[address] = { operationKey: key, requestedDeadlineAt: deadlineAt };
    }
    const result = {
      ...(job.result as Record<string, unknown>),
      _parentExecution: parent,
      untouched: { receipt: "preserve" },
    };
    const protocol = {
      ...(job.protocol as Record<string, unknown>),
      operations: {
        version: 1,
        eventTotal: 7,
        byteTotal: 17,
        truncated: false,
        steps,
        operations,
      },
    };
    // The parent binding is the handler's own state, kept in the protocol.
    const { splitJobCheckpoint } = await import("../admin-job-state"),
      split = splitJobCheckpoint(result),
      stored = { ...protocol, handler: split.handler };
    await state.db
      .update(adminJob)
      .set({ result: split.result, protocol: stored })
      .where(eq(adminJob.id, job.id));
    return { ...job, result, protocol: stored };
  }
  it("renewal: same-owner same-address different deadlines has one CAS winner and at most one mutation POST", async () => {
    const job = await seed("integration.reload"),
      holders = await checkpointContexts(job),
      remote = successfulClient();
    const lockReady = Promise.withResolvers<void>(),
      unlock = Promise.withResolvers<void>();
    const locked = state.db.transaction(async (tx) => {
      await tx.select().from(adminJob).where(eq(adminJob.id, job.id)).for("update");
      lockReady.resolve();
      await unlock.promise;
    });
    await lockReady.promise;
    // Distinct budgets make the keys different even in one clock tick.
    // Either transaction may acquire the row first.
    const operationKey = "opk1_sameaddress12345";
    const candidates = holders.contexts.map((ctx, index) => ({
      ctx,
      extensionId: `candidate-${index}`,
      preparedRoot: prepareAdminJobOperationRoot(ctx, "service.logs.follow", operationKey, {
        budgetMs: (index + 1) * 60_000,
      }),
    }));
    const attempts = candidates.map(({ ctx, extensionId, preparedRoot }) =>
      executeAdminJobOperation(
        ctx,
        { kind: "service.logs.follow", serviceId: extensionId, tail: 1, maxDurationSeconds: 30 },
        "test",
        {
          operationKey,
          preparedRoot,
          client: remote.client,
          pollIntervalMs: 1,
        },
      ),
    );
    unlock.resolve();
    await locked;
    await Promise.allSettled(attempts);
    expect(new Set(candidates.map((c) => c.preparedRoot.operationKey)).size).toBe(2);
    const saved = checkedCheckpoint(await row(job.id));
    expect(Object.keys(saved.operations.steps)).toHaveLength(1);
    expect(Object.keys(saved.operations.operations)).toHaveLength(1);
    expect(remote.counts().mutations).toBe(1);
    const winner = required(saved.operations.steps.opk1_sameaddress12345);
    const selected = required(
      candidates.find((candidate) => candidate.preparedRoot.operationKey === winner.operationKey),
    );
    const operation = {
      kind: "service.logs.follow",
      tail: 1,
      maxDurationSeconds: 30,
      serviceId: selected.extensionId,
    };
    expect(required(saved.operations.operations[winner.operationKey]).operation).toEqual(operation);
    expect(remote.client.execute).toHaveBeenCalledWith(
      operation,
      expect.objectContaining({ operationKey: winner.operationKey }),
    );
    for (const { ctx } of candidates)
      expect(ctx.protocol).toMatchObject({
        operations: { steps: { opk1_sameaddress12345: winner } },
      });
    await holders.finish();
  });
  it("renewal: current-row log capacity admits one last event and a checkpoint keeps its charge", async () => {
    const job = await seedCapacity(0),
      execution = required(readJobExecution(job.protocol));
    await state.db
      .update(adminJob)
      .set({ logEvents: 1999, logBytes: 0 })
      .where(eq(adminJob.id, job.id));
    const { insertOwnedJobLog, jobCheckpoint } = await import("../admin-job-state");
    const { checkpointOwnedAdminJob } = await import("../admin-job-checkpoint");
    const entries = [0, 1].map((n) => ({
      jobId: job.id,
      sourceEventId: `${job.id}:last:${n}`,
      stream: "stdout" as const,
      line: "last",
      createdAt: new Date(),
    }));
    const accepted = await Promise.all(entries.map((entry) => insertOwnedJobLog(execution, entry)));
    expect(accepted.filter((inserted) => inserted !== null)).toEqual([{ seq: 1999 }]);
    const winner = required(entries[accepted.findIndex((inserted) => inserted !== null)]);
    expect(await insertOwnedJobLog(execution, winner)).toBeNull();
    const result = job.result as Record<string, unknown>;
    await checkpointOwnedAdminJob(
      job.id,
      execution,
      { ...result, retainedPatch: true },
      readProjection(job.protocol, result),
      undefined,
      undefined,
      undefined,
      result,
    );
    const charged = await row(job.id);
    expect(jobCheckpoint(charged.result, charged.protocol)).toMatchObject({ retainedPatch: true });
    expect({ events: charged.logEvents, bytes: charged.logBytes }).toEqual({
      events: 2000,
      bytes: 4,
    });
    expect(
      await state.db
        .select({ seq: adminJobLog.seq, sourceEventId: adminJobLog.sourceEventId })
        .from(adminJobLog)
        .where(eq(adminJobLog.jobId, job.id)),
    ).toEqual([{ seq: 1999, sourceEventId: winner.sourceEventId }]);
  });
  it("counts 2000 log lines in the job's counters without rewriting its protocol", async () => {
    const job = await seedCapacity(0),
      execution = required(readJobExecution(job.protocol)),
      before = await row(job.id);
    const { insertOwnedJobLog } = await import("../admin-job-state");
    let bytes = 0;
    for (let n = 0; n < 2000; n++) {
      const line = `line ${n}`;
      bytes += Buffer.byteLength(line);
      expect(
        await insertOwnedJobLog(execution, {
          jobId: job.id,
          stream: "stdout",
          line,
          createdAt: new Date(),
        }),
      ).toEqual({ seq: n });
    }
    expect(
      await insertOwnedJobLog(execution, {
        jobId: job.id,
        stream: "stdout",
        line: "over capacity",
        createdAt: new Date(),
      }),
    ).toBeNull();
    const after = await row(job.id);
    expect(after.protocol).toEqual(before.protocol);
    expect(after.result).toEqual(before.result);
    expect({ events: after.logEvents, bytes: after.logBytes }).toEqual({ events: 2000, bytes });
    const lines = await state.db
      .select({ seq: adminJobLog.seq })
      .from(adminJobLog)
      .where(eq(adminJobLog.jobId, job.id))
      .orderBy(adminJobLog.seq);
    expect(lines.map((line) => line.seq)).toEqual(Array.from({ length: 2000 }, (_, n) => n));
  }, 120_000);
  it("gives concurrent log lines of one job each its own seq, without gaps", async () => {
    const job = await seedCapacity(0),
      execution = required(readJobExecution(job.protocol));
    const { insertOwnedJobLog } = await import("../admin-job-state");
    const count = 16;
    const inserted = await Promise.all(
      Array.from({ length: count }, (_, n) =>
        insertOwnedJobLog(execution, {
          jobId: job.id,
          stream: "stdout",
          line: `concurrent ${n}`,
          createdAt: new Date(),
        }),
      ),
    );
    const expected = Array.from({ length: count }, (_, n) => n);
    expect(inserted.map((line) => line?.seq).sort((a, b) => (a ?? -1) - (b ?? -1))).toEqual(
      expected,
    );
    const lines = await state.db
      .select({ seq: adminJobLog.seq })
      .from(adminJobLog)
      .where(eq(adminJobLog.jobId, job.id))
      .orderBy(adminJobLog.seq);
    expect(lines.map((line) => line.seq)).toEqual(expected);
    expect((await row(job.id)).logEvents).toBe(count);
  });
  it("raises instead of dropping a line when the log counter fell behind the log", async () => {
    const job = await seed("integration.reload"),
      execution = required(readJobExecution(job.protocol));
    const { insertOwnedJobLog } = await import("../admin-job-state");
    const line = { jobId: job.id, stream: "stdout" as const, line: "first", createdAt: new Date() };
    expect(await insertOwnedJobLog(execution, line)).toEqual({ seq: 0 });
    await state.db.update(adminJob).set({ logEvents: 0 }).where(eq(adminJob.id, job.id));
    const failure = await insertOwnedJobLog(execution, { ...line, line: "second" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    const cause = (failure as { cause?: unknown } | undefined)?.cause ?? failure;
    expect(cause).toMatchObject({ constraint_name: "admin_job_log_pkey" });
    expect(
      await state.db.select().from(adminJobLog).where(eq(adminJobLog.jobId, job.id)),
    ).toHaveLength(1);
  });
  it("keeps logging a job without agent operations past the operations log capacity", async () => {
    const job = await seed("integration.reload"),
      execution = required(readJobExecution(job.protocol));
    await state.db
      .update(adminJob)
      .set({ logEvents: 2000, logBytes: 1024 * 1024 })
      .where(eq(adminJob.id, job.id));
    const { insertOwnedJobLog } = await import("../admin-job-state");
    expect(
      await insertOwnedJobLog(execution, {
        jobId: job.id,
        stream: "stderr",
        line: "still kept",
        createdAt: new Date(),
      }),
    ).toEqual({ seq: 2000 });
  });
  it("renewal: ambiguous committed allocation sends no POST and recovery remains lookup-only", async () => {
    const job = await seed("integration.reload"),
      holders = await checkpointContexts(job),
      remote = successfulClient();
    const transaction = state.db.transaction.bind(state.db);
    vi.spyOn(state.db, "transaction").mockImplementationOnce(async (fn) => {
      await transaction(fn);
      throw Error("lost commit response");
    });
    await expect(
      executeAdminJobOperation(
        required(holders.contexts[0]),
        { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: "original" },
        "test",
        { operationKey: "opk1_ambiguousaddress", client: remote.client },
      ),
    ).rejects.toThrow();
    expect(Object.keys(checkedCheckpoint(await row(job.id)).operations.steps)).toHaveLength(1);
    const fresh = await row(job.id);
    required(holders.contexts[1]).checkpointResult = fresh?.result as Record<string, unknown>;
    required(holders.contexts[1]).protocol = fresh?.protocol;
    await expect(
      executeAdminJobOperation(
        required(holders.contexts[1]),
        { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: "changed" },
        "test",
        { operationKey: "opk1_ambiguousaddress", client: remote.client, pollIntervalMs: 1 },
      ),
    ).rejects.toThrow();
    expect(remote.counts().mutations).toBe(0);
    await holders.finish();
  });
  it("renewal: distinct stable addresses merge into the current row without erasing sibling receipts", async () => {
    const job = await seedCapacity(1),
      holders = await checkpointContexts(job),
      remote = successfulClient();
    await Promise.allSettled(
      holders.contexts.map((ctx, n) =>
        executeAdminJobOperation(
          ctx,
          { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: `new-${n}` },
          "test",
          {
            operationKey: `opk1_distinctaddress${n}`,
            client: remote.client,
            pollIntervalMs: 1,
          },
        ),
      ),
    );
    const saved = checkedCheckpoint(await row(job.id));
    expect(Object.keys(saved.operations.steps)).toHaveLength(3);
    expect(Object.keys(saved.operations.operations)).toHaveLength(3);
    expect(saved.untouched).toEqual({ receipt: "preserve" });
    expect(saved.operations.eventTotal).toBe(7);
    expect(remote.counts().mutations).toBe(2);
    await holders.finish();
  });
  it("renewal: two distinct allocators at63 share one last slot, never persist65, and preserve all receipts", async () => {
    const job = await seedCapacity(63),
      holders = await checkpointContexts(job),
      remote = successfulClient();
    const results = await Promise.allSettled(
      holders.contexts.map((ctx, n) =>
        executeAdminJobOperation(
          ctx,
          { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: `last-${n}` },
          "test",
          {
            operationKey: `opk1_lastslotaddress${n}`,
            client: remote.client,
            pollIntervalMs: 1,
          },
        ),
      ),
    );
    expect(
      results.filter(
        (r) =>
          r.status === "rejected" &&
          (r.reason as Error).constructor.name === "JobStepCapacityExceeded",
      ),
    ).toHaveLength(1);
    const saved = checkedCheckpoint(await row(job.id));
    expect(Object.keys(saved.operations.steps)).toHaveLength(64);
    expect(Object.keys(saved.operations.operations)).toHaveLength(64);
    expect(remote.counts().mutations).toBe(1);
    for (const [key, value] of Object.entries(checkedCheckpoint(job).operations.operations))
      expect(saved.operations.operations[key]).toEqual(value);
    await holders.finish();
  });
  it("renewal: full mixed legacy/v3 rows refuse a missing address but observe an existing winner at capacity", async () => {
    const job = await seedCapacity(64, true),
      holders = await checkpointContexts(job, 1),
      remote = successfulClient(),
      ctx = required(holders.contexts[0]);
    const before = structuredClone(await row(job.id));
    await expect(
      executeAdminJobOperation(
        ctx,
        { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: "refused" },
        "test",
        {
          operationKey: "opk1_missingfulladdress",
          client: remote.client,
        },
      ),
    ).rejects.toBeInstanceOf((await import("../admin-job-state")).JobStepCapacityExceeded);
    const address = required(Object.keys(checkedCheckpoint(job).operations.steps)[0]);
    await expect(
      executeAdminJobOperation(
        ctx,
        { kind: "service.logs.follow", tail: 1, maxDurationSeconds: 30, serviceId: "changed" },
        "test",
        {
          operationKey: address,
          client: remote.client,
        },
      ),
    ).resolves.toMatchObject({ lines: expect.any(Number), truncated: false });
    expect((await row(job.id)).result).toEqual(before?.result);
    expect((await row(job.id)).protocol).toEqual(before?.protocol);
    expect(remote.counts().mutations).toBe(0);
    await holders.finish();
  });

  it("fails an interrupted diagnostics job and resumes an interrupted integration binding by observation", async () => {
    const operationKey = "opk1_diagnosticsrestart01";
    const operationId = "job1_diagnosticsrestart01";
    const diagnostics = await seed("system.diagnostics.collect", {
      operations: {
        version: 1,
        steps: {},
        eventTotal: 0,
        byteTotal: 0,
        truncated: false,
        operations: {
          [operationKey]: {
            kind: "system.diagnostics",
            operationKey,
            operationId,
            phase: "observing",
            outcome: "unknown",
            cursor: 0,
            events: 0,
            bytes: 0,
            truncated: false,
            terminal: false,
          },
        },
      },
    });
    const binding = await seed("integration.binding.apply");
    expect(
      await state.db
        .select({ id: adminJob.id })
        .from(adminJob)
        .where(and(eq(adminJob.id, diagnostics.id), noUnsettledManagedOperation())),
    ).toEqual([]);
    await jobRunner.initialize();
    const failed = await row(diagnostics.id);
    expect(failed).toMatchObject({
      status: "failed",
      error: "interrupted by restart",
      finishedAt: expect.any(Date),
    });
    expect(failed.result).not.toHaveProperty("observation");
    expect(checkedCheckpoint(failed).operations.operations[operationKey]).toMatchObject({
      terminal: true,
      phase: "terminal",
    });
    expect(checkedCheckpoint(failed).operations.operations[operationKey]).not.toHaveProperty(
      "outcome",
    );
    expect(
      hasUnsettledManagedOperation(
        failed.result,
        failed.protocol as Parameters<typeof hasUnsettledManagedOperation>[1],
      ),
    ).toBe(false);
    expect(
      await state.db
        .select({ id: adminJob.id })
        .from(adminJob)
        .where(and(eq(adminJob.id, diagnostics.id), noUnsettledManagedOperation())),
    ).toEqual([{ id: diagnostics.id }]);
    expect((await row(binding.id)).result).toMatchObject({
      observation: { state: "unknown", reason: "transport" },
    });
  });
});
