import { describe, expect, it, vi } from "vitest";
import { privacyRecipients } from "./privacy-recipients";
import { installProviderAccess } from "./provider-access";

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
  it("includes custom trip planning endpoints but omits link-only and build-time credits", () => {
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
    expect(result.recipients).toEqual([{ id: "transit-otp", sources: ["otp"] }]);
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
