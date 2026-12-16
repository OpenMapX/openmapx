import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as control from "@openmapx/core/build-artifacts";
import { build } from "esbuild";
import Fastify from "fastify";
import postgres from "postgres";
import { assert, expect, it } from "vitest";
import { handleDataOperationJob } from "../../../../../apps/api/src/services/admin-job-handlers";
import { heldTargets } from "../../../../../packages/core/src/build-artifacts/__fixtures__/held-targets";
import { dataJobsSince } from "../../../__tests__/helpers/job-rows";
import { registerApi } from "../../api";
import { registerAuth } from "../../auth";
import { DATA_MANAGER_CONTROL_SERVICE_IDS } from "../../control-targets";
import { StateStore } from "../../state";
import { resolveOperationsProfile } from "../transitous/operations-profile";
import { getSingleFlightController } from "../transitous/runtime";
import { createDataConfigurationMaintenance } from "./configuration-maintenance";
import { createDataExecutionDispatcher } from "./dispatch";
import { createDataExecutionReceiver } from "./receiver";
import { createDataExecutionRuntime } from "./runtime";
import { createPostgresDataExecutionStore } from "./store";

it.skipIf(
  !process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL &&
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1",
)(
  "downloads glyphs through both the host CLI after a lost response and the Admin job handler",
  async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const root = mkdtempSync(join(tmpdir(), "omx-fixed-data-cli-")),
      infra = join(root, "infra/docker"),
      data = join(infra, "data");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    await control.provisionControlDirectories(infra);
    const envKeys = [
        "OPENMAPX_ROOT_DIR",
        "DATA_MANAGER_URL",
        "DATA_MANAGER_TOKEN_FILE",
        "OPENMAPTILES_FONTS_URL",
        "POSTGRES_PASSWORD",
      ] as const,
      prior = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    process.env.OPENMAPX_ROOT_DIR = root;
    process.env.POSTGRES_PASSWORD = "p".repeat(24);
    const assets = join(root, "font-source/Test Font");
    mkdirSync(assets, { recursive: true });
    writeFileSync(join(assets, "0-255.pbf"), "synthetic-public-glyph");
    execFileSync("zip", ["-qr", join(root, "fonts.zip"), "Test Font"], {
      cwd: join(root, "font-source"),
    });
    const archive = readFileSync(join(root, "fonts.zip"));
    let downloads = 0;
    const fontServer = createServer((_req, res) => {
      downloads++;
      res.writeHead(200, { "content-type": "application/zip", "content-length": archive.length });
      res.end(archive);
    });
    await new Promise<void>((resolve) => fontServer.listen(0, "127.0.0.1", resolve));
    const fontAddress = fontServer.address();
    if (!fontAddress || typeof fontAddress === "string")
      throw Error("Synthetic font endpoint missing");
    process.env.OPENMAPTILES_FONTS_URL = `http://127.0.0.1:${fontAddress.port}/fonts.zip`;
    // The bundled GTFS decoder's createRequire resolves from this entry.
    symlinkSync(
      resolve("packages/mobility-formats/node_modules"),
      join(root, "node_modules"),
      "dir",
    );
    await build({
      entryPoints: [resolve("packages/cli/__tests__/fixtures/single-data-cli-process.ts")],
      outfile: join(root, "cli.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      tsconfig: resolve("packages/cli/tsconfig.json"),
      banner: {
        js: `import {createRequire as fixtureCreateRequire} from 'node:module';const require=fixtureCreateRequire(${JSON.stringify(resolve("packages/cli/package.json"))});`,
      },
    });
    // Job rows are shared by every fixture; this test's are those admitted since it began.
    const startedAt = Date.now(),
      ownRows = () => dataJobsSince(sql, store, startedAt);
    const sql = postgres(url, { max: 4 }),
      dm = control.openControlInstallation({
        infraDir: infra,
        role: "data-manager",
        serviceIds: DATA_MANAGER_CONTROL_SERVICE_IDS,
      }),
      journal = control.createDataExecutionControlJournal(dm, sql),
      fence = createDataConfigurationMaintenance(sql, dm);
    await fence.startup();
    const store = createPostgresDataExecutionStore(sql, {
        controlJournal: journal,
        configurationFence: fence,
      }),
      singleFlight = getSingleFlightController(),
      operationsPolicy = resolveOperationsProfile({ countries: ["de"] }),
      dispatcher = createDataExecutionDispatcher({
        dataDir: data,
        state: new StateStore(data),
        sql,
        singleFlight,
        operationsPolicy,
      }),
      runtime = createDataExecutionRuntime({
        store,
        dispatch: dispatcher.dispatch,
        openSql: () => ({ sql, close: async () => {} }),
      }),
      receiver = createDataExecutionReceiver({
        runtime,
        installation: dm,
        configurationFence: fence,
        dispatcher,
        operationsPolicy,
      });
    const app = Fastify();
    let admissions = 0;
    app.addHook("onSend", async (request, reply, payload) => {
      if (request.method === "POST" && request.url === "/executions") {
        admissions++;
        if (admissions === 1) reply.raw.destroy();
      }
      return payload;
    });
    registerAuth(app, {
      api: "synthetic-dm-token-api",
      "ops-agent": "synthetic-dm-token",
      "host-cli": "synthetic-dm-token-cli",
    });
    registerApi(app, {
      dataDir: data,
      operationsPolicy,
      executionReceiver: receiver,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw Error("DM address missing");
    process.env.DATA_MANAGER_URL = `http://127.0.0.1:${address.port}`;
    process.env.DATA_MANAGER_TOKEN_FILE = join(root, "data-manager-host-cli-token");
    writeFileSync(process.env.DATA_MANAGER_TOKEN_FILE, "synthetic-dm-token-cli", { mode: 0o600 });
    try {
      await promisify(execFile)(
        process.execPath,
        [join(root, "cli.mjs"), "data", "download", "fonts"],
        { cwd: root, env: process.env },
      );
      expect(downloads).toBe(1);
      expect(admissions).toBe(1);
      expect(readFileSync(join(data, "tile-fonts/Test Font/0-255.pbf"), "utf8")).toBe(
        "synthetic-public-glyph",
      );
      const rows = await ownRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status.status).toBe("succeeded");
      expect(rows[0]?.parent?.issuer).toBe("host-cli");
      expect(rows[0]?.execution.principal).toBe("host-cli");
      const [row] = rows;
      assert.isDefined(row);
      control.assertDataManagerTerminal(row.execution, row.status);
      await expect.poll(() => heldTargets(dirname(data))).toEqual([]);
      process.env.DATA_MANAGER_TOKEN_FILE = join(root, "data-manager-api-token");
      writeFileSync(process.env.DATA_MANAGER_TOKEN_FILE, "synthetic-dm-token-api", { mode: 0o600 });
      for (const operation of ["clean", "download-fonts"]) {
        await handleDataOperationJob({
          jobId: crypto.randomUUID(),
          signal: AbortSignal.timeout(20000),
          payload: {
            operation,
            version: 1,
            input: operation === "clean" ? { target: "fonts" } : {},
          },
          checkpoint: async () => {},
          log: async () => {},
          setProgress: async () => {},
        });
      }
      expect(downloads).toBe(2);
      expect(admissions).toBe(3);
      expect(readFileSync(join(data, "tile-fonts/Test Font/0-255.pbf"), "utf8")).toBe(
        "synthetic-public-glyph",
      );
      expect(
        (await ownRows()).filter(
          (row) => row.trigger === "api" && row.status.status === "succeeded",
        ),
      ).toHaveLength(2);
      await expect.poll(() => heldTargets(dirname(data))).toEqual([]);
    } finally {
      await runtime.close();
      app.server.closeAllConnections();
      await app.close();
      fontServer.closeAllConnections();
      await new Promise<void>((resolve) => fontServer.close(() => resolve()));
      for (const row of await ownRows())
        await sql`DELETE FROM data_manager.job WHERE id=${row.status.id}`;
      control.closeControlInstallation(dm);
      await sql.end();
      for (const key of envKeys) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);
