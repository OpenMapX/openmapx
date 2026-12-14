import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminJob } from "../db/admin-job-schema";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";
import { canActivateServices, withServiceActivationCheck } from "./extension-service-guard";

const state = vi.hoisted(() => ({
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresContainer>> | null,
}));
vi.mock("../db", () => ({
  get db() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.db;
  },
}));

import {
  activeExtensionJobIds,
  disabledIntegrationIds,
  extensionEnabled,
  installedExtensionManifests,
  installedExtensionRecord,
  setExtensionEnabled,
} from "./extension-state";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("extension state", () => {
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresContainer();
    await state.fixture.db.insert(installedExtension).values([
      { id: "acme", name: "Acme", installedVersion: "1.0.0" },
      { id: "other", name: "Other", installedVersion: "1.0.0" },
    ]);
    await state.fixture.db.insert(installedExtensionComponent).values([
      { extensionId: "acme", kind: "integration", componentId: "acme-places" },
      { extensionId: "acme", kind: "service", componentId: "acme-tiles" },
      { extensionId: "other", kind: "integration", componentId: "other-places" },
    ]);
  }, 90_000);
  afterAll(async () => {
    await state.fixture?.stop();
  });

  it("orders a host disable against admission, including a transitive service dependency", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    const loaded = ["reader", "cache", "acme-tiles"].map((id, i, ids) => ({
      manifest: {
        id,
        name: id,
        version: "1.0",
        quality: "community" as const,
        container: {
          image: "example/tiles",
          tag: "1",
          dependsOn: ids.slice(i + 1, i + 2).map((service) => ({ service })),
        },
      },
      enabled: true,
      isBuiltIn: false,
      directory: "/fixture",
      ...(id === "acme-tiles" ? { extension: { id: "acme", approvedGrants: [] } } : {}),
    }));
    await withServiceActivationCheck(loaded, ["reader"], async (allowed) => {
      expect(allowed).toBe(true);
      // Offline disable writes directly from the host, outside the API's process lock.
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
          await setExtensionEnabled(tx, "acme", false);
        }),
      ).rejects.toMatchObject({ cause: { code: "55P03" } });
    });
    try {
      await db.transaction((tx) => setExtensionEnabled(tx, "acme", false));
      expect(await canActivateServices(loaded, ["reader"])).toBe(false);
      await withServiceActivationCheck(loaded, ["reader"], async (allowed) => {
        expect(allowed).toBe(false);
      });
    } finally {
      await db.transaction((tx) => setExtensionEnabled(tx, "acme", true));
    }
  });

  it("refuses an unavailable dependency and releases all row locks before a denied lookup", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    const member = (id: string, dependency?: string) => ({
      manifest: {
        id,
        name: id,
        version: "1.0",
        quality: "community" as const,
        container: {
          image: "example/tiles",
          tag: "1",
          dependsOn: dependency ? [{ service: dependency }] : [],
        },
      },
      isBuiltIn: false,
      enabled: true,
      directory: "/fixture",
      extension: { id, approvedGrants: [] },
    });
    const target = member("other", "absent");
    await withServiceActivationCheck([target, member("absent")], ["other"], async (allowed) => {
      expect(allowed).toBe(false);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
        await setExtensionEnabled(tx, "other", true);
      });
    });
    expect(await canActivateServices([target], ["other"])).toBe(false);
  });

  it("returns integration components of disabled extensions only", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    expect(await disabledIntegrationIds()).toEqual(new Set());
    expect(await extensionEnabled("acme")).toBe(true);
    await db.transaction((tx) => setExtensionEnabled(tx, "acme", false));
    expect(await extensionEnabled("acme")).toBe(false);
    expect(await extensionEnabled("missing")).toBeNull();
    expect(await disabledIntegrationIds()).toEqual(new Set(["acme-places"]));
    expect(await disabledIntegrationIds("acme")).toEqual(new Set());
    expect(await disabledIntegrationIds("other")).toEqual(new Set(["acme-places"]));
  });

  it("names the extensions of active jobs and not of one parked for recovery", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    await db.insert(adminJob).values([
      {
        type: "extension.install",
        status: "queued",
        payload: { manifest: { id: "installing" } },
      },
      { type: "extension.disable", status: "running", payload: { id: "disabling" } },
      {
        type: "extension.install",
        status: "running",
        payload: { manifest: { id: "parked" } },
        result: { observation: { state: "unknown", reason: "recovery_required" } },
      },
      { type: "extension.remove", status: "succeeded", payload: { id: "finished" } },
      { type: "service.start", status: "running", payload: { id: "not-an-extension" } },
    ]);
    expect(await activeExtensionJobIds()).toEqual(new Set(["installing", "disabling"]));
    expect(await activeExtensionJobIds({ types: ["extension.disable"] })).toEqual(
      new Set(["disabling"]),
    );
    const [installing] = await db
      .select({ id: adminJob.id })
      .from(adminJob)
      .where(eq(adminJob.status, "queued"));
    expect(await activeExtensionJobIds({ exceptJobId: installing?.id })).toEqual(
      new Set(["disabling"]),
    );
  });

  it("reads the stored manifests of catalogue extensions, not of standalone integrations", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    const manifest = { id: "acme", platform: "1.0", services: [{ service: "acme-tiles" }] };
    await db.update(installedExtension).set({ manifest });
    await db.insert(installedExtension).values({
      id: "local-00000000-0000-4000-8000-000000000001",
      name: "Local",
      installedVersion: "1.0.0",
      sourceTrust: "community",
      installationKind: "standalone",
      provenance: { kind: "artifact", contentDigest: "c".repeat(64) } as never,
      manifest: { id: "local" },
    });
    expect(await installedExtensionManifests()).toEqual([
      { id: "acme", manifest },
      { id: "other", manifest },
    ]);
    expect(await installedExtensionRecord("acme")).toMatchObject({
      manifest,
      components: [
        { kind: "integration", componentId: "acme-places" },
        { kind: "service", componentId: "acme-tiles" },
      ],
    });
  });
});
