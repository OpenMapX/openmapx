import type { LoadedIntegration } from "@openmapx/integration-framework";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

// The policy module pulls in the DB pool and the integration host at import
// time; stub both so these stay offline. `getAllIntegrations` and the
// system_setting rows are made controllable so the gating resolvers can be
// driven directly.
type SettingRows = Array<{ key: string; value: unknown }>;
type FakeSource = { sourceId: string; commercialUse?: string };
type FakeIntegration = { id: string; manifest: { dataSources?: FakeSource[] } };

const { getAllIntegrationsMock, dbRowsMock, cached } = vi.hoisted(() => ({
  cached: new Map<string, string>(),
  getAllIntegrationsMock: vi.fn<() => FakeIntegration[]>(() => []),
  dbRowsMock: vi.fn<() => SettingRows | Promise<SettingRows>>(() => []),
}));

vi.mock("../../redis", () => ({ redis: { get: async (key: string) => cached.get(key) ?? null } }));
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => Promise.resolve(dbRowsMock()) }) }) },
}));
vi.mock("../../db/schema", () => ({ systemSetting: {}, systemSecret: {} }));
vi.mock("../../integration-host.js", () => ({
  getAllIntegrations: () => getAllIntegrationsMock(),
}));

const {
  providerSettingsPreview,
  getRoadConditionsPolicySnapshot,
  filterGatedSources,
  getGatedSourceIds,
  getGatedRequestIds,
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
  vi.stubEnv("DATA_USE_APPROVED_SOURCES", "");
  invalidateDataUsePolicy();
  getAllIntegrationsMock.mockReturnValue([]);
  dbRowsMock.mockReturnValue([]);
});

it("reports effective feed permission separately from a saved approval", async () => {
  const integration = {
    id: "bike-sharing",
    enabled: true,
    manifest: { dataSources: [{ sourceId: "nextbike", commercialUse: "unknown" }] },
  };
  getAllIntegrationsMock.mockReturnValue([integration]);
  const approved = providerSettingsPreview({}).choices[0]?.code;
  const settings = { "dataUse.approvedSources": approved, "dataUse.allowGreyArea": true };
  const { bindProviderAccess } = await import("../data-use-policy");
  const { allowProviderRequest } = await import("../provider-access");
  const unbind = bindProviderAccess();
  try {
    for (const localOnly of [false, true]) {
      const values = { ...settings, "dataUse.localQueriesOnly": localOnly };
      dbRowsMock.mockReturnValue(Object.entries(values).map(([key, value]) => ({ key, value })));
      const preview = providerSettingsPreview(values);
      await refreshDataUsePolicy();
      const dispatch = allowProviderRequest(
        integration.id,
        new URL("https://maps.nextbike.net/maps/nextbike-live.json"),
        integration.manifest.dataSources,
        false,
        { method: "GET" },
      );
      expect(dispatch).toBe(!localOnly);
      expect(preview.choices[0]?.effective).toBe(dispatch);
      expect(preview.recipients).toContain("nextbike");
    }
  } finally {
    unbind();
  }
});

it("lets a supplier follow the approval of the service that returns its data", async () => {
  const owner = {
    id: "geocoding-entur",
    isBuiltIn: true,
    enabled: true,
    manifest: {
      dataSources: [
        { sourceId: "entur-geocoder", commercialUse: "yes" },
        { sourceId: "entur-geocoder-nsr", commercialUse: "yes" },
        { sourceId: "entur-geocoder-osm", commercialUse: "yes" },
      ],
    },
  };
  getAllIntegrationsMock.mockReturnValue([owner]);
  const { choices } = providerSettingsPreview({});
  expect(choices.map(({ id }) => id)).toEqual(["entur-geocoder"]);
  dbRowsMock.mockReturnValue([{ key: "dataUse.localQueriesOnly", value: false }]);
  await refreshDataUsePolicy();
  expect([...(await getProviderSourceExclusions())].sort()).toEqual([
    "entur-geocoder",
    "entur-geocoder-nsr",
    "entur-geocoder-osm",
  ]);
  dbRowsMock.mockReturnValue([
    { key: "dataUse.localQueriesOnly", value: false },
    { key: "dataUse.approvedSources", value: choices[0]?.code },
  ]);
  invalidateDataUsePolicy();
  await refreshDataUsePolicy();
  expect((await getProviderSourceExclusions()).size).toBe(0);
  expect((await getGatedIntegrationIds()).size).toBe(0);
});

