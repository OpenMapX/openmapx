import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresContainer } from "../../../apps/api/src/test/postgres-fixture";
import { dockerCompose, listRunningServices } from "../src/lib/backup-common";
import { runDueBackup } from "../src/lib/backup-schedule";
import { FORMAT_ONE_FIXTURE } from "./helpers/backup-manifest";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

vi.mock("../src/lib/backup-common", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-common")>()),
  dockerCompose: vi.fn(),
  listRunningServices: vi.fn(),
}));

const SLOT = "2026-03-16T04:23:00.000Z";
const NAME = "2026-03-16T04-23-00Z";
const enabled = "BACKUPS_SCHEDULE_TIME=04:23\n";
const instance = "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10";

describe.runIf(process.env.OPENMAPX_RUN_DATABASE_TESTS === "1")(
  "host daily backup admission",
  () => {
    let db: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
    let root: string;
    let infra: string;
    const create = vi.fn(async (_input: { name: string; labels: Record<string, string> }) => {});
    const remove = vi.fn((name: string) =>
      rmSync(join(infra, "backups", name), { recursive: true }),
    );
    const restoreTest = vi.fn(
      async (_name: string): Promise<services.RestoreTestResult | null> => null,
    );
    const discover = vi.fn(async () => [{ id: "postgis", volumes: [{ mode: "pg_dump" }] }]);
    const run = (now = "2026-03-16T06:00:00Z") =>
      runDueBackup(root, { create, discover, remove, restoreTest }, () => new Date(now));
    const jobs =
      () => db.sql`SELECT id, payload, result, status, error, created_by_user_id, started_at IS NOT NULL AS started, finished_at IS NOT NULL AS finished
      FROM admin_job WHERE type='backup.schedule.run'`;
    const configure = (env: string) => writeFileSync(join(infra, ".env"), env, { mode: 0o600 });

    beforeAll(async () => {
      db = await createMigratedPostgresContainer();
      await db.sql.unsafe(`
      CREATE ROLE openmapx_api LOGIN;
      GRANT USAGE ON SCHEMA public, data_manager TO openmapx_api;
      GRANT SELECT, INSERT, UPDATE ON public.admin_job TO openmapx_api;
      GRANT SELECT ON public.attention_observation, public.restore_replay_pending,
        data_manager.configuration_fence TO openmapx_api;`);
      vi.mocked(dockerCompose).mockImplementation(async (_ctx, args) => {
        const match = args.indexOf("psql");
        expect(match).toBeGreaterThan(0);
        expect(args[match - 1]).toBe("postgis");
        const cmd = args.slice(match);
        expect(cmd[cmd.indexOf("-U") + 1]).toBe("openmapx_api");
        expect(cmd[cmd.indexOf("-d") + 1]).toBe("openmapx");
        cmd[cmd.indexOf("-d") + 1] = "openmapx_test";
        const result = await db.container.exec(cmd);
        if (result.exitCode !== 0) throw Error(result.output);
        return result.output;
      });
    }, 90_000);
    afterAll(async () => db?.stop());
    beforeEach(async () => {
      vi.clearAllMocks();
      root = mkdtempSync(join(tmpdir(), "host-daily-"));
      vi.stubEnv("OPENMAPX_ROOT_DIR", root);
      infra = join(root, "infra", "docker");
      mkdirSync(join(infra, "state"), { recursive: true, mode: 0o700 });
      mkdirSync(join(infra, "backups"), { mode: 0o700 });
      writeRecoveryKitSources(infra);
      writeFileSync(join(infra, "state/instance-id"), instance, { mode: 0o600 });
      configure(enabled);
      vi.mocked(listRunningServices).mockResolvedValue(new Set(["postgis"]));
      await db.sql`DELETE FROM admin_job`;
      await db.sql`DELETE FROM restore_replay_pending`;
      await db.sql`DELETE FROM data_manager.configuration_fence`;
      await db.sql`INSERT INTO attention_observation (key, since) VALUES ('backup-schedule-origin', ${SLOT})
      ON CONFLICT (key) DO UPDATE SET since=excluded.since`;
    });
    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    it("uses the host file, includes setup at the exact slot and makes one attempt without the API", async () => {
      vi.stubEnv("BACKUPS_SCHEDULE_ENABLED", "false");
      vi.stubEnv("BACKUPS_SCHEDULE_TIME", "00:00");
      await run("2026-03-16T04:22:59Z");
      expect(await jobs()).toEqual([]);
      await Promise.all([run(), run()]);
      await run();
      const rows = await jobs();
      expect(rows).toEqual([
        expect.objectContaining({
          created_by_user_id: null,
          payload: { slot: SLOT },
          status: "succeeded",
          result: { backupId: NAME, slot: SLOT },
          started: true,
          finished: true,
        }),
      ]);
      expect(create).toHaveBeenCalledExactlyOnceWith({
        name: NAME,
        labels: { "openmapx.purpose": "scheduled", "openmapx.job": rows[0]?.id },
      });
    });

    it("takes only the latest missed slot even without setup history", async () => {
      await db.sql`DELETE FROM attention_observation WHERE key='backup-schedule-origin'`;
      await db.sql`INSERT INTO admin_job(type,status,started_at) VALUES ('backup.schedule.run','succeeded','2026-03-08')`;
      await run();
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: NAME }));
    });

    it("counts a late start in the next slot even if the previous attempt failed", async () => {
      await db.sql`INSERT INTO admin_job(type,status,payload,started_at) VALUES
        ('backup.schedule.run','failed','{"slot":"2026-03-15T04:23:00.000Z"}', ${SLOT})`;
      await run();
      expect(create).not.toHaveBeenCalled();
    });

    function beginExtensionUpdate() {
      const id = "test-extension",
        transactionId = `txn1_${"2".repeat(24)}`;
      const previous: services.ExtensionDecision = {
        manifest: {
          id,
          name: id,
          version: "1.0.0",
          platform: "1.0",
          services: [{ repo: "https://example.test/one.git", service: "test-provider" }],
        },
        transactionId: `txn1_${"1".repeat(24)}`,
        state: "enabled",
        sourceTrust: "community",
        approvedGrants: {},
        settingsRef: null,
        integrations: {},
        repositories: {},
      };
      services.writeExtensionRecord(infra, {
        id,
        version: 1,
        next: { ...previous, transactionId },
        previous,
        pending: {
          action: "update",
          transactionId,
          phase: "prepared",
          selectionBefore: { source: "file", roots: [] },
          runningBefore: [],
          addedRoots: [],
          resourcesBefore: { volumes: [], networks: [], roles: [], schemas: [] },
        },
      });
      return () => services.deleteExtensionRecord(infra, id, transactionId);
    }
    it("defers for an interrupted extension update without consuming the slot", async () => {
      const undo = beginExtensionUpdate();
      await run();
      expect(await jobs()).toEqual([]);
      undo();
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("does not block on a data job or diagnostics", async () => {
      await db.sql`INSERT INTO admin_job(type,status) VALUES ('data.operation.run','running'), ('system.diagnostics.collect','queued')`;
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("leaves a stopped database stopped and the slot available", async () => {
      vi.mocked(listRunningServices).mockResolvedValueOnce(new Set());
      await run();
      expect(dockerCompose).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([]);
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("keeps the slot free while another database to dump is stopped, and warns only when it is due", async () => {
      const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
      const databases = ["postgis", "dawarich-postgis"];
      discover.mockResolvedValue(databases.map((id) => ({ id, volumes: [{ mode: "pg_dump" }] })));
      try {
        await expect(run("2026-03-16T04:22:59Z")).resolves.toBe("idle");
        expect(warnings).not.toHaveBeenCalled();
        await expect(run()).resolves.toBe("deferred");
        expect(warnings.mock.calls.flat().join()).toContain("dawarich-postgis not running");
        expect(await jobs()).toEqual([]);
        vi.mocked(listRunningServices).mockResolvedValue(new Set(databases));
        await expect(run()).resolves.toBe("created");
      } finally {
        discover.mockResolvedValue([{ id: "postgis", volumes: [{ mode: "pg_dump" }] }]);
        warnings.mockRestore();
      }
    });

    it("defers for a store writer without clearing its lock", async () => {
      await services.withBackupStoreLock(infra, async () => {
        await run();
        expect(await jobs()).toEqual([]);
        expect(create).not.toHaveBeenCalled();
      });
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("refuses a failed database read without echoing diagnostics", async () => {
      vi.mocked(dockerCompose).mockRejectedValueOnce(Error("private"));
      await expect(run()).rejects.toThrow(/scheduled backup.*database/i);
      expect(create).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([]);
    });

    it("does not retry a claimed failure or expose its cause in Activity", async () => {
      create.mockRejectedValueOnce(Error("private"));
      await expect(run()).rejects.toThrow();
      await db.sql`UPDATE admin_job SET started_at = NULL`;
      await run();
      expect(create).toHaveBeenCalledTimes(1);
      expect(await jobs()).toEqual([
        expect.objectContaining({
          status: "failed",
          error: expect.not.stringContaining("private"),
          finished: true,
        }),
      ]);
    });

    it("closes a lost claim without replaying it, even after scheduling is disabled", async () => {
      await db.sql`INSERT INTO admin_job(type,status,payload) VALUES ('backup.schedule.run','running',jsonb_build_object('slot',${SLOT}::text))`;
      configure("BACKUPS_SCHEDULE_ENABLED=0\n");
      await run();
      expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", finished: true })]);
      configure(enabled);
      await run();
      expect(create).not.toHaveBeenCalled();
    });

    it.each(["queued", "cancel_pending"])(
      "settles a stranded %s job without dispatch",
      async (status) => {
        await db.sql`INSERT INTO admin_job(type,status,payload) VALUES ('backup.schedule.run',${status},jsonb_build_object('slot',${SLOT}::text))`;
        await run();
        expect(await jobs()).toEqual([
          expect.objectContaining({ status: "failed", finished: true }),
        ]);
        expect(create).not.toHaveBeenCalled();
      },
    );

    it("keeps an interrupted directory and still takes the next due backup", async () => {
      await db.sql`INSERT INTO admin_job(type,status,payload,started_at) VALUES ('backup.schedule.run','running',jsonb_build_object('slot',${SLOT}::text),${SLOT})`;
      const directory = join(infra, "backups", NAME);
      mkdirSync(directory, { mode: 0o700 });
      await expect(run("2026-03-17T05:23:00Z")).resolves.toBe("created");
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "2026-03-17T04-23-00Z" }),
      );
      expect((await jobs()).map((row) => row.status).sort()).toEqual(["failed", "succeeded"]);
      expect(lstatSync(directory).isDirectory()).toBe(true);
    });

    it("preserves the backup error when the database stops before failure can be recorded", async () => {
      const failure = Error("interrupted");
      create.mockImplementationOnce(async () => {
        vi.mocked(dockerCompose).mockRejectedValueOnce(Error("offline"));
        throw failure;
      });
      await expect(run()).rejects.toBe(failure);
      await run();
      expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", finished: true })]);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("defers when another launcher is reclaiming the store lock", async () => {
      const lock = services.backupStoreLockPath(infra);
      vi.spyOn(services, "withBackupStoreLock").mockRejectedValueOnce(
        new services.LockBusyError(`${lock}.reclaim`, undefined),
      );
      try {
        await expect(run()).resolves.toBe("busy");
        expect(await jobs()).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("defers during a rebuild even between the leased steps", async () => {
      const file = join(infra, "state/restore-instance.json");
      writeFileSync(file, JSON.stringify({ version: 1, completedAt: null }), { mode: 0o600 });
      await expect(run()).resolves.toBe("busy");
      expect(listRunningServices).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([]);
      rmSync(file);
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("waits for erasure replay and a prepared configuration fence", async () => {
      await db.sql`INSERT INTO restore_replay_pending VALUES (1,'restore',now())`;
      await run();
      expect(await jobs()).toEqual([]);
      await db.sql`DELETE FROM restore_replay_pending`;
      await db.sql`INSERT INTO data_manager.configuration_fence
      (maintenance_id,fence_id,operation_key,candidate_id,plan_digest,input,status)
      VALUES (uuidv7(),uuidv7(),'key',uuidv7(),'digest','{}','prepared')`;
      await run();
      expect(await jobs()).toEqual([]);
      await db.sql`DELETE FROM data_manager.configuration_fence`;
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("rejects malformed or missing policy without inheriting shell values", async () => {
      for (const bad of ["BACKUPS_SCHEDULE_TIME=05:70", "BACKUPS_SCHEDULE_ENABLED=on"]) {
        configure(bad);
        await expect(run()).rejects.toThrow(/BACKUPS_SCHEDULE/);
      }
      rmSync(join(infra, ".env"));
      await expect(run()).rejects.toThrow(/\.env/);
      expect(listRunningServices).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([]);
    });

    it("spreads a blank time by the instance id and honours an explicitly disabled timer", async () => {
      configure("BACKUPS_SCHEDULE_ENABLED=false");
      await run();
      expect(await jobs()).toEqual([]);
      await db.sql`UPDATE attention_observation SET since='2020-01-01' WHERE key='backup-schedule-origin'`;
      configure("BACKUPS_SCHEDULE_TIME=  ");
      await run();
      const slot = services.mostRecentSlot({
        instanceId: instance,
        scheduleEnabled: true,
        scheduleTime: "",
        now: new Date("2026-03-16T06:00:00Z"),
      });
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: services.defaultBackupName(slot ?? undefined) }),
      );
    });

    const publish = (changes: Record<string, unknown> = {}, name = NAME) => {
      const directory = join(infra, "backups", name);
      mkdirSync(directory, { mode: 0o700 });
      const manifest = JSON.parse(readFileSync(FORMAT_ONE_FIXTURE, "utf8"));
      for (const member of manifest.components) {
        member.sizeBytes = 1;
        writeFileSync(join(directory, member.file), "x", { mode: 0o600 });
      }
      Object.assign(
        manifest,
        {
          name,
          instanceId: instance,
          keys: services.readBackupKeyFingerprints(infra),
          labels: { "openmapx.purpose": "scheduled" },
        },
        changes,
      );
      writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest), { mode: 0o400 });
      return services.parseBackupManifest(manifest, "fixture");
    };

    it("recognises an existing local instance backup after database restore", async () => {
      publish();
      await expect(run()).resolves.toBe("existing");
      expect(create).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([
        expect.objectContaining({ status: "succeeded", result: { backupId: NAME, slot: SLOT } }),
      ]);
    });

    it.each([
      "foreign",
      "wrong keys",
      "services",
      "missing file",
      "failed integrity",
      "symlink",
      "incomplete",
    ])("keeps a %s collision without claiming success", async (variant) => {
      const directory = join(infra, "backups", NAME);
      if (variant === "symlink") symlinkSync(infra, directory);
      else if (variant === "incomplete") mkdirSync(directory, { mode: 0o700 });
      else {
        const manifest = publish(
          variant === "foreign"
            ? { instanceId: crypto.randomUUID() }
            : variant === "services"
              ? { scope: "services" }
              : {},
        );
        if (variant === "wrong keys")
          writeRecoveryKitSources(infra, {
            secretsKey: Buffer.alloc(32, 13).toString("base64url"),
          });
        if (variant === "missing file") rmSync(join(directory, "recovery-kit.tar"));
        if (variant === "failed integrity")
          await services.updateBackupChecks(infra, (record) => {
            record.backups[NAME] = {
              components: services.componentDigests(manifest),
              integrity: { ok: false, at: SLOT },
              restoreTest: null,
            };
          });
      }
      await expect(run()).rejects.toThrow();
      expect(create).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([expect.objectContaining({ status: "failed" })]);
      expect(lstatSync(directory).isSymbolicLink()).toBe(variant === "symlink");
    });

    it.each([true, false])(
      "recovers a lost finish only with matching scheduled job evidence (%s)",
      async (matching) => {
        const id = crypto.randomUUID();
        await db.sql`INSERT INTO admin_job(id,type,status,payload,started_at) VALUES
        (${id},'backup.schedule.run','running',jsonb_build_object('slot',${SLOT}::text),${SLOT})`;
        publish({
          labels: {
            "openmapx.purpose": "scheduled",
            "openmapx.job": matching ? id : crypto.randomUUID(),
          },
        });
        await run();
        expect(await jobs()).toEqual([
          expect.objectContaining({ status: matching ? "succeeded" : "failed" }),
        ]);
        expect(create).not.toHaveBeenCalled();
      },
    );

    describe("count retention and the weekly restore test", () => {
      const idle = "BACKUPS_SCHEDULE_ENABLED=false\n";
      const store = () => readdirSync(join(infra, "backups")).filter((name) => /^[a-z]/.test(name));
      const daily = (day: number, changes: Record<string, unknown> = {}) =>
        publish({ createdAt: `2026-03-${day}T04:23:00.000Z`, ...changes }, `d${day}`);
      const tests = () => services.readBackupChecks(infra).restoreTests;
      /** Records as the restore test does. */
      const recorded =
        (at: string, outcome: Partial<services.RestoreTestResult> = {}) =>
        async (backup: string) => {
          const result = { at, backup, ok: true, durationMs: 1, skipped: null, message: null };
          await services.updateBackupChecks(infra, (record) => {
            record.restoreTests.unshift({ ...result, ...outcome });
          });
          return { ...result, ...outcome };
        };
      const monday = "2026-03-16T06:00:00.000Z";
      afterEach(() => {
        restoreTest.mockImplementation(async () => null);
      });

      it("keeps the newest scheduled backups from the host file and never a manual one", async () => {
        vi.stubEnv("BACKUPS_KEEP_LOCAL", "9");
        configure(`${idle}BACKUPS_KEEP_LOCAL=1\nBACKUPS_VERIFY_WEEKLY=false\n`);
        daily(11, { labels: { "openmapx.purpose": "manual" } });
        for (const day of [12, 13, 14]) daily(day);
        await expect(run()).resolves.toBe("idle");
        expect(remove.mock.calls).toEqual([["d12"], ["d13"]]);
        expect(store()).toEqual(["d11", "d14"]);
        expect(restoreTest).not.toHaveBeenCalled();
      });

      it("reads failed checks before count retention without a new backup", async () => {
        configure(`${idle}BACKUPS_KEEP_LOCAL=1\nBACKUPS_VERIFY_WEEKLY=false\n`);
        daily(12);
        daily(13);
        const failed = daily(14);
        await services.updateBackupChecks(infra, (record) => {
          record.backups.d14 = {
            components: services.componentDigests(failed),
            integrity: { ok: false, at: SLOT },
            restoreTest: null,
          };
        });
        await expect(run()).resolves.toBe("idle");
        expect(remove.mock.calls).toEqual([["d12"]]);
        expect(store()).toEqual(["d13", "d14"]);
      });

      it("keeps three by default, with imports, damaged and failed backups left alone", async () => {
        configure(idle);
        for (const day of [10, 11, 12, 13, 14]) daily(day);
        daily(15, { instanceId: crypto.randomUUID() });
        const failed = daily(16);
        await services.updateBackupChecks(infra, (record) => {
          record.backups.d16 = {
            components: services.componentDigests(failed),
            integrity: { ok: false, at: SLOT },
            restoreTest: null,
          };
        });
        daily(17);
        rmSync(join(infra, "backups/d17/recovery-kit.tar"));
        await run();
        expect(store()).toEqual(["d12", "d13", "d14", "d15", "d16", "d17"]);
        expect(restoreTest).toHaveBeenCalledExactlyOnceWith("d14");
      });

      it("tries a failed delete again later without failing the check or the restore test", async () => {
        configure(`${idle}BACKUPS_KEEP_LOCAL=1\n`);
        for (const day of [12, 13, 14]) daily(day);
        remove.mockImplementationOnce(() => {
          throw Error("busy");
        });
        restoreTest.mockImplementationOnce(recorded(monday));
        await expect(run()).resolves.toBe("idle");
        expect(store()).toEqual(["d12", "d14"]);
        expect(restoreTest).toHaveBeenCalledExactlyOnceWith("d14");
        await run();
        expect(store()).toEqual(["d14"]);
      });

      it("takes the due backup before counting", async () => {
        configure(`${enabled}BACKUPS_KEEP_LOCAL=1\nBACKUPS_VERIFY_WEEKLY=0\n`);
        daily(14);
        create.mockImplementationOnce(async () => {
          publish({ createdAt: SLOT });
        });
        await expect(run()).resolves.toBe("created");
        expect(store()).toEqual([]);
        expect(lstatSync(join(infra, "backups", NAME)).isDirectory()).toBe(true);
      });

      it("keeps all backups during an interrupted extension update", async () => {
        configure(`${idle}BACKUPS_KEEP_LOCAL=1\n`);
        for (const day of [13, 14]) daily(day);
        const undo = beginExtensionUpdate();
        await run();
        expect(remove).not.toHaveBeenCalled();
        expect(restoreTest).not.toHaveBeenCalled();
        undo();
        await run();
        expect(store()).toEqual(["d14"]);
        expect(restoreTest).toHaveBeenCalledTimes(1);
      });

      it("leaves the backup an active copy reads and starts no test beside it", async () => {
        configure(`${idle}BACKUPS_KEEP_LOCAL=1\n`);
        for (const day of [12, 13, 14]) daily(day);
        await db.sql`INSERT INTO admin_job(type,status,payload) VALUES ('backup.copy.run','running','{"name":"d12"}')`;
        await run();
        expect(store()).toEqual(["d12", "d14"]);
        expect(restoreTest).not.toHaveBeenCalled();
      });

      it("does neither during a rebuild or an open update", async () => {
        configure(`${idle}BACKUPS_KEEP_LOCAL=1\n`);
        for (const day of [13, 14]) daily(day);
        const file = join(infra, "state/restore-instance.json");
        writeFileSync(file, JSON.stringify({ version: 1, completedAt: null }), { mode: 0o600 });
        await expect(run()).resolves.toBe("busy");
        rmSync(file);
        const open = vi.spyOn(services, "openReleaseUpdate").mockReturnValueOnce({} as never);
        await expect(run()).resolves.toBe("busy");
        open.mockRestore();
        expect(remove).not.toHaveBeenCalled();
        expect(restoreTest).not.toHaveBeenCalled();
        await run();
        expect(remove).toHaveBeenCalledExactlyOnceWith("d13");
        expect(restoreTest).toHaveBeenCalledTimes(1);
      });

      it("tests the newest usable instance backup once per ISO week; a simultaneous check loses at the store lock", async () => {
        configure(idle);
        daily(13);
        daily(14, { scope: "services" });
        daily(15, { instanceId: crypto.randomUUID() });
        restoreTest.mockImplementation(recorded(monday));
        await Promise.all([run(), run()]);
        await run("2026-03-22T23:59:00Z");
        expect(restoreTest).toHaveBeenCalledExactlyOnceWith("d13");
        restoreTest.mockImplementation(recorded("2026-03-23T00:00:00.000Z"));
        await run("2026-03-23T00:00:00Z");
        expect(restoreTest).toHaveBeenCalledTimes(2);
      });

      it("starts no second test while one runs, nor after it recorded its result", async () => {
        configure(idle);
        daily(14);
        let finish = () => {};
        restoreTest.mockImplementationOnce(async (name) => {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return recorded(monday)(name);
        });
        const first = run();
        await vi.waitFor(() => expect(restoreTest).toHaveBeenCalledTimes(1));
        await expect(run()).resolves.toBe("idle");
        finish();
        await first;
        await run();
        expect(restoreTest).toHaveBeenCalledTimes(1);
        expect(tests()).toHaveLength(1);
      });

      it.each([
        ["failed", { ok: false, reason: "restore_failed" as const }],
        ["skipped", { ok: false, skipped: "disk" as const }],
      ])("counts a %s test as this week's test", async (_outcome, result) => {
        configure(idle);
        daily(14);
        restoreTest.mockImplementation(recorded(monday, result));
        await run();
        await run("2026-03-18T06:00:00Z");
        expect(restoreTest).toHaveBeenCalledTimes(1);
      });

      it("stops for the week after two tests ended without a result", async () => {
        configure(idle);
        daily(14);
        restoreTest.mockRejectedValue(Error("Docker could not list the restore test's containers"));
        for (const at of ["2026-03-16T06:00:00Z", "2026-03-16T06:05:00Z", "2026-03-17T06:00:00Z"])
          await expect(run(at)).resolves.toBe("idle");
        expect(restoreTest).toHaveBeenCalledTimes(2);
        expect(tests()).toEqual([
          expect.objectContaining({ at: "2026-03-16T06:05:00.000Z", backup: "d14", ok: false }),
          expect.objectContaining({ at: monday, ok: false, skipped: null, reason: "other" }),
        ]);
        await run("2026-03-23T06:00:00Z");
        expect(restoreTest).toHaveBeenCalledTimes(3);
      });

      it("records nothing for an interrupted test and runs none when switched off", async () => {
        configure(idle);
        daily(14);
        await run();
        expect(restoreTest).toHaveBeenCalledTimes(1);
        expect(tests()).toEqual([]);
        configure(`${idle}BACKUPS_VERIFY_WEEKLY=false\n`);
        await run();
        expect(restoreTest).toHaveBeenCalledTimes(1);
      });

      it.each([
        "BACKUPS_KEEP_LOCAL=0",
        "BACKUPS_KEEP_LOCAL=1001",
        "BACKUPS_KEEP_LOCAL=1.5",
        "BACKUPS_VERIFY_WEEKLY=yes",
      ])("refuses %s before changing anything", async (line) => {
        configure(`${enabled}${line}\n`);
        for (const day of [12, 13, 14]) daily(day);
        await expect(run()).rejects.toThrow(line.split("=")[0]);
        expect(create).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(restoreTest).not.toHaveBeenCalled();
      });
    });

    it("does not interpret a stored string as a path or a request", async () => {
      await db.sql`INSERT INTO admin_job(type,status,payload) VALUES ('backup.schedule.run','running','{"slot":"../../outside"}')`;
      await expect(run()).rejects.toThrow();
      expect(create).not.toHaveBeenCalled();
    });
  },
);
