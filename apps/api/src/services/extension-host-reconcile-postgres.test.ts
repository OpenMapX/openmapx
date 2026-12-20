import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { services } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  adminAuditLog,
  adminJob,
  attentionItem,
  extensionSetting,
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
} from "../db/schema";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";
import type { JobContext } from "./job-runner";

const state = vi.hoisted(() => ({
  root: "",
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresFixture>> | null,
  removed: new Map<string, string>(),
  critical: new Map<string, { reason: string }>(),
  open: false,
  load: "ok",
}));
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  findRepoRoot: () => state.root,
}));
vi.mock("./release-status", () => ({
  readReleaseStatus: async () =>
    state.open
      ? { open: true, update: { updateId: "u", from: { releaseId: "a" }, to: { releaseId: "b" } } }
      : { open: false },
}));
vi.mock("./extension-store", () => ({
  getKillSwitch: async () => ({ removed: state.removed, critical: state.critical, stale: false }),
}));
vi.mock("./service-registry", () => ({
  getServiceRegistry: () => ({ list: () => [] }),
  initServiceRegistry: vi.fn(),
}));
vi.mock("../integration-host", () => ({
  getIntegration: () => undefined,
  reloadIntegrations: async () => ({ reloaded: 1, enabled: 1 }),
  failedIntegrationLoads: () =>
    state.load === "failed" ? [{ id: "demo", message: "broken" }] : [],
  heldBackIntegrationLoads: () =>
    state.load === "safe" ? [{ loadState: "safe-mode", message: "safe mode" }] : [],
}));

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "host extension projection on migrated PostgreSQL",
  () => {
    let api: typeof import("./extension-host-reconcile");
    let gate: typeof import("./extension-host-decision");
    let db: Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"];
    let infra: string;
    beforeAll(async () => {
      state.root = mkdtempSync(join(tmpdir(), "extension-projection-"));
      infra = join(state.root, "infra", "docker");
      services.prepareAgentStores(infra);
      vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
      vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 7).toString("base64url"));
      state.fixture = await createMigratedPostgresFixture();
      vi.stubEnv("DATABASE_URL", state.fixture.connectionUri);
      db = (await import("../db")).db;
      api = await import("./extension-host-reconcile");
      gate = await import("./extension-host-decision");
    }, 120_000);
    afterAll(async () => {
      if (state.fixture) {
        const { sql, integrationSql, extensionSql } = await import("../db");
        await Promise.all([sql.end(), integrationSql.end(), extensionSql.end()]);
      }
      vi.unstubAllEnvs();
      await state.fixture?.stop();
      if (state.root) rmSync(state.root, { recursive: true, force: true });
    });

    function setup(id: string) {
      const integrationId = `${id}-client`;
      const directory = join(services.agentStatePaths(infra).customIntegrations, integrationId);
      const childPath = services.integrationRecordPath(infra, integrationId);
      const url = `https://example.org/${id}.tar.gz`;
      const sha256 = "d".repeat(64);
      const bytes = Buffer.from(
        JSON.stringify({
          id: integrationId,
          platform: "1.0",
          configSchema: {
            type: "object",
            properties: {
              label: { type: "string" },
              token: { type: "string", "x-openmapx-secret": true },
              oldToken: { type: "string", "x-openmapx-secret": true },
            },
          },
        }),
      );
      const files = [{ path: "manifest.json", sha256: services.sha256Hex(bytes) }];
      function checkout(extensionId = id) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(join(directory, "manifest.json"), bytes);
        writeFileSync(
          childPath,
          JSON.stringify({
            version: 1,
            integrationId,
            extensionId,
            status: "ok",
            reason: null,
            source: { kind: "artifact", url, sha256 },
            files,
            pending: null,
          }),
          { mode: 0o600 },
        );
      }
      checkout();
      const transactionId = `txn1_${"a".repeat(24)}`;
      const next: services.ExtensionDecision = {
        transactionId,
        state: "enabled",
        approvedGrants: {},
        sourceTrust: "community",
        sourceUrl: `https://example.org/${id}.json`,
        settingsRef: null,
        manifest: {
          id,
          name: id,
          version: "1.0.0",
          platform: "1.0",
          integrations: [{ id: integrationId, artifact: url, sha256 }],
          config: [
            {
              key: "label",
              targets: [{ component: `integration:${integrationId}`, key: "label" }],
            },
          ],
        },
        repositories: {},
        integrations: {
          [integrationId]: {
            transactionId: `itx1_${"a".repeat(24)}`,
            digest: services.sha256Hex(Buffer.from(services.fingerprintJson(files))),
          },
        },
      };
      const record: services.ExtensionRecord = {
        version: 1,
        id,
        next,
        pending: null,
        previous: null,
      };
      const write = (r = record) => services.writeExtensionRecord(infra, r);
      function publish(
        action: NonNullable<services.ExtensionRecord["pending"]>["action"],
        previous: services.ExtensionDecision | null,
        value: services.ExtensionDecision,
      ) {
        write({
          ...record,
          previous,
          next: value,
          pending: {
            phase: "published",
            transactionId: value.transactionId,
            action,
            selectionBefore: { roots: [], source: "file" },
            addedRoots: [],
            runningBefore: [],
            resourcesBefore: { roles: [], networks: [], volumes: [], schemas: [] },
          },
        });
      }
      const target = { id, transactionId, deltas: [{ key: "label", value: "original" }] };
      const reconcile = (value = next) =>
        api.reconcileHostExtension({ ...target, transactionId: value.transactionId });
      const loads = () => gate.canLoadHostExtension(id, integrationId);
      return {
        id,
        target,
        next,
        record,
        write,
        publish,
        reconcile,
        loads,
        checkout,
        childPath,
        directory,
        integrationId,
      };
    }
    function addService(x: ReturnType<typeof setup>, platform = "1.0") {
      const url = `https://github.com/example/${x.id}.git`;
      const repository = services.sha256Hex(Buffer.from(url)).slice(0, 16);
      const { community } = services.agentStatePaths(infra);
      const dir = join(community, repository, "svc");
      mkdirSync(dir, { recursive: true });
      const service = `${x.id}-server`;
      const commit = "a".repeat(40);
      const bytes = Buffer.from(
        JSON.stringify({
          id: service,
          name: service,
          version: "1.0.0",
          platform,
          quality: "community",
          configSchema: {
            type: "object",
            properties: {
              SHARED: { type: "string", "x-openmapx-secret": true },
              SECOND: { type: "string", "x-openmapx-secret": true },
            },
          },
          container: {
            image: "registry.example.test/maps",
            tag: "1",
            digest: `sha256:${"a".repeat(64)}`,
            memory: "256m",
          },
        }),
      );
      const path = join(dir, "service.json");
      writeFileSync(path, bytes);
      const manifests = [{ path: "svc", sha256: services.manifestSha256(bytes) }];
      writeFileSync(
        join(community, services.communityRecordFileName(repository)),
        JSON.stringify({
          version: services.COMMUNITY_RECORD_VERSION,
          repository,
          url,
          commit,
          extensionId: x.id,
          manifests,
          approvedGrants: {},
          pending: null,
        }),
      );
      x.next.manifest.services = [{ repo: url, ref: commit, service }];
      x.next.repositories[repository] = {
        commit,
        transactionId: `txn1_${"c".repeat(24)}`,
        digest: services.sha256Hex(Buffer.from(services.fingerprintJson(manifests))),
      };
      return {
        service,
        path,
        bytes,
        remove() {
          rmSync(join(community, repository), { recursive: true });
          rmSync(join(community, services.communityRecordFileName(repository)));
        },
      };
    }

    async function reload(job: string | null) {
      if (!job) throw Error("Missing reload");
      const [row] = await db.select().from(adminJob).where(eq(adminJob.id, job));
      if (!row) throw Error("Missing job");
      return api.reloadHostExtension({
        payload: row.payload,
        log: vi.fn(),
      } as unknown as JobContext);
    }

    it("requires a reinstall for an orphaned child or an inventory without a parent", async () => {
      const x = setup("maps-legacy");
      const { admitHostExtension } = await import("./extension-host-admission");
      const check = () =>
        admitHostExtension({ action: "preflight", target: { id: x.id, operation: "recover" } });
      expect(await check()).toEqual({ outcome: "refused", reason: "reinstall" });
      x.publish("install", null, x.next);
      await x.reconcile();
      expect(await gate.missingHostExtensionParents()).not.toContain(x.id);
      rmSync(x.childPath);
      rmSync(join(services.agentStatePaths(infra).extensions, `${x.id}.json`));
      expect(await check()).toEqual({ outcome: "refused", reason: "reinstall" });
      const { listAttentionKeys } = await import("./attention");
      const key = `extension-reinstall:${x.id}`;
      await gate.reportMissingExtensionParents();
      expect(await listAttentionKeys(key)).toEqual([key]);
      x.checkout();
      x.write();
      await x.reconcile();
      expect(await listAttentionKeys(key)).toEqual([]);
      rmSync(join(services.agentStatePaths(infra).extensions, `${x.id}.json`));
      await gate.reportMissingExtensionParents();
      expect(await listAttentionKeys(key)).toEqual([key]);
      x.write();
      await gate.reportMissingExtensionParents();
      expect(await listAttentionKeys(key)).toEqual([]);
      expect(await gate.missingHostExtensionParents()).not.toContain(x.id);
    });
    it("disables a set-aside service, verifies its bytes and refreshes the final selection and removal", async () => {
      const x = setup("maps-held");
      const repo = addService(x, "999.0");
      x.write();
      await expect(x.reconcile()).rejects.toThrow();
      const disabled = {
        ...x.next,
        state: "disabled" as const,
        transactionId: `txn1_${"b".repeat(24)}`,
      };
      x.publish("disable", x.next, disabled);
      writeFileSync(repo.path, "{}");
      await expect(x.reconcile(disabled)).rejects.toThrow();
      writeFileSync(repo.path, repo.bytes);
      // An offline disable already wrote its receipt before the live API resumed.
      await db.insert(adminAuditLog).values({
        action: "extension.disable",
        targetType: "extension",
        targetId: x.id,
        details: { offline: true, operationId: disabled.transactionId },
      });
      const first = await x.reconcile(disabled);
      if (!first) throw Error("Missing disable reload");
      await reload(first);
      expect(await x.loads()).toBe(false);
      await db.update(adminJob).set({ status: "succeeded" }).where(eq(adminJob.id, first));
      const refresh = await x.reconcile(disabled);
      expect(refresh).not.toBe(first);
      expect(
        await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, x.id)),
      ).toHaveLength(1);
      const { initServiceRegistry } = await import("./service-registry");
      vi.mocked(initServiceRegistry).mockClear();
      await reload(refresh);
      expect(initServiceRegistry).toHaveBeenCalledOnce();
      const { claimsOf } = await import("./extension-name-claims");
      const retained = {
        ...disabled,
        state: "retained" as const,
        retainedClaims: await claimsOf(x.id),
        transactionId: `txn1_${"c".repeat(24)}`,
      };
      x.publish("remove", disabled, retained);
      repo.remove();
      rmSync(x.childPath);
      rmSync(x.directory, { recursive: true });
      const notices = ["incompatible", "advisory", "withdrawn", "disable-unfinished"].map(
        (kind) => ({
          key: `extension-${kind}:${x.id}`,
          severity: "warning" as const,
          title: kind,
          source: "extensions",
        }),
      );
      await db.insert(attentionItem).values(notices);
      const job = await x.reconcile(retained);
      x.checkout();
      await expect(reload(job)).rejects.toThrow(/decision/);
      rmSync(x.childPath);
      rmSync(x.directory, { recursive: true });
      await reload(job);
      expect(initServiceRegistry).toHaveBeenCalledTimes(2);
      expect(await db.select().from(attentionItem)).toHaveLength(0);
    });

    it("keeps service secrets off SQL and projects only the integration side of mixed secrets", async () => {
      const x = setup("maps-private");
      const { service } = addService(x);
      x.next.manifest.config = [
        {
          key: "private",
          secret: true,
          generated: true,
          targets: [{ component: `service:${service}`, key: "PRIVATE" }],
        },
        {
          key: "mixed",
          secret: true,
          targets: [
            { component: `service:${service}`, key: "SHARED" },
            { component: `integration:${x.integrationId}`, key: "token" },
          ],
        },
      ];
      const { encrypt, secretAad } = await import("./secrets");
      x.next.settingsRef = x.next.transactionId;
      services.writeExtensionValues(infra, x.next.manifest, x.next.settingsRef, [
        { key: "private", sealed: encrypt("private", secretAad.extensionSetting(x.id, "private")) },
      ]);
      x.publish("install", null, x.next);
      const send = (key: string) =>
        api.reconcileHostExtension({
          ...x.target,
          deltas: [{ key, sealed: encrypt("value", secretAad.extensionSetting(x.id, key)) }],
        });
      await expect(send("private")).rejects.toThrow(/decision/);
      await send("mixed");
      await expect(send("private")).rejects.toThrow(/decision/);
      const rows = await db
        .select()
        .from(extensionSetting)
        .where(eq(extensionSetting.extensionId, x.id));
      expect(rows).toMatchObject([
        { key: "mixed", targets: [{ component: `integration:${x.integrationId}`, key: "token" }] },
      ]);
      expect(rows).toHaveLength(1);
      x.write();
      await db.delete(installedExtension).where(eq(installedExtension.id, x.id));
      await db.delete(extensionSetting).where(eq(extensionSetting.extensionId, x.id));
      await db.delete(adminAuditLog).where(eq(adminAuditLog.targetId, x.id));
      await expect(send("private")).rejects.toThrow(/decision/);
      await send("mixed");
      expect(
        await db
          .select({ key: extensionSetting.key })
          .from(extensionSetting)
          .where(eq(extensionSetting.extensionId, x.id)),
      ).toEqual([{ key: "mixed" }]);
    });

    it("drops the SQL projection when a host key loses its integration target and retains a dropped key", async () => {
      const x = setup("maps-target");
      const { service } = addService(x);
      const server = { component: `service:${service}`, key: "SHARED" };
      const token = { component: `integration:${x.integrationId}`, key: "token" };
      const mixed = { key: "mixed", secret: true, generated: true, targets: [server, token] };
      x.next.manifest.config = [
        mixed,
        { ...mixed, key: "old", targets: [{ ...token, key: "oldToken" }] },
      ];
      const { encrypt, secretAad } = await import("./secrets");
      const value = {
        key: "mixed",
        sealed: encrypt("original", secretAad.extensionSetting(x.id, "mixed")),
      };
      x.next.settingsRef = x.next.transactionId;
      services.writeExtensionValues(infra, x.next.manifest, x.next.settingsRef, [value]);
      x.publish("install", null, x.next);
      await api.reconcileHostExtension({ ...x.target, deltas: [value] });
      const rows = () =>
        db.select().from(extensionSetting).where(eq(extensionSetting.extensionId, x.id));
      const before = await rows();
      expect(before.map((r) => r.key).sort()).toEqual(["mixed", "old"]);
      const transactionId = `txn1_${"b".repeat(24)}`;
      const update = {
        ...x.next,
        transactionId,
        settingsRef: transactionId,
        manifest: {
          ...x.next.manifest,
          version: "2.0.0",
          config: [{ ...mixed, targets: [server] }],
        },
      };
      expect(await rows()).toHaveLength(2);
      services.writeExtensionValues(infra, update.manifest, transactionId, [value]);
      x.publish("update", x.next, update);
      const request = { id: x.id, transactionId, deltas: [] };
      await api.reconcileHostExtension(request);
      await api.reconcileHostExtension(request);
      expect(await rows()).toEqual(before.filter((r) => r.key === "old"));
      expect(services.readExtensionValues(infra, update)).toEqual([value]);
      const redirected = {
        ...update,
        transactionId: `txn1_${"e".repeat(24)}`,
        manifest: {
          ...update.manifest,
          version: "3.0.0",
          config: [
            ...update.manifest.config,
            {
              ...mixed,
              key: "old",
              targets: [{ component: "integration:other", key: "oldToken" }],
            },
          ],
          integrations: [
            ...(update.manifest.integrations ?? []),
            { id: "other", artifact: "https://example.test/other.tar.gz", sha256: "c".repeat(64) },
          ],
        },
      };
      expect(
        services.keptGeneratedSettingProblem(update, redirected, await rows())?.message,
      ).toMatch(/original recipients.*purge/);
      const { readReviewState } = await import("./extension-preview");
      expect((await readReviewState(redirected.manifest, redirected)).settingProblem).toMatch(
        /original recipients.*purge/,
      );
      const redirectedField = {
        ...redirected,
        manifest: {
          ...update.manifest,
          version: "3.0.0",
          config: [
            ...update.manifest.config,
            { ...mixed, key: "old", targets: [{ ...token, key: "newToken" }] },
          ],
        },
      };
      x.publish("update", update, redirectedField);
      await expect(x.reconcile(redirectedField)).rejects.toThrow(/decision/);
      expect(await rows()).toEqual(before.filter((r) => r.key === "old"));
      const old = {
        ...mixed,
        key: "old",
        targets: [
          { ...server, key: "SECOND" },
          { ...token, key: "oldToken" },
        ],
      };
      const revived = {
        ...update,
        transactionId: `txn1_${"c".repeat(24)}`,
        settingsRef: `txn1_${"c".repeat(24)}`,
        manifest: {
          ...update.manifest,
          version: "3.0.0",
          config: [...update.manifest.config, old],
        },
      };
      const { settingUpdateProblem } = await import("./extension-preview");
      expect(settingUpdateProblem(update.manifest, revived.manifest, await rows())).toMatch(
        /introduce a new key/,
      );
      const generated = {
        key: "old",
        sealed: encrypt("fresh", secretAad.extensionSetting(x.id, "old")),
      };
      services.writeExtensionValues(infra, revived.manifest, revived.transactionId, [
        value,
        generated,
      ]);
      x.publish("update", update, revived);
      await expect(
        api.reconcileHostExtension({
          id: x.id,
          transactionId: revived.transactionId,
          deltas: [generated],
        }),
      ).rejects.toThrow(/decision/);
      expect(await rows()).toEqual(before.filter((r) => r.key === "old"));
    });

    it("rejects a settings decision even when both host versions agree on a different activation", async () => {
      const x = setup("maps-forged");
      x.publish("install", null, x.next);
      await x.reconcile();
      const other = { ...x.next, manifest: { ...x.next.manifest, version: "2.0.0" } };
      const edit = { ...other, transactionId: `txn1_${"b".repeat(24)}` };
      x.publish("settings", other, edit);
      state.critical.set(x.id, { reason: "critical" });
      await expect(x.reconcile(edit)).rejects.toThrow(/decision/);
      expect(await x.loads()).toBe(false);
      state.critical.delete(x.id);
      expect(
        await db.select().from(installedExtension).where(eq(installedExtension.id, x.id)),
      ).toMatchObject([{ installedVersion: "1.0.0", lastOperationId: x.next.transactionId }]);
    });

    it("refuses an ambiguous settings edit until inventory repair, then applies it once", async () => {
      const x = setup("maps-lost");
      x.publish("install", null, x.next);
      await x.reconcile();
      await db.delete(installedExtension).where(eq(installedExtension.id, x.id));
      const edit = { ...x.next, transactionId: `txn1_${"b".repeat(24)}` };
      const deliver = () =>
        api.reconcileHostExtension({
          id: x.id,
          transactionId: edit.transactionId,
          deltas: [{ key: "label", value: "edited" }],
        });
      const settings = () =>
        db.select().from(extensionSetting).where(eq(extensionSetting.extensionId, x.id));
      x.publish("settings", x.next, edit);
      await expect(deliver()).rejects.toMatchObject({ reason: "inventory-repair" });
      expect(await settings()).toMatchObject([{ value: "original" }]);
      expect(
        await db.select().from(installedExtension).where(eq(installedExtension.id, x.id)),
      ).toHaveLength(0);
      x.write();
      await x.reconcile();
      x.publish("settings", x.next, edit);
      await deliver();
      expect(await settings()).toMatchObject([{ value: "edited" }]);
      await db
        .update(extensionSetting)
        .set({ value: "admin" })
        .where(eq(extensionSetting.extensionId, x.id));
      await deliver();
      expect(await settings()).toMatchObject([{ value: "admin" }]);
      const audit = await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, x.id));
      expect(audit.filter((row) => row.action === "extension.settings.update")).toHaveLength(1);
    });

    it("checks critical advisories between commit and reload, but only warns for a settled version and its edits", async () => {
      const x = setup("maps-advisory");
      x.publish("install", null, x.next);
      const job = await x.reconcile();
      state.critical.set(x.id, { reason: "critical" });
      await expect(reload(job)).rejects.toThrow(/critical/);
      expect(await x.loads()).toBe(false);
      state.critical.clear();
      await reload(job);
      x.write();
      state.critical.set(x.id, { reason: "critical" });
      expect(await x.loads()).toBe(true);
      const edit = { ...x.next, transactionId: `txn1_${"b".repeat(24)}` };
      x.publish("settings", x.next, edit);
      await reload(
        await api.reconcileHostExtension({
          ...x.target,
          transactionId: edit.transactionId,
          deltas: [{ key: "label", value: "edited" }],
        }),
      );
      expect(await x.loads()).toBe(true);
      const [row] = await db
        .select()
        .from(extensionSetting)
        .where(eq(extensionSetting.extensionId, x.id));
      expect(row?.value).toBe("edited");
      state.critical.clear();
      edit.manifest.platform = "999.0";
      x.write({ ...x.record, next: edit });
      await db
        .update(installedExtension)
        .set({ manifest: edit.manifest })
        .where(eq(installedExtension.id, x.id));
      expect(await x.loads()).toBe(false);
    });

    it.each([true, false])(
      "disables a published update after a denial (SQL advanced=%s)",
      async (committed) => {
        const x = setup(committed ? "maps-advanced" : "maps-prior");
        x.publish("install", null, x.next);
        await x.reconcile();
        const update = {
          ...x.next,
          transactionId: `txn1_${"b".repeat(24)}`,
          manifest: { ...x.next.manifest, version: "2.0.0" },
        };
        x.publish("update", x.next, update);
        if (committed) await x.reconcile(update);
        state.critical.set(x.id, { reason: "critical" });
        try {
          await expect(x.reconcile(update)).rejects.toThrow(/critical/);
          const disabled = {
            ...update,
            state: "disabled" as const,
            transactionId: `txn1_${"c".repeat(24)}`,
          };
          x.publish("disable", x.next, disabled);
          const live = services.readExtensionRecord(infra, x.id);
          if (!live?.pending) throw Error("missing transition");
          live.pending.superseded = update.transactionId;
          x.write(live);
          const [current] = await db
            .select()
            .from(installedExtension)
            .where(eq(installedExtension.id, x.id));
          if (!current) throw Error("Missing installed extension");
          await db
            .update(installedExtension)
            .set({ lastOperationId: `txn1_${"d".repeat(24)}` })
            .where(eq(installedExtension.id, x.id));
          await expect(x.reconcile(disabled)).rejects.toThrow(/decision/);
          await db
            .update(installedExtension)
            .set({ lastOperationId: current.lastOperationId })
            .where(eq(installedExtension.id, x.id));
          await reload(await x.reconcile(disabled));
          expect(await x.loads()).toBe(false);
          expect(
            await db.select().from(installedExtension).where(eq(installedExtension.id, x.id)),
          ).toMatchObject([{ enabled: false, lastOperationId: disabled.transactionId }]);
        } finally {
          state.critical.clear();
        }
      },
    );
    it("rechecks a published enable before host recovery and admits only its own transaction", async () => {
      const x = setup("maps-resume");
      x.publish("install", null, x.next);
      await x.reconcile();
      const disabled = {
        ...x.next,
        state: "disabled" as const,
        transactionId: `txn1_${"b".repeat(24)}`,
      };
      x.publish("disable", x.next, disabled);
      await reload(await x.reconcile(disabled));
      const enabled = { ...x.next, transactionId: `txn1_${"c".repeat(24)}` };
      x.publish("enable", disabled, enabled);
      const { admitHostExtension } = await import("./extension-host-admission");
      const preflight = (transactionId: string) =>
        admitHostExtension({
          action: "preflight",
          target: { id: x.id, operation: "resume", transactionId },
        });
      expect(await preflight(disabled.transactionId)).toMatchObject({ outcome: "refused" });
      state.critical.set(x.id, { reason: "critical" });
      try {
        expect(await preflight(enabled.transactionId)).toMatchObject({
          outcome: "refused",
          reason: "revoked",
        });
        await expect(x.reconcile(enabled)).rejects.toThrow(/critical/);
      } finally {
        state.critical.delete(x.id);
      }
      expect(await preflight(enabled.transactionId)).toMatchObject({ outcome: "admitted" });
      const job = await x.reconcile(enabled);
      expect(await x.reconcile(enabled)).toBe(job);
      await reload(job);
      expect(await x.loads()).toBe(true);
    });

    it("refuses reconciliation while a release update is open", async () => {
      const x = setup("maps-update");
      x.write();
      state.open = true;
      try {
        await expect(x.reconcile()).rejects.toThrow(/update to b is open/i);
      } finally {
        state.open = false;
      }
      expect(await x.loads()).toBe(false);
    });

    it("requires the pinned service checkout and projected image as well as the integration", async () => {
      const x = setup("maps-bundle");
      const { service, path, bytes } = addService(x);
      x.write();
      await x.reconcile();
      expect(await x.loads()).toBe(true);
      await db
        .update(installedExtensionComponent)
        .set({ imageDigest: null })
        .where(eq(installedExtensionComponent.componentId, service));
      expect(await x.loads()).toBe(false);
      await x.reconcile();
      expect(await x.loads()).toBe(true);
      writeFileSync(path, "{}");
      expect(await x.loads()).toBe(false);
      writeFileSync(path, bytes);
    });
    it("requires a matching enabled parent, verified child, owner, digest and complete projection", async () => {
      const x = setup("maps-load");
      expect(await x.loads()).toBe(false);
      x.write();
      expect(await x.loads()).toBe(false);
      await x.reconcile();
      expect(await x.loads()).toBe(true);
      x.checkout("other-owner");
      expect(await x.loads()).toBe(false);
      x.checkout();
      writeFileSync(join(x.directory, "extra"), "tampered");
      expect(await x.loads()).toBe(false);
      rmSync(join(x.directory, "extra"));
      x.write({ ...x.record, next: { ...x.next, state: "disabled" } });
      expect(await x.loads()).toBe(false);
      x.write();
      await db.delete(installedIntegration).where(eq(installedIntegration.id, x.integrationId));
      expect(await x.loads()).toBe(false);
      await x.reconcile();
      expect(await x.loads()).toBe(true);
      rmSync(x.childPath);
      expect(await x.loads()).toBe(false);
    });
    it("refuses stale or freshly denied activation and rolls back a rejected edit", async () => {
      const x = setup("maps-denied");
      x.publish("install", null, x.next);
      await expect(
        x.reconcile({ ...x.next, transactionId: `txn1_${"b".repeat(24)}` }),
      ).rejects.toThrow(/decision/);
      state.removed.set(x.id, "withdrawn");
      await expect(x.reconcile()).rejects.toThrow(/delisted/);
      state.removed.clear();
      await expect(
        api.reconcileHostExtension({ ...x.target, deltas: [{ key: "unknown", value: "bad" }] }),
      ).rejects.toThrow();
      expect(
        await db.select().from(installedExtension).where(eq(installedExtension.id, x.id)),
      ).toHaveLength(0);
      expect(
        await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, x.id)),
      ).toHaveLength(0);
    });
    it("joins concurrent deliveries, repairs lost projections and never replays settings or audit", async () => {
      const x = setup("maps-repair");
      x.publish("install", null, x.next);
      const [job, again] = await Promise.all([x.reconcile(), x.reconcile()]);
      expect(job).toBeTruthy();
      expect(again).toBe(job);
      await db
        .update(extensionSetting)
        .set({ value: "administrator" })
        .where(eq(extensionSetting.extensionId, x.id));
      await db
        .delete(installedExtensionComponent)
        .where(eq(installedExtensionComponent.extensionId, x.id));
      expect(await x.loads()).toBe(false);
      expect(await x.reconcile()).toBe(job);
      expect(await x.loads()).toBe(true);
      await db.delete(installedExtension).where(eq(installedExtension.id, x.id));
      await x.reconcile();
      expect(await x.loads()).toBe(true);
      const [setting] = await db
        .select()
        .from(extensionSetting)
        .where(eq(extensionSetting.extensionId, x.id));
      expect(setting?.value).toBe("administrator");
      const logs = await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, x.id));
      expect(logs).toHaveLength(1);
      expect(JSON.stringify(logs)).not.toContain("original");
      x.write();
      await db.delete(adminAuditLog).where(eq(adminAuditLog.targetId, x.id));
      await db.delete(installedExtension).where(eq(installedExtension.id, x.id));
      await db.delete(installedIntegration).where(eq(installedIntegration.id, x.integrationId));
      await x.reconcile();
      expect(await x.loads()).toBe(true);
      expect(
        await db.select().from(extensionSetting).where(eq(extensionSetting.extensionId, x.id)),
      ).toMatchObject([{ value: "administrator" }]);
      expect(
        await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, x.id)),
      ).toHaveLength(0);
    });
    it("reports failed activation after commit, retries reload only, and respects safe mode", async () => {
      const x = setup("maps-reload");
      x.write();
      const job = await x.reconcile();
      if (!job) throw Error("missing reload");
      const [row] = await db.select().from(adminJob).where(eq(adminJob.id, job));
      if (!row) throw Error("Missing reload job");
      expect(row.payload).toEqual({ extensionId: x.id, hostTransactionId: x.next.transactionId });
      const log = vi.fn();
      const ctx = { payload: row.payload, log } as unknown as JobContext;
      state.load = "failed";
      await expect(api.reloadHostExtension(ctx)).rejects.toThrow(/failed to load/);
      expect(await x.loads()).toBe(true);
      await db.update(adminJob).set({ status: "failed" }).where(eq(adminJob.id, job));
      await expect(api.waitForExtensionReload(job)).rejects.toThrow(/unconfirmed/);
      const retry = await x.reconcile();
      if (!retry) throw Error("missing retry");
      expect(retry).not.toBe(job);
      state.load = "safe";
      await api.reloadHostExtension(ctx);
      expect(log).toHaveBeenCalledWith("safe mode");
      await db.update(adminJob).set({ status: "succeeded" }).where(eq(adminJob.id, retry));
      await api.waitForExtensionReload(retry);
      expect(await x.reconcile()).toBeNull();
      state.load = "ok";
    });
    it("keeps erasures arriving after removal admission through replay and restore, and refuses purge", async () => {
      const x = setup("maps-late");
      const sql = state.fixture?.sql;
      if (!sql) throw Error("No database");
      x.write();
      await x.reconcile();
      await sql`insert into integration_subject_handler(integration_id) values (${x.integrationId})`;
      const { admitRemove } = await import("./extension-admin-state");
      expect(await admitRemove(x.id, "keep")).toBeNull();
      const disabled = {
        ...x.next,
        state: "disabled" as const,
        transactionId: `txn1_${"b".repeat(24)}`,
      };
      x.publish("remove", x.next, disabled);
      await x.reconcile(disabled);
      const { claimsOf } = await import("./extension-name-claims");
      const retained = {
        ...disabled,
        retainedClaims: await claimsOf(x.id),
        state: "retained" as const,
        transactionId: `txn1_${"c".repeat(24)}`,
      };
      x.publish("remove", disabled, retained);
      rmSync(x.childPath);
      rmSync(x.directory, { recursive: true });
      // While the CLI is down, a normal account deletion queues an erasure.
      await sql`insert into "user"(id,name,email) values ('late','Late','late@example.test')`;
      await sql`delete from "user" where id='late'`;
      const { pendingErasureCount } = await import("../privacy/extension-subject-data");
      expect(await pendingErasureCount([x.integrationId])).toBe(1);
      await x.reconcile(retained);
      await x.reconcile(retained);
      x.write({ ...x.record, next: retained });
      await x.reconcile(retained);
      const purging = { ...retained, transactionId: `txn1_${"d".repeat(24)}` };
      x.publish("purge", retained, purging);
      await expect(api.admitRecordedPurge(x.id, purging.transactionId)).rejects.toThrow(/decision/);
      expect(await pendingErasureCount([x.integrationId])).toBe(1);
      expect(await claimsOf(x.id)).toEqual(retained.retainedClaims);
    });
    it.each(["install", "purge"] as const)(
      "checks absence and retained ownership before %s",
      async (action) => {
        const x = setup(`maps-${action}`);
        x.write();
        await x.reconcile();
        const disabled = {
          ...x.next,
          state: "disabled" as const,
          transactionId: `txn1_${"b".repeat(24)}`,
        };
        x.publish("disable", x.next, disabled);
        await x.reconcile(disabled);
        const { claimsOf } = await import("./extension-name-claims");
        const retainedClaims = await claimsOf(x.id);
        const retained = {
          ...disabled,
          retainedClaims,
          state: "retained" as const,
          transactionId: `txn1_${"c".repeat(24)}`,
        };
        x.publish("remove", disabled, retained);
        await expect(x.reconcile(retained)).rejects.toThrow(/decision/);
        rmSync(x.childPath);
        rmSync(x.directory, { recursive: true });
        await x.reconcile(retained);
        await x.reconcile(retained);
        expect(await claimsOf(x.id)).toEqual(retainedClaims);
        expect(
          await db.select().from(installedExtension).where(eq(installedExtension.id, x.id)),
        ).toHaveLength(0);
        const decision = {
          ...(action === "install" ? x.next : retained),
          transactionId: `txn1_${"d".repeat(24)}`,
        };
        if (action === "install") x.checkout();
        else {
          const wrong = { ...decision, retainedClaims: retainedClaims.slice(1) };
          x.publish(action, retained, wrong);
          await expect(x.reconcile(wrong)).rejects.toThrow(/decision/);
        }
        const { listAttentionKeys } = await import("./attention");
        const key = `extension-reinstall:${x.id}`;
        if (action === "purge") {
          rmSync(join(services.agentStatePaths(infra).extensions, `${x.id}.json`));
          await gate.reportMissingExtensionParents();
          expect(await listAttentionKeys(key)).toEqual([key]);
        }
        x.publish(action, retained, decision);
        if (action === "purge") {
          expect(await api.admitRecordedPurge(x.id, decision.transactionId)).toEqual(
            retainedClaims,
          );
          // This integration owns no schema. DROP SCHEMA IF EXISTS raises a
          // notice, which postgres.js normally writes to the JSON reply stream.
          const { runHostExtensionCommand } = await import("./extension-host-command");
          const request = {
            action: "reconcile",
            target: { id: x.id, transactionId: decision.transactionId, deltas: [] },
          };
          const output = vi.spyOn(console, "log");
          try {
            const reply = await runHostExtensionCommand(
              Readable.from([Buffer.from(JSON.stringify(request))]),
              join(import.meta.dirname, "../db/migrations"),
            );
            expect(reply).toEqual({ outcome: "reconciled" });
            expect(await claimsOf(x.id)).toEqual([]);
            expect(output).not.toHaveBeenCalled();
          } finally {
            output.mockRestore();
          }
        } else await x.reconcile(decision);
        expect(await listAttentionKeys(key)).toEqual([]);
        if (action === "purge")
          expect(await api.admitRecordedPurge(x.id, decision.transactionId)).toEqual([]);
        await x.reconcile(decision);
        expect(await claimsOf(x.id)).toEqual(action === "install" ? retainedClaims : []);
        expect(await x.loads()).toBe(action === "install");
      },
    );
  },
);
