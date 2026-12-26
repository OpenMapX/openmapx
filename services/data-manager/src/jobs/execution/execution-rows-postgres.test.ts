import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { DATA_ADVISORY_LOCKS } from "@openmapx/core/data-manager-sdk";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { heldTargets } from "../../../../../packages/core/src/build-artifacts/__fixtures__/held-targets";
import { dataJobExecutionRows } from "../../../../../packages/core/src/build-artifacts/execution-rows";
import {
  installationState,
  writePrivateRecord,
} from "../../../../../packages/core/src/build-artifacts/private-records";
import { reconcileBeforeAdmission } from "../../startup.js";
import { aliasSlot, ensureMotisSlotLayout, requestMotisSlot } from "../transitous/slot-state.js";
import { createDataConfigurationMaintenance } from "./configuration-maintenance.js";
import { createProcessLock } from "./process-lock.js";
import { createDataExecutionRuntime } from "./runtime.js";
import {
  createPostgresDataExecutionStore,
  DataConfigurationMaintenanceBusy,
  dataControlAdmission,
} from "./store.js";
import { endWorkerSessions, namedDatabaseUrl } from "./worker-scope.js";

/** A data-manager process over `root` and the shared database: its own installation, journal, store and runtime. */
function dataManagerProcess(
  sql: postgres.Sql,
  root: string,
  dispatch: Parameters<typeof createDataExecutionRuntime>[0]["dispatch"],
  serviceIds = ["data-manager"],
  endSessions = (executionId: string) => endWorkerSessions(sql, executionId),
  claim?: () => Promise<void>,
) {
  const installation = control.openControlInstallation({
      infraDir: root,
      role: "data-manager",
      serviceIds,
    }),
    journal = control.createDataExecutionControlJournal(installation, sql),
    store = createPostgresDataExecutionStore(sql, { controlJournal: journal });
  const runtime = createDataExecutionRuntime({ store, dispatch, endSessions, claim });
  return { installation, journal, store, runtime };
}
/** Files data-manager left in its private observation directory. */
function observationFiles(root: string): string[] {
  const directory = join(root, "state/data-manager/control/observations");
  return existsSync(directory) ? readdirSync(directory) : [];
}
function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const HOUR = 3600_000;
/** The lock of a data-manager process on the database at `url`. */
const processLock = (url: string, lost = () => {}) =>
  createProcessLock((name, options) => postgres(namedDatabaseUrl(url, name), options), lost);

