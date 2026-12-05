import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const CATALOG_LOG_FIXTURE = vi.hoisted(() => {
  const previous = process.env.EXTENSION_CATALOG_URL;
  const url =
    "https://fixture-user:fixture-pass@catalog.example.test/private/catalog.json?token=fixture-catalog-token#fixture-fragment";
  process.env.EXTENSION_CATALOG_URL = url;
  return { previous, url };
});

// extension-store imports the db client + redis at module load; neither is used
// by applyLiveVersions (it only calls the injected fetcher), so stub them out.
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../redis", () => ({ redis: null }));
vi.mock("../extension-catalog-sources", async (original) =>
  (await import("./support/in-memory-catalog-sources")).withInMemorySources(await original()),
);
vi.mock("../extension-policy", async () =>
  (await import("./support/in-memory-catalog-sources")).inMemoryExtensionPolicy(),
);
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("@openmapx/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    safeFetchJson: <T>(url: string, options = {}) =>
      actual.safeFetchJson<T>(url, { ...options, fetchImplementation: globalThis.fetch }),
    safeFetchText: (url: string, options = {}) =>
      actual.safeFetchText(url, { ...options, fetchImplementation: globalThis.fetch }),
  };
});

import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { appLogger } from "../app-logger.js";
import {
  applyLiveVersions,
  type ExtensionCatalogEntry,
  fetchManifestMeta,
  getExtensionCatalog,
  isExtensionCompatible,
  resolveEntryTrust,
  resolveExtensionManifest,
} from "../extension-store.js";
import { ExtensionStoreError } from "../extension-store-error.js";

// dnsLookup has overloads that confuse vi.mocked; cast to a simple mock.
const lookupMock = dnsLookup as unknown as ReturnType<typeof vi.fn>;

function entry(over: Partial<ExtensionCatalogEntry>): ExtensionCatalogEntry {
  return { id: "x", name: "X", version: "0.0.0", ...over };
}

function makeResponse(opts: {
  status?: number;
  headers?: Record<string, string>;
  bodyText?: string;
}): Response {
  const status = opts.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    url: "",
    headers: new Headers(opts.headers ?? {}),
    body: new Response(opts.bodyText ?? "").body,
  } as unknown as Response;
}

function stubFetchSequence(...responses: Response[]): ReturnType<typeof vi.fn> {
  const fn = vi.fn();
  for (const response of responses) fn.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  lookupMock.mockReset();
  vi.unstubAllGlobals();
});

afterAll(() => {
  if (CATALOG_LOG_FIXTURE.previous === undefined) delete process.env.EXTENSION_CATALOG_URL;
  else process.env.EXTENSION_CATALOG_URL = CATALOG_LOG_FIXTURE.previous;
});

describe("catalog failure logging", () => {
  it("retains only a branded source host/digest and error class", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = appLogger.getEntries({ source: "extension-store" }).total;

    await expect(getExtensionCatalog()).rejects.toMatchObject({
      category: "catalog_acquisition_failed",
    });

    const result = appLogger.getEntries({ source: "extension-store" });
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(result.total).toBe(before + 1);
    expect(result.entries[0]).toMatchObject({
      level: "warn",
      source: "extension-store",
      message: "Extension catalog fetch failed",
      metadata: {
        catalogSource: {
          host: "catalog.example.test",
          digest: "01c5ebfa90591d0c804bb58ff0ab45bf",
        },
        errorClass: "Error",
      },
    });
    expect(JSON.stringify(result.entries[0])).not.toMatch(
      /fixture-user|fixture-pass|private\/catalog|fixture-catalog-token|fixture-fragment/,
    );
    consoleWarn.mockRestore();
  });
});

