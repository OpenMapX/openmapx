import { createHash } from "node:crypto";
import { canonicalJson } from "@openmapx/core/ops";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({
  values: new Map<string, string>(),
  get: vi.fn(),
  eval: vi.fn(),
  fetch: vi.fn(),
  available: true,
}));
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../redis", () => ({
  get redis() {
    return ports.available
      ? {
          get: ports.get,
          eval: ports.eval,
          set: async (key: string, value: string) => ports.values.set(key, value),
          setex: async (key: string, _ttl: number, value: string) => ports.values.set(key, value),
        }
      : null;
  },
}));
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  safeFetchJson: (...args: unknown[]) => ports.fetch(...args),
}));
vi.mock("../app-logger", () => ({ appLogger: { add: vi.fn() } }));
vi.mock("../extension-catalog-sources", async (original) =>
  (await import("./support/in-memory-catalog-sources")).withInMemorySources(await original()),
);
vi.mock("../extension-policy", async () =>
  (await import("./support/in-memory-catalog-sources")).inMemoryExtensionPolicy(),
);
vi.mock("../extension-revocations", async (original) =>
  (await import("./support/in-memory-revocation-store")).withMemoryRevocationStore(
    await original(),
  ),
);

import {
  defaultCatalogSource,
  LATEST_CATALOG_URL,
  listOperatorSources,
  PINNED_CATALOG_URL,
  sourcesKey,
} from "../extension-catalog-sources";
import {
  addExtensionSource,
  getCatalogListing,
  getCatalogStatus,
  getExtensionCatalog,
  getKillSwitch,
  isExtensionCompatible,
  listExtensionSources,
  removeExtensionSource,
  resolveExtensionManifest,
} from "../extension-store";
import { PUBLISH_EXTENSION_CATALOG, readExtensionSnapshot } from "../extension-store-cache";
import {
  extensionSettings,
  operatorSources,
  resetCatalogSources,
} from "./support/in-memory-catalog-sources";
import { revocationStore } from "./support/in-memory-revocation-store";

const catalogKey = "extstore:catalog";
const extraUrl = "https://extra.example.test/catalog.json";
const entry = { id: "extra", name: "Extra" };
/** `entry` as the store lists it from an operator's source. */
const listedEntry = {
  ...entry,
  catalogUrl: extraUrl,
  trust: "community",
  prereleaseAvailable: false,
};
/** A catalog document in the format this host reads. */
const doc = (body: Record<string, unknown>) => ({ schemaVersion: 1, ...body });
const listing = (extensions: unknown[]) => doc({ extensions });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** The key of the sources as they are now. */
const currentKey = async () =>
  sourcesKey(await defaultCatalogSource(), await listOperatorSources());
/** A cached catalogue built for the sources as they are now. */
async function snapshot(body: Record<string, unknown> = {}): Promise<string> {
  return JSON.stringify({
    entries: [],
    killSwitch: { removed: [], critical: [] },
    ...body,
    sourcesKey: await currentKey(),
    defaultSourceRead: "latest",
  });
}
const old = () => snapshot({ entries: [{ id: "old", name: "Old" }] });
const cached = () => JSON.parse(ports.values.get(catalogKey) ?? "null");
const fetchCount = (url: string) =>
  ports.fetch.mock.calls.filter(([called]) => called === url).length;
/** The lifetime the last publication gave the cached catalogue. */
const lastPublishTtl = () => Number(ports.eval.mock.calls.at(-1)?.at(-1));
function serve(responses: Record<string, () => unknown>) {
  ports.fetch.mockImplementation(async (url: string) => {
    const respond = responses[url];
    return respond ? respond() : listing([]);
  });
}
/** What `safeFetchJson` does with an error status: it throws. */
const status = (code: number) => () => {
  throw new Error(`Request failed with status ${code}`);
};
const pinnedEntry = {
  id: "openconditions",
  name: "OpenConditions",
  version: "0.8.2",
  manifest: "https://example.test/extension.json",
  manifestSha256: "d".repeat(64),
};
const catalogWith = (...extensions: unknown[]) => listing(extensions);

// The storage boundary models the atomic compare-and-set on the catalogue
// bytes, not Lua execution. The separately gated pinned-Valkey suite executes
// the actual script.
async function atomic(script: string, count: number, ...args: string[]) {
  expect(script).toBe(PUBLISH_EXTENSION_CATALOG);
  expect(count).toBe(1);
  const [catalog, present, observed, next] = args;
  assert(catalog !== undefined && present !== undefined && observed !== undefined, "observation");
  assert(next !== undefined, "the new catalogue");
  const matches =
    present === "0" ? !ports.values.has(catalog) : ports.values.get(catalog) === observed;
  if (!matches) return 0;
  ports.values.set(catalog, next);
  return 1;
}

