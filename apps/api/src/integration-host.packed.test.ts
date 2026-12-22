/** Invoked by check-packed-packages --installed-host with its isolated author
 * project. The installed bundles, database, claims and host runtime are real.
 * The test supplies installation records locally instead of running the agent. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { extensionManifestSchema } from "@openmapx/extension-contracts/extension";
import {
  installLocalIntegrationArtifact,
  removeIntegration,
} from "@openmapx/integration-framework/installer";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import type { AgentInstalledIntegration } from "./integration-host";

const author = process.env.OPENMAPX_PACKED_AUTHOR;
const id = "replay-observatory";
const owner = "replay-publisher";
const publisher = "https://fixture.invalid/replay/extension.json";

it.runIf(author)(
  "installs, upgrades, retains and purges the external author's packed extension",
  async () => {
    if (!author) throw Error("Missing isolated project");
    const { createMigratedPostgresFixture } = await import("./test/postgres-fixture");
    const fixture = await createMigratedPostgresFixture();
    const { db, sql } = fixture;
    const rootDir = mkdtempSync(join(tmpdir(), "openmapx-replay-host-"));
    const app = Fastify({ logger: false });
    let shutdown: (() => Promise<void>) | undefined;
    try {
      vi.doMock("./redis", () => ({ redis: null }));
      vi.doMock("./db", () => ({
        db,
        sql,
        integrationSql: sql,
        extensionSql: sql,
        openMigrationSession: (settings: Record<string, string>) =>
          postgres(fixture.connectionUri, { max: 1, connection: settings }),
      }));
      // Serve the candidate SDK to verified bundles from the code cache, exactly
      // as an installed host would. Never resolve it to workspace sources.
      vi.doMock("./integration-code-cache", async () => {
        const real = await vi.importActual<typeof import("./integration-code-cache")>(
          "./integration-code-cache",
        );
        return {
          ...real,
          prepareIntegrationCodeCache() {
            const cache = real.prepareIntegrationCodeCache({ root: join(rootDir, "code") });
            for (const name of ["@openmapx/integration-sdk", "zod"]) {
              const link = join(cache.root, "node_modules", name);
              expect(lstatSync(link).isSymbolicLink()).toBe(true);
              unlinkSync(link);
              const target = join(author, "node_modules", name);
              symlinkSync(target, link, "dir");
              expect(realpathSync(link)).toEqual(realpathSync(target));
            }
            return cache;
          },
        };
      });
      const { installedExtension, installedExtensionComponent } = await import("./db/schema");
      const { assertNamesClaimable, claimNames, extensionNameClaims, releaseNameClaims, claimsOf } =
        await import("./services/extension-name-claims");
      const {
        stageExtensionSettings,
        extensionSettingProblems,
        deleteExtensionSettings,
        readExtensionSettingRows,
      } = await import("./services/extension-settings");
      const { removeIntegrationData } = await import("./extension-migrations");
      const host = await import("./integration-host");
      const { integrationFilesRoute } = await import("./routes/integration-files");
      shutdown = host.shutdownIntegrations;
      const records: AgentInstalledIntegration[] = [];
      host.setInstalledIntegrationResolver(
        async () => records,
        async (extensionId, integrationId) =>
          extensionId === owner && integrationId === id && records.length === 1,
      );
      const getManifest = (version: string) =>
        extensionManifestSchema.parse(
          JSON.parse(readFileSync(join(author, `${version}.json`), "utf8")),
        );
      const claims = (sourceUrl: string, manifest = getManifest("1.0.0")) =>
        extensionNameClaims({ sourceTrust: "community", sourceUrl, manifest }, new Map());
      const install = async (version: string) => {
        const manifest = getManifest(version);
        const component = manifest.integrations?.[0];
        if (manifest.id !== owner || component?.id !== id) throw Error("Unexpected packed fixture");
        await assertNamesClaimable(owner, claims(publisher, manifest));
        const { directory } = await installLocalIntegrationArtifact({
          rootDir,
          source: join(author, `${version}.tar.gz`),
          expectedId: id,
          artifactSha256: component.sha256,
        });
        const files = readdirSync(directory, { recursive: true, encoding: "utf8" })
          .filter((path) => lstatSync(join(directory, path)).isFile())
          .map((path) => ({
            path,
            sha256: createHash("sha256")
              .update(readFileSync(join(directory, path)))
              .digest("hex"),
          }));
        const projection = services.integrationSettingProjection(manifest);
        const installed = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
        expect(extensionSettingProblems(projection, new Map(), new Map([[id, installed]]))).toEqual(
          [],
        );
        expect(extensionSettingProblems(projection, new Map(), new Map())).toEqual([
          expect.stringMatching(/does not declare/),
        ]);
        await db.transaction(async (tx) => {
          await tx
            .insert(installedExtension)
            .values({
              id: owner,
              name: manifest.name,
              lastOperationId: "fixture",
              installedVersion: version,
              sourceUrl: publisher,
              manifest,
            })
            .onConflictDoUpdate({
              target: installedExtension.id,
              set: { manifest, installedVersion: version, enabled: true },
            });
          await tx
            .insert(installedExtensionComponent)
            .values({ extensionId: owner, kind: "integration", componentId: id })
            .onConflictDoNothing();
          await claimNames(tx, owner, claims(publisher, manifest));
          await stageExtensionSettings(tx, projection, []);
        });
        records.splice(0, records.length, { integrationId: id, extensionId: owner, files });
      };
      await install("1.0.0");
      await host.initIntegrations(app, [
        { directory: join(rootDir, "custom_integrations"), isBuiltIn: false },
      ]);
      await app.register(integrationFilesRoute, { getIntegrations: host.getAllIntegrations });
      const url = `/api/integrations/${id}/record`;
      const read = async (version: string) => {
        expect(host.failedIntegrationLoads([id])).toEqual([]);
        const result = await app.inject(url);
        expect(result.statusCode, result.body).toBe(200);
        const value = result.json();
        expect(value).toMatchObject({
          unit: "m",
          version,
          record: { contributors: [{ sourceId: id, attributionText: "Fixture archive 1" }] },
        });
        return value;
      };
      const { record: original } = await read("1.0.0");
      // Only the record in this new container is changed. Reseeding on a fresh
      // install cannot accidentally satisfy the retention assertion.
      await sql`update ext_replay_observatory.item set title='A retained observation'`;
      const retained = await read("1.0.0");
      expect(retained.record).not.toEqual(original);
      const digest = host.getIntegration(id)?.files?.digest;
      const asset = (path: string) => app.inject(`/api/integration-files/${id}/${digest}/${path}`);
      for (const [path, name] of [
        ["dist/web/index.mjs", "served.mjs"],
        ["messages/de.json", "served.json"],
      ] as const) {
        const result = await asset(path);
        expect(result.statusCode).toBe(200);
        expect(
          result.rawPayload.equals(readFileSync(join(rootDir, "custom_integrations", id, path))),
        ).toBe(true);
        writeFileSync(join(rootDir, name), result.rawPayload);
      }
      execFileSync(
        process.execPath,
        [
          "render.mjs",
          join(rootDir, "served.mjs"),
          join(rootDir, "served.json"),
          JSON.stringify(retained),
        ],
        { cwd: author, env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" } },
      );
      await install("1.0.1");
      await host.reloadIntegrations();
      expect(
        await sql`select 1 from public.extension_migration where integration_id=${id}`,
      ).toHaveLength(2);
      expect((await read("1.0.1")).record).toEqual(retained.record);
      const supported = getManifest("1.0.1");
      for (const state of [
        { enabled: false },
        { enabled: true, manifest: { ...supported, platform: "2.0" } },
      ]) {
        await db.update(installedExtension).set(state).where(eq(installedExtension.id, owner));
        await host.reloadIntegrations();
        expect((await app.inject(url)).statusCode).not.toBe(200);
        expect((await asset("dist/web/index.mjs")).statusCode).toBe(404);
        await db
          .update(installedExtension)
          .set({ enabled: true, manifest: supported })
          .where(eq(installedExtension.id, owner));
        await host.reloadIntegrations();
        expect((await read("1.0.1")).record).toEqual(retained.record);
      }
      const remove = async () => {
        records.length = 0;
        removeIntegration({ rootDir, id });
        await db.delete(installedExtension).where(eq(installedExtension.id, owner));
        await host.reloadIntegrations();
        expect((await app.inject(url)).statusCode).toBe(404);
      };
      await remove();
      await expect(
        assertNamesClaimable(owner, claims("https://elsewhere.invalid/extension.json")),
      ).rejects.toThrow(/different or unknown publisher/);
      await install("1.0.1");
      await host.reloadIntegrations();
      const reinstalled = await read("1.0.1");
      expect(reinstalled.record).toEqual(retained.record);
      await remove();
      const purge = await sql.begin(async (tx) => removeIntegrationData(tx, id));
      await purge.afterCommit();
      await db.transaction(async (tx) => {
        await deleteExtensionSettings(tx, owner);
        await releaseNameClaims(tx, owner);
      });
      expect(await claimsOf(owner)).toEqual([]);
      expect(await readExtensionSettingRows(owner)).toEqual([]);
      expect(
        (await sql`select to_regnamespace('ext_replay_observatory') is null as removed`)[0]
          ?.removed,
      ).toBe(true);
    } finally {
      try {
        await shutdown?.();
        await app.close();
      } finally {
        await fixture.stop();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
  },
  120000,
);
