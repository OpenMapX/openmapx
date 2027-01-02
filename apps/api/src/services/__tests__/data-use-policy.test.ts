import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

// The policy module pulls in the DB pool and the integration host at import
// time; stub both so these stay offline. `getAllIntegrations` and the
// system_setting rows are made controllable so the gating resolvers can be
// driven directly.
type SettingRows = Array<{ key: string; value: unknown }>;
type FakeSource = {
  sourceId: string;
  commercialUse?: string;
  url?: string;
  requests?: string;
  requiredConfigKeys?: string[];
};
type FakeIntegration = { id: string; manifest: { dataSources?: FakeSource[] } };

const { getAllIntegrationsMock, dbRowsMock } = vi.hoisted(() => ({
  getAllIntegrationsMock: vi.fn<() => FakeIntegration[]>(() => []),
  dbRowsMock: vi.fn<() => SettingRows | Promise<SettingRows>>(() => []),
}));

vi.mock("../../redis", () => ({ redis: null }));
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => Promise.resolve(dbRowsMock()) }) }) },
}));
vi.mock("../../db/schema", () => ({ systemSetting: {}, systemSecret: {} }));
vi.mock("../../integration-host.js", () => ({
  getAllIntegrations: () => getAllIntegrationsMock(),
}));

const {
  getRoadConditionsPolicySnapshot,
  filterGatedSources,
  getGatedSourceIds,
  getProviderSourceExclusions,
  getGatedSourceIdsSync,
  getGatedIntegrationIds,
  getDataUsePolicy,
  invalidateDataUsePolicy,
  refreshDataUsePolicy,
} = await import("../data-use-policy.js");
const { appLogger } = await import("../app-logger.js");

beforeEach(() => {
  vi.unstubAllEnvs();
  // Neutralize any ambient DATA_USE_ALLOW_* in the host env so each test starts
  // from "unset" (empty string reads as undefined); tests opt in via stubEnv.
  vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "");
  vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "");
  vi.stubEnv("DATA_USE_LOCAL_QUERIES_ONLY", "");
  invalidateDataUsePolicy();
  getAllIntegrationsMock.mockReturnValue([]);
  dbRowsMock.mockReturnValue([]);
});

/** Runs `body` with the policy bound to the request check, as the application does. */
async function withRequestCheck(
  body: (
    allow: (owner: FakeIntegration, url: string, managed?: boolean) => boolean,
  ) => Promise<void>,
) {
  const { bindProviderAccess } = await import("../data-use-policy");
  const { allowProviderRequest } = await import("../provider-access");
  const unbind = bindProviderAccess();
  try {
    await body((owner, url, managed = false) =>
      allowProviderRequest(owner.id, new URL(url), owner.manifest.dataSources ?? [], managed),
    );
  } finally {
    unbind();
  }
}

it("lets an enabled integration reach any address without a review", async () => {
  const owners = [true, false].map((isBuiltIn) => ({
    id: isBuiltIn ? "built-in" : "installed",
    isBuiltIn,
    enabled: true,
    manifest: { dataSources: [{ sourceId: "api", url: "https://api.example.org" }] },
  }));
  getAllIntegrationsMock.mockReturnValue(owners);
  await withRequestCheck(async (allow) => {
    await refreshDataUsePolicy();
    for (const owner of owners) {
      expect(allow(owner, "https://api.example.org/points/38.9,-77.0?q=M%C3%BCnster")).toBe(true);
      expect(allow(owner, "https://tiles.other.example/1/2/3.png")).toBe(true);
    }
    expect((await getGatedIntegrationIds()).size).toBe(0);
  });
});

