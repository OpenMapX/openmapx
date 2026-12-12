import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminJob } from "../db/admin-job-schema";
import { extensionAdvisoryAck } from "../db/extension-lifecycle-schema";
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
  acknowledgeAdvisory,
  acknowledgedAdvisoryKeys,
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

  it("keeps one acknowledgement per advisory", async () => {
    const db = state.fixture?.db;
    if (!db) throw Error("no fixture");
    const key = "a".repeat(64);
    await db.transaction((tx) => acknowledgeAdvisory(tx, "acme", key));
    await db.transaction((tx) => acknowledgeAdvisory(tx, "acme", key));
    expect(await acknowledgedAdvisoryKeys("acme")).toEqual(new Set([key]));
    expect(await db.select().from(extensionAdvisoryAck)).toHaveLength(1);
    expect(await acknowledgedAdvisoryKeys("other")).toEqual(new Set());
  });
});
