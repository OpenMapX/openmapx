import { describe, expect, it, vi } from "vitest";
import { integrationHttpPolicy } from "../utils/integration-http-policy";
import { privacyRecipients } from "./privacy-recipients";
import {
  acceptRemoteCatalogue,
  admitRemote,
  completeDiscovery,
  installProviderAccess,
} from "./provider-access";
import { resolveRemoteBinding } from "./remote-service-binding";

const owner = (id: string, ...sources: string[]) => ({
  id,
  enabled: true,
  isBuiltIn: true,
  config: {},
  strings: {},
  manifest: { dataSources: sources.map((sourceId) => ({ sourceId, personalData: false })) },
});
const owners = [
  owner("air-quality-uk-air", "uk-air-current-site-levels"),
  owner("geocoding-entur", "entur-geocoder", "entur-geocoder-nsr"),
  owner("poi-overpass", "overpass", "overpass-kumi"),
  owner("geocoding-db-ris", "db-ris-stations"),
  owner("overlay-weather", "rainviewer", "openweathermap"),
  owner("overlay-satellite", "nasa-gibs"),
  owner("transit-otp", "otp"),
  owner("custom", "custom-server"),
];
const access = {
  revision: "test",
  ready: true,
  localOnly: false,
  denied: new Set(["nasa-gibs"]),
  blocked: new Set<string>(),
  approved: new Set(owners.flatMap((o) => o.manifest.dataSources.map((s) => s.sourceId))),
  enabled: new Set(owners.map((o) => o.id)),
};