beforeEach(() => {
  vi.resetAllMocks();
  resetCatalogSources("latest");
  revocationStore.reset();
  ports.available = true;
  ports.values.clear();
  ports.get.mockImplementation(async (key: string) => ports.values.get(key) ?? null);
  ports.eval.mockImplementation(atomic);
  ports.fetch.mockImplementation(async (url: string) =>
    url === extraUrl ? listing([entry]) : listing([]),
  );
});

describe("extension source and catalog coherence", () => {
  it("refuses a failed first connection before trying to read the catalogue", async () => {
    const client = {
      status: "wait" as const,
      connect: vi.fn().mockRejectedValue(new Error("private connection details")),
      get: vi.fn(),
    };
    await expect(readExtensionSnapshot(client, catalogKey)).rejects.toMatchObject({
      category: "source_storage_unavailable",
    });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.get).not.toHaveBeenCalled();
  });

  it.each([
    "http://catalog.example.test/catalog.json",
    "https://catalog.example.test/catalog.json?token=secret",
  ])("rejects an unsafe configured default source before acquisition: %s", async (url) => {
    vi.stubEnv("EXTENSION_CATALOG_URL", url);
    vi.resetModules();
    try {
      const isolated = await import("../extension-store");
      await expect(isolated.getExtensionCatalog(true)).rejects.toBeDefined();
      expect(ports.fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it.each(["source", "cache"])(
    "drops malformed search metadata from the %s without losing healthy entries",
    async (from) => {
      const bad = {
        ...entry,
        version: null,
        ...(from === "source"
          ? { platform: ["1.0"], webPlatform: null }
          : { minPlatform: ["1.0"], minWebPlatform: null }),
        summary: 7,
        author: {},
        tags: ["ok", false],
        categories: "wrong",
      };
      const good = {
        id: "maps",
        name: "Maps",
        summary: "Tiles",
        author: "Team",
        tags: ["roads"],
        categories: ["maps"],
      };
      if (from === "source") {
        operatorSources.push({ url: extraUrl, label: "Extra" });
        serve({ [LATEST_CATALOG_URL]: () => listing([bad]), [extraUrl]: () => listing([good]) });
      } else {
        ports.values.set(catalogKey, await snapshot({ entries: [bad, good] }));
      }
      const entries = await getExtensionCatalog();
      expect(entries.map((item) => item.id)).toEqual(["extra", "maps"]);
      const first = entries[0];
      assert.isDefined(first);
      expect(first.version).toBeUndefined();
      expect(isExtensionCompatible({ ...first, minWebPlatform: undefined })).toBe(false);
      expect(isExtensionCompatible({ ...first, minPlatform: undefined })).toBe(false);
      expect(first?.summary).toBeUndefined();
      expect(first?.author).toBeUndefined();
      expect(first?.tags).toBeUndefined();
      expect(first?.categories).toBeUndefined();
      expect(entries[1]).toMatchObject(good);
    },
  );

  it("preserves both inline requirements through listing, caching and resolution", async () => {
    const requirements = { platform: "1.0", webPlatform: "99.0" };
    const inline = {
      ...entry,
      ...requirements,
      version: "1.0.0",
      integrations: [
        { id: "extra", artifact: "https://example.test/a.tgz", sha256: "a".repeat(64) },
      ],
    };
    serve({ [LATEST_CATALOG_URL]: () => listing([inline]) });
    for (const refresh of [true, false]) {
      const [listed] = await getExtensionCatalog(refresh);
      assert.isDefined(listed);
      expect(listed).toMatchObject({ minPlatform: "1.0", minWebPlatform: "99.0" });
      expect(isExtensionCompatible(listed)).toBe(false);
      await expect(resolveExtensionManifest(listed)).resolves.toMatchObject(requirements);
    }
  });

  it("follows a manifest to a newer version only if the listed one was read from it", async () => {
    const manifestUrl = "https://extra.example.test/latest/extension.json";
    const integrations = [
      { id: "extra", artifact: "https://example.test/a.tgz", sha256: "a".repeat(64) },
    ];
    const published = (version: string) => () => ({
      ...entry,
      version,
      platform: "1.0",
      integrations,
    });
    // Only the store may say where a version came from.
    const listed = { ...entry, version: "1.0.0", manifest: manifestUrl, versionFromManifest: true };
    const source = { [LATEST_CATALOG_URL]: () => listing([listed]) };

    serve({ ...source, [manifestUrl]: published("1.1.0") });
    const [live] = await getExtensionCatalog(true);
    assert.isDefined(live);
    expect(live.version).toBe("1.1.0");
    const [fromCache] = await getExtensionCatalog();
    assert.isDefined(fromCache);
    serve({ ...source, [manifestUrl]: published("1.2.0") });
    for (const offered of [live, fromCache])
      await expect(resolveExtensionManifest(offered)).resolves.toMatchObject({ version: "1.2.0" });

    serve({ ...source, [manifestUrl]: status(503) });
    const [declared] = await getExtensionCatalog(true);
    assert.isDefined(declared);
    expect(declared.version).toBe("1.0.0");
    serve({ ...source, [manifestUrl]: published("1.2.0") });
    await expect(resolveExtensionManifest(declared)).rejects.toMatchObject({
      category: "version_mismatch",
    });
  });

  it("keeps the winning inline catalog URL across cache hits and source loss", async () => {
    const first = "https://extra.example.test/team/releases/a.json";
    const second = "https://extra.example.test/team/releases/b.json";
    operatorSources.push({ url: first, label: "A" }, { url: second, label: "B" });
    const offer = () => listing([{ ...entry, catalogUrl: "https://spoof.example.test/" }]);
    serve({ [first]: offer, [second]: offer });
    expect((await getExtensionCatalog(true))[0]?.catalogUrl).toBe(first);
    serve({ [first]: status(503), [second]: offer });
    expect((await getExtensionCatalog())[0]?.catalogUrl).toBe(first);
    expect((await getExtensionCatalog(true))[0]?.catalogUrl).toBe(second);
  });

  it("normalizes partial catalog components without losing metadata or requiring a version", async () => {
    operatorSources.push({ url: extraUrl, label: "Extra" });
    const manifest = "https://MANIFEST.example.test:443/releases/../extension.json";
    const canonicalManifest = "https://manifest.example.test/extension.json";
    const emptyManifest = "https://manifest.example.test/empty.json";
    const item = {
      id: "partial",
      name: "Partial",
      manifest,
      integrations: [
        {
          id: "partial",
          artifact: "https://ARTIFACTS.example.test:443/releases/../partial.tgz",
          sha256: "a".repeat(64),
          metadata: { retained: [1, false, null] },
        },
      ],
      services: [
        {
          service: "partial-service",
          repo: "https://github.com/openmapx/example.git",
          metadata: { retained: true },
        },
      ],
    };
    const emptyItem = {
      id: "empty-components",
      name: "Empty components",
      manifest: emptyManifest,
      services: [],
      integrations: [],
      metadata: { retained: "empty" },
    };
    ports.fetch.mockImplementation(async (url: string) => {
      if (url === extraUrl) return listing([item, emptyItem]);
      if (url === LATEST_CATALOG_URL) return listing([]);
      if (url === canonicalManifest) return { version: "2.0.0" };
      if (url === emptyManifest) return { version: "3.0.0" };
      throw new Error("unexpected fixture URL");
    });

    await expect(getExtensionCatalog(true)).resolves.toEqual([
      {
        ...item,
        manifest: canonicalManifest,
        catalogUrl: extraUrl,
        version: "2.0.0",
        versionFromManifest: true,
        integrations: [
          {
            ...item.integrations[0],
            artifact: "https://artifacts.example.test/partial.tgz",
          },
        ],
        trust: "community",
        prereleaseAvailable: false,
      },
      {
        ...emptyItem,
        catalogUrl: extraUrl,
        version: "3.0.0",
        versionFromManifest: true,
        trust: "community",
        prereleaseAvailable: false,
      },
    ]);
  });

  it("add then ordinary read includes the added source instead of the old cache", async () => {
    ports.values.set(catalogKey, await old());
    await addExtensionSource(extraUrl, "Extra");
    expect(await getExtensionCatalog()).toEqual([listedEntry]);
  });
  it("remove then ordinary read excludes the removed source", async () => {
    operatorSources.push({ url: extraUrl, label: "Extra" });
    ports.values.set(catalogKey, await old());
    await removeExtensionSource(extraUrl);
    expect(await getExtensionCatalog()).toEqual([]);
  });
  it("adds and removes sources without Redis, and lists them after the default", async () => {
    ports.available = false;
    await addExtensionSource(extraUrl, "Extra");
    await addExtensionSource(extraUrl, "Extra again");
    expect(await listExtensionSources()).toEqual([
      { url: LATEST_CATALOG_URL, label: "OpenMapX Community", isDefault: true },
      { url: extraUrl, label: "Extra", isDefault: false },
    ]);
    expect(await getExtensionCatalog()).toEqual([listedEntry]);
    await removeExtensionSource(extraUrl);
    await removeExtensionSource(extraUrl);
    expect(await listExtensionSources()).toHaveLength(1);
  });
  it("refuses a source address that is not a public HTTPS URL, storing nothing", async () => {
    await expect(
      addExtensionSource("http://extra.example.test/catalog.json", "Extra"),
    ).rejects.toMatchObject({ category: "invalid_source_url" });
    expect(operatorSources).toEqual([]);
  });
  it("persists a valid empty forced refresh over an old nonempty snapshot", async () => {
    ports.values.set(catalogKey, await old());
    expect(await getExtensionCatalog(true)).toEqual([]);
    expect(await getExtensionCatalog()).toEqual([]);
    expect(cached()).toEqual(JSON.parse(await snapshot()));
  });
  it("does not serve a build paused across a completed source edit once the edit is done", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    ports.fetch.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return listing([{ id: "obsolete", name: "Obsolete" }]);
    });
    const pending = getExtensionCatalog(true);
    await entered.promise;
    try {
      await addExtensionSource(extraUrl, "Extra");
    } finally {
      release.resolve();
    }
    await pending;
    expect(await getExtensionCatalog()).toEqual([listedEntry]);
  });
  it("rejects a slow old build after a later empty refresh with identical sources", async () => {
    ports.values.set(catalogKey, await old());
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    ports.fetch.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return listing([{ id: "obsolete", name: "Obsolete" }]);
    });
    const pending = getExtensionCatalog(true);
    const outcome = expect(pending).rejects.toMatchObject({ category: "catalog_conflict" });
    await entered.promise;
    try {
      expect(await getExtensionCatalog(true)).toEqual([]);
    } finally {
      release.resolve();
    }
    await outcome;
    expect(await getExtensionCatalog()).toEqual([]);
  });
  it.each([false, true])(
    "rejects failed empty acquisition (previous cache: %s)",
    async (hasCache) => {
      const denied = await snapshot({
        entries: [{ id: "old", name: "Old" }],
        killSwitch: { removed: [["old", "delisted"]], critical: [["old", { reason: "security" }]] },
      });
      if (hasCache) ports.values.set(catalogKey, denied);
      ports.fetch.mockRejectedValue(new Error("synthetic provider private details"));
      await expect(getExtensionCatalog(true)).rejects.toMatchObject({
        category: "catalog_acquisition_failed",
      });
      expect(ports.values.get(catalogKey)).toBe(hasCache ? denied : undefined);
      expect(ports.eval).not.toHaveBeenCalled();
    },
  );
  it("does not certify a build when publication fails", async () => {
    const before = await old();
    ports.values.set(catalogKey, before);
    ports.eval.mockRejectedValue(new Error("synthetic storage secret"));
    await expect(getExtensionCatalog(true)).rejects.toMatchObject({
      category: "source_storage_unavailable",
    });
    expect(ports.values.get(catalogKey)).toBe(before);
    expect(ports.eval).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    "rejects catalog read failures without building (forced: %s)",
    async (force) => {
      ports.get.mockImplementation(async (key: string) => {
        if (key === catalogKey) throw new Error("synthetic private read error");
        return null;
      });
      await expect(getExtensionCatalog(force)).rejects.toMatchObject({
        category: "source_storage_unavailable",
      });
      expect(ports.fetch).not.toHaveBeenCalled();
      expect(ports.eval).not.toHaveBeenCalled();
    },
  );
  it("does not turn a corrupt catalog of the current sources into an empty success", async () => {
    const key = await currentKey();
    for (const raw of [
      "",
      "{",
      JSON.stringify({ sourcesKey: key }),
      JSON.stringify({ sourcesKey: key, entries: [], killSwitch: null }),
      JSON.stringify({
        sourcesKey: key,
        entries: [],
        killSwitch: { removed: [], critical: [["x", null]] },
      }),
    ]) {
      ports.values.set(catalogKey, raw);
      await expect(getExtensionCatalog(), raw).rejects.toMatchObject({
        category: "invalid_catalog_snapshot",
      });
      expect(ports.values.get(catalogKey)).toBe(raw);
    }
    expect(ports.eval).not.toHaveBeenCalled();
  });
  it("can deliberately refresh a corrupt catalog using its exact observed bytes", async () => {
    ports.values.set(catalogKey, "invalid");
    expect(await getExtensionCatalog(true)).toEqual([]);
    expect(cached()).toEqual(JSON.parse(await snapshot()));
  });
  it("preserves nonempty partial acquisition and reads its sources without configured storage", async () => {
    operatorSources.push({ url: extraUrl, label: "Extra" });
    ports.fetch.mockImplementation(async (url: string) => {
      if (url === extraUrl) return listing([entry]);
      throw new Error("synthetic provider failure");
    });
    expect(await getExtensionCatalog(true)).toEqual([listedEntry]);
    ports.available = false;
    ports.fetch.mockResolvedValue(listing([entry]));
    expect(await listExtensionSources()).toHaveLength(2);
    expect(await getExtensionCatalog()).toHaveLength(1);
  });
  it("does not acknowledge an explicit refresh without configured persistence", async () => {
    ports.available = false;
    await expect(getExtensionCatalog(true)).rejects.toMatchObject({
      category: "source_storage_unavailable",
    });
    expect(ports.fetch).not.toHaveBeenCalled();
  });
  it("treats a cached catalogue without a sources key as a miss", async () => {
    serve({ [LATEST_CATALOG_URL]: () => listing([entry]) });
    ports.values.set(
      catalogKey,
      JSON.stringify({ entries: [], killSwitch: { removed: [], critical: [] } }),
    );
    await expect(getExtensionCatalog()).resolves.toHaveLength(1);
    expect(fetchCount(LATEST_CATALOG_URL)).toBe(1);
  });
  it("ignores a catalogue cached before the store recorded where a version came from", async () => {
    serve({ [LATEST_CATALOG_URL]: () => listing([entry]) });
    const { mode, url, fallbackUrl } = await defaultCatalogSource();
    ports.values.set(
      catalogKey,
      JSON.stringify({
        ...JSON.parse(await old()),
        sourcesKey: createHash("sha256")
          .update(canonicalJson({ mode, url, fallbackUrl, operator: [] }))
          .digest("hex"),
      }),
    );
    expect((await getExtensionCatalog()).map(({ id }) => id)).toEqual([entry.id]);
  });
  it("ignores a cached catalogue built for another source list", async () => {
    const other = "https://other.example.test/catalog.json";
    await getExtensionCatalog();
    await addExtensionSource(other, "Other");
    await getExtensionCatalog();
    expect(fetchCount(other)).toBe(1);
  });
  it("ignores a cached catalogue built in the other mode", async () => {
    await getExtensionCatalog();
    resetCatalogSources("pinned");
    await getExtensionCatalog();
    expect(fetchCount(PINNED_CATALOG_URL)).toBe(1);
    await getExtensionCatalog();
    expect(fetchCount(PINNED_CATALOG_URL)).toBe(1);
  });
  it("does not read the operator sources from Redis", async () => {
    ports.values.set(
      "extstore:extra_sources",
      JSON.stringify([{ url: extraUrl, label: "Extra", isDefault: false }]),
    );
    expect(await getExtensionCatalog()).toEqual([]);
    expect(ports.get).not.toHaveBeenCalledWith("extstore:extra_sources");
  });

  describe("default catalogue source", () => {
    it.each(["latest", "pinned", "pinned-fallback"] as const)(
      "keeps the default inline publisher on a %s read",
      async (read) => {
        resetCatalogSources(read === "pinned" ? "pinned" : "latest");
        serve({
          [LATEST_CATALOG_URL]: read === "pinned-fallback" ? status(503) : () => listing([entry]),
          [PINNED_CATALOG_URL]: () => listing([entry]),
        });
        expect(await getExtensionCatalog(true)).toMatchObject([{ catalogUrl: LATEST_CATALOG_URL }]);
        expect(await getCatalogStatus()).toMatchObject({ read });
      },
    );
    const fellBack = { mode: "latest", read: "pinned-fallback" };
    it("falls back to the pinned catalogue when main cannot be read, and says so", async () => {
      serve({
        [LATEST_CATALOG_URL]: status(503),
        [PINNED_CATALOG_URL]: () => catalogWith(pinnedEntry),
      });
      const entries = await getExtensionCatalog();
      expect(entries.map((e) => [e.id, e.trust])).toEqual([["openconditions", "verified"]]);
      await expect(getCatalogStatus()).resolves.toEqual(fellBack);
      expect(lastPublishTtl()).toBe(3600);
    });
    it("falls back when main serves a document of another schemaVersion", async () => {
      serve({
        [LATEST_CATALOG_URL]: () => ({ schemaVersion: 2, extensions: [entry] }),
        [PINNED_CATALOG_URL]: () => catalogWith(pinnedEntry),
      });
      expect((await getExtensionCatalog()).map((e) => e.id)).toEqual(["openconditions"]);
      await expect(getCatalogStatus()).resolves.toEqual(fellBack);
    });
    it("falls back when main serves something that is not a catalogue at all", async () => {
      serve({
        [LATEST_CATALOG_URL]: () => "<html>moved</html>",
        [PINNED_CATALOG_URL]: () => catalogWith(pinnedEntry),
      });
      expect((await getExtensionCatalog()).map((e) => e.id)).toEqual(["openconditions"]);
    });
    it("serves the fallback without Redis", async () => {
      ports.available = false;
      serve({
        [LATEST_CATALOG_URL]: status(503),
        [PINNED_CATALOG_URL]: () => catalogWith(pinnedEntry),
      });
      const entries = await getExtensionCatalog();
      expect(entries.map((e) => [e.id, e.trust])).toEqual([["openconditions", "verified"]]);
      await expect(getCatalogStatus()).resolves.toEqual(fellBack);
    });
    it("keeps the catalogue read from main for a day", async () => {
      serve({ [LATEST_CATALOG_URL]: () => catalogWith(pinnedEntry) });
      await getExtensionCatalog();
      await expect(getCatalogStatus()).resolves.toEqual({ mode: "latest", read: "latest" });
      expect(lastPublishTtl()).toBe(86400);
      expect(fetchCount(PINNED_CATALOG_URL)).toBe(0);
    });
    it("does not fall back in pinned mode", async () => {
      resetCatalogSources("pinned");
      serve({ [PINNED_CATALOG_URL]: status(503), [LATEST_CATALOG_URL]: () => listing([entry]) });
      await expect(getExtensionCatalog()).rejects.toThrow("Catalog acquisition failed");
      expect(fetchCount(LATEST_CATALOG_URL)).toBe(0);
    });
    it("reads the pinned catalogue in pinned mode and says so", async () => {
      resetCatalogSources("pinned");
      serve({ [PINNED_CATALOG_URL]: () => catalogWith(pinnedEntry) });
      expect((await getExtensionCatalog()).map((e) => e.id)).toEqual(["openconditions"]);
      await expect(getCatalogStatus()).resolves.toEqual({ mode: "pinned", read: "pinned" });
    });
    it("answers with the acquisition error when neither address can be read", async () => {
      serve({
        [LATEST_CATALOG_URL]: () => {
          throw new Error("offline");
        },
        [PINNED_CATALOG_URL]: () => {
          throw new Error("offline");
        },
      });
      await expect(getExtensionCatalog()).rejects.toThrow("Catalog acquisition failed");
    });
    it("still lists the operator's sources when neither address can be read", async () => {
      operatorSources.push({ url: extraUrl, label: "Extra" });
      serve({
        [LATEST_CATALOG_URL]: status(503),
        [PINNED_CATALOG_URL]: status(503),
        [extraUrl]: () => listing([entry]),
      });
      expect(await getExtensionCatalog()).toEqual([listedEntry]);
      // Nothing of the default catalogue is in this build: no verified entry and
      // none of its denials. It says so, and is rebuilt within the hour.
      await expect(getCatalogStatus()).resolves.toEqual({ mode: "latest", read: "unavailable" });
      expect(lastPublishTtl()).toBe(3600);
    });
    it("reads entries, denials and status from one build of the catalogue", async () => {
      ports.available = false;
      serve({ [LATEST_CATALOG_URL]: () => catalogWith(pinnedEntry) });
      const listing = await getCatalogListing();
      expect(listing.entries.map((e) => e.id)).toEqual(["openconditions"]);
      expect(listing.catalogSource).toEqual({ mode: "latest", read: "latest" });
      expect(listing.kill.removed).toBeInstanceOf(Map);
      expect(fetchCount(LATEST_CATALOG_URL)).toBe(1);
    });
    it("grants verified trust to a hash-pinned entry read from main, never to the source alone", async () => {
      const { manifestSha256: _digest, ...unpinned } = pinnedEntry;
      serve({
        [LATEST_CATALOG_URL]: () => catalogWith(pinnedEntry, { ...unpinned, id: "unpinned" }),
      });
      expect((await getExtensionCatalog()).map((e) => [e.id, e.trust])).toEqual([
        ["openconditions", "verified"],
        ["unpinned", "community"],
      ]);
    });
  });

  describe("pre-release entries and changelog links", () => {
    const stable = { id: "maps", name: "Maps", version: "1.2.0" };
    const pre = { id: "maps", name: "Maps", version: "1.3.0-rc.1", prerelease: true };

    it("caches the stable and the pre-release entry of one id and lists one of them", async () => {
      serve({ [LATEST_CATALOG_URL]: () => catalogWith(stable, pre) });
      const listed = await getExtensionCatalog();
      expect(cached().entries.map((e: { version: string }) => e.version)).toEqual([
        "1.2.0",
        "1.3.0-rc.1",
      ]);
      expect(listed.map((e) => [e.version, e.prereleaseAvailable])).toEqual([["1.2.0", true]]);
    });

    it("lists the newer pre-release once the administrator opts in, without fetching again", async () => {
      serve({ [LATEST_CATALOG_URL]: () => catalogWith(stable, pre) });
      await getExtensionCatalog();
      extensionSettings.set("extensions.prereleaseOptIn", ["maps"]);
      expect((await getExtensionCatalog()).map((e) => e.version)).toEqual(["1.3.0-rc.1"]);
      expect(fetchCount(LATEST_CATALOG_URL)).toBe(1);
    });

    it("keeps one stable and one pre-release entry per id, from the first source to list it", async () => {
      operatorSources.push({ url: extraUrl, label: "Extra" });
      serve({
        [LATEST_CATALOG_URL]: () => catalogWith(stable, { ...stable, version: "9.0.0" }),
        [extraUrl]: () => listing([{ ...pre, version: "9.9.9-rc.1" }]),
      });
      await getExtensionCatalog();
      expect(cached().entries.map((e: { version: string }) => e.version)).toEqual(["1.2.0"]);
    });

    it("keeps an https changelog link and drops any other", async () => {
      serve({
        [LATEST_CATALOG_URL]: () =>
          catalogWith(
            { id: "a", name: "A", changelog: "https://example.test/a/changelog" },
            { id: "b", name: "B", changelog: "http://example.test/b/changelog" },
            { id: "c", name: "C", changelog: "javascript:alert(1)" },
            { id: "d", name: "D", changelog: `https://example.test/${"x".repeat(2100)}` },
            { id: "e", name: "E", changelog: "https://user:pw@example.test/e" },
            { id: "f", name: "F", changelog: 42 },
            { id: "g", name: "G", changelog: " HTTPS://Example.TEST/g/notes" },
          ),
      });
      expect(
        Object.fromEntries((await getExtensionCatalog()).map((e) => [e.id, e.changelog ?? null])),
      ).toEqual({
        a: "https://example.test/a/changelog",
        b: null,
        c: null,
        d: null,
        e: null,
        f: null,
        g: "https://example.test/g/notes",
      });
    });
  });

  describe("provider document classification", () => {
    // In pinned mode the default catalogue is one address, so each refresh
    // reads exactly one document.
    beforeEach(() => resetCatalogSources("pinned"));
    const denied = () =>
      snapshot({
        entries: [{ id: "old", name: "Old" }],
        killSwitch: { removed: [["old", "delisted"]], critical: [["old", { reason: "security" }]] },
      });
    const malformed: [string, unknown][] = [
      ["scalar", 42],
      ["null", null],
      ["false", false],
      ["empty string", ""],
      ["wrong extensions", { extensions: "invalid" }],
      ["null extensions", { extensions: null }],
      ["false extensions", { extensions: false }],
      ["zero extensions", { extensions: 0 }],
      ["empty string extensions", { extensions: "" }],
      ["present undefined extensions", { extensions: undefined }],
      ["object extensions", { extensions: {} }],
      ["null removed", { removed: null }],
      ["empty string removed", { removed: "" }],
      ["object removed", { removed: {} }],
      ["present undefined removed", { removed: undefined }],
      ["null critical", { critical: null }],
      ["empty string critical", { critical: "" }],
      ["object critical", { critical: {} }],
      ["present undefined critical", { critical: undefined }],
      ["null removed item", { removed: [null] }],
      ["missing removed id", { removed: [{}] }],
      ["null removed reason", { removed: [{ id: "old", reason: null }] }],
      ["invalid critical item", { critical: [42] }],
      ["missing critical id", { critical: [{}] }],
      ["invalid critical id", { critical: [{ id: 42 }] }],
      ["invalid critical reason", { critical: [{ id: "old", reason: false }] }],
      ["null maxVersion", { critical: [{ id: "old", maxVersion: null }] }],
      ["invalid maxVersion", { critical: [{ id: "old", maxVersion: 42 }] }],
      ["null entry", [null]],
      ["scalar entry", [42]],
      ["missing entry identity", [{}]],
      ["invalid entry name", [{ id: "x", name: false }]],
      ["valid entry followed by invalid entry", [entry, null]],
      ["valid entry with invalid controls", { extensions: [entry], critical: null }],
      ["non-semantic maxVersion", { critical: [{ id: "old", maxVersion: "1.2" }] }],
      ["bare entry list", [entry]],
      ["bare empty list", []],
    ];
    it.each(malformed)(
      "rejects %s without changing warm or cold catalog bytes",
      async (_name, payload) => {
        const warm = await denied();
        ports.fetch.mockResolvedValue(isRecord(payload) ? doc(payload) : payload);
        for (const hasCache of [true, false]) {
          if (hasCache) ports.values.set(catalogKey, warm);
          else ports.values.delete(catalogKey);
          await expect(getExtensionCatalog(true)).rejects.toMatchObject({
            category: "catalog_acquisition_failed",
          });
          expect(ports.values.get(catalogKey)).toBe(hasCache ? warm : undefined);
        }
        expect(ports.eval).not.toHaveBeenCalled();
        expect(ports.fetch).toHaveBeenCalledTimes(2);
      },
    );
    it.each([
      ["no format version", { extensions: [] }],
      ["a later format version", { schemaVersion: 2, extensions: [] }],
      ["a format version given as text", { schemaVersion: "1", extensions: [] }],
    ])("rejects a catalog with %s", async (_name, payload) => {
      ports.fetch.mockResolvedValue(payload);
      await expect(getExtensionCatalog(true)).rejects.toMatchObject({
        category: "catalog_acquisition_failed",
      });
    });
    it.each([
      {},
      { extensions: [] },
      { removed: [], critical: [] },
      {
        extensions: [],
        removed: [],
        critical: [],
        editorial: { arbitrary: [null, "retained input"] },
      },
    ])("publishes supported valid empty document %j", async (payload) => {
      ports.values.set(catalogKey, await denied());
      ports.fetch.mockResolvedValue(doc(payload));
      expect(await getExtensionCatalog(true)).toEqual([]);
      expect(cached()).toMatchObject({ entries: [], killSwitch: { removed: [], critical: [] } });
      expect(await getExtensionCatalog()).toEqual([]);
    });
    it("publishes a control-only object without losing empty-string reasons or version limits", async () => {
      ports.values.set(catalogKey, await denied());
      const controls = doc({
        removed: [{ id: "removed", reason: "" }, { id: "default-reason" }],
        critical: [
          { id: "critical", reason: "", maxVersion: "1.2.3-rc.1", inert: [null] },
          { id: "default-critical" },
        ],
      });
      ports.fetch.mockResolvedValue(controls);
      expect(await getExtensionCatalog(true)).toEqual([]);
      expect(cached()).toEqual({
        entries: [],
        killSwitch: {
          removed: [
            ["removed", ""],
            ["default-reason", "delisted"],
          ],
          critical: [
            ["critical", { reason: "", maxVersion: "1.2.3-rc.1" }],
            ["default-critical", { reason: "security advisory" }],
          ],
        },
        sourcesKey: await currentKey(),
        defaultSourceRead: "pinned",
      });
    });
    it("preserves inert entry metadata in catalogs", async () => {
      const item = {
        ...entry,
        version: "opaque version",
        inert: { nested: [1, false, null, { arbitrary: "value" }] },
      };
      ports.fetch.mockResolvedValue(doc({ extensions: [item], editorial: { arbitrary: true } }));
      const listed = {
        ...item,
        catalogUrl: LATEST_CATALOG_URL,
        trust: "community",
        prereleaseAvailable: false,
      };
      expect(await getExtensionCatalog(true)).toEqual([listed]);
      expect(await getExtensionCatalog()).toEqual([listed]);
    });
    it("retains the intentional nonempty partial-source policy when another source is malformed", async () => {
      operatorSources.push({ url: extraUrl, label: "Extra" });
      ports.fetch.mockImplementation(async (url: string) =>
        url === extraUrl ? listing([entry]) : doc({ extensions: "invalid" }),
      );
      expect(await getExtensionCatalog(true)).toEqual([listedEntry]);
      expect(await getExtensionCatalog()).toEqual([listedEntry]);
    });
    it("does not change the independent moving-feed failure/stale behavior", async () => {
      const warm = await denied();
      ports.values.set(catalogKey, warm);
      await revocationStore.write({ removed: [["feed", "retained"]], critical: [] }, 1);
      ports.fetch.mockRejectedValue(new Error("synthetic feed failure"));
      const result = await getKillSwitch({ maxAgeMs: 0 });
      expect(result.stale).toBe(true);
      expect(result.removed.get("feed")).toBe("retained");
      expect(result.removed.get("old")).toBe("delisted");
      expect(result.critical.get("old")).toEqual({ reason: "security" });
      expect(ports.values.get(catalogKey)).toBe(warm);
    });
  });
});
