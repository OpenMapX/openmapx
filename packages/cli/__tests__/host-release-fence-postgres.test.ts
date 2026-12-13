import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { DATA_ADVISORY_LOCKS } from "@openmapx/core/data-manager-sdk";
import type { ExecutionRef } from "@openmapx/core/ops";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  releaseFenceCommand,
  runReleaseFence,
} from "../../../apps/api/src/services/__tests__/crash-points/support/release-fence";
import { createMigratedPostgresContainer } from "../../../apps/api/src/test/postgres-fixture";
import { createDataConfigurationMaintenance } from "../../../services/data-manager/src/jobs/execution/configuration-maintenance";
import { readHostUpdateBackupDatabaseState } from "../src/lib/backup-common";
import { databaseClientExec } from "../src/lib/database-session";

type Fixture = Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
const state = vi.hoisted(() => ({ fixture: null as unknown, psqlRuns: 0, crashHarness: false }));

// The compose runner is the only replaced boundary: the fixed `psql` command
// runs unchanged in the disposable PostGIS container instead of the stack's.
vi.mock("../src/lib/rollback", () => ({
  cliComposeRunner: () => async (args: readonly string[]) => {
    const fixture = state.fixture as Fixture;
    const prefix = [...databaseClientExec("postgis"), "psql"];
    if (JSON.stringify(args.slice(0, prefix.length)) !== JSON.stringify(prefix))
      throw Error("not the fixed psql command");
    if (state.crashHarness) {
      const command = releaseFenceCommand(args.slice(prefix.length));
      if (!command) throw Error("Unrecognized crash harness command");
      return { stdout: await runReleaseFence(fixture.connectionUri, command.statements) };
    }
    const environment = args[3]?.split("=") ?? [];
    const psql = args
      .slice(prefix.length)
      .map((arg, index, all) =>
        all[index - 1] === "-d" && arg === "openmapx" ? "openmapx_test" : arg,
      );
    state.psqlRuns += 1;
    const result = await fixture.container.exec(["psql", ...psql], {
      env: { [environment[0] ?? "PGTZ"]: environment[1] ?? "" },
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(-1)[0];
      throw Error(`exit ${result.exitCode}: ${detail}`);
    }
    return { stdout: result.stdout.replace(/\n$/, "") };
  },
}));

const { hostReleaseFence } = await import("../src/lib/host-release-fence");

const enabled = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1";
const [LOCK_NAMESPACE, LOCK_KEY] = DATA_ADVISORY_LOCKS.dataAdmission;
const digest = "c".repeat(64);
const manifestDigest = `sha256:${digest}`;
const fromRevisionId = `cfg1_${"x".repeat(43)}`;
let fixture: Fixture;
let infraDir: string;
let dataManager: ReturnType<typeof createDataConfigurationMaintenance>;

function hostOwner(deadlineAt = Date.now() + 3_600_000): ExecutionRef {
  const key = randomUUID().replaceAll("-", "");
  return {
    executor: "host-cli",
    principal: "host-cli",
    executionId: randomUUID(),
    operationKey: `opk1_${key}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt,
  };
}
function identity(updateId = randomUUID(), owner = hostOwner()) {
  return { updateId, owner, fromRevisionId, manifestDigest };
}
async function fenceRows(): Promise<Record<string, unknown>[]> {
  const rows = await fixture.sql.unsafe(
    "SELECT maintenance_id::text,fence_id::text,operation_key,status,outcome,input::text,prepared_at::text,settled_at::text FROM data_manager.configuration_fence ORDER BY maintenance_id",
  );
  return rows.map((row) => ({ ...row }));
}
async function insertJob(options: { finished: boolean; publication?: "unknown" }) {
  const key = `opk1_${randomUUID().replaceAll("-", "")}`;
  const rows = await fixture.sql.unsafe(
    options.finished
      ? "INSERT INTO data_manager.job(kind,status,trigger,finished_at,operation_key,operation_fingerprint,execution_fingerprint,admitted_at,deadline_at,execution_input,execution_state,execution_ref) VALUES('generation-link','failed','agent',now(),$1,repeat('a',64),repeat('b',64),now(),now()+interval '1 hour','{}',$2::text::jsonb,'{}') RETURNING id::text"
      : "INSERT INTO data_manager.job(kind,status,trigger,operation_key,operation_fingerprint,execution_fingerprint,admitted_at,deadline_at,execution_input,execution_state,execution_ref,execution_admission,execution_progress) VALUES('generation-link','running','agent',$1,repeat('a',64),repeat('b',64),now(),now()+interval '1 hour','{}',$2::text::jsonb,'{}','{}','{}') RETURNING id::text",
    [key, JSON.stringify(options.publication ? { publication: options.publication } : {})],
  );
  return String(rows[0]?.id);
}
/** Holds data admission's lock exclusively in an open transaction until released. */
async function holdAdmissionLock(
  during?: (tx: { unsafe: Fixture["sql"]["unsafe"] }) => Promise<void>,
) {
  let release!: () => void;
  let held!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const acquired = new Promise<void>((resolve) => {
    held = resolve;
  });
  const transaction = fixture.sql.begin(async (tx) => {
    await tx.unsafe("SELECT pg_advisory_xact_lock($1::int,$2::int)", [LOCK_NAMESPACE, LOCK_KEY]);
    await during?.(tx);
    held();
    await released;
  });
  await acquired;
  return {
    async commit() {
      release();
      await transaction;
    },
  };
}
async function admitted(): Promise<boolean> {
  try {
    await dataManager.withAdmission(async () => undefined);
    return true;
  } catch (error) {
    if ((error as Error).message === "configuration_maintenance_busy") return false;
    throw error;
  }
}

describe.skipIf(!enabled)("host release fence in PostgreSQL", () => {
  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    state.fixture = fixture;
    infraDir = mkdtempSync(join(tmpdir(), "openmapx-host-fence-"));
    mkdirSync(join(infraDir, "data"));
    control.provisionControlDirectories(infraDir);
    dataManager = createDataConfigurationMaintenance(
      fixture.sql,
      control.openControlInstallation({
        infraDir,
        role: "data-manager",
        serviceIds: ["data-manager"],
      }),
    );
    await dataManager.startup();
  }, 120_000);
  afterAll(async () => {
    await fixture?.stop();
    if (infraDir) rmSync(infraDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    for (const table of ["configuration_fence", "job", "offline_package_job"])
      await fixture.sql.unsafe(`DELETE FROM data_manager.${table}`);
  });

  it("uses the crash harness session for the CLI's actual prepare, verify and settle queries", async () => {
    const id = identity();
    state.crashHarness = true;
    try {
      await hostReleaseFence.prepare(id);
      expect(await admitted()).toBe(false);
      await hostReleaseFence.verify(id);
      await expect(hostReleaseFence.prepare(identity())).rejects.toMatchObject({ statusCode: 409 });
      await hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" });
      expect(await admitted()).toBe(true);
      expect(await fenceRows()).toEqual([
        expect.objectContaining({ status: "settled", outcome: "applied" }),
      ]);
    } finally {
      state.crashHarness = false;
    }
  });

  it("rolls back unfinished crash harness transactions when a later statement fails", async () => {
    await expect(
      runReleaseFence(fixture.connectionUri, [
        "BEGIN",
        "INSERT INTO data_manager.configuration_fence(maintenance_id, fence_id, operation_key, candidate_id, plan_digest, input, status) VALUES(gen_random_uuid(), gen_random_uuid(), 'fixture', gen_random_uuid(), repeat('a',64), '{}', 'prepared')",
        "SELECT 1 / 0",
      ]),
    ).rejects.toMatchObject({ code: "22012" });
    expect(await fenceRows()).toEqual([]);
    expect(await admitted()).toBe(true);
  });

  it("identifies the prepared update and its owner in a pre-update database backup", async () => {
    const id = identity();
    await hostReleaseFence.prepare(id);
    const prepared = await readHostUpdateBackupDatabaseState();
    expect(prepared.preparedFences).toEqual([
      {
        maintenanceId: id.updateId,
        candidateId: id.updateId,
        fenceId: id.owner.executionId,
        operationKey: id.owner.operationKey,
        executor: "host-cli",
        principal: "host-cli",
      },
    ]);
    await hostReleaseFence.settle({ updateId: id.updateId, outcome: "contained" });
    const closed = await readHostUpdateBackupDatabaseState();
    expect(closed.preparedFences).toEqual([]);
  });

  it("fences data-manager admission with the contract's row and releases it once", async () => {
    const id = identity();
    expect(await admitted()).toBe(true);
    await hostReleaseFence.prepare(id);
    const [prepared] = await fenceRows();
    expect(prepared).toMatchObject({
      maintenance_id: id.updateId,
      fence_id: id.owner.executionId,
      operation_key: id.owner.operationKey,
      status: "prepared",
      outcome: null,
    });
    expect(JSON.parse(String(prepared?.input))).toEqual({
      maintenanceId: id.updateId,
      candidateId: id.updateId,
      ownerPrepare: id.owner,
      planDigest: digest,
      revisionId: fromRevisionId,
      hardlinkPlanDigest: null,
      serviceIds: ["data-manager"],
      coordinatorMode: "require-running",
    });
    // Data-manager's own fence store reads the row and refuses admission.
    expect(await admitted()).toBe(false);
    await hostReleaseFence.verify({ updateId: id.updateId, manifestDigest });
    await expect(
      hostReleaseFence.verify({ updateId: id.updateId, manifestDigest: "d".repeat(64) }),
    ).rejects.toThrow(/another release/);

    // A repeat of the identical request is answered by the same row.
    await hostReleaseFence.prepare(id);
    expect(await fenceRows()).toEqual([prepared]);
    // An altered owner is not the same request.
    await expect(
      hostReleaseFence.prepare({
        ...id,
        owner: { ...id.owner, deadlineAt: id.owner.deadlineAt + 1 },
      }),
    ).rejects.toThrow(/another owner/);
    expect(await fenceRows()).toEqual([prepared]);

    await hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" });
    expect(await admitted()).toBe(true);
    await hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" });
    await expect(
      hostReleaseFence.settle({ updateId: id.updateId, outcome: "contained" }),
    ).rejects.toThrow(/applied/);
    await expect(
      hostReleaseFence.verify({ updateId: id.updateId, manifestDigest }),
    ).rejects.toThrow(/settled as applied/);
    const [settled] = await fenceRows();
    expect(settled).toMatchObject({
      status: "settled",
      outcome: "applied",
      input: prepared?.input,
    });
    // A settled update is never fenced again.
    await expect(hostReleaseFence.prepare(id)).rejects.toThrow(/already settled/);
    expect(await fenceRows()).toEqual([settled]);
  }, 60_000);

  it("refuses while data work is unfinished, unknown or another maintenance is fenced", async () => {
    const id = identity();
    await insertJob({ finished: false });
    await expect(hostReleaseFence.prepare(id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/data job/),
    });
    await fixture.sql.unsafe("DELETE FROM data_manager.job");
    await insertJob({ finished: true, publication: "unknown" });
    await expect(hostReleaseFence.prepare(id)).rejects.toMatchObject({ statusCode: 409 });
    await fixture.sql.unsafe("DELETE FROM data_manager.job");
    await fixture.sql.unsafe(
      "INSERT INTO data_manager.offline_package_job(id,request_key,package_id,request,status,created_at,updated_at) VALUES(gen_random_uuid(),'request','package','{}','preparing',now(),now())",
    );
    await expect(hostReleaseFence.prepare(id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/offline package/),
    });
    await fixture.sql.unsafe("DELETE FROM data_manager.offline_package_job");
    expect(await fenceRows()).toEqual([]);

    // Another update's prepared fence, and its row, stay as they are.
    const other = identity();
    await hostReleaseFence.prepare(other);
    const before = await fenceRows();
    await expect(hostReleaseFence.prepare(id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another configuration maintenance/),
    });
    await expect(
      hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" }),
    ).rejects.toThrow(/never prepared/);
    expect(await fenceRows()).toEqual(before);
  }, 60_000);

  it("sees an admission committed while it waited for the lock", async () => {
    const id = identity();
    const holder = await holdAdmissionLock(async (tx) => {
      await tx.unsafe(
        "INSERT INTO data_manager.job(kind,status,trigger,operation_key,operation_fingerprint,execution_fingerprint,admitted_at,deadline_at,execution_input,execution_state,execution_ref,execution_admission,execution_progress) VALUES('traffic-live','running','cron',$1,repeat('a',64),repeat('b',64),now(),now()+interval '1 hour','{}','{}','{}','{}','{}')",
        [`opk1_${randomUUID().replaceAll("-", "")}`],
      );
    });
    const runs = state.psqlRuns;
    const preparing = hostReleaseFence.prepare(id).then(
      () => "prepared",
      (error: Error & { statusCode?: number }) => error,
    );
    // The prepare is waiting for the lock when the admission commits.
    await vi.waitFor(() => expect(state.psqlRuns).toBe(runs + 1));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await holder.commit();
    expect(await preparing).toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/data job/),
    });
    expect(await fenceRows()).toEqual([]);
  }, 60_000);

  it("waits for the admission lock only for a bounded time and changes nothing", async () => {
    const holder = await holdAdmissionLock();
    const started = Date.now();
    try {
      await expect(hostReleaseFence.prepare(identity())).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/stayed locked/),
      });
    } finally {
      await holder.commit();
    }
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(waited).toBeLessThan(30_000);
    expect(await fenceRows()).toEqual([]);
  }, 60_000);

  it("keeps the fence prepared while a data job admitted under it is active", async () => {
    const id = identity();
    await hostReleaseFence.prepare(id);
    const job = await insertJob({ finished: false });
    await expect(
      hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" }),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/stays prepared/) });
    await expect(hostReleaseFence.settle({ ...id, outcome: "unused" })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect((await fenceRows())[0]).toMatchObject({ status: "prepared" });
    expect(await admitted()).toBe(false);
    await fixture.sql.unsafe(
      "UPDATE data_manager.job SET finished_at=now(),status='succeeded',execution_state='{\"publication\":\"unknown\"}' WHERE id=$1::uuid",
      [job],
    );
    await expect(
      hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await fixture.sql.unsafe(
      'UPDATE data_manager.job SET execution_state=\'{"publication":"committed"}\' WHERE id=$1::uuid',
      [job],
    );
    await hostReleaseFence.settle({ updateId: id.updateId, outcome: "contained" });
    expect((await fenceRows())[0]).toMatchObject({ status: "settled", outcome: "contained" });
    expect(await admitted()).toBe(true);
  }, 60_000);

  it("refuses a prepare that arrives after the update was settled as unused", async () => {
    const id = identity();
    // Never prepared: the settled record still names the update.
    await hostReleaseFence.settle({ ...id, outcome: "unused" });
    await hostReleaseFence.settle({ ...id, outcome: "unused" });
    const [tombstone] = await fenceRows();
    expect(tombstone).toMatchObject({
      maintenance_id: id.updateId,
      fence_id: id.owner.executionId,
      status: "settled",
      outcome: "unused",
    });
    await expect(hostReleaseFence.prepare(id)).rejects.toThrow(/already settled as unused/);
    await expect(
      hostReleaseFence.settle({ updateId: id.updateId, outcome: "applied" }),
    ).rejects.toThrow(/unused/);
    expect(await fenceRows()).toEqual([tombstone]);
    expect(await admitted()).toBe(true);
    // The same owner cannot fence another update either.
    await expect(hostReleaseFence.prepare({ ...identity(randomUUID(), id.owner) })).rejects.toThrow(
      /owner/,
    );
  }, 60_000);

  it("leaves no prepared fence whichever of a late prepare and its cleanup gets the lock first", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await fixture.sql.unsafe("DELETE FROM data_manager.configuration_fence");
      const id = identity();
      const holder = await holdAdmissionLock();
      const runs = state.psqlRuns;
      const late = hostReleaseFence.prepare(id).then(
        () => "prepared",
        (error: Error) => error.message,
      );
      const cleanup = hostReleaseFence.settle({ ...id, outcome: "unused" });
      await vi.waitFor(() => expect(state.psqlRuns).toBe(runs + 2));
      await new Promise((resolve) => setTimeout(resolve, 500));
      await holder.commit();
      await cleanup;
      await late;
      const rows = await fenceRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        maintenance_id: id.updateId,
        status: "settled",
        outcome: "unused",
      });
      expect(await admitted()).toBe(true);
    }
  }, 120_000);

  it("refuses a prepare that reaches the database after its window", async () => {
    const id = identity();
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(real - 600_000);
    try {
      await expect(hostReleaseFence.prepare(id)).rejects.toThrow(/after its time/);
    } finally {
      clock.mockRestore();
    }
    expect(await fenceRows()).toEqual([]);
  }, 60_000);

  it("leaves an agent's fence row untouched", async () => {
    const agentMaintenance = randomUUID();
    await fixture.sql.unsafe(
      "INSERT INTO data_manager.configuration_fence(maintenance_id,fence_id,operation_key,candidate_id,plan_digest,input,status) VALUES($1::uuid,gen_random_uuid(),$2,$1::uuid,repeat('e',64),'{\"agent\":true}','prepared')",
      [agentMaintenance, `opk1_${randomUUID().replaceAll("-", "")}`],
    );
    const before = await fenceRows();
    const id = identity();
    await expect(
      hostReleaseFence.settle({ updateId: agentMaintenance, outcome: "contained" }),
    ).rejects.toThrow(/not this host update's fence/);
    await expect(
      hostReleaseFence.settle({ ...identity(agentMaintenance), outcome: "unused" }),
    ).rejects.toThrow(/not this host update's fence/);
    await expect(
      hostReleaseFence.verify({ updateId: agentMaintenance, manifestDigest }),
    ).rejects.toThrow(/not this host update's fence/);
    await expect(hostReleaseFence.prepare(id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await fenceRows()).toEqual(before);
    // An unused settlement of another, never-prepared update records only that update.
    await hostReleaseFence.settle({ ...id, outcome: "unused" });
    const after = await fenceRows();
    expect(after.filter((row) => row.maintenance_id === agentMaintenance)).toEqual(before);
  }, 60_000);
});