it("stops everything but the instance's own services with Local queries only", async () => {
  const provider = {
    id: "weather",
    isBuiltIn: true,
    enabled: true,
    manifest: { dataSources: [{ sourceId: "remote-weather" }] },
  };
  const engine = {
    id: "routing",
    isBuiltIn: true,
    enabled: true,
    manifest: { dataSources: [{ sourceId: "engine", requests: "none" }] },
  };
  const links = {
    id: "links",
    isBuiltIn: true,
    enabled: true,
    manifest: { dataSources: [{ sourceId: "shop", endUserExposure: "direct" }] },
  };
  getAllIntegrationsMock.mockReturnValue([provider, engine, links]);
  dbRowsMock.mockReturnValue([{ key: "dataUse.localQueriesOnly", value: true }]);
  await withRequestCheck(async (allow) => {
    await refreshDataUsePolicy();
    expect(allow(provider, "https://weather.example")).toBe(false);
    expect(allow(engine, "http://valhalla:8002/route", true)).toBe(true);
    expect(await getGatedIntegrationIds()).toEqual(new Set(["weather"]));
    expect(await getProviderSourceExclusions()).toEqual(new Set(["remote-weather"]));
    // What was stored before stays visible.
    expect((await getGatedSourceIds()).size).toBe(0);
  });
});

it("leaves out the hosts of a source whose licence the administrator excluded", async () => {
  const owner = {
    id: "overlay",
    enabled: true,
    manifest: {
      dataSources: [
        { sourceId: "radar", commercialUse: "no", url: "https://www.radar.example" },
        {
          sourceId: "satellite",
          commercialUse: "yes",
          url: "https://satellite.example",
          apiHosts: ["tiles.example"],
        },
      ],
    },
  };
  getAllIntegrationsMock.mockReturnValue([owner]);
  dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: false }]);
  await withRequestCheck(async (allow) => {
    await refreshDataUsePolicy();
    expect(allow(owner, "https://api.radar.example/maps.json")).toBe(false);
    expect(allow(owner, "https://notradar.example/maps.json")).toBe(true);
    expect(allow(owner, "https://a.tiles.example/1/2/3")).toBe(true);
  });
});

it("refuses outside requests while the settings cannot be read", async () => {
  const owner = { id: "weather", enabled: true, manifest: { dataSources: [{ sourceId: "a" }] } };
  getAllIntegrationsMock.mockReturnValue([owner]);
  await withRequestCheck(async (allow) => {
    await refreshDataUsePolicy();
    expect(allow(owner, "https://weather.example")).toBe(true);
    dbRowsMock.mockRejectedValue(new Error("settings unavailable"));
    await refreshDataUsePolicy();
    expect(allow(owner, "https://weather.example")).toBe(false);
    expect(allow(owner, "http://engine:8002", true)).toBe(true);
  });
});

it("lets an extension's own service answer, whatever it credits", async () => {
  const { integrationHttpPolicy } = await import("../../utils/integration-http-policy");
  const owner = {
    id: "local-service",
    isBuiltIn: false,
    enabled: true,
    config: {},
    manifest: {
      dataSources: [
        { sourceId: "allowed", commercialUse: "yes" },
        { sourceId: "restricted", commercialUse: "no" },
      ],
    },
  };
  integrationHttpPolicy(
    owner as unknown as Parameters<typeof integrationHttpPolicy>[0],
    new Map([["ingest", { serviceId: "ingest", url: "http://ingest:3001", enabled: true }]]),
    {},
    { extensionId: "pack", serviceExtensionId: () => "pack" },
  );
  getAllIntegrationsMock.mockReturnValue([owner]);
  dbRowsMock.mockReturnValue([
    { key: "dataUse.allowNonCommercial", value: false },
    { key: "dataUse.localQueriesOnly", value: true },
  ]);
  expect(await getProviderSourceExclusions()).toEqual(new Set(["restricted"]));
  expect((await getGatedIntegrationIds()).size).toBe(0);
});

it("skips an integration until the settings its sources need have a value", async () => {
  const source = (key: string) => ({ sourceId: "shared", requiredConfigKeys: [key] });
  const weather = {
    id: "weather-openweathermap",
    enabled: true,
    config: { apiKey: "weather-key" },
    manifest: { dataSources: [source("apiKey")] },
  };
  const overlay = {
    id: "overlay-weather",
    enabled: true,
    config: { owmApiKey: " " },
    manifest: { dataSources: [source("owmApiKey")] },
  };
  getAllIntegrationsMock.mockReturnValue([weather, overlay]);
  await refreshDataUsePolicy();
  expect(await getGatedIntegrationIds()).toEqual(new Set(["overlay-weather"]));
  // The key of one integration still opens the source they share.
  expect((await getProviderSourceExclusions()).size).toBe(0);
  for (const unset of ["", "off", false, []]) {
    weather.config.apiKey = unset as string;
    await refreshDataUsePolicy();
    expect(await getGatedIntegrationIds()).toEqual(
      new Set(["weather-openweathermap", "overlay-weather"]),
    );
  }
  expect(await getProviderSourceExclusions()).toEqual(new Set(["shared"]));
});