it("does not offer an unreviewed host as an effective recipient", async () => {
  const owner = {
    id: "unknown-client",
    isBuiltIn: true,
    enabled: true,
    manifest: {
      dataSources: [{ sourceId: "unknown", commercialUse: "yes", url: "https://example.org" }],
    },
  };
  getAllIntegrationsMock.mockReturnValue([owner]);
  const approval = providerSettingsPreview({}).choices[0]?.code;
  const preview = providerSettingsPreview({
    "dataUse.approvedSources": approval,
    "dataUse.localQueriesOnly": false,
  });
  expect(preview.choices[0]).toMatchObject({ effective: false, effectiveReason: "unsupported" });
  expect(preview.recipients).toEqual([]);
  dbRowsMock.mockReturnValue([
    { key: "dataUse.localQueriesOnly", value: false },
    { key: "dataUse.approvedSources", value: approval },
  ]);
  await refreshDataUsePolicy();
  expect(await getGatedIntegrationIds()).toContain(owner.id);
  expect(await getGatedRequestIds()).toContain("unknown");
  expect(await getProviderSourceExclusions()).toContain("unknown");
  expect(await getGatedSourceIds()).not.toContain("unknown");
});

it("allows managed service results only from publishers permitted by the licence policy", async () => {
  const owner = {
    id: "local-service",
    resolvedServices: {
      ingest: { serviceId: "ingest", url: "http://ingest:3001", enabled: true },
    },
    isBuiltIn: false,
    enabled: true,
    manifest: {
      runtimeDataSources: true,
      dataSources: [
        { sourceId: "allowed", commercialUse: "yes" },
        { sourceId: "restricted", commercialUse: "no" },
      ],
    },
  };
  getAllIntegrationsMock.mockReturnValue([owner]);
  dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: false }]);
  expect(await getProviderSourceExclusions()).toEqual(new Set(["restricted"]));
  expect(await getGatedRequestIds()).toEqual(new Set(["allowed", "restricted"]));
});

function runtimeCatalogue(ingestEnabled: boolean) {
  const id = "catalogue";
  return {
    id,
    directory: "/installed/catalogue",
    isBuiltIn: false,
    enabled: true,
    config: { endpoint: "https://sites.example.org" },
    resolvedServices: {
      ingest: { serviceId: "ingest", url: "http://ingest:3001", enabled: ingestEnabled },
    },
    manifest: {
      id,
      domains: ["charging-sites"],
      runtimeDataSources: true,
      configSchema: { properties: { endpoint: { format: "url" } } },
      dataSources: [
        {
          sourceId: "publisher",
          name: "Publisher",
          url: "https://publisher.example.org",
          providerCountry: "DE",
          providerPrivacyUrl: "https://publisher.example.org/privacy",
          commercialUse: "yes",
          licensing: licensingFromDeclaration("CC0-1.0"),
        },
      ],
    },
    providers: new Map(),
    strings: {},
    loadState: "loaded",
    shutdownHandlers: [],
  } satisfies LoadedIntegration;
}

