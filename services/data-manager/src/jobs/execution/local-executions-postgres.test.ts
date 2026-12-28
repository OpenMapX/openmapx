import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  type DataExecutionInput,
  type DataExecutionStatus,
  type HardlinkEntry,
  isDataExecutionTerminal,
  LOCAL_DATA_EXECUTION_KINDS,
} from "@openmapx/core/data-manager-contracts";
import { createDataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { createControlRootOperationKey, parseControlRootOperationKey } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import Fastify from "fastify";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyGeneratedHardlinks,
  DataManagerBusyError,
} from "../../../../../packages/cli/src/lib/hardlinks.js";
import { registerApi } from "../../api.js";
import { registerAuth } from "../../auth.js";
import { requestTrafficMaintenance } from "../traffic/maintenance.js";
import { resolveOperationsProfile } from "../transitous/operations-profile.js";
import { createDataConfigurationMaintenance } from "./configuration-maintenance.js";
import { installLocalDataExecutions } from "./local.js";
import { createDataExecutionReceiver } from "./receiver.js";
import { createDataExecutionRuntime, type DataExecutionRuntime } from "./runtime.js";
import { createPostgresDataExecutionStore } from "./store.js";
import { dataExecutionWorkerContext } from "./worker-scope.js";

const inputs: Record<(typeof LOCAL_DATA_EXECUTION_KINDS)[number], DataExecutionInput> = {
  "traffic-live": { kind: "traffic-live" },
  "traffic-maintenance": { kind: "traffic-maintenance", task: "ways-to-edges" },
  "traffic-predicted": { kind: "traffic-predicted" },
  "transit-proposal": {
    kind: "transit-proposal",
    proposalId: "00000000-0000-4000-8000-000000000042",
  },
  "data-reload": { kind: "data-reload" },
  "ambient-publication": { kind: "ambient-publication", action: "enable" },
  "generation-link": {
    kind: "generation-link",
    revisionId: `cfg1_${"g".repeat(43)}`,
    planDigest: "d".repeat(64),
    leaseId: null,
  },
};
/** The kinds whose in-process work stores only its kind; a hardlink
 * application stores what it linked, and has tests of its own below. */