describe("getDataUsePolicy", () => {
  it("changes cache identity on account or origin rotation and closes immediately on invalidation", async () => {
    const { bindProviderAccess } = await import("../data-use-policy.js");
    const { providerNamespace, sourceAllowed } = await import("../provider-access.js");
    const entry = {
      id: "provider",
      enabled: true,
      config: { apiKey: "first-account" },
      resolvedServices: { engine: { url: "http://engine-a" } },
      manifest: { dataSources: [] },
    };
    getAllIntegrationsMock.mockReturnValue([entry]);
    const dispose = bindProviderAccess();
    try {
      await refreshDataUsePolicy();
      const original = providerNamespace();
      expect(original).not.toContain("first-account");
      entry.config.apiKey = "next-account";
      await refreshDataUsePolicy();
      const rotated = providerNamespace();
      expect(rotated).not.toBe(original);
      entry.resolvedServices.engine.url = "http://engine-b";
      await refreshDataUsePolicy();
      expect(providerNamespace()).not.toBe(rotated);
      expect(sourceAllowed("sample")).toBe(true);
      invalidateDataUsePolicy();
      expect(sourceAllowed("sample")).toBe(false);
    } finally {
      dispose();
    }
  });
  it("allows both when nothing is configured", async () => {
    expect(await getDataUsePolicy()).toEqual({ allowNonCommercial: true, allowGreyArea: true });
  });

  it("an env var overrides the default", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    expect(await getDataUsePolicy()).toEqual({ allowNonCommercial: false, allowGreyArea: true });
  });

  it("falls back to the system_setting row when no env var pins the key", async () => {
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: false }]);
    expect(await getDataUsePolicy()).toEqual({ allowNonCommercial: true, allowGreyArea: false });
  });

  it("an env var wins over the DB row for the same key", async () => {
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true");
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: false }]);
    expect((await getDataUsePolicy()).allowGreyArea).toBe(true);
  });

  it.each(["success", "failure"])("ignores a late %s after a settings write", async (result) => {
    await refreshDataUsePolicy();
    const old = Promise.withResolvers<SettingRows>();
    dbRowsMock.mockReturnValueOnce(old.promise);
    const earlier = refreshDataUsePolicy();
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: false }]);
    invalidateDataUsePolicy();
    await refreshDataUsePolicy();
    expect((await getDataUsePolicy()).allowGreyArea).toBe(false);
    if (result === "success") old.resolve([]);
    else old.reject(new Error("offline"));
    await earlier;
    expect((await getDataUsePolicy()).allowGreyArea).toBe(false);
  });

  it("caches the resolved policy until invalidated", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    expect((await getDataUsePolicy()).allowNonCommercial).toBe(false);
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true"); // changed underneath the cache
    expect((await getDataUsePolicy()).allowNonCommercial).toBe(false);
    invalidateDataUsePolicy();
    expect((await getDataUsePolicy()).allowNonCommercial).toBe(true);
  });
});

it("keeps local data visible while its provider may not be asked", async () => {
  getAllIntegrationsMock.mockReturnValue([
    {
      id: "search-notable-places",
      manifest: { dataSources: [{ sourceId: "wikidata", requests: "none" }] },
    },
    { id: "knowledge-wikidata", manifest: { dataSources: [{ sourceId: "wikidata" }] } },
  ]);
  const before = await getRoadConditionsPolicySnapshot();
  expect(before.disallowedSourceIds).toEqual([]);
  expect(before).not.toHaveProperty("disallowedDataSourceIds");
  vi.stubEnv("DATA_USE_LOCAL_QUERIES_ONLY", "true");
  await refreshDataUsePolicy();
  expect(await getGatedSourceIds()).toEqual(new Set());
  expect(await getGatedIntegrationIds()).toEqual(new Set(["knowledge-wikidata"]));
  const after = await getRoadConditionsPolicySnapshot(true);
  expect(after).toMatchObject({
    disallowedSourceIds: ["wikidata"],
    disallowedDataSourceIds: [],
  });
  expect(after.revision).not.toBe(before.revision);
});