it("reviews camera hosts separately without granting generic publisher requests", async () => {
  const owner = runtimeCatalogue(true);
  const [publisher] = owner.manifest.dataSources;
  assert.isDefined(publisher);
  const camera = {
    ...publisher,
    sourceId: "road-camera",
    domain: "cameras",
    mediaHosts: ["still.example.org"],
  };
  owner.manifest.domains.push("cameras");
  owner.manifest.dataSources.push(camera);
  getAllIntegrationsMock.mockReturnValue([owner]);
  const review = providerSettingsPreview({});
  expect(review.sources).toEqual(["camera.road-camera"]);
  const [choice] = review.choices;
  assert.isDefined(choice);
  expect(choice.name).toContain("still.example.org");
  expect(choice.effective).toBe(false);
  const values = { "dataUse.approvedSources": choice.code, "dataUse.localQueriesOnly": false };
  expect(providerSettingsPreview(values).choices[0]?.effective).toBe(true);
  expect(
    providerSettingsPreview({ ...values, "dataUse.localQueriesOnly": true }).choices[0]?.effective,
  ).toBe(false);
  dbRowsMock.mockReturnValue(Object.entries(values).map(([key, value]) => ({ key, value })));
  const { bindProviderAccess } = await import("../data-use-policy");
  const { hostedSourceAllowed } = await import("../provider-access");
  const unbind = bindProviderAccess();
  try {
    await refreshDataUsePolicy();
    expect(hostedSourceAllowed("camera.road-camera", true)).toBe(true);
    expect(hostedSourceAllowed("road-camera", true)).toBe(false);
    expect(await getGatedRequestIds()).toContain("road-camera");
    camera.mediaHosts = ["other.example.org"];
    expect(providerSettingsPreview(values).approved).toEqual([]);
  } finally {
    unbind();
  }
});

it("keeps runtime publishers excluded without a verified service or policy", async () => {
  const owner = runtimeCatalogue(false);
  getAllIntegrationsMock.mockReturnValue([owner]);
  expect(await getProviderSourceExclusions()).toContain("publisher");
  owner.resolvedServices.ingest.enabled = true;
  await refreshDataUsePolicy();
  expect(await getProviderSourceExclusions()).not.toContain("publisher");
  dbRowsMock.mockRejectedValue(new Error("settings unavailable"));
  await refreshDataUsePolicy();
  expect(await getProviderSourceExclusions()).toContain("publisher");
  expect(await getGatedRequestIds()).toContain("publisher");
});

