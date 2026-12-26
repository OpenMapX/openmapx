import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCatalogPinSet } from "@openmapx/core/catalog-pins";
import type { GbfsCatalogLock } from "@openmapx/core/catalog-pins/types";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("@openmapx/core/http/safe-download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core/http/safe-download")>();
  return {
    ...actual,
    safeFetchJson: <T>(url: string, options = {}) =>
      actual.safeFetchJson<T>(url, { ...options, fetchImplementation: globalThis.fetch }),
  };
});

import { lookup as dnsLookup } from "node:dns/promises";
import { run, validateGbfsAddition } from "../../src/jobs/transitous/compile-gbfs.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import { StateStore } from "../../src/state.js";

// The GBFS catalog lock lives under the repository's `infra/docker/`, which is
// agent-owned. Tests hand the same pinned record through the typed operation.
const gbfsLock: { value: Record<string, unknown> | null } = { value: null };

const originalFetch = globalThis.fetch;
const originalEnabled = process.env.MOTIS_GBFS_CATALOG_ENABLED;
const lookupMock = dnsLookup as unknown as ReturnType<typeof vi.fn>;
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
let tmp: string | undefined;
afterEach(() => {
  globalThis.fetch = originalFetch;
  lookupMock.mockReset();
  if (originalEnabled === undefined) delete process.env.MOTIS_GBFS_CATALOG_ENABLED;
  else process.env.MOTIS_GBFS_CATALOG_ENABLED = originalEnabled;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const ADDITION = {
  region: "de",
  name: "demo",
  spec: "gbfs" as const,
  type: "url" as const,
  url: "https://example.test/gbfs.json",
  sourceId: "demo",
  license: "open",
};

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

describe("bounded GBFS candidate validation", () => {
  it("accepts v2 station inventory and resolves required subresources", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("gbfs.json")) {
        return json({
          version: "2.3",
          data: {
            en: {
              feeds: [
                { name: "station_information", url: "https://example.test/stations" },
                { name: "station_status", url: "https://example.test/status" },
              ],
            },
          },
        });
      }
      return json({ data: { stations: [] } });
    }) as typeof fetch;
    await expect(validateGbfsAddition(ADDITION, 1000, "now")).resolves.toMatchObject({
      ok: true,
      version: "2.3",
    });
  });

  it("accepts v3 vehicle inventory and rejects a discovery with no inventory", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      return url.endsWith("gbfs.json")
        ? json({
            version: "3.0",
            data: { feeds: [{ name: "vehicle_status", url: "https://example.test/vehicles" }] },
          })
        : json({ data: { vehicles: [] } });
    }) as typeof fetch;
    expect(await validateGbfsAddition(ADDITION, 1000, "now")).toMatchObject({
      ok: true,
      version: "3.0",
    });

    globalThis.fetch = vi.fn(async () =>
      json({ version: "2.3", data: { en: { feeds: [] } } }),
    ) as typeof fetch;
    lookupMock.mockResolvedValue(PUBLIC);
    expect(await validateGbfsAddition(ADDITION, 1000, "now")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("neither"),
    });
  });

  it("reports malformed JSON without throwing across providers", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    globalThis.fetch = vi.fn(async () => new Response("not-json")) as typeof fetch;
    expect(await validateGbfsAddition(ADDITION, 1000, "now")).toMatchObject({ ok: false });
  });

  it("fails a candidate whose discovery host resolves to a private address", async () => {
    lookupMock.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    globalThis.fetch = vi.fn();
    const result = await validateGbfsAddition(ADDITION, 1000, "2026-07-30T00:00:00Z");
    expect(result.ok).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("includes failed source IDs and reasons when the failure ratio trips", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    tmp = mkdtempSync(join(tmpdir(), "openmapx-compile-gbfs-"));
    const catalog = join(tmp, "data", ".transitous-catalog");
    mkdirSync(join(catalog, "feeds"), { recursive: true });
    mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
    const csv =
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\nDE,Demo,Berlin,demo,https://example.test,https://example.test/gbfs.json,2.3,\n";
    const commit = "b".repeat(40);
    // The lock is served through the agent operation; the on-disk copy is no
    // longer read by data-manager.
    const writeGbfsLock = (lock: Record<string, unknown>) => {
      gbfsLock.value = lock;
    };
    writeGbfsLock({
      schemaVersion: 1,
      source: "mobilitydata-gbfs",
      commit,
      url: `https://raw.githubusercontent.com/MobilityData/gbfs/${commit}/systems.csv`,
      sha256: createHash("sha256").update(csv).digest("hex"),
      lockedAt: "2026-01-01T00:00:00Z",
      lockedBy: "test",
    });
    globalThis.fetch = vi.fn(async (input: unknown) =>
      String(input).includes("raw.githubusercontent.com")
        ? new Response(csv)
        : new Response("not-json"),
    ) as typeof fetch;
    process.env.MOTIS_GBFS_CATALOG_ENABLED = "true";
    const ctx = buildJobContext({
      dataDir: join(tmp, "data"),
      countries: ["de"],
      source: "build",
      store: new StateStore(join(tmp, "data")),
      now: () => "2026-01-01T00:00:00Z",
    });
    ctx.state.catalogDir = catalog;
    if (gbfsLock.value)
      ctx.state.catalogPins = createCatalogPinSet(
        {
          ref: `main@${"a".repeat(40)}`,
          submodules: {},
          lockedAt: "2026-01-01T00:00:00Z",
          lockedBy: "fixture",
        },
        gbfsLock.value as unknown as GbfsCatalogLock,
      );

    const result = await run(ctx);

    expect(result).toMatchObject({
      status: "failed",
      message: expect.stringContaining("mobilitydata:de:demo:"),
    });
    expect(result.message).toContain("json");
    expect(result.message).toContain("Invalid JSON response");
  });

  it("honors the data directory's overlay quarantine when no path is configured", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    tmp = mkdtempSync(join(tmpdir(), "openmapx-compile-gbfs-"));
    const catalog = join(tmp, "data", ".transitous-catalog");
    mkdirSync(join(catalog, "feeds"), { recursive: true });
    mkdirSync(join(tmp, "data", "overrides"), { recursive: true });
    writeFileSync(
      join(tmp, "data", "overrides", "feeds-overlay.json"),
      JSON.stringify({
        version: 1,
        sources: [],
        patches: [],
        quarantine: [
          {
            sourceId: "mobilitydata:de:demo:f4875dd78e",
            reason: "broken upstream",
            firstSeen: "2026-01-01T00:00:00Z",
            lastChecked: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );
    const csv =
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\nDE,Demo,Berlin,demo,https://example.test,https://example.test/gbfs.json,2.3,\n";
    const commit = "b".repeat(40);
    gbfsLock.value = {
      schemaVersion: 1,
      source: "mobilitydata-gbfs",
      commit,
      url: `https://raw.githubusercontent.com/MobilityData/gbfs/${commit}/systems.csv`,
      sha256: createHash("sha256").update(csv).digest("hex"),
      lockedAt: "2026-01-01T00:00:00Z",
      lockedBy: "test",
    };
    // The only system would fail validation if it were not quarantined.
    globalThis.fetch = vi.fn(async (input: unknown) =>
      new URL(String(input)).hostname === "raw.githubusercontent.com"
        ? new Response(csv)
        : new Response("not-json"),
    ) as typeof fetch;
    process.env.MOTIS_GBFS_CATALOG_ENABLED = "true";
    // Compose renders an unset variable as an empty string.
    vi.stubEnv("TRANSITOUS_FEEDS_OVERLAY_PATH", "");
    try {
      const ctx = buildJobContext({
        dataDir: join(tmp, "data"),
        countries: ["de"],
        source: "build",
        store: new StateStore(join(tmp, "data")),
        now: () => "2026-01-01T00:00:00Z",
      });
      ctx.state.catalogDir = catalog;
      if (gbfsLock.value)
        ctx.state.catalogPins = createCatalogPinSet(
          {
            ref: `main@${"a".repeat(40)}`,
            submodules: {},
            lockedAt: "2026-01-01T00:00:00Z",
            lockedBy: "fixture",
          },
          gbfsLock.value as unknown as GbfsCatalogLock,
        );

      const result = await run(ctx);

      expect(result.status, result.message).toBe("succeeded");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks a failed system again on the next run and reuses a passed one", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    tmp = mkdtempSync(join(tmpdir(), "openmapx-compile-gbfs-"));
    const dataDir = join(tmp, "data");
    const catalogDir = join(dataDir, ".transitous-catalog");
    mkdirSync(join(catalogDir, "feeds"), { recursive: true });
    const csv =
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\nDE,Demo,Berlin,demo,https://example.test,https://example.test/gbfs.json,2.3,\n";
    const commit = "b".repeat(40);
    let online = false;
    const systemRequests: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (new URL(url).hostname === "raw.githubusercontent.com") return new Response(csv);
      systemRequests.push(url);
      if (!online) throw new TypeError("fetch failed");
      return url.endsWith("gbfs.json")
        ? json({
            version: "3.0",
            data: { feeds: [{ name: "vehicle_status", url: "https://example.test/vehicles" }] },
          })
        : json({ data: { vehicles: [] } });
    }) as typeof fetch;
    process.env.MOTIS_GBFS_CATALOG_ENABLED = "true";
    const compile = async () => {
      rmSync(join(catalogDir, "feeds", "de.json"), { force: true });
      systemRequests.length = 0;
      const ctx = buildJobContext({
        dataDir,
        countries: ["de"],
        source: "build",
        store: new StateStore(dataDir),
      });
      ctx.state.catalogDir = catalogDir;
      ctx.state.catalogPins = createCatalogPinSet(
        {
          ref: `main@${"a".repeat(40)}`,
          submodules: {},
          lockedAt: "2026-01-01T00:00:00Z",
          lockedBy: "fixture",
        },
        {
          schemaVersion: 1,
          source: "mobilitydata-gbfs",
          commit,
          url: `https://raw.githubusercontent.com/MobilityData/gbfs/${commit}/systems.csv`,
          sha256: createHash("sha256").update(csv).digest("hex"),
          lockedAt: "2026-01-01T00:00:00Z",
          lockedBy: "test",
        },
      );
      return run(ctx);
    };

    expect((await compile()).status).toBe("failed");

    online = true;
    expect(await compile()).toMatchObject({ status: "succeeded" });
    expect(systemRequests).not.toEqual([]);

    expect(await compile()).toMatchObject({ status: "succeeded" });
    expect(systemRequests).toEqual([]);
  });

  it.each(["build", "mirror"] as const)(
    "injects the same pinned, verified additions in %s mode",
    async (source) => {
      lookupMock.mockResolvedValue(PUBLIC);
      tmp = mkdtempSync(join(tmpdir(), "openmapx-compile-gbfs-"));
      const catalog = join(tmp, "data", ".transitous-catalog");
      mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
      mkdirSync(join(catalog, "feeds"), { recursive: true });
      const richSchedule = {
        name: "schedule",
        type: "url",
        url: "https://schedule.test/feed.zip",
        spec: "gtfs",
        flex: true,
        fares: "v2",
        rt: [{ protocol: "gtfsrt", url: "https://schedule.test/rt" }],
        script: "scripts/colors.lua",
      };
      writeFileSync(join(catalog, "feeds", "de.json"), JSON.stringify({ sources: [richSchedule] }));
      const csv =
        "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\nDE,Demo,Berlin,demo,https://example.test,https://example.test/gbfs.json,2.3,\n";
      const commit = "a".repeat(40);
      gbfsLock.value = {
        schemaVersion: 1,
        source: "mobilitydata-gbfs",
        commit,
        url: `https://raw.githubusercontent.com/MobilityData/gbfs/${commit}/systems.csv`,
        sha256: createHash("sha256").update(csv).digest("hex"),
        lockedAt: "2026-01-01T00:00:00Z",
        lockedBy: "test",
      };
      globalThis.fetch = vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("raw.githubusercontent.com")) return new Response(csv);
        if (url.endsWith("gbfs.json"))
          return json({
            version: "2.3",
            data: {
              en: {
                feeds: [
                  { name: "station_information", url: "https://example.test/stations" },
                  { name: "station_status", url: "https://example.test/status" },
                ],
              },
            },
          });
        return json({ data: { stations: [] } });
      }) as typeof fetch;
      process.env.MOTIS_GBFS_CATALOG_ENABLED = "true";
      const ctx = buildJobContext({
        dataDir: join(tmp, "data"),
        countries: ["de"],
        source,
        store: new StateStore(join(tmp, "data")),
        now: () => "2026-01-01T00:00:00Z",
      });
      ctx.state.catalogDir = catalog;
      if (gbfsLock.value)
        ctx.state.catalogPins = createCatalogPinSet(
          {
            ref: `main@${"a".repeat(40)}`,
            submodules: {},
            lockedAt: "2026-01-01T00:00:00Z",
            lockedBy: "fixture",
          },
          gbfsLock.value as unknown as GbfsCatalogLock,
        );
      const result = await run(ctx);
      expect(result.status).toBe("succeeded");
      expect(readFileSync(join(catalog, "feeds", "de.json"), "utf-8")).toContain("openmapx-demo");
      const updated = JSON.parse(readFileSync(join(catalog, "feeds", "de.json"), "utf-8")) as {
        sources: unknown[];
      };
      expect(
        updated.sources.find((source) => (source as { name?: unknown }).name === "schedule"),
      ).toEqual(richSchedule);
      expect(readFileSync(join(catalog, "out", "gbfs-source-index.json"), "utf-8")).toContain(
        '"healthy": 1',
      );
    },
  );
});