describe("the background refresh", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the settings readable while the next read is on its way", async () => {
    const { bindProviderAccess, startDataUsePolicyRefresh, stopDataUsePolicyRefresh } =
      await import("../data-use-policy");
    const { providerPolicyReady } = await import("../provider-access");
    vi.useFakeTimers();
    const unbind = bindProviderAccess();
    try {
      await startDataUsePolicyRefresh();
      // Each read takes two seconds from here on.
      dbRowsMock.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve([]), 2_000)),
      );
      for (let second = 0; second < 90; second++) {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(providerPolicyReady(), `after ${second + 1} s`).toBe(true);
      }
    } finally {
      stopDataUsePolicyRefresh();
      unbind();
    }
  });
});

describe("getGatedSourceIds", () => {
  beforeEach(() => {
    getAllIntegrationsMock.mockReturnValue([
      { id: "i-nc", manifest: { dataSources: [{ sourceId: "nc-src", commercialUse: "no" }] } },
      {
        id: "i-grey",
        manifest: { dataSources: [{ sourceId: "grey-src", commercialUse: "unknown" }] },
      },
      { id: "i-ok", manifest: { dataSources: [{ sourceId: "ok-src", commercialUse: "yes" }] } },
    ]);
  });

  it("gates nothing when the policy permits both", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true");
    expect((await getGatedSourceIds()).size).toBe(0);
  });

  it("gates only commercialUse:'no' sources when non-commercial is disallowed", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true");
    expect([...(await getGatedSourceIds())]).toEqual(["nc-src"]);
  });

  it("gates only commercialUse:'unknown' sources when grey-area is disallowed", async () => {
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "false");
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    expect([...(await getGatedSourceIds())]).toEqual(["grey-src"]);
  });

  it("gates both 'no' and 'unknown' when both are disallowed", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "false");
    expect([...(await getGatedSourceIds())].sort()).toEqual(["grey-src", "nc-src"]);
  });
});

describe("getGatedIntegrationIds", () => {
  it("includes an integration only when ALL its sources are gated", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    getAllIntegrationsMock.mockReturnValue([
      {
        id: "fully",
        manifest: {
          dataSources: [
            { sourceId: "a", commercialUse: "no" },
            { sourceId: "b", commercialUse: "no" },
          ],
        },
      },
      {
        id: "partial",
        manifest: {
          dataSources: [
            { sourceId: "c", commercialUse: "no" },
            { sourceId: "d", commercialUse: "yes" },
          ],
        },
      },
      { id: "none", manifest: { dataSources: [{ sourceId: "e", commercialUse: "yes" }] } },
      { id: "empty", manifest: { dataSources: [] } },
    ]);
    expect([...(await getGatedIntegrationIds())]).toEqual(["fully"]);
  });

  it("is empty when the policy permits everything", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    getAllIntegrationsMock.mockReturnValue([
      { id: "x", manifest: { dataSources: [{ sourceId: "a", commercialUse: "no" }] } },
    ]);
    expect((await getGatedIntegrationIds()).size).toBe(0);
  });
});