describe("remote catalogue with a local service also enabled", () => {
  const installation = { extensionId: "sites", integrationId: "catalogue", version: "1.0.0" };
  let owner: ReturnType<typeof runtimeCatalogue>;
  beforeEach(async () => {
    const { setVerifiedIntegrationFiles } = await import("../../integration-files");
    const { bindProviderAccess } = await import("../data-use-policy");
    const { captureRemoteOwner, setRemoteOwnerResolver } = await import("../installed-remote");
    vi.stubEnv("DATA_USE_LOCAL_QUERIES_ONLY", "");
    owner = runtimeCatalogue(true);
    getAllIntegrationsMock.mockReturnValue([owner]);
    const files = [{ path: "manifest.json", sha256: "a".repeat(64) }];
    setVerifiedIntegrationFiles(["/installed"], new Map([[owner.directory, files]]));
    setRemoteOwnerResolver(() => ({ version: installation.version, revision: "install-1" }));
    captureRemoteOwner(owner, installation.extensionId);
    const unbind = bindProviderAccess();
    return () => {
      unbind();
      setRemoteOwnerResolver(undefined);
      setVerifiedIntegrationFiles([], new Map());
    };
  });

  const configure = async (path: string | null, allowDiscovery = true) => {
    const operations = [
      { purpose: "discover", path: "/sources", query: {} },
      { purpose: "query", path, query: {} },
    ];
    const bindings = path
      ? [{ ...installation, schemaVersion: 1, setting: "endpoint", operations }]
      : [];
    const approvals = providerSettingsPreview({ "dataUse.remoteBindings": bindings })
      .choices.filter(({ id }) => allowDiscovery || id.endsWith(".query"))
      .map(({ code }) => code);
    dbRowsMock.mockReturnValue([
      { key: "dataUse.remoteBindings", value: bindings },
      { key: "dataUse.approvedSources", value: approvals.join(",") },
    ]);
    await refreshDataUsePolicy();
  };
  const discover = async () => {
    const { acceptRemoteCatalogue, completeDiscovery } = await import("../provider-access");
    completeDiscovery(owner, new URL("/sources", owner.config.endpoint));
    expect(acceptRemoteCatalogue(owner)).toBe(true);
    await refreshDataUsePolicy();
  };

  it("excludes unverified or revoked publishers and recovers after a settings outage", async () => {
    const { providerNamespace } = await import("../provider-access");
    await configure("/sites");
    expect(await getProviderSourceExclusions()).toContain("publisher");
    await discover();
    expect(await getProviderSourceExclusions()).not.toContain("publisher");
    await configure("/sites", false);
    expect(await getProviderSourceExclusions()).toContain("publisher");
    await configure(null);
    expect(await getProviderSourceExclusions()).toContain("publisher");
    await configure("/sites");
    expect(await getProviderSourceExclusions()).not.toContain("publisher");
    dbRowsMock.mockRejectedValueOnce(new Error("settings unavailable"));
    await refreshDataUsePolicy();
    expect(await getProviderSourceExclusions()).toContain("publisher");
    expect(providerNamespace()).toBe("closed:");
    await refreshDataUsePolicy();
    expect(await getProviderSourceExclusions()).not.toContain("publisher");
  });

  it("drops a cached empty search after rediscovering the same publishers for a changed binding", async ({
    onTestFinished,
  }) => {
    const { createCacheClient } = await import("../../integration-clients");
    const { cacheInvalidation } = await import("../cache-invalidation");
    const { providerNamespace } = await import("../provider-access");
    const writer = vi
      .spyOn(cacheInvalidation, "writeIfCurrent")
      .mockImplementation(async (key, value) => {
        cached.set(key, value);
      });
    onTestFinished(() => {
      writer.mockRestore();
      cached.clear();
    });

    await configure("/sites");
    await discover();
    expect(await getProviderSourceExclusions()).not.toContain("publisher");
    await configure("/nearby");
    expect(await getProviderSourceExclusions()).toContain("publisher");
    const waiting = providerNamespace();
    const cache = createCacheClient("charging");
    const search = () =>
      cache.withCache("nearby", 60, async () =>
        (await getProviderSourceExclusions()).has("publisher") ? [] : ["charger"],
      );
    expect(await search()).toEqual([]);
    expect(await cache.get("nearby")).toEqual([]);
    await discover();
    expect(await getProviderSourceExclusions()).not.toContain("publisher");
    expect(await getGatedRequestIds()).toContain("publisher");
    expect(await search()).toEqual(["charger"]);
    expect(providerNamespace()).not.toBe(waiting);
  });
});

it("isolates credentials between the two consumers of a shared weather source", async () => {
  const sources = [{ sourceId: "openweathermap", commercialUse: "yes" }];
  const owners = [
    {
      id: "weather-openweathermap",
      enabled: true,
      isBuiltIn: true,
      config: { apiKey: "weather-key" },
      manifest: { dataSources: sources },
    },
    {
      id: "overlay-weather",
      enabled: true,
      isBuiltIn: true,
      config: { owmApiKey: "" },
      manifest: { dataSources: sources },
    },
  ];
  getAllIntegrationsMock.mockReturnValue(owners);
  const approved = providerSettingsPreview({}).choices[0]?.code;
  dbRowsMock.mockReturnValue([
    { key: "dataUse.approvedSources", value: approved },
    { key: "dataUse.localQueriesOnly", value: false },
  ]);
  await refreshDataUsePolicy();
  expect(await getGatedIntegrationIds()).toEqual(new Set(["overlay-weather"]));
  expect(await getGatedRequestIds()).not.toContain("openweathermap");
});