describe("privacy recipient projection", () => {
  it("keeps approved search, tile and unknown requests even with personalData false, omits fixed feeds, indirect credits, blocked and unconfigured operations", () => {
    const reset = installProviderAccess(() => access);
    try {
      const { recipients } = privacyRecipients(owners);
      expect(recipients).toEqual([
        { id: "geocoding-entur", sources: ["entur-geocoder"] },
        { id: "overlay-weather", sources: ["rainviewer"] },
        { id: "custom", sources: ["custom-server"] },
      ]);
      expect(
        privacyRecipients([
          {
            ...owner("geocoding-db-ris", "db-ris-stations"),
            config: { clientId: "a", apiKey: "secret" },
          },
        ]).recipients,
      ).toEqual([{ id: "geocoding-db-ris", sources: ["db-ris-stations"] }]);
    } finally {
      reset();
    }
  });
  it("accounts for shared host credentials, without exposing keys", () => {
    const services = [
      owner("geocoding-maptiler", "maptiler"),
      owner("overlay-traffic-tomtom", "tomtom"),
    ];
    try {
      vi.stubEnv("MAPTILER_API_KEY", "shared-key");
      vi.stubEnv("TOMTOM_TRAFFIC_KEY", "host-key");
      expect(privacyRecipients(services).recipients).toEqual([
        { id: "geocoding-maptiler", sources: ["maptiler"] },
        { id: "overlay-traffic-tomtom", sources: ["tomtom"] },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("omits unconfirmed trip planning endpoints, link-only and build-time credits", () => {
    const result = privacyRecipients([
      { ...owner("transit-otp", "otp"), config: { endpoint: "https://planner.example" } },
      { ...owner("transit-otp", "otp"), config: { endpoint: " " } },
      {
        ...owner("hotels"),
        manifest: { dataSources: [{ sourceId: "booking", endUserExposure: "direct" }] },
      },
      {
        ...owner("extension"),
        isBuiltIn: false,
        manifest: { dataSources: [{ sourceId: "dataset", endUserExposure: "build-time" }] },
      },
    ]);
    expect(result.recipients).toEqual([]);
  });
  it.each([false, true])(
    "lists extension browser requests independently of host approvals (localOnly %s)",
    (localOnly) => {
      const reset = installProviderAccess(() => ({
        ...access,
        localOnly,
        enabled: new Set(["ext"]),
        approved: new Set<string>(),
      }));
      try {
        const ext = {
          ...owner("ext"),
          isBuiltIn: false,
          manifest: {
            dataSources: [
              { sourceId: "openstreetmap", endUserExposure: "server-only" },
              { sourceId: "tiles", endUserExposure: "direct" },
              { sourceId: "photos", endUserExposure: "mixed" },
              { sourceId: "proxy", endUserExposure: "proxied" },
              { sourceId: "index", endUserExposure: "build-time" },
            ],
          },
        };
        expect(privacyRecipients([ext]).recipients).toEqual([
          { id: "ext", sources: ["tiles", "photos"] },
        ]);
        expect(privacyRecipients([{ ...ext, enabled: false }]).recipients).toEqual([]);
      } finally {
        reset();
      }
    },
  );
  it.each([true, false])(
    "includes proxied sources reachable via the extension's own service (localOnly %s)",
    (localOnly) => {
      const reset = installProviderAccess(() => ({
        ...access,
        localOnly,
        approved: new Set<string>(),
        enabled: new Set(["ext"]),
      }));
      try {
        const ext = {
          ...owner("ext"),
          isBuiltIn: false,
          manifest: {
            requires: [{ service: "ext-proxy", optional: true }],
            dataSources: [
              { sourceId: "forwarded", endUserExposure: "proxied" },
              { sourceId: "background", endUserExposure: "server-only" },
            ],
          },
        };
        const service = { serviceId: "ext-proxy", enabled: true, url: "http://secret:1234" };
        for (const [enabled, operator, disclosed] of [
          [true, "pkg", true],
          [false, "pkg", false],
          [true, "other", false],
        ] as const) {
          integrationHttpPolicy(
            ext,
            new Map([["proxy", { ...service, enabled }]]),
            {},
            {
              extensionId: "pkg",
              serviceExtensionId: () => operator,
            },
          );
          expect(privacyRecipients([ext]).recipients).toEqual(
            disclosed ? [{ id: "ext", sources: ["forwarded"] }] : [],
          );
        }
      } finally {
        reset();
      }
    },
  );
  it.each([true, false])(
    "follows the extension's query approval, separate from its catalogue (dynamic %s)",
    (dynamic) => {
      const ext = { ...owner("reports", "forecast", "other-feed"), isBuiltIn: false };
      const base = "https://reports.example.org";
      const installed = {
        extensionId: "weather",
        integrationId: ext.id,
        version: "1.0.0",
        revision: "install",
        files: [["manifest.json", "a".repeat(64)]],
        urlKeys: ["endpoint"],
        staticSources: dynamic ? undefined : ["forecast"],
      };
      const query = { purpose: "query", path: "/records", query: { bbox: "bbox" } };
      const binding = resolveRemoteBinding(
        installed,
        {
          schemaVersion: 1,
          extensionId: "weather",
          integrationId: ext.id,
          version: "1.0.0",
          ...(dynamic
            ? {
                setting: "endpoint",
                operations: [{ purpose: "discover", path: "/sources", query: {} }, query],
              }
            : { sourceId: "forecast", origin: base, operations: [query] }),
        },
        { endpoint: base },
      );
      if (!binding) throw Error("missing test binding");
      const snapshot = {
        ...access,
        enabled: new Set([ext.id]),
        bindings: new Map([[ext, binding]]),
        approved: new Set(["forecast", "other-feed", "remote.reports.discover"]),
      };
      const reset = installProviderAccess(() => snapshot);
      try {
        const read = () => privacyRecipients([ext]);
        const admitted = () =>
          admitRemote(ext, new URL("/records?bbox=0,0,1,1", base), { method: "GET" });
        const empty = { recipients: [], disabledNotices: [] };
        expect(admitted()).toBe(false);
        expect(read()).toEqual(empty);
        snapshot.approved.add("remote.reports.query");
        if (dynamic) {
          expect(read()).toEqual(empty);
          completeDiscovery(ext, new URL("/sources", base));
          expect(acceptRemoteCatalogue(ext)).toBe(true);
        }
        expect(admitted()).toBe(true);
        expect(read()).toEqual(
          dynamic
            ? { ...empty, remoteQueryIntegrations: ["reports"] }
            : { ...empty, recipients: [{ id: "reports", sources: ["forecast"] }] },
        );
        snapshot.localOnly = true;
        expect(admitted()).toBe(false);
        expect(read()).toEqual(empty);
        snapshot.localOnly = false;
        snapshot.approved.delete(dynamic ? "remote.reports.discover" : "remote.reports.query");
        expect(admitted()).toBe(false);
        expect(read()).toEqual(empty);
      } finally {
        reset();
      }
    },
  );
  it("flags private AI endpoints only when the local provider is configured, without disclosing addresses", () => {
    const baseURL = "http://secret.internal:11434";
    const read = (providers: unknown[], localActive = true) =>
      privacyRecipients([
        {
          ...owner("search-nlp"),
          config: { providers },
          disclosures: [{ type: "ai-search", localActive }],
        },
      ]);
    const separate = { recipients: [], disabledNotices: [], separateLocalAi: true };
    expect(read([{ type: "ollama", baseURL }])).toEqual(separate);
    expect(read([{ type: "openai-compatible", local: true, baseURL, credential: "none" }])).toEqual(
      separate,
    );
    expect(read([{ type: "ollama" }]).separateLocalAi).toBeUndefined();
    expect(read([{ type: "ollama", baseURL }], false).separateLocalAi).toBeUndefined();
    expect(
      read([{ type: "openai-compatible", local: false, baseURL }]).separateLocalAi,
    ).toBeUndefined();
  });
  it("recognises the confirmed Photon environment URL only when it is selected", () => {
    const url = "https://geocoder.example.test";
    vi.stubEnv("PHOTON_URL", url);
    try {
      const photon = {
        ...owner("geocoding-photon"),
        config: { controlledEndpoint: url },
        manifest: { endpointConfigKeys: { photon: "endpoint" } },
      };
      expect(privacyRecipients([photon]).controlledEngines).toEqual(["Photon"]);
      expect(
        privacyRecipients([
          {
            ...photon,
            resolvedServices: {
              tachyon: { enabled: true, url: "http://tachyon:1234" },
            },
          },
        ]).controlledEngines,
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("lists only effective separately configured engines, even with local queries only", () => {
    const reset = installProviderAccess(() => ({ ...access, localOnly: true }));
    try {
      const endpoint = "https://private.example.test/secret-path";
      const config = { endpoint, controlledEndpoint: endpoint, endpointAuthorization: "secret" };
      const osrm = {
        ...owner("routing-osrm", "osrm"),
        config,
        manifest: {
          ...owner("routing-osrm", "osrm").manifest,
          endpointConfigKeys: { osrm: "endpoint" },
        },
      };
      const otp = {
        ...owner("transit-otp", "otp"),
        config,
        manifest: {
          ...owner("transit-otp", "otp").manifest,
          requires: [{ service: "otp", optional: true }],
        },
      };
      const result = privacyRecipients([osrm, otp]);
      expect(result).toEqual({
        recipients: [],
        disabledNotices: [],
        controlledEngines: ["OSRM", "OpenTripPlanner"],
      });
      expect(
        privacyRecipients([
          { ...osrm, resolvedServices: { osrm: { enabled: true, url: "http://osrm:5000" } } },
          { ...otp, config: { ...config, endpoint: `${endpoint}/new` } },
        ]).controlledEngines,
      ).toBeUndefined();
    } finally {
      reset();
    }
  });
  it("honours local-only and fresh approvals", () => {
    for (const policy of [
      { ...access, localOnly: true },
      { ...access, approved: new Set<string>() },
    ]) {
      const reset = installProviderAccess(() => policy);
      try {
        expect(privacyRecipients(owners).recipients).toEqual([]);
      } finally {
        reset();
      }
    }
  });
  it("publishes only validated privacy paragraphs and retention for disabled extensions", () => {
    const notice = { title: "Reports", paragraphs: ["Coordinates"], retention: "A year" };
    const result = privacyRecipients([
      {
        ...owner("reports", "reports"),
        enabled: false,
        strings: {
          en: { privateLabel: "hidden", privacyNotice: { ...notice, extra: "hidden" } },
          de: { privacyNotice: { title: "Invalid" } },
        },
        config: { token: "private" },
      },
    ]);
    expect(result).toEqual({
      recipients: [],
      disabledNotices: [{ id: "reports", strings: { en: { privacyNotice: notice } } }],
    });
  });
});