describe("reusing a derived policy", () => {
  const grey = { sourceId: "grey", commercialUse: "unknown" };
  const denied = { sourceId: "denied", commercialUse: "no" };
  const excluded = [
    { key: "dataUse.allowGreyArea", value: false },
    { key: "dataUse.allowNonCommercial", value: false },
  ];

  it("keeps the derived sets while a refresh reads the same settings and registry", async () => {
    getAllIntegrationsMock.mockReturnValue([{ id: "a", manifest: { dataSources: [grey] } }]);
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: false }]);
    const first = await getGatedSourceIds();
    dbRowsMock.mockClear();
    await refreshDataUsePolicy();
    expect(dbRowsMock).toHaveBeenCalled();
    expect(await getGatedSourceIds()).toBe(first);
  });

  it.each([
    [
      "a stored setting",
      () => dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: true }]),
      [],
    ],
    ["an environment pin", () => vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true"), []],
    [
      "a published source list",
      (owner: FakeIntegration) => (owner.manifest.dataSources = [grey, denied]),
      ["grey", "denied"],
    ],
    [
      "a replaced manifest",
      (owner: FakeIntegration) => (owner.manifest = { dataSources: [denied] }),
      ["denied"],
    ],
    [
      "a new integration",
      (owner: FakeIntegration) =>
        getAllIntegrationsMock.mockReturnValue([
          owner,
          { id: "b", manifest: { dataSources: [denied] } },
        ]),
      ["grey", "denied"],
    ],
    ["a removed integration", () => getAllIntegrationsMock.mockReturnValue([]), []],
  ])("derives the sets again after %s", async (_change, apply, expected) => {
    const owner: FakeIntegration = { id: "a", manifest: { dataSources: [grey] } };
    getAllIntegrationsMock.mockReturnValue([owner]);
    dbRowsMock.mockReturnValue(excluded);
    expect(await getGatedSourceIds()).toEqual(new Set(["grey"]));
    apply(owner);
    await refreshDataUsePolicy();
    expect(await getGatedSourceIds()).toEqual(new Set(expected));
  });

  it("closes a reused policy when the registry is no longer current", async () => {
    const { bindProviderAccess } = await import("../data-use-policy.js");
    const { providerPolicyReady } = await import("../provider-access.js");
    let registryCurrent = true;
    const dispose = bindProviderAccess(async () => registryCurrent);
    try {
      await refreshDataUsePolicy();
      await refreshDataUsePolicy();
      expect(providerPolicyReady()).toBe(true);
      registryCurrent = false;
      await refreshDataUsePolicy();
      expect(providerPolicyReady()).toBe(false);
      registryCurrent = true;
      await refreshDataUsePolicy();
      expect(providerPolicyReady()).toBe(true);
    } finally {
      dispose();
    }
  });
});

describe("synchronous gated getters (preSerialization hook path)", () => {
  beforeEach(() => {
    getAllIntegrationsMock.mockReturnValue([
      { id: "i-nc", manifest: { dataSources: [{ sourceId: "nc-src", commercialUse: "no" }] } },
    ]);
  });

  it("mirrors the async set after a refresh", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    await refreshDataUsePolicy();
    expect([...getGatedSourceIdsSync()]).toEqual(["nc-src"]);
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true");
    expect([...(await getGatedSourceIds())]).toEqual(["nc-src"]);
  });

  it("keeps the last-good set after invalidate: no allow-everything window", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    await refreshDataUsePolicy();
    expect(getGatedSourceIdsSync().has("nc-src")).toBe(true);
    invalidateDataUsePolicy();
    // Stays gated synchronously until the next refresh repopulates the cache.
    expect(getGatedSourceIdsSync().has("nc-src")).toBe(true);
  });
});

