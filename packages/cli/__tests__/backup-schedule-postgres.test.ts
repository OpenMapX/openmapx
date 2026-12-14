import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
    const run = (now = "2026-03-16T06:00:00Z") =>
      runDueBackup(
        root,
        create,
        async () => [{ id: "postgis" }],
        () => new Date(now),
      );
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

    it.each(["platform.apply", "extension.install", "extension.remove", "backup.operation.run"])(
      "defers for %s without consuming the slot",
      async (type) => {
        await db.sql`INSERT INTO admin_job(type,status) VALUES (${type},'running')`;
        await run();
        expect(await jobs()).toEqual([]);
        await db.sql`UPDATE admin_job SET status='succeeded'`;
        await run();
        expect(create).toHaveBeenCalledTimes(1);
      },
    );

    it("does not block on a data job or release check", async () => {
      await db.sql`INSERT INTO admin_job(type,status) VALUES ('data.operation.run','running'), ('system.update','queued')`;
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

    const publish = (changes: Record<string, unknown> = {}) => {
      const directory = join(infra, "backups", NAME);
      mkdirSync(directory, { mode: 0o700 });
      const manifest = JSON.parse(readFileSync(FORMAT_ONE_FIXTURE, "utf8"));
      for (const member of manifest.components) {
        member.sizeBytes = 1;
        writeFileSync(join(directory, member.file), "x", { mode: 0o600 });
      }
      Object.assign(
        manifest,
        {
          name: NAME,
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

    it("does not interpret a stored string as a path or a request", async () => {
      await db.sql`INSERT INTO admin_job(type,status,payload) VALUES ('backup.schedule.run','running','{"slot":"../../outside"}')`;
      await expect(run()).rejects.toThrow();
      expect(create).not.toHaveBeenCalled();
    });
  },
);