describe("catalog refresh", () => {
  it("skips an entry whose id is reserved and says so in its warnings", async () => {
    vi.stubEnv("EXTENSION_CATALOG_URL", "https://catalog.example.test/catalog.json");
    vi.resetModules();
    try {
      const store = await import("../extension-store.js");
      lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      stubFetchSequence(
        makeResponse({
          headers: { "content-type": "application/json" },
          bodyText: JSON.stringify({
            schemaVersion: 1,
            extensions: [
              { id: "installed", name: "Shadow", version: "1.0.0" },
              { id: "demo", name: "Demo", version: "1.0.0" },
            ],
          }),
        }),
      );
      const catalog = await store.getExtensionCatalogWithWarnings();
      expect(catalog.entries.map((e) => e.id)).toEqual(["demo"]);
      expect(catalog.warnings).toEqual([
        'Catalog entry "installed" from OpenMapX Community was skipped: its id is reserved for a fixed path of the admin API',
      ]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("applyLiveVersions", () => {
  it("overrides version + platform from the manifest url (the source of truth)", async () => {
    const e = entry({
      manifest: "https://ex/extension.json",
      version: "0.1.0",
      minPlatform: "1.0",
    });
    await applyLiveVersions([e], async () => ({ version: "0.2.0", platform: "1.1" }));
    expect(e.version).toBe("0.2.0");
    expect(e.minPlatform).toBe("1.1");
  });

  it("leaves inline entries (no manifest url) untouched and unfetched", async () => {
    const e = entry({ version: "0.1.0", minPlatform: "1.0" });
    const fetchMeta = vi.fn();
    await applyLiveVersions([e], fetchMeta);
    expect(fetchMeta).not.toHaveBeenCalled();
    expect(e.version).toBe("0.1.0");
  });

  it("falls back to the declared values when the manifest fetch fails", async () => {
    const e = entry({
      manifest: "https://ex/extension.json",
      version: "0.1.0",
      minPlatform: "1.0",
    });
    await applyLiveVersions([e], async () => null);
    expect(e.version).toBe("0.1.0");
    expect(e.minPlatform).toBe("1.0");
  });

  it("keeps the declared platform when the manifest omits it", async () => {
    const e = entry({
      manifest: "https://ex/extension.json",
      version: "0.1.0",
      minPlatform: "1.0",
    });
    await applyLiveVersions([e], async () => ({ version: "0.2.0" }));
    expect(e.version).toBe("0.2.0");
    expect(e.minPlatform).toBe("1.0");
  });

  it("resolves multiple entries concurrently", async () => {
    const a = entry({ id: "a", manifest: "https://ex/a.json", version: "1" });
    const b = entry({ id: "b", manifest: "https://ex/b.json", version: "1" });
    await applyLiveVersions([a, b], async (url) => ({
      version: url.includes("a.json") ? "2" : "3",
    }));
    expect(a.version).toBe("2");
    expect(b.version).toBe("3");
  });

  it("leaves version undefined when a manifest entry has no fallback and the fetch fails", async () => {
    const e = entry({ manifest: "https://ex/extension.json" });
    delete (e as { version?: string }).version;
    await applyLiveVersions([e], async () => null);
    // Never invents a version — the catalog needn't carry one; routes guard undefined.
    expect(e.version).toBeUndefined();
  });
});

describe("fetchManifestMeta (real safeFetchJson SSRF path)", () => {
  it("resolves version/platform on the happy path", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyText: JSON.stringify({ version: "2.0.0", platform: "1.1" }),
      }),
    );
    await expect(fetchManifestMeta("https://ex.test/extension.json")).resolves.toEqual({
      version: "2.0.0",
      platform: "1.1",
    });
  });

  it("returns null for a private-resolving host without making a network request", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence();
    await expect(fetchManifestMeta("https://sneaky.test/extension.json")).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns null when a redirect targets a private/link-local address", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
    await expect(fetchManifestMeta("https://ex.test/extension.json")).resolves.toBeNull();
  });
});

describe("resolveExtensionManifest (real safeFetchJson SSRF path)", () => {
  it("rejects a private-resolving manifest host without a network request, IP-free", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence();
    const e = entry({
      id: "e",
      name: "E",
      version: "1",
      manifest: "https://sneaky.test/extension.json",
    });
    let caught: Error | undefined;
    try {
      await resolveExtensionManifest(e);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(caught?.message).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });

  it("rejects an oversized manifest response", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 200,
        headers: { "content-length": "10000000000", "content-type": "application/json" },
        bodyText: "{}",
      }),
    );
    const e = entry({
      id: "e",
      name: "E",
      version: "1",
      manifest: "https://ex.test/extension.json",
    });
    await expect(resolveExtensionManifest(e)).rejects.toThrow(/too large/i);
  });
});