describe("filterGatedSources", () => {
  const gated = new Set(["gdacs", "open-meteo"]);

  it("collapses a single-source object whose `source` is gated to null", () => {
    expect(filterGatedSources({ source: "open-meteo", temp: 12 }, gated)).toBeNull();
  });

  it("keeps a single-source object whose `source` is allowed", () => {
    const v = { source: "brightsky", temp: 12 };
    expect(filterGatedSources(v, gated)).toEqual(v);
  });

  it("drops array items sourced solely from gated sources (top-level `source`)", () => {
    const items = [
      { id: 1, source: "ocm" },
      { id: 2, source: "gdacs" },
    ];
    expect(filterGatedSources(items, gated)).toEqual([{ id: 1, source: "ocm" }]);
  });

  it("drops inseparable mixed aggregates with a gated contributor", () => {
    const items = [
      { id: 1, sources: ["gdacs", "open-meteo"] },
      { id: 2, sources: ["gdacs", "ocm"] },
    ];
    expect(filterGatedSources(items, gated)).toEqual([]);
  });

  // Regression: GeoJSON features carry provenance in `properties.source`. A gated
  // feature must be DROPPED from the collection, not kept with `properties: null`.
  it("removes gated GeoJSON features (properties.source) without nulling kept features", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [1, 2] },
          properties: { source: "eonet", categoryId: "floods" },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [3, 4] },
          properties: { source: "gdacs", categoryId: "floods" },
        },
      ],
    };
    const out = filterGatedSources(fc, gated) as typeof fc;
    expect(out.features).toHaveLength(1);
    expect(out.features[0]?.properties).toEqual({ source: "eonet", categoryId: "floods" });
    // No surviving feature with a nulled properties bag.
    expect(out.features.every((f) => f.properties != null)).toBe(true);
  });

  it("leaves payloads with no gated provenance untouched", () => {
    const v = {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: { source: "ocm" } }],
    };
    expect(filterGatedSources(v, gated)).toEqual(v);
  });

  // Regression: drizzle rows carry Date fields (e.g. /api/saved createdAt).
  // Rebuilding them via Object.keys would turn a Date into `{}` and corrupt the
  // response; non-plain objects must pass through by reference so they keep
  // serializing via their own toJSON.
  it("preserves Date instances and other non-plain objects inside the payload", () => {
    const createdAt = new Date("2026-06-01T12:00:00Z");
    const out = filterGatedSources({ lists: [{ id: 1, createdAt, source: "ocm" }] }, gated) as {
      lists: Array<{ createdAt: Date }>;
    };
    expect(out.lists[0]?.createdAt).toBe(createdAt);
  });

  it("returns the payload by reference when nothing is filtered (no needless clone)", () => {
    const v = {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: { source: "ocm" } }],
    };
    expect(filterGatedSources(v, gated)).toBe(v);
  });

  it("keeps clean subtrees by reference and the order of what remains", () => {
    const clean = { id: 1, source: "ocm", detail: { tags: ["a"] } };
    const last = { id: 4, nested: [{ source: "ocm" }] };
    const items = [clean, { id: 2, source: "gdacs" }, { id: 3, live: { source: "gdacs" } }, last];
    const out = filterGatedSources(items, gated);
    expect(out).toEqual([clean, { id: 3, live: null }, last]);
    expect(out[0]).toBe(clean);
    expect(out[2]).toBe(last);
  });

  it("does not mutate the original payload when filtering", () => {
    const items = [
      { id: 1, source: "ocm" },
      { id: 2, source: "gdacs" },
    ];
    const wrapper = { items };
    const out = filterGatedSources(wrapper, gated) as typeof wrapper;
    expect(out.items).toHaveLength(1);
    expect(wrapper.items).toHaveLength(2);
    expect(out).not.toBe(wrapper);
  });

  it("matches reference filtering across nested arrays, null-prototype objects, Buffers, Dates, and custom array tags", () => {
    const refItemFullyGated = (item: unknown, gatedSet: Set<string>): boolean => {
      if (!item || typeof item !== "object") return false;
      const o = item as {
        source?: unknown;
        sources?: unknown;
        properties?: { source?: unknown; sources?: unknown } | null;
      };
      const source =
        typeof o.source === "string"
          ? o.source
          : typeof o.properties?.source === "string"
            ? o.properties.source
            : undefined;
      if (source !== undefined && gatedSet.has(source)) return true;
      const sources = Array.isArray(o.sources)
        ? o.sources
        : Array.isArray(o.properties?.sources)
          ? o.properties.sources
          : undefined;
      if (sources && sources.length > 0) {
        return sources.some((s) => typeof s === "string" && gatedSet.has(s));
      }
      return false;
    };
    const refPlain = (v: object): boolean => {
      const proto = Object.getPrototypeOf(v);
      return proto === Object.prototype || proto === null;
    };
    const refWithin = <T extends object>(v: T, gatedSet: Set<string>): T => {
      if (Array.isArray(v)) {
        let out: unknown[] | undefined;
        for (let i = 0; i < v.length; i += 1) {
          const item = v[i];
          let filtered = item;
          if (item && typeof item === "object") {
            if (refItemFullyGated(item, gatedSet)) {
              out ??= v.slice(0, i);
              continue;
            }
            filtered = refWithin(item, gatedSet);
            if (filtered !== item) out ??= v.slice(0, i);
          }
          out?.push(filtered);
        }
        return (out ?? v) as T;
      }
      if (!refPlain(v)) return v;
      const obj = v as Record<string, unknown>;
      let out: Record<string, unknown> | undefined;
      for (const key of Object.keys(obj)) {
        const child = obj[key];
        if (!child || typeof child !== "object") continue;
        const filtered = refFilter(child, gatedSet);
        if (filtered !== child) {
          out ??= { ...obj };
          out[key] = filtered;
        }
      }
      return (out ?? v) as T;
    };
    const refFilter = <T>(v: T, gatedSet: Set<string>): T => {
      if (!v || typeof v !== "object") return v;
      if (refPlain(v) && refItemFullyGated(v, gatedSet)) return null as unknown as T;
      return refWithin(v, gatedSet);
    };

    const nullProtoClean = Object.assign(Object.create(null) as Record<string, unknown>, {
      source: "ocm",
      coords: [
        [10.1, 50.2],
        [10.2, 50.3, 120],
      ],
    });
    const nullProtoMixed = Object.assign(Object.create(null) as Record<string, unknown>, {
      source: "ocm",
      nested: { source: "open-meteo", temp: 11 },
    });
    const nullProtoGated = Object.assign(Object.create(null) as Record<string, unknown>, {
      source: "gdacs",
    });
    const taggedArray = Object.assign([1, 2], { source: "gdacs" });
    const createdAt = new Date("2026-06-01T12:00:00Z");
    const rawBytes = Buffer.from("payload");
    const gatedDate = Object.assign(new Date("2026-06-02T00:00:00Z"), { source: "gdacs" });

    const cases: unknown[] = [
      null,
      42,
      "ok",
      createdAt,
      rawBytes,
      nullProtoClean,
      nullProtoMixed,
      nullProtoGated,
      [
        [
          [1, 2],
          [3, 4],
        ],
        [[5, 6]],
      ],
      [taggedArray, [3, 4], gatedDate, createdAt, rawBytes],
      {
        source: "ocm",
        properties: { source: "gdacs" },
      },
      {
        sources: [],
        properties: { sources: ["gdacs"] },
      },
      {
        type: "FeatureCollection",
        meta: {
          createdAt,
          rawBytes,
          cleanCoords: [
            [1, 2],
            [3, 4],
          ],
        },
        features: [
          {
            type: "Feature",
            geometry: {
              type: "MultiPolygon",
              coordinates: [
                [
                  [
                    [10, 50],
                    [11, 50],
                    [11, 51],
                    [10, 50],
                  ],
                ],
              ],
            },
            properties: { source: "ocm", extra: nullProtoMixed },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [12, 52] },
            properties: { sources: ["ocm", "open-meteo"] },
          },
        ],
      },
    ];

    for (const input of cases) {
      expect(filterGatedSources(input, gated)).toEqual(refFilter(input, gated));
      expect(filterGatedSources(input, new Set())).toBe(input);
    }

    // Verify clean nested coordinate arrays stay identical by reference.
    const cleanMulti = {
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [1, 2],
          [3, 4],
          [5, 6],
        ],
      },
      properties: { source: "ocm", createdAt, rawBytes },
    };
    expect(filterGatedSources(cleanMulti, gated)).toBe(cleanMulti);
  });
});

