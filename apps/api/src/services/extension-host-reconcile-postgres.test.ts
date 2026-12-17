import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  adminAuditLog,
  adminJob,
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
  load: "ok",
}));
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  findRepoRoot: () => state.root,
}));
vi.mock("../db", () => ({
  get db() {
    return state.fixture?.db;
  },
  get sql() {
    return state.fixture?.sql;
  },
}));
vi.mock("./release-status", () => ({ readReleaseStatus: async () => ({ open: false }) }));
vi.mock("./extension-store", () => ({
  getKillSwitch: async () => ({ removed: state.removed, critical: new Map(), stale: false }),
}));
vi.mock("./service-registry", () => ({ initServiceRegistry: vi.fn() }));
vi.mock("../integration-host", () => ({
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
      state.fixture = await createMigratedPostgresFixture();
      db = state.fixture.db;
      api = await import("./extension-host-reconcile");
      gate = await import("./extension-host-decision");
    }, 120_000);
    afterAll(async () => {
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
          configSchema: { type: "object", properties: { label: { type: "string" } } },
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
    it("requires the pinned service checkout and projected image as well as the integration", async () => {
      const x = setup("maps-bundle");
      const url = "https://github.com/example/maps.git";
      const repository = services.sha256Hex(Buffer.from(url)).slice(0, 16);
      const { community } = services.agentStatePaths(infra);
      const dir = join(community, repository, "svc");
      mkdirSync(dir, { recursive: true });
      const service = "maps-server";
      const commit = "a".repeat(40);
      const bytes = Buffer.from(
        JSON.stringify({
          id: service,
          name: service,
          version: "1.0.0",
          platform: "1.0",
          quality: "community",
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
        x.publish(action, retained, decision);
        await x.reconcile(decision);
        await x.reconcile(decision);
        expect(await claimsOf(x.id)).toEqual(action === "install" ? retainedClaims : []);
        expect(await x.loads()).toBe(action === "install");
      },
    );
  },
);