const KIND_ONLY_LOCAL_KINDS = LOCAL_DATA_EXECUTION_KINDS.filter(
  (kind) => kind !== "generation-link",
);
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
describe.skipIf(
  !process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL &&
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1",
)("local data executions", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });
  async function harness(options: { infraDir?: string; fence?: boolean } = {}) {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const sql = postgres(url, { max: 6 });
    const root = options.infraDir ?? mkdtempSync(join(tmpdir(), "omx-local-executions-"));
    mkdirSync(join(root, "data"), { recursive: true, mode: 0o700 });
    await control.provisionControlDirectories(root);
    const installation = control.openControlInstallation({
        infraDir: root,
        role: "data-manager",
        serviceIds: ["data-manager", "valhalla"],
      }),
      journal = control.createDataExecutionControlJournal(installation, sql),
      fence = options.fence ? createDataConfigurationMaintenance(sql, installation) : undefined;
    await fence?.startup();
    const store = createPostgresDataExecutionStore(sql, {
      controlJournal: journal,
      ...(fence ? { configurationFence: fence } : {}),
    });
    const fonts = { started: deferred(), release: deferred() };
    const runtimes: DataExecutionRuntime[] = [];
    const keys: string[] = [];
    const runtime = () => {
      const created = createDataExecutionRuntime({
        store,
        dispatch: async () => {
          fonts.started.resolve();
          await fonts.release.promise;
          return { kind: "download-fonts", completed: true };
        },
      });
      runtimes.push(created);
      return created;
    };
    const admit = (
      target: DataExecutionRuntime,
      input: DataExecutionInput,
      work?: () => Promise<unknown>,
    ) => {
      const deadline = Date.now() + 60_000,
        operationKey = createControlRootOperationKey({
          notAfter: deadline,
          nonce: randomBytes(16),
        });
      keys.push(operationKey);
      return target.admit(input, {
        operationKey,
        requestedDeadlineAt: deadline,
        trigger: "cli",
        ...(work
          ? {
              work: async () => {
                await work();
                return { kind: input.kind } as never;
              },
            }
          : {}),
      });
    };
    const leases = () =>
      control
        .openLeaseStore({ directory: control.leaseStoreDirectory(root), purpose: "test" })
        .list();
    const terminal = async (target: DataExecutionRuntime, id: string) => {
      await expect
        .poll(
          async () => {
            const status = await target.inspect(id);
            return status && isDataExecutionTerminal(status) ? status.status : null;
          },
          { timeout: 20_000 },
        )
        .not.toBeNull();
      return (await target.inspect(id)) as DataExecutionStatus;
    };
    cleanups.push(async () => {
      fonts.release.resolve();
      for (const created of runtimes) await created.close();
      await sql`DELETE FROM data_manager.job WHERE operation_key = ANY(${keys})`;
      control.closeControlInstallation(installation);
      await sql.end();
      rmSync(root, { recursive: true, force: true });
    });
    return { sql, root, installation, store, runtime, admit, leases, terminal, fonts, keys };
  }

  it("runs live traffic while an exclusive job holds data-manager, and refuses a second exclusive job", async () => {
    const h = await harness(),
      runtime = h.runtime();
    const fonts = await h.admit(runtime, { kind: "download-fonts" });
    await h.fonts.started.promise;
    expect(await h.leases()).toHaveLength(1);
    let leasesDuringLive: unknown[] | undefined;
    const live = await h.admit(runtime, { kind: "traffic-live" }, async () => {
      leasesDuringLive = await h.leases();
    });
    expect((await h.terminal(runtime, live.id)).status).toBe("succeeded");
    for (const kind of ["traffic-predicted", "traffic-maintenance"] as const) {
      await expect(h.admit(runtime, inputs[kind], async () => {})).rejects.toThrow(
        "configuration_maintenance_busy",
      );
    }
    // The live run took no lease of its own beside the exclusive job's.
    expect(leasesDuringLive).toHaveLength(1);
    await expect(h.admit(runtime, { kind: "data-reload" }, async () => {})).rejects.toMatchObject({
      message: "configuration_maintenance_busy",
      code: "DATA_JOB_RUNNING",
    });
    h.fonts.release.resolve();
    expect((await h.terminal(runtime, fonts.id)).status).toBe("succeeded");
    await expect.poll(() => h.leases(), { timeout: 15_000 }).toEqual([]);
  }, 60_000);

  it.each(KIND_ONLY_LOCAL_KINDS)(
    "admits %s with its lease class, and runs it to its terminal",
    async (kind) => {
      const h = await harness(),
        runtime = h.runtime();
      let leasesDuringWork: Array<{ targets?: readonly string[] }> | undefined;
      const admitted = await h.admit(runtime, inputs[kind], async () => {
        leasesDuringWork = (await h.leases()) as never;
      });
      const record = await h.store.inspect(admitted.id);
      expect(record?.input).toEqual(inputs[kind]);
      const done = await h.terminal(runtime, admitted.id);
      expect(done).toMatchObject({ status: "succeeded", result: { kind } });
      expect(leasesDuringWork).toHaveLength(kind === "traffic-live" ? 0 : 1);
      if (kind === "traffic-maintenance" || kind === "traffic-predicted")
        expect(leasesDuringWork?.[0]?.targets).toEqual(["valhalla"]);
      expect((await h.store.inspect(admitted.id))?.finishedAt).not.toBeNull();
      await expect.poll(() => h.leases(), { timeout: 15_000 }).toEqual([]);
    },
    60_000,
  );

  it.each(["traffic-live", "ambient-publication"] as const)(
    "cancels a running %s execution and releases what it holds",
    async (kind) => {
      const h = await harness(),
        runtime = h.runtime(),
        running = deferred();
      const admitted = await h.admit(runtime, inputs[kind], async () => {
        const signal = dataExecutionWorkerContext()?.signal;
        if (!signal) throw Error("Worker scope required");
        running.resolve();
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      });
      await running.promise;
      await runtime.requestCancel({
        id: admitted.id,
        operationKey: admitted.operationKey,
        fingerprint: admitted.fingerprint,
      });
      expect((await h.terminal(runtime, admitted.id)).status).toBe("cancelled");
      await expect.poll(() => h.leases(), { timeout: 15_000 }).toEqual([]);
    },
    60_000,
  );

  it.each([true, false])(
    "retains the lease and records publication after cancellation and watchdog ok=%s",
    async (ok) => {
      const health = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 200 }));
      cleanups.push(async () => {
        health.mockRestore();
      });
      const h = await harness(),
        runtime = h.runtime();
      const graph = join(h.root, "data", "valhalla", "osm-pbf");
      mkdirSync(graph, { recursive: true });
      writeFileSync(join(graph, "traffic-engine.json"), "{}");
      const admitted = await h.admit(runtime, inputs["traffic-maintenance"], () =>
        requestTrafficMaintenance({ plan: "rebuild-extract" }),
      );
      const request = join(graph, ".traffic-request.json");
      await expect
        .poll(() => readdirSync(graph), { timeout: 10000 })
        .toContain(".traffic-request.json");
      const { operationId } = JSON.parse(readFileSync(request, "utf8"));
      const fence = join(graph, ".traffic-maintenance.json");
      writeFileSync(fence, readFileSync(request));
      writeFileSync(
        join(graph, ".traffic-result.json"),
        JSON.stringify({ operationId, ok: false }),
      );
      await runtime.requestCancel({
        id: admitted.id,
        operationKey: admitted.operationKey,
        fingerprint: admitted.fingerprint,
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 1300));
        expect((await h.leases())[0]?.targets).toEqual(["valhalla"]);
        expect((await h.store.inspect(admitted.id))?.finishedAt).toBeNull();
      } finally {
        const generation = "a".repeat(64);
        writeFileSync(
          join(graph, "traffic-generations.json"),
          JSON.stringify({
            schemaVersion: 1,
            graphGeneration: generation,
            extractGeneration: generation,
            waysToEdgesGeneration: generation,
            completedAt: new Date().toISOString(),
          }),
        );
        writeFileSync(
          join(graph, ".traffic-result.json"),
          JSON.stringify({ operationId, ok, graphGeneration: generation }),
        );
        rmSync(fence);
      }
      expect(await h.terminal(runtime, admitted.id)).toMatchObject({
        status: "cancelled",
        publication: "committed",
      });
      await expect.poll(() => h.leases()).toEqual([]);
    },
    60000,
  );

  it.each(["answered", "missing", "unhealthy", "failed-fenced"])(
    "reconciles an abandoned traffic execution without resubmitting (%s)",
    async (outcome) => {
      const expired = outcome !== "answered";
      const health = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 503 }));
      cleanups.push(async () => {
        health.mockRestore();
      });
      const h = await harness({ fence: true }),
        dead = h.runtime(),
        next = h.runtime(),
        gone = deferred(),
        submitted = deferred();
      const graph = join(h.root, "data", "valhalla", "osm-pbf");
      mkdirSync(graph, { recursive: true });
      const request = join(graph, ".traffic-request.json");
      const admitted = await h.admit(dead, inputs["traffic-maintenance"], async () => {
        const fingerprint = dataExecutionWorkerContext()?.execution.fingerprint;
        if (!fingerprint) throw Error("Missing execution");
        const plan = "rebuild-extract";
        writeFileSync(
          request,
          JSON.stringify({
            operationId: createHash("sha256")
              .update(fingerprint + plan)
              .digest("hex"),
            plan,
            expectedGeneration: null,
            deadlineAt: expired ? 1 : Date.now() + 60000,
          }),
        );
        submitted.resolve();
        await gone.promise;
        throw Error("process ended");
      });
      await submitted.promise;
      const original = readFileSync(request, "utf8");
      const fence = join(graph, ".traffic-maintenance.json");
      if (expired) writeFileSync(fence, original);
      if (outcome === "failed-fenced")
        writeFileSync(
          join(graph, ".traffic-result.json"),
          JSON.stringify({ operationId: JSON.parse(original).operationId, ok: false }),
        );
      if (outcome === "unhealthy")
        writeFileSync(
          join(graph, ".traffic-result.json"),
          JSON.stringify({
            operationId: JSON.parse(original).operationId,
            ok: true,
            graphGeneration: "a".repeat(64),
          }),
        );
      const left = await h.store.inspect(admitted.id);
      // As a process leaves it that could not ask Valhalla before it died as well.
      if (expired && left)
        await h.store.checkpoint(admitted.id, left.version, {
          status: "interrupted",
          publication: "unknown",
        });
      try {
        await next.reconcile();
        // Visible as waiting at once, also while Valhalla still has time left.
        await expect
          .poll(() => h.store.inspect(admitted.id), { timeout: 5_000 })
          .toMatchObject({
            finishedAt: null,
            status: { status: "interrupted", publication: "committed" },
          });
        expect((await h.leases())[0]?.targets).toEqual(["valhalla"]);
        const live = await h.admit(next, { kind: "traffic-live" }, async () => {});
        expect((await h.terminal(next, live.id)).status).toBe("succeeded");
        if (expired) rmSync(fence);
        else
          writeFileSync(
            join(graph, ".traffic-result.json"),
            JSON.stringify({ operationId: JSON.parse(original).operationId, ok: false }),
          );
        expect(await h.terminal(next, admitted.id)).toMatchObject({
          status: "failed",
          publication: "committed",
        });
        if (outcome === "missing")
          expect(JSON.parse(readFileSync(request, "utf8")).withdrawn).toBe(true);
        else expect(readFileSync(request, "utf8")).toBe(original);
        await expect.poll(() => h.leases(), { timeout: 20_000 }).toEqual([]);
      } finally {
        gone.resolve();
      }
      await dead.settled(admitted.id);
    },
    60000,
  );

  it("records no end while Valhalla has the job's request, even when its message cannot be stored", async () => {
    const h = await harness(),
      runtime = h.runtime(),
      graph = join(h.root, "data", "valhalla", "osm-pbf"),
      { checkpoint } = h.store;
    mkdirSync(graph, { recursive: true });
    let refused = 0;
    h.store.checkpoint = async (id, version, patch) => {
      if (patch.diagnostics && !refused++) throw Error("Synthetic lost message");
      return checkpoint(id, version, patch);
    };
    let operationId = "";
    const admitted = await h.admit(runtime, inputs["traffic-maintenance"], async () => {
      const plan = "rebuild-extract";
      operationId = createHash("sha256")
        .update(`${dataExecutionWorkerContext()?.execution.fingerprint}${plan}`)
        .digest("hex");
      writeFileSync(
        join(graph, ".traffic-request.json"),
        JSON.stringify({
          operationId,
          plan,
          expectedGeneration: null,
          deadlineAt: Date.now() + 60000,
        }),
      );
      throw Error("Synthetic work failure");
    });
    await expect.poll(() => refused, { timeout: 20_000 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const [row] =
      await h.sql`SELECT finished_at,execution_completion FROM data_manager.job WHERE id=${admitted.id}`;
    expect(row).toEqual({ finished_at: null, execution_completion: null });
    writeFileSync(join(graph, ".traffic-result.json"), JSON.stringify({ operationId, ok: false }));
    expect(await h.terminal(runtime, admitted.id)).toMatchObject({
      status: "failed",
      publication: "committed",
    });
    await expect.poll(() => h.leases(), { timeout: 20_000 }).toEqual([]);
  }, 60000);

  it("keeps the records of many short runs bounded by the prune", async () => {
    const h = await harness(),
      runtime = h.runtime();
    const pruneAfter = Date.now() + control.CONTROL_PRUNE_AFTER_MS + 3_600_000;
    const files = () => {
      const names: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }))
          if (entry.isDirectory()) walk(join(dir, entry.name));
          else names.push(entry.name);
      };
      for (const entry of readdirSync(h.root, { withFileTypes: true }))
        if (entry.isDirectory() && entry.name !== "data") walk(join(h.root, entry.name));
      return names;
    };
    for (let round = 0; round < 2; round++) {
      const batch: string[] = [];
      for (let cycle = 0; cycle < 30; cycle++) {
        const admitted = await h.admit(runtime, { kind: "traffic-live" }, async () => {});
        batch.push(admitted.operationKey);
        await runtime.settled(admitted.id);
      }
      // Every record of a run is on its job row; no file is named after it.
      const named = () => files().filter((name) => batch.some((key) => name.includes(key)));
      const rows = () => h.sql`SELECT id FROM data_manager.job WHERE operation_key = ANY(${batch})`;
      const executionRows = () =>
        h.sql`SELECT id FROM data_manager.job WHERE operation_key = ANY(${batch}) AND execution_admission IS NOT NULL`;
      expect(named()).toEqual([]);
      expect(await executionRows()).toHaveLength(30);
      const removed = await control.pruneControlRecords(h.installation, { now: pruneAfter });
      expect(removed.sort()).toEqual([...batch].sort());
      // The job rows stay for the API's job retention, without their execution rows.
      expect(await executionRows()).toHaveLength(0);
      expect(await rows()).toHaveLength(30);
    }
  }, 120_000);

  /** A checkout whose applied generation names a plan with work, and
   * data-manager's `/link` on the durable runtime, both over one data
   * directory. Requests can be sent as the host CLI or Data Manager. */
  async function linkFixture(options: { fence?: boolean; entries?: HardlinkEntry[] } = {}) {
    const repo = mkdtempSync(join(tmpdir(), "omx-link-checkout-")),
      infra = join(repo, "infra", "docker"),
      data = join(infra, "data"),
      revisionId = `cfg1_${"g".repeat(43)}`;
    writeFileSync(join(repo, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(join(repo, "services"));
    mkdirSync(join(infra, services.CONFIGURATION_GENERATIONS, revisionId), {
      recursive: true,
      mode: 0o700,
    });
    symlinkSync(`generations/${revisionId}`, join(infra, services.CURRENT_CONFIGURATION));
    // Removed last, after the harness has closed the installation inside it.
    cleanups.push(async () => rmSync(repo, { recursive: true, force: true }));
    const h = await harness({ infraDir: infra, fence: options.fence }),
      runtime = h.runtime();
    const entries = options.entries ?? [
      {
        source: "data/osm",
        target: "data/valhalla/osm-pbf",
        consumerService: "valhalla",
        dataType: "osm-pbf",
      },
    ];
    writeFileSync(
      join(infra, services.CURRENT_CONFIGURATION, services.GENERATED_HARDLINK_PLAN_FILE),
      JSON.stringify(entries),
      { mode: 0o600 },
    );
    mkdirSync(join(data, "osm"), { recursive: true });
    writeFileSync(join(data, "osm", "planet.osm.pbf"), "PBF");
    // The receiver's own fence and dispatcher are never reached by in-process
    // work; a sender's lease is checked against the store's fence.
    const receiver = createDataExecutionReceiver({
      runtime,
      installation: h.installation,
      configurationFence: {} as never,
      dispatcher: {} as never,
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
    });
    installLocalDataExecutions(receiver);
    const token = "link-fixture-host-cli-token-0123456789abcdef",
      tokens = { api: `${token}-api`, "host-cli": token },
      tokenFile = join(repo, "data-manager-token"),
      previousToken = process.env.DATA_MANAGER_TOKEN_FILE;
    writeFileSync(tokenFile, token, { mode: 0o600 });
    const app = Fastify();
    registerAuth(app, tokens);
    registerApi(app, { dataDir: data, executionReceiver: receiver });
    const dataManagerUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    process.env.DATA_MANAGER_TOKEN_FILE = tokenFile;
    cleanups.push(async () => {
      if (previousToken === undefined) delete process.env.DATA_MANAGER_TOKEN_FILE;
      else process.env.DATA_MANAGER_TOKEN_FILE = previousToken;
      await app.close();
      await h.sql`DELETE FROM data_manager.job WHERE kind='generation-link'`;
      await h.sql`DELETE FROM data_manager.configuration_fence`;
    });
    const send = (
      caller: "host-cli",
      leaseId: string | null,
      operationKey = createControlRootOperationKey({
        notAfter: Date.now() + 60_000,
        nonce: randomBytes(16),
      }),
    ) =>
      control.linkGeneration({
        transport: createDataManagerTransport({
          baseUrl: dataManagerUrl,
          authToken: tokens[caller],
        }),
        operationKey,
        deadlineAt: parseControlRootOperationKey(operationKey).notAfter,
        revisionId,
        plan: entries,
        prune: true,
        leaseId,
      });
    const planDigest = control.controlDigest({ plan: entries, prune: true });
    return { h, runtime, repo, infra, data, revisionId, dataManagerUrl, send, planDigest };
  }
  const linkRows = (h: Awaited<ReturnType<typeof harness>>) =>
    h.sql<{ status: string; publication: string; finished: boolean; lease_id: string | null }[]>`
      SELECT status, execution_state->>'publication' AS publication,
        finished_at IS NOT NULL AS finished, execution_input->>'leaseId' AS lease_id
      FROM data_manager.job WHERE kind='generation-link' ORDER BY admitted_at`;

  it("applies a generation's hardlink plan with real work from the host CLI through data-manager", async () => {
    const { h, runtime, repo, data, revisionId, dataManagerUrl } = await linkFixture();
    const apply = () =>
      applyGeneratedHardlinks({ rootDir: repo, requirePlan: true, prune: true, dataManagerUrl });

    expect(await apply()).toMatchObject({ applied: true, linked: 1, via: "data-manager" });
    expect(statSync(join(data, "valhalla", "osm-pbf", "planet.osm.pbf")).ino).toBe(
      statSync(join(data, "osm", "planet.osm.pbf")).ino,
    );
    // The same generation's plan again links nothing new.
    expect(await apply()).toMatchObject({ applied: true, linked: 0, skipped: 1 });
    const runs =
      await h.sql`SELECT status, execution_input FROM data_manager.job WHERE kind='generation-link' ORDER BY admitted_at`;
    expect(runs.map((row) => [row.status, row.execution_input.revisionId])).toEqual([
      ["succeeded", revisionId],
      ["succeeded", revisionId],
    ]);
    // Another data job keeps the plan out until it finishes.
    const fonts = await h.admit(runtime, { kind: "download-fonts" });
    await h.fonts.started.promise;
    await expect(apply()).rejects.toBeInstanceOf(DataManagerBusyError);
    h.fonts.release.resolve();
    expect((await h.terminal(runtime, fonts.id)).status).toBe("succeeded");
    await expect.poll(() => h.leases(), { timeout: 15_000 }).toEqual([]);
  }, 60_000);

  it("applies a plan under the lease its sender holds, which refuses data-manager's own lease", async () => {
    const { h, data, send } = await linkFixture({ fence: true });
    // A host operation holding every service, as `control rollback` does.
    const deadline = Date.now() + 60_000,
      owner = {
        executor: "host-cli" as const,
        principal: "host-cli" as const,
        executionId: randomUUID(),
        operationKey: createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
        operationFingerprint: "a".repeat(64),
        deadlineAt: deadline,
        fingerprint: "b".repeat(64),
      },
      leases = control.agentStoreLeases(h.root, "host-cli"),
      held = await control.admitRootLease(leases, {
        owner,
        ownerKind: "control.rollback",
        targets: ["data-manager"],
      });
    // Without its lease id the plan is refused: data-manager cannot lease itself.
    await expect(send("host-cli", null)).rejects.toMatchObject({ reason: "busy" });
    // With it, data-manager links under that lease and takes none of its own.
    const key = control.generationLinkOperationKey(owner, `cfg1_${"g".repeat(43)}`);
    expect(await send("host-cli", held.leaseId, key)).toMatchObject({ linked: 1 });
    expect((await h.leases()).map((lease) => lease.leaseId)).toEqual([held.leaseId]);
    expect(statSync(join(data, "valhalla", "osm-pbf", "planet.osm.pbf")).ino).toBe(
      statSync(join(data, "osm", "planet.osm.pbf")).ino,
    );
    // The same key observes the application it names instead of running another.
    expect(await send("host-cli", held.leaseId, key)).toMatchObject({ linked: 1, skipped: 0 });
    expect((await linkRows(h)).map((row) => [row.status, row.lease_id])).toEqual([
      ["failed", null],
      ["succeeded", held.leaseId],
    ]);
    // The sender settles its own lease from the answer it got.
    await leases.settle({
      leaseId: held.leaseId,
      key: null,
      settlement: {
        identity: owner,
        outcome: "committed",
        publication: "committed",
        terminalReceiptDigest: "0".repeat(64),
      },
    });
    await leases.release({ leaseId: held.leaseId });
  }, 60_000);

  /** A root owner for a sender's lease, as Data Manager or the host CLI records it. */
  function senderOwner(executor: "host-cli" | "data-manager") {
    const deadline = Date.now() + 60_000;
    return {
      executor,
      principal: executor === "data-manager" ? ("api" as const) : ("host-cli" as const),
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
      operationFingerprint: "a".repeat(64),
      deadlineAt: deadline,
      fingerprint: "b".repeat(64),
    };
  }

  /** Leases in Data Manager's store, taken and given back the way their holders do. */
  function senderLeases(root: string) {
    const leases = control.agentStoreLeases(root, "host-cli");
    return {
      take: async (executor: "host-cli" | "data-manager", targets: string[]) => {
        const owner = senderOwner(executor);
        const lease = await control.admitRootLease(leases, {
          owner,
          ownerKind: "control.rollback",
          targets,
        });
        return { leaseId: lease.leaseId, owner };
      },
      giveBack: async (held: { leaseId: string; owner: ReturnType<typeof senderOwner> }) => {
        await leases.settle({
          leaseId: held.leaseId,
          key: null,
          settlement: {
            identity: held.owner,
            outcome: "committed",
            publication: "committed",
            terminalReceiptDigest: "0".repeat(64),
          },
        });
        await leases.release({ leaseId: held.leaseId });
      },
    };
  }

  it("refuses without effect a lease its sender does not hold live on data-manager", async () => {
    const { h, data, send } = await linkFixture({ fence: true });
    const leases = senderLeases(h.root);
    const refused = async (leaseId: string) => {
      await expect(send("host-cli", leaseId)).rejects.toMatchObject({ reason: "refused" });
      expect(await linkRows(h)).toEqual([]);
      expect(() => statSync(join(data, "valhalla", "osm-pbf", "planet.osm.pbf"))).toThrow();
    };
    // A lease off data-manager, a released one and an unknown one.
    const elsewhere = await leases.take("host-cli", ["valhalla"]);
    await refused(elsewhere.leaseId);
    await leases.giveBack(elsewhere);
    const released = await leases.take("host-cli", ["data-manager"]);
    await leases.giveBack(released);
    await refused(released.leaseId);
    await refused(randomUUID());
    const other = await leases.take("data-manager", ["data-manager"]);
    await refused(other.leaseId);
    await leases.giveBack(other);
  }, 60_000);

  it("refuses without effect a lease it cannot read from the store", async () => {
    const { h, data, send } = await linkFixture({ fence: true });
    const leases = senderLeases(h.root);
    const held = await leases.take("host-cli", ["data-manager"]);
    const file = join(control.leaseStoreDirectory(h.root), control.LEASE_STORE_FILE),
      stored = readFileSync(file, "utf8");
    writeFileSync(file, "{");
    await expect(send("host-cli", held.leaseId)).rejects.toMatchObject({ reason: "unavailable" });
    expect(await linkRows(h)).toEqual([]);
    expect(() => statSync(join(data, "valhalla", "osm-pbf", "planet.osm.pbf"))).toThrow();
    writeFileSync(file, stored);
    await leases.giveBack(held);
  }, 60_000);

  it("beside a prepared fence admits only no unrelated plan", async () => {
    const { h, runtime, revisionId, send, planDigest } = await linkFixture({ fence: true });
    const deadline = Date.now() + 60_000,
      ownerPrepare = {
        executor: "data-manager" as const,
        principal: "api" as const,
        executionId: randomUUID(),
        operationKey: createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
        operationFingerprint: "c".repeat(64),
        deadlineAt: deadline,
        fingerprint: "d".repeat(64),
      },
      maintenanceId = randomUUID();
    await h.sql`INSERT INTO data_manager.configuration_fence
      (maintenance_id, fence_id, operation_key, candidate_id, plan_digest, input, status)
      VALUES (${maintenanceId}::uuid, ${randomUUID()}::uuid, ${ownerPrepare.operationKey},
        ${randomUUID()}::uuid, ${"e".repeat(64)}, ${h.sql.json({
          maintenanceId,
          candidateId: randomUUID(),
          ownerPrepare,
          planDigest: "e".repeat(64),
          revisionId,
          hardlinkPlanDigest: planDigest,
          serviceIds: ["data-manager"],
          coordinatorMode: "require-running",
        })}, 'prepared')`;
    const own = control.rootLeaseId(ownerPrepare);
    // No other job, sender or lease gets past the prepared fence.
    await expect(send("host-cli", null)).rejects.toMatchObject({ reason: "busy" });
    await expect(send("host-cli", own)).rejects.toMatchObject({ reason: "busy" });
    await expect(send("host-cli", randomUUID())).rejects.toMatchObject({ reason: "busy" });
    await expect(h.admit(runtime, { kind: "download-fonts" })).rejects.toThrow(
      "configuration_maintenance_busy",
    );
    expect(await linkRows(h)).toEqual([]);
    expect(await h.leases()).toEqual([]);
  }, 60_000);

  it("ends a plan that fails part-way as failed with links that may have changed, and blocks nothing", async () => {
    const { h, runtime, data, send } = await linkFixture({ fence: true });
    // Another service's file where the plan needs a directory.
    writeFileSync(join(data, "valhalla"), "not a directory");
    const key = createControlRootOperationKey({
      notAfter: Date.now() + 60_000,
      nonce: randomBytes(16),
    });
    await expect(send("host-cli", null, key)).rejects.toBeInstanceOf(control.GenerationLinkFailed);
    // A known outcome: the row is final with its publication committed, so it
    // keeps neither data jobs, nor configuration changes, nor a lease held.
    expect(await linkRows(h)).toEqual([
      { status: "failed", publication: "committed", finished: true, lease_id: null },
    ]);
    await expect.poll(() => h.leases(), { timeout: 15_000 }).toEqual([]);
    expect(
      await h.sql`SELECT id FROM data_manager.job WHERE execution_state->>'publication'='unknown'`,
    ).toEqual([]);
    // Asking again under the same key reports the same outcome without a second run.
    await expect(send("host-cli", null, key)).rejects.toBeInstanceOf(control.GenerationLinkFailed);
    expect(await linkRows(h)).toHaveLength(1);
    const fonts = await h.admit(runtime, { kind: "download-fonts" });
    h.fonts.release.resolve();
    expect((await h.terminal(runtime, fonts.id)).status).toBe("succeeded");
  }, 60_000);
});