describe("road-condition writer policy authority", () => {
  it("does not mint a lease from a permissive database-failure fallback", async () => {
    dbRowsMock.mockImplementationOnce(() => {
      throw new Error("database unavailable");
    });
    await refreshDataUsePolicy();
    const snapshot = await getRoadConditionsPolicySnapshot();
    expect(snapshot.authoritative).toBe(false);
    expect(snapshot.validUntil).toBeNull();
  });
  it("returns a bounded lease and stable revision for an observed policy", async () => {
    const first = await getRoadConditionsPolicySnapshot();
    expect(first.authoritative).toBe(true);
    assert.exists(first.validUntil, "an observed policy has a lease end");
    const leaseMs = Date.parse(first.validUntil) - Date.parse(first.evaluatedAt);
    expect(leaseMs).toBeGreaterThan(0);
    expect(leaseMs).toBeLessThanOrEqual(150_000);
    await refreshDataUsePolicy();
    expect((await getRoadConditionsPolicySnapshot()).revision).toBe(first.revision);
  });
  it("states the operator's policy for unclear and non-commercial rights", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true");
    expect(await getRoadConditionsPolicySnapshot()).toMatchObject({
      allowGreyArea: true,
      allowNonCommercial: true,
    });
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "false");
    invalidateDataUsePolicy();
    expect(await getRoadConditionsPolicySnapshot()).toMatchObject({
      allowGreyArea: false,
      allowNonCommercial: true,
    });
  });
});

