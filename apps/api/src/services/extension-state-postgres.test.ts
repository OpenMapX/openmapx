import { PLATFORM_VERSION } from "@openmapx/extension-contracts/platform";
import { eq } from "drizzle-orm";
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
  extensionEnabled,
  heldBackIntegrations,
  installedExtensionManifests,
  installedExtensionRecord,
} from "./extension-state";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("extension state", () => {
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresContainer();
    await state.fixture.db.insert(installedExtension).values([
      {
        id: "acme",
        name: "Acme",
        installedVersion: "1.0.0",
        manifest: { id: "acme", platform: PLATFORM_VERSION },
        lastOperationId: "tx",
      },
      {
        id: "other",
        name: "Other",
        installedVersion: "1.0.0",
        manifest: { id: "other", platform: PLATFORM_VERSION },
        lastOperationId: "tx",
      },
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
    expect(await heldBackIntegrations()).toEqual(new Map());
    expect(await extensionEnabled("acme")).toBe(true);
    await db
      .update(installedExtension)
      .set({ enabled: false })
      .where(eq(installedExtension.id, "acme"));
    expect(await extensionEnabled("acme")).toBe(false);
    expect(await extensionEnabled("missing")).toBeNull();
    expect(await heldBackIntegrations()).toEqual(new Map([["acme-places", null]]));
  });

  it("reads the stored manifests of installed extensions", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    const manifest = { id: "acme", platform: "1.0", services: [{ service: "acme-tiles" }] };
    await db.update(installedExtension).set({ manifest });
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