describe("extension fetches ignore the private feed mirror allowlist", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses a manifest host the operator allowed as a private feed mirror", async () => {
    vi.stubEnv("OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS", "feeds.example.test");
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence();

    await expect(
      fetchManifestMeta("https://feeds.example.test/extension.json"),
    ).resolves.toBeNull();
    await expect(
      resolveExtensionManifest(
        entry({ id: "e", name: "E", version: "1", manifest: "https://feeds.example.test/e.json" }),
      ),
    ).rejects.toMatchObject({ name: "HttpDestinationError", reason: "policy" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("verified trust follows the entry's hash pin", () => {
  const immutableSource = {
    url: "https://example.test/254ed34c34f204809870323e7dca6389e0d6f81f/catalog.json",
    label: "OpenMapX Community",
    isDefault: true,
  };
  const pinnedEntry = {
    id: "openconditions",
    version: "1.0.0",
    manifest: "https://example.test/extension.json",
    manifestSha256: "d".repeat(64),
    platform: "1.0",
  };

  it("grants verified trust to a digest-pinned entry of the default catalogue read at a commit", () => {
    expect(resolveEntryTrust(immutableSource, pinnedEntry).trust).toBe("verified");
  });

  it("refuses verified trust to an entry with no manifest digest", () => {
    const { manifestSha256, ...unpinned } = pinnedEntry;
    expect(resolveEntryTrust(immutableSource, unpinned).trust).toBe("community");
  });

  it("grants verified trust to a digest-pinned entry in the default catalogue read from a branch", () => {
    expect(
      resolveEntryTrust(
        {
          url: "https://raw.githubusercontent.com/openmapx/community-extensions/main/catalog.json",
          label: "OpenMapX Community",
          isDefault: true,
        },
        pinnedEntry,
      ).trust,
    ).toBe("verified");
  });

  it("passes the entry's web protocol on with the verified fields", () => {
    expect(resolveEntryTrust(immutableSource, { ...pinnedEntry, webPlatform: "1.0" })).toEqual({
      trust: "verified",
      verified: { ...pinnedEntry, webPlatform: "1.0" },
    });
  });

  it("refuses verified trust to any non-default source, however well pinned", () => {
    expect(resolveEntryTrust({ ...immutableSource, isDefault: false }, pinnedEntry).trust).toBe(
      "community",
    );
  });

  it("ignores a trust field the feed tries to declare for itself", () => {
    expect(resolveEntryTrust(immutableSource, { ...pinnedEntry, trust: "verified" }).trust).toBe(
      "verified",
    );
    // The smuggled field is not part of the authorization decision.
    expect(
      resolveEntryTrust(immutableSource, {
        ...pinnedEntry,
        manifestSha256: undefined,
        trust: "verified",
      }).trust,
    ).toBe("community");
  });
});

describe("digest-bound manifest resolution", () => {
  const MANIFEST = JSON.stringify({
    id: "ext-one",
    name: "Ext One",
    version: "1.0.0",
    platform: "1.0",
    integrations: [
      { artifact: "https://example.test/a.tar.gz", sha256: "a".repeat(64), id: "intg-one" },
    ],
  });
  const DIGEST = createHash("sha256").update(MANIFEST, "utf8").digest("hex");

  function stubManifestResponse(body: string) {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        headers: { "content-type": "application/json", "content-length": String(body.length) },
        bodyText: body,
      }),
    );
  }

  it("accepts a manifest whose bytes match the pinned digest", async () => {
    stubManifestResponse(MANIFEST);
    await expect(
      resolveExtensionManifest(
        entry({
          id: "ext-one",
          version: "1.0.0",
          manifest: "https://example.test/extension.json",
          manifestSha256: DIGEST,
          trust: "verified",
        }),
      ),
    ).resolves.toMatchObject({ id: "ext-one", version: "1.0.0" });
  });

  it("rejects manifest bytes that do not match the pinned digest", async () => {
    stubManifestResponse(MANIFEST.replace('"1.0.0"', '"9.9.9"'));
    await expect(
      resolveExtensionManifest(
        entry({
          id: "ext-one",
          version: "1.0.0",
          manifest: "https://example.test/extension.json",
          manifestSha256: DIGEST,
          trust: "verified",
        }),
      ),
    ).rejects.toThrow(/digest mismatch/i);
  });

  it("refuses to resolve a verified entry that carries no digest", async () => {
    await expect(
      resolveExtensionManifest(
        entry({
          id: "ext-one",
          manifest: "https://example.test/extension.json",
          trust: "verified",
        }),
      ),
    ).rejects.toThrow(/missing its manifest digest/i);
  });

  it("rejects a manifest whose id does not match the catalog entry", async () => {
    const body = MANIFEST.replace('"ext-one"', '"ext-other"');
    stubManifestResponse(body);
    await expect(
      resolveExtensionManifest(
        entry({
          id: "ext-one",
          manifest: "https://example.test/extension.json",
          manifestSha256: createHash("sha256").update(body, "utf8").digest("hex"),
          trust: "verified",
        }),
      ),
    ).rejects.toThrow(/id does not match/i);
  });

  const REPO = "https://github.com/example/svc.git";
  const manifestBody = { id: "ext-one", name: "Ext One", version: "1.0.0", platform: "1.0" };
  const verifiedEntry = entry({
    id: "ext-one",
    version: "1.0.0",
    manifest: "https://example.test/extension.json",
    trust: "verified",
  });
  let served = "";
  function serveManifest(body: Record<string, unknown>) {
    served = JSON.stringify(body);
    stubManifestResponse(served);
  }
  const digestOfServed = () => createHash("sha256").update(served, "utf8").digest("hex");

  it.each([
    ["a tag", "v1.0.0"],
    ["a short hash", "254ed34"],
    ["no ref", undefined],
  ])("refuses a verified manifest whose service is pinned to %s", async (_label, ref) => {
    serveManifest({
      ...manifestBody,
      services: [{ repo: REPO, service: "svc", ...(ref ? { ref } : {}) }],
    });
    await expect(
      resolveExtensionManifest({ ...verifiedEntry, manifestSha256: digestOfServed() }),
    ).rejects.toThrow("Verified extension must pin every service to a full commit");
  });

  it("accepts a verified manifest whose services name 40-character commits", async () => {
    serveManifest({
      ...manifestBody,
      services: [{ repo: REPO, service: "svc", ref: "a".repeat(40) }],
    });
    await expect(
      resolveExtensionManifest({ ...verifiedEntry, manifestSha256: digestOfServed() }),
    ).resolves.toMatchObject({ id: verifiedEntry.id });
  });

  it("leaves a community manifest free to name a tag", async () => {
    serveManifest({ ...manifestBody, services: [{ repo: REPO, service: "svc", ref: "v1.0.0" }] });
    await expect(
      resolveExtensionManifest({
        ...verifiedEntry,
        trust: "community",
        manifestSha256: digestOfServed(),
      }),
    ).resolves.toMatchObject({ services: [{ ref: "v1.0.0" }] });
  });

  it("refuses an entry the default catalogue lists as verified whose release pins its services to a tag, and says why", async () => {
    // The catalogue at the commit this release names lists such an entry: its
    // manifest is hash-pinned, but its services name a tag, which can move.
    serveManifest({ ...manifestBody, services: [{ repo: REPO, service: "svc", ref: "0.8.2" }] });
    const error = await resolveExtensionManifest({
      ...verifiedEntry,
      manifestSha256: digestOfServed(),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExtensionStoreError);
    expect((error as ExtensionStoreError).category).toBe("unpinned_service_ref");
    expect((error as Error).message).toBe(
      "Verified extension must pin every service to a full commit",
    );
  });

  it("rejects a manifest whose version does not match the authorized entry version", async () => {
    stubManifestResponse(MANIFEST);
    await expect(
      resolveExtensionManifest(
        entry({
          id: "ext-one",
          version: "2.0.0",
          manifest: "https://example.test/extension.json",
          manifestSha256: DIGEST,
          trust: "verified",
        }),
      ),
    ).rejects.toThrow(/version does not match/i);
  });
});

describe("web protocol compatibility", () => {
  it("requires the web protocol an entry names, as it does the platform", () => {
    expect(isExtensionCompatible(entry({ minPlatform: "1.0", minWebPlatform: "9.0" }))).toBe(false);
    expect(isExtensionCompatible(entry({ minPlatform: "1.0" }))).toBe(true);
    expect(isExtensionCompatible(entry({ minPlatform: "1.0", minWebPlatform: "1.0" }))).toBe(true);
  });

  it("takes a community entry's web protocol from its live manifest", async () => {
    const e = entry({ manifest: "https://ex/extension.json", version: "0.1.0" });
    await applyLiveVersions([e], async () => ({ version: "0.2.0", webPlatform: "1.1" }));
    expect(e.minWebPlatform).toBe("1.1");
  });
});

describe("applyLiveVersions trust boundary", () => {
  it("never lets a moving manifest url choose a verified entry's version", async () => {
    const fetchMeta = vi.fn().mockResolvedValue({ version: "9.9.9", platform: "9.0" });
    const verified = entry({
      id: "v",
      version: "1.0.0",
      minPlatform: "1.0",
      manifest: "https://example.test/latest/extension.json",
      manifestSha256: "e".repeat(64),
      trust: "verified",
    });
    const community = entry({
      id: "c",
      version: "1.0.0",
      manifest: "https://example.test/latest/extension.json",
      trust: "community",
    });

    await applyLiveVersions([verified, community], fetchMeta);

    expect(verified.version).toBe("1.0.0");
    expect(verified.minPlatform).toBe("1.0");
    expect(community.version).toBe("9.9.9");
    expect(fetchMeta).toHaveBeenCalledTimes(1);
  });
});