it("keeps an unconfigured account inactive in both Admin and the transport", async () => {
  const owner = {
    id: "photos-flickr",
    enabled: true,
    config: { apiKey: "" },
    manifest: { dataSources: [{ sourceId: "flickr", commercialUse: "yes" }] },
  };
  getAllIntegrationsMock.mockReturnValue([owner]);
  const { bindProviderAccess } = await import("../data-use-policy");
  const { allowProviderRequest } = await import("../provider-access");
  const unbind = bindProviderAccess();
  try {
    for (const key of ["", "fixture-key"]) {
      owner.config.apiKey = key;
      const values = {
        "dataUse.approvedSources": providerSettingsPreview({}).choices[0]?.code,
        "dataUse.localQueriesOnly": false,
      };
      dbRowsMock.mockReturnValue(Object.entries(values).map(([key, value]) => ({ key, value })));
      await refreshDataUsePolicy();
      const preview = providerSettingsPreview(values);
      const request = (path: string) =>
        allowProviderRequest(
          owner.id,
          new URL(`https://api.flickr.com${path}`),
          owner.manifest.dataSources,
          false,
        );
      expect(preview.choices[0]?.effectiveReason).toBe(key ? "permitted" : "account");
      expect(preview.recipients.includes("flickr")).toBe(!!key);
      expect((await getGatedIntegrationIds()).has(owner.id)).toBe(!key);
      expect((await getGatedRequestIds()).has("flickr")).toBe(!key);
      expect(request("/services/rest/")).toBe(!!key);
      expect(request("/services/upload/")).toBe(false);
    }
  } finally {
    unbind();
  }
});

describe("getDataUsePolicy", () => {
  it("changes cache identity on account or origin rotation and closes immediately on invalidation", async () => {
    const { bindProviderAccess } = await import("../data-use-policy.js");
    const { providerNamespace, hostedSourceAllowed } = await import("../provider-access.js");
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
      expect(hostedSourceAllowed("sample")).toBe(true);
      invalidateDataUsePolicy();
      expect(hostedSourceAllowed("sample")).toBe(false);
    } finally {
      dispose();
    }
  });
  it("defaults to excluding both when nothing is configured", async () => {
    expect(await getDataUsePolicy()).toMatchObject({
      allowNonCommercial: false,
      allowGreyArea: false,
    });
  });

  it("an env var overrides the default", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "false");
    expect(await getDataUsePolicy()).toEqual({ allowNonCommercial: false, allowGreyArea: false });
  });

  it("falls back to the system_setting row when no env var pins the key", async () => {
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: false }]);
    expect(await getDataUsePolicy()).toEqual({ allowNonCommercial: false, allowGreyArea: false });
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

it("binds TomTom approval to both the configured endpoint and traffic account", () => {
  getAllIntegrationsMock.mockReturnValue([
    {
      id: "overlay-traffic-tomtom",
      manifest: { dataSources: [{ sourceId: "tomtom", commercialUse: "yes" }] },
    },
  ]);
  const code = () => providerSettingsPreview({}).choices[0]?.code;
  vi.stubEnv("TOMTOM_TRAFFIC_KEY", "old-account");
  const original = code();
  vi.stubEnv("TOMTOM_TRAFFIC_KEY", "new-account");
  const changed = code();
  expect(changed).not.toBe(original);
  vi.stubEnv("TOMTOM_TRAFFIC_URL", "https://traffic.example");
  expect(code()).not.toBe(changed);
});

