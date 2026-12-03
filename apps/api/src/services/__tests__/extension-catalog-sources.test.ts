import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../settings", async (original) => ({
  ...(await original<typeof import("../settings")>()),
  resolveSettingValues: async (keys: readonly string[]) =>
    Object.fromEntries(keys.map((key) => [key, settings.get(key)])),
}));

import {
  defaultCatalogSource,
  LATEST_CATALOG_URL,
  PINNED_CATALOG_COMMIT,
  PINNED_CATALOG_URL,
  sourcesKey,
} from "../extension-catalog-sources";

function setting(key: string, value: unknown) {
  settings.set(key, value);
}

beforeEach(() => {
  settings.clear();
  setting("extensions.catalogSource", "latest");
  setting("extensions.revocationCheck", true);
  setting("extensions.remoteDisable", true);
  setting("extensions.prereleaseOptIn", []);
});
afterEach(() => vi.unstubAllEnvs());

describe("the default catalogue source", () => {
  it("names the catalogue repository's default branch and the commit this release records", () => {
    expect(LATEST_CATALOG_URL).toBe(
      "https://raw.githubusercontent.com/openmapx/community-extensions/main/catalog.json",
    );
    expect(PINNED_CATALOG_URL).toBe(
      `https://raw.githubusercontent.com/openmapx/community-extensions/${PINNED_CATALOG_COMMIT}/catalog.json`,
    );
    expect(PINNED_CATALOG_COMMIT).toMatch(/^[a-f0-9]{40}$/);
  });

  it("reads main by default and names the compiled-in commit as fallback", async () => {
    setting("extensions.catalogSource", "latest");
    await expect(defaultCatalogSource()).resolves.toEqual({
      mode: "latest",
      url: LATEST_CATALOG_URL,
      fallbackUrl: PINNED_CATALOG_URL,
    });
  });

  it("reads only the compiled-in commit when pinned", async () => {
    setting("extensions.catalogSource", "pinned");
    await expect(defaultCatalogSource()).resolves.toEqual({
      mode: "pinned",
      url: PINNED_CATALOG_URL,
      fallbackUrl: null,
    });
  });

  it("lets EXTENSION_CATALOG_URL replace both", async () => {
    vi.stubEnv("EXTENSION_CATALOG_URL", "https://mirror.example.test/catalog.json");
    setting("extensions.catalogSource", "pinned");
    await expect(defaultCatalogSource()).resolves.toEqual({
      mode: "override",
      url: "https://mirror.example.test/catalog.json",
      fallbackUrl: null,
    });
  });
});

describe("the sources key", () => {
  const latest = {
    mode: "latest" as const,
    url: LATEST_CATALOG_URL,
    fallbackUrl: PINNED_CATALOG_URL,
  };
  const pinned = { mode: "pinned" as const, url: PINNED_CATALOG_URL, fallbackUrl: null };
  const extra = {
    url: "https://extra.example.test/catalog.json",
    label: "Extra",
    isDefault: false,
  };

  it("changes the sources key with the mode and with the source list, not with labels", () => {
    const key = sourcesKey(latest, [extra]);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(sourcesKey(pinned, [extra])).not.toBe(key);
    expect(sourcesKey(latest, [])).not.toBe(key);
    expect(sourcesKey(latest, [{ ...extra, label: "Renamed" }])).toBe(key);
  });

  it("changes with the order of the sources, which decides the entry shown for an id", () => {
    const other = { ...extra, url: "https://other.example.test/catalog.json" };
    expect(sourcesKey(latest, [extra, other])).not.toBe(sourcesKey(latest, [other, extra]));
  });
});
