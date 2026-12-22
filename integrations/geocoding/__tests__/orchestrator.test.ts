import { createHash } from "node:crypto";
import {
  effectiveProviderOrder,
  type HostIntegrationContext,
  type LoadedIntegration,
  setPhotonServices,
} from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import type { GeocodingProvider, SearchResult } from "@openmapx/provider-kit/geocoding";
import { describe, expect, it, vi } from "vitest";
import { geocodingCacheIdentity, remoteSearch } from "../cache-identity.js";
import { getGeocodingProvider } from "../orchestrator.js";

function result(id: string): SearchResult {
  return { id, label: id, coordinates: [0, 0], type: "poi", confidence: 1 };
}

function provider(search: SearchResult[]): GeocodingProvider {
  return {
    geocode: async () => search.map((r) => ({ ...r })),
    autocomplete: async () =>
      search.map((r) => ({ id: r.id, label: r.label, type: "poi" as const })),
    reverseGeocode: async () => (search.length ? { address: "a", city: "c" } : null),
  };
}

function ctxWith(
  integrations: Array<[string, GeocodingProvider]>,
  order: readonly string[] = ["geocoding-maptiler"],
): HostIntegrationContext {
  const list = integrations.map(([id, p]) => ({
    id,
    isBuiltIn: true,
    manifest: { id },
    config: {},
    resolvedServices: {
      photon: { url: "http://photon.test", enabled: true },
      pelias: { url: "http://pelias.test", enabled: true },
    },
    providers: new Map<string, GeocodingProvider[]>([["geocoding", [p]]]),
  }));
  return {
    config: { providerOrder: order },
    getProviderOrder: (domain: string) => (domain === "geocoding" ? order : []),
    getIntegrationsByDomain: () => list,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as HostIntegrationContext;
}

describe("geocoding orchestrator served-provider tagging", () => {
  it("rejects instead of reporting a consensus miss when a listed geocoder is cooling down", async () => {
    const order = ["geocoding-local", "geocoding-other"];
    const ctx = ctxWith(
      [
        ["geocoding-local", provider([result("hit")])],
        ["geocoding-other", provider([])],
      ],
      order,
    );
    const geocoder = getGeocodingProvider({
      ...ctx,
      providerHealth: {
        isHealthy: async (id) => id !== "geocoding-local",
        recordSuccess: vi.fn(),
        recordFailure: vi.fn(),
        getSnapshot: vi.fn(),
      },
    });
    await expect(geocoder.geocode("Berlin")).rejects.toThrow("cooling down");
    await expect(geocoder.autocomplete("Berlin")).rejects.toThrow("cooling down");
    await expect(geocoder.reverseGeocode(52, 13)).rejects.toThrow("cooling down");
  });

  it("uses the next selected local engine while the primary is cooling down", async () => {
    const order = ["geocoding-pelias", "geocoding-photon"];
    const ctx = ctxWith(
      [
        ["geocoding-pelias", provider([result("unused")])],
        ["geocoding-photon", provider([result("local")])],
      ],
      order,
    );
    const geocoder = getGeocodingProvider({
      ...ctx,
      providerHealth: {
        isHealthy: async (id) => id !== "geocoding-pelias",
        recordSuccess: vi.fn(),
        recordFailure: vi.fn(),
        getSnapshot: vi.fn(),
      },
    });
    expect(await geocoder.geocode("Berlin")).toMatchObject([{ id: "local" }]);
    expect(await geocoder.autocomplete("Berlin")).toMatchObject([{ id: "local" }]);
    expect(await geocoder.reverseGeocode(52, 13)).toMatchObject({ provider: "geocoding-photon" });
  });

  it("tags single-provider results with the serving integration id", async () => {
    const ctx = ctxWith([["geocoding-maptiler", provider([result("a")])]]);
    const results = await getGeocodingProvider(ctx).geocode("q");
    expect(results.map((r) => r.provider)).toEqual(["geocoding-maptiler"]);
  });

  it("credits the provider that actually produced results, not the first in the chain", async () => {
    const ctx = ctxWith(
      [
        ["geocoding-pelias", provider([])], // empty → falls through
        ["geocoding-photon", provider([result("b")])],
      ],
      ["geocoding-pelias", "geocoding-photon"],
    );
    const results = await getGeocodingProvider(ctx).geocode("q");
    expect(results).toHaveLength(1);
    expect(results[0]?.provider).toBe("geocoding-photon");
  });

  it("answers nothing found only when every geocoder said so", async () => {
    const down: GeocodingProvider = {
      geocode: async () => {
        throw Object.assign(new Error("down"), { status: 503 });
      },
      autocomplete: async () => {
        throw Object.assign(new Error("down"), { status: 503 });
      },
      reverseGeocode: async () => {
        throw Object.assign(new Error("down"), { status: 503 });
      },
    };
    const order = ["geocoding-pelias", "geocoding-photon"];
    const failedThenEmpty = getGeocodingProvider(
      ctxWith(
        [
          ["geocoding-pelias", down],
          ["geocoding-photon", provider([])],
        ],
        order,
      ),
    );
    await expect(failedThenEmpty.geocode("q")).rejects.toThrow("down");
    await expect(failedThenEmpty.autocomplete("q")).rejects.toThrow("down");
    await expect(failedThenEmpty.reverseGeocode(0, 0)).rejects.toThrow("down");
    const failedThenFound = getGeocodingProvider(
      ctxWith(
        [
          ["geocoding-pelias", down],
          ["geocoding-photon", provider([result("b")])],
        ],
        order,
      ),
    );
    expect((await failedThenFound.geocode("q")).map((r) => r.id)).toEqual(["b"]);
    const allEmpty = getGeocodingProvider(
      ctxWith(
        [
          ["geocoding-pelias", provider([])],
          ["geocoding-photon", provider([])],
        ],
        order,
      ),
    );
    expect(await allEmpty.geocode("q")).toEqual([]);
    expect(await allEmpty.reverseGeocode(0, 0)).toBeNull();
  });

  it("tags autocomplete suggestions with the serving integration id", async () => {
    const ctx = ctxWith([["geocoding-pelias", provider([result("a")])]], ["geocoding-pelias"]);
    const suggestions = await getGeocodingProvider(ctx).autocomplete("q");
    expect(suggestions.map((s) => s.provider)).toEqual(["geocoding-pelias"]);
  });

  it("forwards bias and cancellation through the fallback chain", async () => {
    const empty = provider([]);
    const served = provider([result("b")]);
    const emptySpy = vi.spyOn(empty, "autocomplete");
    const servedSpy = vi.spyOn(served, "autocomplete");
    const ctx = ctxWith(
      [
        ["geocoding-pelias", empty],
        ["geocoding-photon", served],
      ],
      ["geocoding-pelias", "geocoding-photon"],
    );
    const bias = { proximity: [13.4, 52.52] as [number, number], zoom: 12 };
    const controller = new AbortController();
    const context = { signal: controller.signal };
    await getGeocodingProvider(ctx).autocomplete("coffee", "de", bias, context);
    expect(emptySpy).toHaveBeenCalledWith("coffee", "de", bias, context);
    expect(servedSpy).toHaveBeenCalledWith("coffee", "de", bias, context);

    emptySpy.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(
      getGeocodingProvider(ctx).autocomplete("tea", "de", bias, context),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(servedSpy).toHaveBeenCalledTimes(1);
  });

  it("tags reverse-geocode results with the serving integration id", async () => {
    const ctx = ctxWith([["geocoding-maptiler", provider([result("a")])]]);
    const res = await getGeocodingProvider(ctx).reverseGeocode(0, 0);
    expect(res?.provider).toBe("geocoding-maptiler");
  });

  it("never sends a local miss to a second external recipient", async () => {
    const calls: string[] = [];
    const recording = (id: string, rows: SearchResult[]): GeocodingProvider => ({
      ...provider(rows),
      geocode: async () => {
        calls.push(id);
        return rows.map((r) => ({ ...r }));
      },
    });
    const ctx = ctxWith(
      [
        ["geocoding-nominatim", recording("geocoding-nominatim", [result("n")])],
        ["geocoding-acme", recording("geocoding-acme", [result("a")])],
        ["geocoding-photon", recording("geocoding-photon", [])],
      ],
      ["geocoding-photon", "geocoding-acme"],
    );
    const results = await getGeocodingProvider(ctx).geocode("q");
    expect(calls).toEqual(["geocoding-photon"]);
    expect(results).toEqual([]);
  });

  it("accepts an installed geocoder by its integration id", async () => {
    const ctx = ctxWith([["community-geocoder", provider([result("c")])]], ["community-geocoder"]);
    const results = await getGeocodingProvider(ctx).geocode("q");
    expect(results.map((r) => r.provider)).toEqual(["community-geocoder"]);
  });

  it("refuses to promote a backup when the primary is not loaded, warning once per reload", async () => {
    const ctx = ctxWith(
      [["geocoding-photon", provider([result("p")])]],
      ["geocoding-maptiler", "geocoding-photon"],
    );
    await expect(getGeocodingProvider(ctx).geocode("q")).rejects.toThrow(
      "Primary geocoder unavailable",
    );
    await expect(getGeocodingProvider(ctx).autocomplete("q")).rejects.toThrow(
      "Primary geocoder unavailable",
    );
    expect(ctx.log.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.log.warn).mock.calls[0]?.[0]).toContain('"geocoding-maptiler"');

    const reloaded = ctxWith(
      [["geocoding-photon", provider([result("p")])]],
      ["geocoding-maptiler", "geocoding-photon"],
    );
    await expect(getGeocodingProvider(reloaded).geocode("q")).rejects.toThrow(
      "Primary geocoder unavailable",
    );
    expect(reloaded.log.warn).toHaveBeenCalledTimes(1);
  });

  it("fails clearly when nothing selected is loaded", async () => {
    const ctx = ctxWith([["geocoding-photon", provider([result("p")])]], ["geocoding-maptiler"]);
    const geocode = (query: string) => getGeocodingProvider(ctx).geocode(query);
    await expect(geocode("x")).rejects.toThrow("No geocoding provider is selected and loaded");
    await expect(getGeocodingProvider(ctx).autocomplete("x")).rejects.toThrow(
      "No geocoding provider is selected and loaded",
    );
    await expect(getGeocodingProvider(ctx).reverseGeocode(0, 0)).rejects.toThrow(
      "No geocoding provider is selected and loaded",
    );
  });

  it("calls a registered provider as itself, keeping members its prototype carries", async () => {
    class PrototypeGeocoder implements GeocodingProvider {
      readonly rows = [result("proto")];
      async geocode() {
        return this.rows.map((r) => ({ ...r }));
      }
      async autocomplete() {
        return this.rows.map((r) => ({ id: r.id, label: r.label, type: "poi" as const }));
      }
      async reverseGeocode() {
        return { address: this.rows[0]?.label ?? "", city: "c" };
      }
    }
    const ctx = ctxWith([["geocoding-proto", new PrototypeGeocoder()]], ["geocoding-proto"]);
    const served = getGeocodingProvider(ctx);
    expect((await served.geocode("q")).map((r) => r.id)).toEqual(["proto"]);
    expect((await served.autocomplete("q")).map((r) => r.id)).toEqual(["proto"]);
    expect((await served.reverseGeocode(0, 0))?.address).toBe("proto");
  });
});

describe("served geocoding chain, fingerprint, admin list and cache identity", () => {
  function hostLike(order: string[]) {
    const ctx = createMockIntegrationContext({ providerOrder: { geocoding: order } });
    const integrations = ["geocoding-nominatim", "geocoding-acme", "geocoding-photon"].map(
      (id) =>
        ({
          id,
          config: {},
          providers: new Map([["geocoding", [provider([result(id)])]]]),
        }) as unknown as LoadedIntegration,
    );
    ctx.getIntegrationsByDomain = (domain) => (domain === "geocoding" ? integrations : []);
    return { ctx, integrations };
  }

  it("ignores undeclared Photon alternates and scopes cache identity to applied services", () => {
    const { ctx } = hostLike(["geocoding-photon"]);
    vi.stubEnv("PHOTON_URL", "https://geo.test");
    setPhotonServices({ photon: null, tachyon: "http://tachyon:8789" });
    try {
      const first = geocodingCacheIdentity(ctx);
      vi.stubEnv("PHOTON_URL", "");
      const local = geocodingCacheIdentity(ctx);
      expect(local).toBe(first);
      setPhotonServices({ photon: "http://photon:2322", tachyon: "http://tachyon:8789" });
      expect(geocodingCacheIdentity(ctx)).not.toBe(local);
    } finally {
      setPhotonServices(null);
      vi.unstubAllEnvs();
    }
  });

  it("keeps the complete order fingerprint while limiting an external primary to one recipient", async () => {
    const { ctx, integrations } = hostLike(["geocoding-photon", "ghost", "geocoding-acme"]);
    const asked: string[] = [];
    for (const integration of integrations) {
      const [registered] = integration.providers.get("geocoding") as GeocodingProvider[];
      vi.spyOn(registered as GeocodingProvider, "geocode").mockImplementation(async () => {
        asked.push(integration.id);
        return [];
      });
    }
    await getGeocodingProvider(ctx).geocode("q");
    expect(asked).toEqual(["geocoding-photon"]);
    const listed = ["geocoding-photon", "geocoding-acme"];
    expect(
      effectiveProviderOrder(ctx.getProviderOrder("geocoding"), integrations, "geocoding")
        .filter((entry) => entry.listed)
        .map((entry) => entry.integrationId),
    ).toEqual(listed);
    expect(ctx.getProviderOrderFingerprint("geocoding")).toBe(
      createHash("sha256")
        .update(JSON.stringify(listed.map((id) => [id, 0])))
        .digest("hex")
        .slice(0, 16),
    );
  });

  it("changes the cache identity with the selected chain and keeps it for the same chain", () => {
    const first = geocodingCacheIdentity(hostLike(["geocoding-photon", "geocoding-acme"]).ctx);
    expect(geocodingCacheIdentity(hostLike(["geocoding-photon", "geocoding-acme"]).ctx)).toBe(
      first,
    );
    expect(geocodingCacheIdentity(hostLike(["geocoding-acme", "geocoding-photon"]).ctx)).not.toBe(
      first,
    );
    expect(geocodingCacheIdentity(hostLike(["geocoding-photon"]).ctx)).not.toBe(first);
  });
});

it("captures only selected backend credits before cache and does not mutate provider-owned records", async () => {
  const raw = { ...result("cached"), sourceIds: ["selected"] };
  const selected = {
    sourceId: "selected",
    name: "Captured selected",
    url: "https://selected.example",
    licensing: licensingFromDeclaration("CC0-1.0", undefined),
  };
  const sources = [selected, { ...selected, sourceId: "inactive", name: "Missing key backend" }];
  const ctx = {
    config: { providerOrder: ["geocoding-photon"] },
    getProviderOrder: () => ["geocoding-photon"],
    getIntegrationsByDomain: () => [
      {
        id: "geocoding-photon",
        manifest: { dataSources: sources },
        providers: new Map([
          [
            "geocoding",
            [
              {
                geocode: async () => [raw],
                autocomplete: async () => [],
                reverseGeocode: async () => null,
              },
            ],
          ],
        ]),
      },
    ],
  } as unknown as HostIntegrationContext;
  const [captured] = await getGeocodingProvider(ctx).geocode("q");
  selected.name = "Changed catalogue";
  expect(captured?.contributors?.map((receipt) => receipt.name)).toEqual(["Captured selected"]);
  expect(raw.provider).toBeUndefined();
  expect(raw.contributors).toBeUndefined();
});

it("captures geocoder metadata before the selected backend request resolves", async () => {
  let finish!: (rows: SearchResult[]) => void;
  const source = {
    sourceId: "selected",
    name: "Original acquired notice",
    url: "https://example.test",
    licensing: licensingFromDeclaration("CC0-1.0", undefined),
  };
  const selected = {
    ...provider([]),
    geocode: () =>
      new Promise<SearchResult[]>((resolve) => {
        finish = resolve;
      }),
  };
  const ctx = {
    config: { providerOrder: ["geocoding-photon"] },
    getProviderOrder: () => ["geocoding-photon"],
    getIntegrationsByDomain: () => [
      {
        id: "geocoding-photon",
        manifest: { dataSources: [source] },
        providers: new Map([["geocoding", [selected]]]),
      },
    ],
  } as unknown as HostIntegrationContext;
  const pending = getGeocodingProvider(ctx).geocode("q");
  source.name = "Changed catalogue";
  finish([{ ...result("row"), sourceIds: ["selected"] }]);
  expect((await pending)[0]?.contributors?.[0]?.name).toBe("Original acquired notice");
});

it.each([true, false])(
  "keeps explicitly hosted MOTIS out of local chains and caches (first=%s)",
  async (first) => {
    const motis = provider([]);
    const photon = provider([]);
    const order = ["geocoding-photon", "geocoding-motis"];
    const ctx = ctxWith(
      [
        ["geocoding-photon", photon],
        ["geocoding-motis", motis],
      ],
      first ? order.reverse() : order,
    );
    const integration = ctx.getIntegrationsByDomain("geocoding")[1];
    if (!integration) throw new Error("Missing MOTIS");
    Object.assign(integration, {
      resolvedServices: { motis: { url: "http://motis.test", enabled: true } },
      hostedTransitousAllowed: false,
    });
    expect(remoteSearch(ctx)).toBe(false);
    Object.assign(integration, { hostedTransitousAllowed: true });
    expect(remoteSearch(ctx)).toBe(first);
    const skipped = first ? photon : motis;
    const forward = vi.spyOn(skipped, "geocode");
    const reverse = vi.spyOn(skipped, "reverseGeocode");
    const autocomplete = vi.spyOn(skipped, "autocomplete");
    const chain = getGeocodingProvider(ctx);
    await chain.geocode("Paris");
    await chain.reverseGeocode(48, 2);
    await chain.autocomplete("Paris");
    expect(forward).not.toHaveBeenCalled();
    expect(reverse).not.toHaveBeenCalled();
    expect(autocomplete).not.toHaveBeenCalled();
  },
);
