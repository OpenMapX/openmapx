import type { IntegrationDataSource } from "@openmapx/integration-framework";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { integrationHttpPolicy } from "../utils/integration-http-policy";
import { privacyRecipients } from "./privacy-recipients";
import { installProviderAccess } from "./provider-access";

type Source = Pick<IntegrationDataSource, "sourceId"> & Partial<IntegrationDataSource>;
const owner = (id: string, ...sources: (string | Source)[]) => ({
  id,
  enabled: true,
  isBuiltIn: true,
  config: {} as Record<string, unknown>,
  strings: {},
  manifest: {
    dataSources: sources.map((source) => ({
      personalData: false,
      ...(typeof source === "string" ? { sourceId: source } : source),
    })),
  },
});
const access = {
  revision: "test",
  ready: true,
  localOnly: false,
  denied: new Set<string>(),
  blocked: new Set<string>(),
};
const install = (owners: { id: string }[], changes: Partial<typeof access> = {}) =>
  onTestFinished(
    installProviderAccess(() => ({
      ...access,
      ...changes,
      enabled: new Set(owners.map(({ id }) => id)),
    })),
  );

describe("privacy recipient projection", () => {
  it("names who can receive a visitor's queries, from what each integration declares", () => {
    const owners = [
      owner("fixed-feed", { sourceId: "feed", requests: "fixed" }),
      owner("geocoder", "geocoder", { sourceId: "supplier", requests: "none" }),
      owner("engine", { sourceId: "engine", requests: "none" }),
      owner("keyed", { sourceId: "account", requiredConfigKeys: ["apiKey"] }),
      owner("partly-keyed", "radar", { sourceId: "tiles", requiredConfigKeys: ["tileKey"] }),
      owner("excluded", "non-commercial"),
      owner("links", { sourceId: "shop", endUserExposure: "direct" }),
      owner("packaged", { sourceId: "dataset", endUserExposure: "build-time" }),
    ];
    install(owners, { denied: new Set(["non-commercial"]) });
    expect(privacyRecipients(owners).recipients).toEqual([
      { id: "geocoder", sources: ["geocoder"] },
      { id: "partly-keyed", sources: ["radar"] },
    ]);
    const keyed = { ...owners[3], config: { apiKey: "secret" } } as (typeof owners)[number];
    const result = privacyRecipients([keyed]);
    expect(result.recipients).toEqual([{ id: "keyed", sources: ["account"] }]);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(privacyRecipients([{ ...keyed, enabled: false }]).recipients).toEqual([]);
  });
  it("names nobody with Local queries only, except for an extension's browser code", () => {
    const sources: Source[] = [
      { sourceId: "api", endUserExposure: "server-only" },
      { sourceId: "tiles", endUserExposure: "direct" },
      { sourceId: "photos", endUserExposure: "mixed" },
      { sourceId: "index", endUserExposure: "build-time" },
    ];
    const extension = { ...owner("ext", ...sources), isBuiltIn: false };
    const builtIn = owner("built-in", "api");
    const online = installProviderAccess(() => ({
      ...access,
      enabled: new Set(["ext", "built-in"]),
    }));
    expect(privacyRecipients([builtIn, extension]).recipients).toEqual([
      { id: "built-in", sources: ["api"] },
      { id: "ext", sources: ["api", "tiles", "photos"] },
    ]);
    online();
    install([extension, builtIn], { localOnly: true });
    expect(privacyRecipients([builtIn, extension]).recipients).toEqual([
      { id: "ext", sources: ["tiles", "photos"] },
    ]);
  });
  it.each([true, false])(
    "includes proxied sources reachable via the extension's own service (localOnly %s)",
    (localOnly) => {
      const ext = {
        ...owner(
          "ext",
          { sourceId: "forwarded", endUserExposure: "proxied" },
          { sourceId: "background", endUserExposure: "server-only" },
        ),
        isBuiltIn: false,
      };
      install([ext], { localOnly });
      integrationHttpPolicy(
        ext as unknown as Parameters<typeof integrationHttpPolicy>[0],
        new Map([["proxy", { serviceId: "ext-proxy", enabled: true, url: "http://secret:1234" }]]),
        {},
        { extensionId: "pkg", serviceExtensionId: () => "pkg" },
      );
      expect(privacyRecipients([ext]).recipients).toEqual([{ id: "ext", sources: ["forwarded"] }]);
    },
  );
  it("names the extension whose queries go to a server the administrator entered", () => {
    const reports = (endpoint: string) => ({
      ...owner("reports", "publisher"),
      isBuiltIn: false,
      config: { endpoint },
      manifest: {
        ...owner("reports", "publisher").manifest,
        runtimeDataSources: true,
        configSchema: { properties: { endpoint: { type: "string", format: "url" } } },
      },
    });
    const remote = reports("https://reports.example.org");
    const offline = installProviderAccess(() => ({
      ...access,
      localOnly: true,
      enabled: new Set(["reports"]),
    }));
    expect(privacyRecipients([remote]).remoteQueryIntegrations).toBeUndefined();
    offline();
    install([remote]);
    // The suppliers of its catalogue are credits and receive nothing.
    expect(privacyRecipients([remote])).toEqual({
      recipients: [],
      disabledNotices: [],
      remoteQueryIntegrations: ["reports"],
    });
    expect(privacyRecipients([reports("")]).remoteQueryIntegrations).toBeUndefined();
  });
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
  it("recognises the Photon environment URL only when it is selected", () => {
    const url = "https://geocoder.example.test";
    vi.stubEnv("PHOTON_URL", url);
    try {
      const photon = {
        ...owner("geocoding-photon"),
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
    const reset = installProviderAccess(() => ({
      ...access,
      localOnly: true,
      enabled: new Set(["routing-osrm", "transit-otp"]),
    }));
    try {
      const endpoint = "https://private.example.test/secret-path";
      const config = { endpoint, endpointAuthorization: "secret" };
      const osrm = {
        ...owner("routing-osrm", { sourceId: "osrm", requests: "none" }),
        config,
        manifest: {
          ...owner("routing-osrm", { sourceId: "osrm", requests: "none" }).manifest,
          endpointConfigKeys: { osrm: "endpoint" },
        },
      };
      const otp = {
        ...owner("transit-otp", { sourceId: "otp", requests: "none" }),
        config,
        manifest: {
          ...owner("transit-otp", { sourceId: "otp", requests: "none" }).manifest,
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
          { ...otp, config: { ...config, endpoint: " " } },
        ]).controlledEngines,
      ).toBeUndefined();
    } finally {
      reset();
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