it("keeps local data visible while gating hosted capabilities and road acquisitions", async () => {
  const dataSources = [{ sourceId: "wikidata", commercialUse: "yes" }];
  getAllIntegrationsMock.mockReturnValue([
    { id: "search-notable-places", manifest: { dataSources } },
    { id: "knowledge-wikidata", manifest: { dataSources } },
  ]);
  expect(await getGatedSourceIds()).toEqual(new Set());
  expect(await getGatedRequestIds()).toEqual(new Set(["wikidata"]));
  expect(await getGatedIntegrationIds()).toEqual(new Set(["knowledge-wikidata"]));
  const before = await getRoadConditionsPolicySnapshot();
  expect(before.disallowedSourceIds).toEqual(["wikidata"]);
  expect(before).not.toHaveProperty("disallowedDataSourceIds");
  expect(await getRoadConditionsPolicySnapshot(true)).toMatchObject({
    revision: before.revision,
    disallowedSourceIds: ["wikidata"],
    disallowedDataSourceIds: [],
  });
  vi.stubEnv("DATA_USE_APPROVED_SOURCES", providerSettingsPreview({}).choices[0]?.code);
  await refreshDataUsePolicy();
  expect(await getGatedIntegrationIds()).toEqual(new Set());
  expect((await getRoadConditionsPolicySnapshot()).revision).not.toBe(before.revision);
  vi.stubEnv("DATA_USE_LOCAL_QUERIES_ONLY", "true");
  await refreshDataUsePolicy();
  expect((await getRoadConditionsPolicySnapshot()).disallowedSourceIds).toEqual(["wikidata"]);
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
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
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
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
    expect([...(await getGatedIntegrationIds())]).toEqual(["fully"]);
  });

  it("is empty when the policy permits everything", async () => {
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    getAllIntegrationsMock.mockReturnValue([
      { id: "x", manifest: { dataSources: [{ sourceId: "a", commercialUse: "no" }] } },
    ]);
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
    expect((await getGatedIntegrationIds()).size).toBe(0);
  });
});

describe("reusing a derived policy", () => {
  const grey = { sourceId: "grey", commercialUse: "unknown" };
  const denied = { sourceId: "denied", commercialUse: "no" };

  it("closes a source whose approval is withdrawn", async () => {
    getAllIntegrationsMock.mockReturnValue([{ id: "a", manifest: { dataSources: [grey] } }]);
    vi.stubEnv("DATA_USE_ALLOW_GREY_AREA", "true");
    vi.stubEnv("DATA_USE_APPROVED_SOURCES", providerSettingsPreview({}).choices[0]?.code);
    expect(await getGatedSourceIds()).toEqual(new Set());
    vi.stubEnv("DATA_USE_APPROVED_SOURCES", "");
    await refreshDataUsePolicy();
    expect(await getGatedSourceIds()).toEqual(new Set(["grey"]));
  });

  it("keeps the derived sets while a refresh reads the same settings and registry", async () => {
    getAllIntegrationsMock.mockReturnValue([{ id: "a", manifest: { dataSources: [grey] } }]);
    const first = await getGatedSourceIds();
    dbRowsMock.mockClear();
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowGreyArea", value: false }]);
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
    vi.stubEnv("DATA_USE_APPROVED_SOURCES", providerSettingsPreview({}).choices[0]?.code);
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
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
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
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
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
    expect([...getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);

    dbRowsMock.mockReset();
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: true }]);
    await refreshDataUsePolicy();
    expect([...getGatedSourceIdsSync()]).toEqual(["grey-src"]);
    expect((await getRoadConditionsPolicySnapshot()).authoritative).toBe(true);
  });

  it("still lets an environment pin override the kept policy", async () => {
    dbRowsMock.mockReturnValue([{ key: "dataUse.allowNonCommercial", value: false }]);
    await refreshDataUsePolicy();
    vi.stubEnv("DATA_USE_ALLOW_NON_COMMERCIAL", "true");
    outage();
    await refreshDataUsePolicy();
    expect((await getDataUsePolicy()).allowNonCommercial).toBe(true);
    expect([...getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);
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
    expect([...fresh.getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);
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
    expect([...fresh.getGatedSourceIdsSync()].sort()).toEqual(["grey-src", "nc-src"]);
  });
});
