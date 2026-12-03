import { describe, expect, it, vi } from "vitest";

const manifests = vi.hoisted(() => [] as Array<{ id: string; manifest: unknown }>);
vi.mock("../extension-state", () => ({
  installedExtensionManifests: async () => manifests,
}));

const {
  extensionManifestIncompatibilities,
  extensionManifestRequirement,
  integrationIncompatibility,
} = await import("../extension-compatibility");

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
