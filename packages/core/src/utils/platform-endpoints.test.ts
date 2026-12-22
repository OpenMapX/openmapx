import { describe, expect, it } from "vitest";
import {
  isPlatformEndpointId,
  isPlatformOrderedCapability,
  platformEndpointServiceId,
  providerHostname,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "./platform-endpoints";

it("strips only terminal DNS root dots, including long runs", () => {
  const dots = ".".repeat(2048);
  expect(providerHostname(new URL(`https://PHOTON.KOMOOT.IO${dots}/`))).toBe("photon.komoot.io");
  expect(providerHostname(new URL(`https://example${dots}org/`))).toBe(`example${dots}org`);
});

describe("resolvePlatformEndpoint", () => {
  it("ranks the self-hosted service, the integration setting, then the operator URL", () => {
    const env = { NOMINATIM_URL: "https://nominatim.operator.example" };
    const setting = "http://nominatim.lan:8080/";

    expect(
      resolvePlatformEndpoint(
        "nominatim",
        { selfHostedUrl: "http://nominatim:8080", configuredUrl: setting },
        env,
      ),
    ).toEqual({ url: "http://nominatim:8080", source: "service" });
    expect(resolvePlatformEndpoint("nominatim", { configuredUrl: setting }, env)).toEqual({
      url: "http://nominatim.lan:8080",
      source: "setting",
    });
    expect(resolvePlatformEndpoint("nominatim", { configuredUrl: "  " }, env)).toEqual({
      url: "https://nominatim.operator.example",
      source: "operator",
    });
    expect(resolvePlatformEndpoint("nominatim", {}, {})).toBeNull();
  });

  it("takes the operator's Overpass URL without its API route or trailing slashes", () => {
    expect(
      resolvePlatformEndpoint(
        "overpass",
        { selfHostedUrl: null },
        {
          OVERPASS_CONTROLLED_ENDPOINT: "https://overpass.example.org",
          OVERPASS_URL: " https://overpass.example.org/api/interpreter// ",
        },
      ),
    ).toEqual({ url: "https://overpass.example.org", source: "operator" });
  });

  it("ignores a render-baked internal engine URL once the registry owns an empty engine list", () => {
    const baked = {
      OVERPASS_URL: "http://openmapx-overpass:80",
      OPENMAPX_OSM_QUERY_ENGINES: "overpass:80",
    };
    try {
      // Before the registry: the seed's engine answers.
      expect(resolvePlatformEndpoint("overpass", {}, baked)).toEqual({
        url: "http://openmapx-overpass:80",
        source: "service",
      });
      // The only engine was disabled in-process.
      setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
      expect(resolvePlatformEndpoint("overpass", {}, baked)).toBeNull();
      expect(
        resolvePlatformEndpoint(
          "overpass",
          {},
          {
            OVERPASS_URL: "http://openmapx-regol-server:8080/api/interpreter",
            OPENMAPX_OSM_QUERY_ENGINES: "regol-server:8080",
          },
        )?.source,
      ).toBeUndefined();
      // An operator's own instance, even on the stack network under an
      // internal-looking alias, and other endpoints' internal URLs still count.
      expect(
        resolvePlatformEndpoint(
          "overpass",
          {},
          {
            OVERPASS_CONTROLLED_ENDPOINT: "http://overpass.lan:80",
            OVERPASS_URL: "http://overpass.lan:80",
          },
        ),
      ).toEqual({ url: "http://overpass.lan:80", source: "operator" });
      expect(
        resolvePlatformEndpoint(
          "overpass",
          {},
          {
            OVERPASS_CONTROLLED_ENDPOINT: "http://openmapx-overpass-ext:12345",
            OVERPASS_URL: "http://openmapx-overpass-ext:12345",
            OPENMAPX_OSM_QUERY_ENGINES: "",
          },
        ),
      ).toEqual({ url: "http://openmapx-overpass-ext:12345", source: "operator" });
      expect(
        resolvePlatformEndpoint(
          "nominatim",
          {},
          { NOMINATIM_URL: "http://openmapx-nominatim:8080" },
        )?.source,
      ).toBe("operator");
    } finally {
      setOsmQueryEngineState(null);
    }
  });

  it("names the capabilities whose providers the platform orders itself", () => {
    expect(isPlatformOrderedCapability("osm-query")).toBe(true);
    expect(isPlatformOrderedCapability("geocoder")).toBe(false);
  });

  it("has no self-hosted MOTIS unless one is configured, and a public Transitous", () => {
    expect(resolvePlatformEndpoint("motis", {}, {})).toBeNull();
    expect(resolvePlatformEndpoint("motis", {}, { MOTIS_URL: "http://motis.lan:8080" })).toEqual({
      url: "http://motis.lan:8080",
      source: "operator",
    });
    expect(resolvePlatformEndpoint("transitous", {}, {})).toEqual({
      url: "https://api.transitous.org",
      source: "default",
    });
  });

  it("ignores a non-string integration setting", () => {
    expect(resolvePlatformEndpoint("transitous", { configuredUrl: 42 }, {})?.source).toBe(
      "default",
    );
  });

  it("knows only the endpoints the contract names, and which service self-hosts each", () => {
    const ids = ["overpass", "nominatim", "photon", "pelias", "osrm", "valhalla", "motis"];
    expect([...ids, "transitous"].every(isPlatformEndpointId)).toBe(true);
    expect(isPlatformEndpointId("geoserver")).toBe(false);
    expect(platformEndpointServiceId("motis")).toBe("motis");
    expect(platformEndpointServiceId("transitous")).toBeNull();
  });
});

it.each([
  "",
  "  ",
  "not a URL",
  "ftp://unknown",
  "https://a:b@example.org",
  "https://geo.test?key=ignored",
  "https://Nominatim.openstreetmap.org.:443/s",
  "https://photon.komoot.io.",
  "https://router.project-osrm.org",
  "https://lz4.overpass-api.de",
  "https://overpass.private.coffee",
  "https://overpass.kumi.systems",
])("rejects invalid and public demo URLs across platform endpoints: %s", (url) => {
  for (const id of ["photon", "nominatim", "osrm", "overpass"] as const) {
    expect(resolvePlatformEndpoint(id, { configuredUrl: url }, {})).toBeNull();
  }
});
