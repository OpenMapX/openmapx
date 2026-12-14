import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresContainer } from "../../../apps/api/src/test/postgres-fixture";
import { dockerCompose } from "../src/lib/backup-common";
import { databaseReceipts, recoverDueServices } from "../src/lib/service-recovery";

vi.mock("../src/lib/backup-common", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-common")>()),
  dockerCompose: vi.fn(),
}));
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerDaemonReachable: vi.fn(async () => true),
}));

const PHOTON = "a".repeat(64);

describe.runIf(process.env.OPENMAPX_RUN_DATABASE_TESTS === "1")(
  "watchdog receipts in the database",
  () => {
    let db: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
    let root: string;
    const rows = () => db.sql`SELECT payload, result, status, error, created_by_user_id, protocol,
        started_at IS NOT NULL AS started, finished_at IS NOT NULL AS finished
      FROM admin_job WHERE type='service.restart' ORDER BY created_at`;

    beforeAll(async () => {
      db = await createMigratedPostgresContainer();
      await db.sql.unsafe(`
      CREATE ROLE openmapx_api LOGIN;
      GRANT USAGE ON SCHEMA public TO openmapx_api;
      GRANT SELECT, INSERT, UPDATE ON public.admin_job TO openmapx_api;`);
      vi.mocked(dockerCompose).mockImplementation(async (_ctx, args) => {
        const match = args.indexOf("psql");
        expect(args[match - 1]).toBe("postgis");
        const cmd = args.slice(match);
        expect(cmd[cmd.indexOf("-U") + 1]).toBe("openmapx_api");
        cmd[cmd.indexOf("-d") + 1] = "openmapx_test";
        const result = await db.container.exec(cmd);
        if (result.exitCode !== 0) throw Error(result.output);
        return result.output;
      });
    }, 90_000);
    afterAll(async () => db?.stop());
    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), "host-recovery-"));
      vi.stubEnv("OPENMAPX_ROOT_DIR", root);
      writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
      mkdirSync(join(root, "infra/docker/state"), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, "infra/docker/.env"), "", { mode: 0o600 });
      await db.sql`DELETE FROM admin_job`;
    });
    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    it("records each attempt as a watchdog restart before the effect and settles it after", async () => {
      const container = { state: "running", health: "healthy" };
      const order: string[] = [];
      const docker = vi.fn(async (args: string[]) => {
        if (args[1] === "ls") return PHOTON;
        if (args[1] === "restart") {
          order.push(`restart with ${(await rows()).map((row) => row.status).join(",")}`);
          container.health = "starting";
          return PHOTON;
        }
        return JSON.stringify({
          Id: PHOTON,
          State: { Status: container.state, Health: { Status: container.health } },
          Config: { Labels: { "com.docker.compose.service": "photon" } },
        });
      });
      let minute = 0;
      const deps = {
        docker,
        receipts: databaseReceipts(root),
        services: async () => [{ id: "photon", dependsOn: [] }],
        now: () => new Date(Date.UTC(2026, 11, 1, 0, minute++)),
      };
      await recoverDueServices(root, deps);
      container.health = "unhealthy";
      for (let run = 0; run < 3; run++) await recoverDueServices(root, deps);
      expect(order).toEqual(["restart with running"]);
      expect(await rows()).toEqual([
        expect.objectContaining({
          payload: { service: "photon", initiator: "watchdog", containerId: PHOTON },
          status: "succeeded",
          created_by_user_id: null,
          started: true,
          finished: true,
        }),
      ]);
    });

    it("fails an interrupted receipt and marks the newest one when the watchdog gives up", async () => {
      const receipts = databaseReceipts(root);
      const first = await receipts.begin("photon", PHOTON);
      await receipts.settle(first, false);
      await receipts.begin("photon", PHOTON);
      const other = await receipts.begin("otp", "b".repeat(64));
      await receipts.settleInterrupted();
      await receipts.markExhausted("photon", true);
      expect(await rows()).toEqual([
        expect.objectContaining({ status: "failed", result: null }),
        expect.objectContaining({
          status: "failed",
          error: expect.stringContaining("interrupted"),
          result: { exhausted: true },
        }),
        expect.objectContaining({ status: "failed", result: null }),
      ]);
      // A settled receipt stays settled.
      await receipts.settle(other, true);
      expect((await rows())[2]).toMatchObject({ status: "failed" });
      await receipts.markExhausted("photon", false);
      expect((await rows())[1]).toMatchObject({ result: { exhausted: false } });
    });

    it("refuses a database it cannot reach without echoing diagnostics", async () => {
      vi.mocked(dockerCompose).mockRejectedValueOnce(Error("private"));
      await expect(databaseReceipts(root).begin("photon", PHOTON)).rejects.toThrow(
        /^Could not record the watchdog restart in the database\.$/,
      );
      await expect(databaseReceipts(root).begin("Photon;", PHOTON)).rejects.toThrow(
        "Invalid watchdog receipt value",
      );
      expect(await rows()).toEqual([]);
    });
  },
);