describe.skipIf(
  !process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL &&
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1",
)("data-manager execution rows on the job table", () => {
  it("keeps the row on the job row, records the effect start before the work and refuses another admission", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    let observed: unknown;
    const dm = dataManagerProcess(sql, root, async (_input, context) => {
      // The row says the effect started before the dispatcher runs.
      const [row] =
        await sql`SELECT execution_progress FROM data_manager.job WHERE id=${context.execution.executionId}`;
      observed = row?.execution_progress;
      return { kind: "download-fonts", completed: true };
    });
    let id: string | undefined;
    try {
      const deadline = Date.now() + 60000,
        key = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
        admitted = await dm.runtime.admit(
          { kind: "download-fonts" },
          { operationKey: key, requestedDeadlineAt: deadline, trigger: "cli" },
        );
      id = admitted.id;
      await dm.runtime.settled(id);
      expect(observed).toMatchObject({ phase: "held", effectStartedAt: expect.any(Number) });
      const [stored] =
        await sql`SELECT execution_admission,execution_progress,execution_completion,finished_at FROM data_manager.job WHERE id=${id}`;
      expect(stored?.execution_admission).toMatchObject({
        serviceIds: ["data-manager"],
        plan: [],
        origin: { rootKey: key, issuer: "data-manager", notAfter: deadline },
      });
      // The settlement records the terminal the job row committed, at its finish time.
      expect(stored?.execution_progress).toMatchObject({
        phase: "settled",
        settlement: {
          outcome: "committed",
          publication: "committed",
          receipt: {
            kind: "data-execution",
            status: { status: "succeeded", publication: "committed" },
            terminalAt: (stored?.finished_at as Date).getTime(),
          },
        },
      });
      expect(stored?.execution_completion).toMatchObject({
        outcome: "returned",
        publication: "committed",
        result: { kind: "download-fonts", completed: true },
      });
      // Data-manager writes no row file and no observation file.
      expect(existsSync(join(root, "state/data-manager/control/executions"))).toBe(false);
      expect(observationFiles(root)).toEqual([]);
      const rows = installationState(dm.installation).rows,
        row = await rows.read(key);
      if (!row) throw Error("Execution row missing");
      expect(row.admission.execution).toEqual((await dm.store.inspect(id))?.execution);
      await expect(
        rows.admit({ ...row, admission: { ...row.admission, serviceIds: ["motis"] } }),
      ).rejects.toThrow(/Conflicting/);
      await expect(rows.admit(row)).resolves.toBe("retained");
    } finally {
      await dm.runtime.close();
      if (id) await sql`DELETE FROM data_manager.job WHERE id=${id}`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("ends a job whose process died as failed after a restart and never dispatches it again", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      dead = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-restart-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const running = deferred(),
      gone = deferred(),
      sessions = deferred();
    // The first process's worker had begun and never records how it ended.
    const first = dataManagerProcess(dead, root, async (_input, context) => {
      await context.checkpoint({
        diagnostics: { tail: [{ stream: "stdout", message: "Fetching fonts" }], truncated: false },
      });
      running.resolve();
      await gone.promise;
      throw Error("Interrupted");
    });
    let dispatches = 0;
    const next = dataManagerProcess(
      sql,
      root,
      async () => {
        dispatches++;
        return { kind: "download-fonts", completed: true };
      },
      undefined,
      async (executionId) => {
        await sessions.promise;
        await endWorkerSessions(sql, executionId);
      },
    );
    let id: string | undefined, orphaned: postgres.Sql | undefined;
    try {
      const deadline = Date.now() + 60000,
        key = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
        admitted = await first.runtime.admit(
          { kind: "download-fonts" },
          { operationKey: key, requestedDeadlineAt: deadline, trigger: "cli" },
        );
      id = admitted.id;
      await running.promise;
      // As after a kill, the first process reaches the database no more.
      await dead.end({ timeout: 0 });
      const execution = (await next.store.inspect(id))?.execution;
      if (!execution) throw Error("Execution missing");
      // The next process finds the attempted row on the job table.
      const restored = await control.restoreAdmittedControlExecution(next.installation, execution);
      expect(await control.executionEffectStarted(restored)).toBe(true);
      // PostgreSQL still runs a statement of the dead worker.
      orphaned = postgres(url, {
        max: 1,
        connection: { application_name: `openmapx-data-worker-${id}` },
      });
      await orphaned`SELECT 1`;
      const statement = orphaned`SELECT pg_sleep(50)`.then(
        () => "finished",
        () => "ended",
      );
      // Startup does not wait for the settlement, and no job can start before it.
      await next.runtime.reconcile();
      const refused = Date.now() + 60000;
      await expect(
        next.runtime.admit(
          { kind: "download-fonts" },
          {
            operationKey: createControlRootOperationKey({
              notAfter: refused,
              nonce: randomBytes(16),
            }),
            requestedDeadlineAt: refused,
            trigger: "cli",
          },
        ),
      ).rejects.toThrow(DataConfigurationMaintenanceBusy);
      sessions.resolve();
      await next.runtime.settled(id);
      expect(await statement).toBe("ended");
      expect(dispatches).toBe(0);
      const recovered = await next.store.inspect(id);
      expect(recovered?.status).toMatchObject({
        status: "failed",
        publication: "committed",
        diagnostics: {
          tail: [
            { stream: "stdout", message: "Fetching fonts" },
            {
              stream: "stderr",
              message: "Data Manager stopped or restarted before this job finished.",
            },
          ],
        },
      });
      expect(recovered?.finishedAt).not.toBeNull();
      // Nothing of the dead job blocks the next one.
      expect(heldTargets(dirname(join(root, "data")))).toEqual([]);
      const [stored] =
        await sql`SELECT execution_progress,released_at FROM data_manager.job WHERE id=${id}`;
      expect(stored?.execution_progress).toMatchObject({
        phase: "settled",
        settlement: { outcome: "committed", publication: "committed" },
      });
      expect(stored?.released_at).not.toBeNull();
    } finally {
      sessions.resolve();
      gone.resolve();
      await orphaned?.end({ timeout: 0 });
      await first.runtime.close();
      await next.runtime.close();
      if (id) await sql`DELETE FROM data_manager.job WHERE id=${id}`;
      control.closeControlInstallation(first.installation);
      control.closeControlInstallation(next.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("leaves a job to the process that holds the database and settles it once that process ended", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      dead = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-owners-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const running = deferred(),
      gone = deferred(),
      firstLock = processLock(url),
      secondLock = processLock(url);
    const first = dataManagerProcess(
        dead,
        root,
        async () => {
          running.resolve();
          await gone.promise;
          throw Error("Interrupted");
        },
        undefined,
        undefined,
        firstLock.acquire,
      ),
      ended: string[] = [];
    const second = dataManagerProcess(
      sql,
      root,
      async () => {
        throw Error("Never dispatched");
      },
      undefined,
      async (executionId) => {
        ended.push(executionId);
        await endWorkerSessions(sql, executionId);
      },
      secondLock.acquire,
    );
    let id: string | undefined;
    try {
      await first.runtime.reconcile();
      const deadline = Date.now() + 60000,
        admitted = await first.runtime.admit(
          { kind: "download-fonts" },
          {
            operationKey: createControlRootOperationKey({
              notAfter: deadline,
              nonce: randomBytes(16),
            }),
            requestedDeadlineAt: deadline,
            trigger: "cli",
          },
        );
      id = admitted.id;
      await running.promise;
      const held = heldTargets(root);
      expect(held).not.toEqual([]);
      await expect(second.runtime.reconcile()).rejects.toThrow("Another Data Manager");
      // The first process would not learn of a cancellation that the second one took.
      await expect(second.runtime.requestCancel(admitted)).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(ended).toEqual([]);
      expect((await second.store.inspect(id))?.status).toMatchObject({
        status: "running",
        cancellationRequestedAt: null,
      });
      expect(heldTargets(root)).toEqual(held);

      await dead.end({ timeout: 0 });
      await firstLock.close();
      await second.runtime.reconcile();
      // The first process may have lost only its connection and still be working.
      expect(ended).toEqual([]);
      expect((await second.store.inspect(id))?.status).toMatchObject({ status: "running" });
      await second.runtime.settled(id);
      expect(ended).toEqual([id]);
      expect((await second.store.inspect(id))?.status).toMatchObject({ status: "failed" });
      expect(heldTargets(root)).toEqual([]);
    } finally {
      gone.resolve();
      await first.runtime.close();
      await second.runtime.close();
      await firstLock.close();
      await secondLock.close();
      if (id) await sql`DELETE FROM data_manager.job WHERE id=${id}`;
      control.closeControlInstallation(first.installation);
      control.closeControlInstallation(second.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("takes the lock of the process again after its connection broke, unless another was faster", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      faster = postgres(url, { max: 1 }),
      lost = vi.fn(),
      lock = processLock(url, lost),
      other = processLock(url),
      [namespace, key] = DATA_ADVISORY_LOCKS.dataManagerProcess;
    const session = async (granted: boolean) =>
      (
        await sql<{ pid: number }[]>`SELECT pid FROM pg_locks
          WHERE locktype='advisory' AND classid::bigint=${namespace} AND objid::bigint=${key}
            AND granted=${granted}`
      )[0]?.pid;
    const breakConnection = async () => {
      const pid = await session(true);
      if (pid === undefined) throw Error("Nobody holds the lock");
      await sql`SELECT pg_terminate_backend(${pid},5000)`;
      return pid;
    };
    try {
      await lock.acquire();
      const broken = await breakConnection();
      await vi.waitFor(
        async () => {
          const pid = await session(true);
          expect(pid).toBeDefined();
          expect(pid).not.toBe(broken);
        },
        { timeout: 10_000, interval: 100 },
      );
      await expect(other.acquire()).rejects.toThrow("Another Data Manager");
      expect(lost).not.toHaveBeenCalled();

      const queued = faster`SELECT pg_advisory_lock(${namespace},${key})`.execute();
      await vi.waitFor(async () => expect(await session(false)).toBeDefined(), {
        timeout: 10_000,
        interval: 100,
      });
      await breakConnection();
      await queued;
      await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce(), {
        timeout: 10_000,
        interval: 100,
      });
    } finally {
      await lock.close();
      await other.close();
      await faster.end({ timeout: 0 });
      await sql.end();
    }
  }, 60000);

  it("changes nothing on services a host command took after the lease of a job was cleared", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-cleared-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(
      sql,
      root,
      async () => {
        throw Error("Never dispatched");
      },
      ["data-manager", "motis", "motis-staging", "motis-feed-proxy"],
    );
    // The staging slot the job was importing.
    const layout = ensureMotisSlotLayout(join(root, "data"));
    requestMotisSlot(layout, "staging", "B", "import-1");
    const deadline = Date.now() + 60000,
      operationKey = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) });
    try {
      const { record } = await dm.store.admit(
        { kind: "transit-sync", countries: ["de"] },
        { operationKey, requestedDeadlineAt: deadline, trigger: "cli" },
      );
      // The job had begun, and `openmapx control clear` dropped its lease since.
      await dm.journal.begin(
        await control.retainAdmittedControlExecution(
          dm.installation,
          dataControlAdmission({
            execution: record.execution,
            input: record.input,
            admittedAt: record.status.admittedAt,
            requestedDeadlineAt: record.requestedDeadlineAt,
            parent: undefined,
          }),
        ),
      );
      await control.admitRootLease(control.agentStoreLeases(root, "host-cli"), {
        owner: {
          executor: "host-cli",
          principal: "host-cli",
          executionId: randomUUID(),
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          operationFingerprint: "a".repeat(64),
          deadlineAt: deadline,
          fingerprint: "b".repeat(64),
        },
        ownerKind: "service.restart",
        targets: ["motis"],
      });
      const { id } = record.status;
      await dm.runtime.reconcile();
      await vi.waitFor(
        async () =>
          expect((await dm.store.inspect(id))?.status).toMatchObject({
            status: "interrupted",
            publication: "unknown",
          }),
        { timeout: 10_000, interval: 100 },
      );
      expect(aliasSlot(layout, "staging")).toBe("B");
      expect(heldTargets(root)).toEqual(["motis"]);

      // Once the host command has ended, the next attempt settles the job.
      await control
        .openLeaseStore({ directory: control.leaseStoreDirectory(root), purpose: "test" })
        .update((leases) => leases.splice(0));
      await dm.runtime.settled(id);
      expect((await dm.store.inspect(id))?.status).toMatchObject({
        status: "failed",
        publication: "committed",
      });
      expect(aliasSlot(layout, "staging")).toBeNull();
    } finally {
      await dm.runtime.close();
      await sql`DELETE FROM data_manager.job WHERE operation_key=${operationKey}`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("ends a job that could not start and accepts the next one", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-start-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(sql, root, async () => ({
      kind: "download-fonts",
      completed: true,
    }));
    const keys: string[] = [];
    const admit = (adopt?: () => Promise<undefined>) => {
      const deadline = Date.now() + 60000,
        operationKey = createControlRootOperationKey({
          notAfter: deadline,
          nonce: randomBytes(16),
        });
      keys.push(operationKey);
      return dm.runtime.admit(
        { kind: "download-fonts" },
        { operationKey, requestedDeadlineAt: deadline, trigger: "cli", adopt },
      );
    };
    try {
      await expect(
        admit(async () => {
          throw Error("Synthetic start failure");
        }),
      ).rejects.toThrow("Data admission requires ownership recovery");
      expect(await dm.runtime.lookup(keys[0] ?? "")).toMatchObject({
        status: "failed",
        publication: "not_started",
        diagnostics: { tail: [{ message: "Synthetic start failure" }] },
      });
      const { id } = await admit();
      await dm.runtime.settled(id);
      expect(await dm.runtime.inspect(id)).toMatchObject({ status: "succeeded" });
    } finally {
      await dm.runtime.close();
      await sql`DELETE FROM data_manager.job WHERE operation_key=ANY(${keys})`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it.each(["never began", "was refused its targets", "had recorded its end"])(
    "ends a transit job that %s although MOTIS confirms nothing",
    async (state) => {
      const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
      if (!url) throw Error("Owned PostgreSQL required");
      const sql = postgres(url, { max: 4 }),
        root = mkdtempSync(join(tmpdir(), "omx-dm-rows-transit-"));
      mkdirSync(join(root, "data"), { mode: 0o700 });
      await control.provisionControlDirectories(root);
      const input = { kind: "transit-sync" as const, countries: ["de"] },
        result = { ...input, finalStatus: "succeeded" as const, sourceRevision: "fixture" };
      const dm = dataManagerProcess(sql, root, async () => result, [
        "data-manager",
        "motis",
        "motis-staging",
        "motis-feed-proxy",
      ]);
      // What a removed staging container reported last.
      const layout = ensureMotisSlotLayout(join(root, "data"));
      requestMotisSlot(layout, "staging", "B", "import-1");
      writeFileSync(
        join(layout.root, "serving-staging.json"),
        JSON.stringify({
          version: 1,
          role: "staging",
          slot: "B",
          request: "import-1",
          phase: "importing",
          at: "",
        }),
      );
      const deadline = Date.now() + 60000,
        operationKey = createControlRootOperationKey({
          notAfter: deadline,
          nonce: randomBytes(16),
        }),
        admission = { operationKey, requestedDeadlineAt: deadline, trigger: "cli" as const };
      try {
        const recorded = state === "had recorded its end",
          refused = state === "was refused its targets";
        if (refused) {
          await control.admitRootLease(control.agentStoreLeases(root, "host-cli"), {
            owner: {
              executor: "host-cli",
              principal: "host-cli",
              executionId: randomUUID(),
              operationKey: createControlRootOperationKey({
                notAfter: deadline,
                nonce: randomBytes(16),
              }),
              operationFingerprint: "a".repeat(64),
              deadlineAt: deadline,
              fingerprint: "b".repeat(64),
            },
            ownerKind: "control.rollback",
            targets: ["motis"],
          });
          dm.journal.contain = async (_authority, worker) => {
            await worker.catch(() => {});
            throw Error("Synthetic process end");
          };
        }
        if (recorded) {
          const { finalize } = dm.store;
          dm.store.finalize = async () => {
            dm.store.finalize = finalize;
            throw Error("Synthetic lost connection");
          };
        }
        const { id } =
          recorded || refused
            ? await dm.runtime.admit(input, admission)
            : (await dm.store.admit(input, admission)).record.status;
        if (!recorded && !refused) await dm.runtime.reconcile();
        await dm.runtime.settled(id);
        expect(await dm.runtime.inspect(id)).toMatchObject(
          recorded
            ? { status: "succeeded", publication: "committed", result }
            : { status: "failed", publication: "not_started" },
        );
        expect(aliasSlot(layout, "staging")).toBe("B");
      } finally {
        await dm.runtime.close();
        await sql`DELETE FROM data_manager.job WHERE operation_key=${operationKey}`;
        control.closeControlInstallation(dm.installation);
        await sql.end();
        rmSync(root, { recursive: true, force: true });
      }
    },
    60000,
  );

  it("refuses new jobs until a failed startup scan was repeated and settles what it finds", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-scan-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const earlier = dataManagerProcess(sql, root, async () => {
      throw Error("Never dispatched");
    });
    const fence = createDataConfigurationMaintenance(sql, earlier.installation),
      store = createPostgresDataExecutionStore(sql, {
        controlJournal: earlier.journal,
        configurationFence: fence,
      }),
      runtime = createDataExecutionRuntime({
        store,
        dispatch: async () => {
          throw Error("Never dispatched");
        },
      });
    const { listUnsettled } = store,
      failed = deferred(),
      repeat = deferred(),
      opened = deferred(),
      keys: string[] = [];
    const admit = async (to: typeof store, kind: "download-fonts" | "traffic-live") => {
      const deadline = Date.now() + 60000,
        operationKey = createControlRootOperationKey({
          notAfter: deadline,
          nonce: randomBytes(16),
        });
      keys.push(operationKey);
      return to.admit({ kind }, { operationKey, requestedDeadlineAt: deadline, trigger: "cli" });
    };
    store.listUnsettled = async () => {
      store.listUnsettled = async () => {
        await repeat.promise;
        return listUnsettled();
      };
      throw Error("Synthetic database start");
    };
    try {
      const { record } = await admit(earlier.store, "download-fonts");
      await reconcileBeforeAdmission(
        {
          reconcile: runtime.reconcile,
          openAdmission: () => fence.startup().then(opened.resolve),
          onError: failed.resolve,
        },
        50,
      );
      await failed.promise;
      // The job left behind does not refuse live traffic; the closed admission does.
      await expect(admit(store, "traffic-live")).rejects.toThrow("configuration_maintenance_busy");
      repeat.resolve();
      await opened.promise;
      await runtime.settled(record.status.id);
      expect((await store.inspect(record.status.id))?.status).toMatchObject({
        status: "failed",
        publication: "not_started",
      });
      expect((await admit(store, "traffic-live")).created).toBe(true);
    } finally {
      repeat.resolve();
      await runtime.close();
      await sql`DELETE FROM data_manager.job WHERE operation_key=ANY(${keys})`;
      control.closeControlInstallation(earlier.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("inserts the execution row with its job row, and the table refuses an open job row without one", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-insert-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const unused = async () => ({ kind: "download-fonts", completed: true }) as const;
    const dm = dataManagerProcess(sql, root, unused),
      // An installation that may not lease data-manager cannot compose the row.
      foreign = dataManagerProcess(sql, root, unused, ["motis"]);
    const created: string[] = [];
    try {
      const deadline = Date.now() + 60000,
        key = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) });
      const refusedKey = createControlRootOperationKey({
        notAfter: deadline,
        nonce: randomBytes(16),
      });
      await expect(
        foreign.store.admit(
          { kind: "download-fonts" },
          { operationKey: refusedKey, requestedDeadlineAt: deadline, trigger: "cli" },
        ),
      ).rejects.toThrow(/Unregistered/);
      expect(await sql`SELECT id FROM data_manager.job WHERE operation_key=${refusedKey}`).toEqual(
        [],
      );
      // The store alone, before any worker starts: the row is already there.
      const { record } = await dm.store.admit(
        { kind: "download-fonts" },
        { operationKey: key, requestedDeadlineAt: deadline, trigger: "cli" },
      );
      created.push(record.status.id);
      const [stored] =
        await sql`SELECT execution_admission,execution_progress FROM data_manager.job WHERE id=${record.status.id}`;
      expect(stored?.execution_admission).toMatchObject({ serviceIds: ["data-manager"] });
      expect(stored?.execution_progress).toMatchObject({
        phase: "held",
        effectStartedAt: null,
        settlement: null,
      });
      const rowless = randomUUID();
      await expect(
        sql`INSERT INTO data_manager.job(id,kind,status,trigger,operation_key,operation_fingerprint,execution_fingerprint,admitted_at,deadline_at,execution_input,execution_state,execution_ref)
          VALUES(${rowless},'download-fonts','queued','cli',${createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) })},${"a".repeat(64)},${"b".repeat(64)},now(),${new Date(deadline).toISOString()}::text::timestamptz,'{}','{}','{}')`,
      ).rejects.toThrow(/job_execution_row_check/);
    } finally {
      await dm.runtime.close();
      await foreign.runtime.close();
      if (created.length) await sql`DELETE FROM data_manager.job WHERE id=ANY(${created}::uuid[])`;
      control.closeControlInstallation(dm.installation);
      control.closeControlInstallation(foreign.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("stores every progress within the code's bound, whose jsonb text form is longer", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-bound-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(sql, root, async () => ({
      kind: "download-fonts",
      completed: true,
    }));
    let id: string | undefined;
    try {
      const deadline = Date.now() + 60000,
        key = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
        { record } = await dm.store.admit(
          { kind: "download-fonts" },
          { operationKey: key, requestedDeadlineAt: deadline, trigger: "cli" },
        );
      id = record.status.id;
      const rows = dataJobExecutionRows(sql);
      // Cells whose records are long lists of small numbers: jsonb's text form
      // adds a space after every comma.
      const cells = (count: number) =>
        Array.from({ length: count }, (_, ordinal) => ({
          ordinal,
          evidence: null,
          binding: null,
          delegation: null,
          owner: { values: Array<number>(5400).fill(0) },
        }));
      await rows.update(key, (progress) => {
        progress.children = cells(22);
      });
      const [stored] =
        await sql`SELECT octet_length(execution_progress::text) AS text, execution_progress FROM data_manager.job WHERE id=${id}`;
      expect(Buffer.byteLength(JSON.stringify(stored?.execution_progress))).toBeLessThan(262144);
      expect(Number(stored?.text)).toBeGreaterThan(262144);
      await expect(
        rows.update(key, (progress) => {
          progress.children = cells(30);
        }),
      ).rejects.toThrow(/Execution row capacity/);
    } finally {
      await dm.runtime.close();
      if (id) await sql`DELETE FROM data_manager.job WHERE id=${id}`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("ends a job as recorded when it is cancelled before its row commits that end", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-cancel-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(sql, root, async () => {
      throw Error("Synthetic download failure");
    });
    const { prepareTerminal } = dm.journal;
    dm.journal.prepareTerminal = async (completion, status, terminalAt) => {
      dm.journal.prepareTerminal = prepareTerminal;
      const prepared = await prepareTerminal(completion, status, terminalAt);
      const cancelled = await dm.store.requestCancel(status);
      expect(cancelled?.status.status).toBe("cancel_pending");
      return prepared;
    };
    let id: string | undefined;
    try {
      const deadline = Date.now() + 60000;
      ({ id } = await dm.runtime.admit(
        { kind: "download-fonts" },
        {
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          requestedDeadlineAt: deadline,
          trigger: "cli",
        },
      ));
      await dm.runtime.settled(id);
      expect(dm.journal.prepareTerminal).toBe(prepareTerminal);
      const ended = await dm.store.inspect(id);
      expect(ended?.status).toMatchObject({
        status: "failed",
        publication: "not_started",
        cancellationRequestedAt: null,
        diagnostics: { tail: [{ message: "Synthetic download failure" }] },
      });
      if (!ended) throw Error("Execution missing");
      await dm.journal.verifyContainedTerminal(ended.execution);
      expect(heldTargets(dirname(join(root, "data")))).toEqual([]);
    } finally {
      await dm.runtime.close();
      if (id) await sql`DELETE FROM data_manager.job WHERE id=${id}`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("commits a repeated terminal at its first time and refuses another terminal", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-terminal-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(sql, root, async () => ({
      kind: "download-fonts",
      completed: true,
    }));
    let id: string | undefined;
    try {
      const deadline = Date.now() + 60000,
        key = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
        { record } = await dm.store.admit(
          { kind: "download-fonts" },
          { operationKey: key, requestedDeadlineAt: deadline, trigger: "cli" },
        );
      id = record.status.id;
      const authority = await control.retainAdmittedControlExecution(
        dm.installation,
        dataControlAdmission({
          execution: record.execution,
          input: record.input,
          admittedAt: record.status.admittedAt,
          requestedDeadlineAt: record.requestedDeadlineAt,
          parent: undefined,
        }),
      );
      await dm.journal.begin(authority);
      const result = { kind: "download-fonts", completed: true } as const,
        { completion } = await dm.journal.contain(authority, Promise.resolve(result));
      const terminal = {
          ...record.status,
          status: "succeeded" as const,
          publication: "committed" as const,
          progress: 1,
          result,
        },
        first = Date.now();
      // A crash after the settlement and before the job row commits repeats it.
      expect(await dm.journal.prepareTerminal(completion, terminal, first)).toBe(first);
      expect(await dm.journal.prepareTerminal(completion, terminal, first + 5000)).toBe(first);
      await expect(
        dm.journal.prepareTerminal(completion, { ...terminal, progress: 0.5 }, first),
      ).rejects.toThrow(/immutable/);
      // Until the job row commits that terminal, it is not proved.
      await expect(dm.journal.verifyContainedTerminal(record.execution)).rejects.toThrow(
        /not proved/,
      );
      const saved = await dm.store.finalize(
        id,
        record.version,
        { status: "succeeded", publication: "committed", progress: 1, result },
        completion,
      );
      expect(saved?.finishedAt).toBe(first);
      await dm.journal.verifyContainedTerminal(record.execution);
      expect(observationFiles(root)).toEqual([]);
    } finally {
      await dm.runtime.close();
      if (id) await sql`DELETE FROM data_manager.job WHERE id=${id}`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("sweeps the key of a job row a restore left without its execution row once it finished 72 hours ago and its key expired", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-restored-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(sql, root, async () => ({
      kind: "download-fonts",
      completed: true,
    }));
    const now = Date.now(),
      closed = (admittedAgo: number, finishedAgo: number) => ({
        id: randomUUID(),
        key: createControlRootOperationKey({
          notAfter: now - admittedAgo + HOUR,
          nonce: randomBytes(16),
        }),
        admittedAt: now - admittedAgo,
        finishedAt: new Date(now - finishedAgo).toISOString(),
      });
    const rows = {
      expired: closed(11 * 24 * HOUR, 4 * 24 * HOUR),
      // Finished long ago, but its key could still be valid.
      keyLive: closed(5 * 24 * HOUR, 4 * 24 * HOUR),
      recent: closed(11 * 24 * HOUR, HOUR),
    };
    try {
      // Each run left its runner journal, which holds a runner capability.
      const local = installationState(dm.installation);
      for (const row of Object.values(rows)) {
        await sql`INSERT INTO data_manager.job(id,kind,status,trigger,finished_at,operation_key,operation_fingerprint,execution_fingerprint,admitted_at,deadline_at,execution_input,execution_state,execution_ref)
          VALUES(${row.id},'download-fonts','failed','cli',${row.finishedAt}::text::timestamptz,${row.key},${"a".repeat(64)},${"b".repeat(64)},${new Date(row.admittedAt).toISOString()}::text::timestamptz,${new Date(row.admittedAt + HOUR).toISOString()}::text::timestamptz,'{}','{}','{}')`;
        writePrivateRecord(local, "observations", `runners-${row.key}.json`, { attempts: [] });
      }
      const swept = async () =>
        (
          await sql`SELECT id FROM data_manager.job WHERE released_at IS NOT NULL AND id=ANY(${Object.values(rows).map((row) => row.id)}::uuid[])`
        ).map((row) => row.id);
      await control.pruneControlRecords(dm.installation, { now });
      // Every job row stays for the API's job retention; the swept one is marked.
      expect(
        await sql`SELECT count(*)::int AS n FROM data_manager.job WHERE id=ANY(${Object.values(rows).map((row) => row.id)}::uuid[])`,
      ).toEqual([{ n: 3 }]);
      expect(await swept()).toEqual([rows.expired.id]);
      // The swept job's files are gone; the others keep theirs.
      expect(observationFiles(root).sort()).toEqual(
        [`runners-${rows.keyLive.key}.json`, `runners-${rows.recent.key}.json`].sort(),
      );
      // A later pass does not offer the swept key again.
      writePrivateRecord(local, "observations", `runners-${rows.expired.key}.json`, {
        attempts: [],
      });
      await control.pruneControlRecords(dm.installation, { now });
      expect(observationFiles(root)).toContain(`runners-${rows.expired.key}.json`);
    } finally {
      await dm.runtime.close();
      await sql`DELETE FROM data_manager.job WHERE id=ANY(${Object.values(rows).map((row) => row.id)}::uuid[])`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it("lists for startup recovery only unfinished jobs and finished ones that may still hold their lease", async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 4 }),
      root = mkdtempSync(join(tmpdir(), "omx-dm-rows-startup-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = dataManagerProcess(sql, root, async () => ({
      kind: "download-fonts",
      completed: true,
    }));
    const ids: string[] = [],
      fresh = () => {
        const deadline = Date.now() + 60000;
        return {
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          requestedDeadlineAt: deadline,
          trigger: "cli" as const,
        };
      },
      listed = async () =>
        (await dm.store.listUnsettled())
          .map((record) => record.status.id)
          .filter((id) => ids.includes(id));
    try {
      const finished = (await dm.runtime.admit({ kind: "download-fonts" }, fresh())).id;
      ids.push(finished);
      await dm.runtime.settled(finished);
      const [row] = await sql`SELECT released_at FROM data_manager.job WHERE id=${finished}`;
      expect(row?.released_at).toBeInstanceOf(Date);
      expect(await listed()).toEqual([]);

      // A crash after the release and before its record leaves the row listed;
      // the next startup finds the lease gone and records that.
      await sql`UPDATE data_manager.job SET released_at=NULL WHERE id=${finished}`;
      expect(await listed()).toEqual([finished]);
      const { recordReleased } = dm.store;
      dm.store.recordReleased = async (id) => {
        dm.store.recordReleased = recordReleased;
        throw Error(`Synthetic lost release of ${id}`);
      };
      // The database fails during the first attempt, so a second one follows.
      await dm.runtime.reconcile();
      await dm.runtime.settled(finished);
      expect(dm.store.recordReleased).toBe(recordReleased);
      expect(await listed()).toEqual([]);

      // A job a backup restore closed has no execution row; the control prune
      // sweeps its key and the API's job retention deletes it.
      await sql`UPDATE data_manager.job SET execution_admission=NULL,execution_progress=NULL,execution_completion=NULL,released_at=NULL WHERE id=${finished}`;
      expect(await listed()).toEqual([]);
      // A release recorded for it would make the API delete it before the
      // prune removed the files named by its key; only that prune marks it.
      await dm.store.recordReleased(finished);
      const [restored] = await sql`SELECT released_at FROM data_manager.job WHERE id=${finished}`;
      expect(restored?.released_at).toBeNull();

      const { record } = await dm.store.admit({ kind: "download-fonts" }, fresh());
      ids.push(record.status.id);
      expect(await listed()).toEqual([record.status.id]);
    } finally {
      await dm.runtime.close();
      await sql`DELETE FROM data_manager.job WHERE id=ANY(${ids}::uuid[])`;
      control.closeControlInstallation(dm.installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
