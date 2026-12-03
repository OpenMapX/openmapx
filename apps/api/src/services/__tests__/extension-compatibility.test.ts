import { describe, expect, it, vi } from "vitest";

const manifests = vi.hoisted(() => [] as Array<{ id: string; manifest: unknown }>);
const records = vi.hoisted(
  () =>
    new Map<
      string,
      {
        manifest: unknown;
        components: Array<{ kind: "service" | "integration"; componentId: string }>;
      }
    >(),
);
const community = vi.hoisted(() => ({
  services: [] as Array<{ manifest: Record<string, unknown> }>,
  incompatible: [] as Array<Record<string, unknown>>,
}));
const loadedIntegrations = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock("../extension-state", () => ({
  installedExtensionManifests: async () => manifests,
  installedExtensionRecord: async (id: string) => {
    const record = records.get(id);
    return record ? { id, name: id, installationKind: "catalog", enabled: false, ...record } : null;
  },
}));
vi.mock("../community-service-inventory", () => ({
  readCommunityServices: async () => structuredClone(community),
}));
vi.mock("../../integration-host", () => ({
  getIntegration: (id: string) => {
    const manifest = loadedIntegrations.get(id);
    return manifest ? { manifest } : undefined;
  },
}));

const { incompatibleRequirements } = await import("@openmapx/extension-contracts/platform");
const {
  extensionManifestIncompatibilities,
  extensionManifestRequirement,
  extensionRequirements,
  integrationIncompatibility,
} = await import("../extension-compatibility");

describe("extensionRequirements", () => {
  it("reads the extension, each service the agent holds and each integration the loader holds", async () => {
    records.set("maps", {
      manifest: { id: "maps", platform: "1.0", webPlatform: "1.1" },
      components: [
        { kind: "service", componentId: "maps-tiles" },
        { kind: "service", componentId: "maps-retired" },
        { kind: "service", componentId: "maps-refused" },
        { kind: "service", componentId: "maps-unknown" },
        { kind: "integration", componentId: "maps-overlay" },
        { kind: "integration", componentId: "maps-api" },
      ],
    });
    community.services = [{ manifest: { id: "maps-tiles", platform: "1.0" } }];
    community.incompatible = [
      { serviceId: "maps-retired", reason: "platform", requiredPlatform: "9.0" },
      { serviceId: "maps-refused", reason: "rules", requiredPlatform: "1.0" },
    ];
    loadedIntegrations.set("maps-overlay", {
      platform: "1.0",
      webPlatform: "2.0",
      frontend: { entry: "dist/web.mjs" },
    });
    loadedIntegrations.set("maps-api", { platform: "1.0", webPlatform: "7.0" });
    await expect(extensionRequirements("maps")).resolves.toEqual([
      { kind: "extension", id: "maps", platform: "1.0", webPlatform: "1.1" },
      { kind: "service", id: "maps-tiles", platform: "1.0" },
      { kind: "service", id: "maps-retired", platform: "9.0" },
      { kind: "service", id: "maps-refused", platform: "" },
      { kind: "integration", id: "maps-overlay", platform: "1.0", webPlatform: "2.0" },
      { kind: "integration", id: "maps-api", platform: "1.0" },
    ]);
    await expect(extensionRequirements("gone")).resolves.toEqual([]);
  });

  it("agrees with the update check about the extension's own manifest", async () => {
    const fixtures = [
      { id: "maps", manifest: { id: "maps", platform: "1.0" } },
      { id: "newer", manifest: { id: "newer", platform: "1.4", webPlatform: "3.0" } },
      { id: "web", manifest: { id: "web", platform: "1.1", webPlatform: "2.1" } },
    ];
    manifests.splice(0, manifests.length, ...fixtures);
    records.clear();
    for (const { id, manifest } of fixtures) records.set(id, { manifest, components: [] });
    const protocols = { platform: "1.2", webPlatform: "2.0" };
    const checked = await extensionManifestIncompatibilities(protocols);
    const reconciled = [];
    for (const { id } of fixtures)
      for (const entry of incompatibleRequirements(await extensionRequirements(id), protocols))
        reconciled.push({
          extensionId: id,
          kind: entry.kind,
          id: entry.id,
          reason: entry.reason,
          required: entry.required,
        });
    expect(checked).toEqual(reconciled);
    expect(checked.map((entry) => `${entry.id}:${entry.reason}`)).toEqual([
      "newer:platform",
      "newer:webPlatform",
      "web:webPlatform",
    ]);
  });
});

describe("extension manifest requirements", () => {
  it("compares the web protocol only when the manifest declares one", () => {
    expect(extensionManifestRequirement("maps", { platform: "1.0" })).toEqual({
      kind: "extension",
      id: "maps",
      platform: "1.0",
    });
    expect(extensionManifestRequirement("maps", { platform: "1.0", webPlatform: "1.2" })).toEqual({
      kind: "extension",
      id: "maps",
      platform: "1.0",
      webPlatform: "1.2",
    });
    expect(extensionManifestRequirement("broken", null)).toEqual({
      kind: "extension",
      id: "broken",
      platform: "",
    });
  });

  it("lists each installed extension whose own manifest the protocols do not meet", async () => {
    manifests.splice(
      0,
      manifests.length,
      { id: "maps", manifest: { platform: "1.0" } },
      { id: "newer", manifest: { platform: "1.4", webPlatform: "3.0" } },
      { id: "broken", manifest: {} },
    );
    await expect(
      extensionManifestIncompatibilities({ platform: "1.2", webPlatform: "2.0" }),
    ).resolves.toEqual([
      { extensionId: "newer", kind: "extension", id: "newer", reason: "platform", required: "1.4" },
      {
        extensionId: "newer",
        kind: "extension",
        id: "newer",
        reason: "webPlatform",
        required: "3.0",
      },
      { extensionId: "broken", kind: "extension", id: "broken", reason: "platform", required: "" },
    ]);
  });
});

describe("integrationIncompatibility", () => {
  it("refuses an integration whose web protocol this release lacks, and only when it ships web code", () => {
    expect(
      integrationIncompatibility({
        id: "overlay",
        platform: "1.0",
        webPlatform: "9.0",
        frontend: { entry: "dist/web/index.mjs" },
      }),
    ).toMatchObject({ reason: "webPlatform", required: "9.0" });
    expect(
      integrationIncompatibility({ id: "weather", platform: "1.0", webPlatform: "9.0" }),
    ).toBeNull();
    expect(integrationIncompatibility({ id: "old", platform: "9.0" })).toMatchObject({
      reason: "platform",
      required: "9.0",
    });
  });

  it("refuses a manifest that states no protocol, and web code that states no web protocol", () => {
    expect(integrationIncompatibility({ id: "bare" })).toMatchObject({
      reason: "platform",
      required: "",
    });
    expect(
      integrationIncompatibility({ id: "web", platform: "1.0", frontend: { entry: "web.mjs" } }),
    ).toMatchObject({ reason: "webPlatform", required: "" });
    expect(
      integrationIncompatibility({
        id: "fine",
        platform: "1.0",
        webPlatform: "1.0",
        frontend: { entry: "web.mjs" },
      }),
    ).toBeNull();
  });
});
