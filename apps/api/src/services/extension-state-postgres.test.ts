import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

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