describe("a failed policy refresh", () => {
  const outage = () => {
    dbRowsMock.mockImplementation(() => {
      throw new Error("database unavailable");
    });
  };

  beforeEach(() => {
    getAllIntegrationsMock.mockReturnValue([
      { id: "i-nc", manifest: { dataSources: [{ sourceId: "nc-src", commercialUse: "no" }] } },
      {
        id: "i-grey",
        manifest: { dataSources: [{ sourceId: "grey-src", commercialUse: "unknown" }] },
      },
    ]);
  });

  afterEach(() => {
    dbRowsMock.mockReset();
    dbRowsMock.mockReturnValue([]);
    vi.restoreAllMocks();
  });

  it("keeps the stored exclusions from the last good policy", async () => {
    dbRowsMock.mockReturnValue([
      { key: "dataUse.allowNonCommercial", value: false },
      { key: "dataUse.allowGreyArea", value: false },
    ]);
    await refreshDataUsePolicy();
    expect([...getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);

    const log = vi.spyOn(appLogger, "add");
    outage();
    await refreshDataUsePolicy();

    expect([...getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);
    expect([...(await getGatedIntegrationIds())].sort()).toEqual(["i-grey", "i-nc"]);
    expect(await getDataUsePolicy()).toEqual({ allowNonCommercial: false, allowGreyArea: false });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "data-use-policy",
        message: expect.stringContaining("keeping the last good policy"),
      }),
    );
    // Display stays restricted, but the writer is told the policy is not proven current.
    expect((await getRoadConditionsPolicySnapshot()).authoritative).toBe(false);
  });

  it("applies the stored policy again once the database answers", async () => {
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: false }]);
    await refreshDataUsePolicy();
    outage();
    await refreshDataUsePolicy();
    expect([...getGatedSourceIdsSync()]).toEqual(["nc-src"]);

    dbRowsMock.mockReset();
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: true }]);
    await refreshDataUsePolicy();
    expect([...getGatedSourceIdsSync()]).toEqual([]);
    expect((await getRoadConditionsPolicySnapshot()).authoritative).toBe(true);
  });

  it("still lets an environment pin override the kept policy", async () => {
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: false }]);
    await refreshDataUsePolicy();
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    outage();
    await refreshDataUsePolicy();
    expect((await getDataUsePolicy()).allowNonCommercial).toBe(true);
    expect([...getGatedSourceIdsSync()]).toEqual([]);
  });

  it("excludes both restricted classes, and logs it, when the very first load fails", async () => {
    vi.resetModules();
    const fresh = await import("../data-use-policy.js");
    const { appLogger: freshLogger } = await import("../app-logger.js");
    const log = vi.spyOn(freshLogger, "add");
    outage();

    await fresh.refreshDataUsePolicy();

    expect(await fresh.getDataUsePolicy()).toEqual({
      allowNonCommercial: false,
      allowGreyArea: false,
    });
    expect([...fresh.getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);
    expect([...(await fresh.getGatedIntegrationIds())].sort()).toEqual(["i-grey", "i-nc"]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "data-use-policy",
        message: expect.stringContaining("could not be loaded"),
      }),
    );
    expect((await fresh.getRoadConditionsPolicySnapshot()).authoritative).toBe(false);

    // The next successful load replaces the fallback.
    dbRowsMock.mockReset();
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: false }]);
    await fresh.refreshDataUsePolicy();
    expect([...fresh.getGatedSourceIdsSync()]).toEqual(["nc-src"]);
    expect((await fresh.getRoadConditionsPolicySnapshot()).authoritative).toBe(true);
  });

  it("lets an environment pin allow a class even when the very first load fails", async () => {
    vi.resetModules();
    const fresh = await import("../data-use-policy.js");
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    outage();

    await fresh.refreshDataUsePolicy();

    expect(await fresh.getDataUsePolicy()).toEqual({
      allowNonCommercial: true,
      allowGreyArea: false,
    });
    expect([...fresh.getGatedSourceIdsSync()]).toEqual(["grey-src"]);
  });
});
