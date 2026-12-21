import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { describe, expect, it, vi } from "vitest";
import {
  defaultGeocodingOrder,
  resolveIntegrationPlatformEndpoint,
  resolvePhotonEndpoints,
} from "../platform-endpoints";
import { createMockIntegrationContext } from "../testing";

describe("integration platform endpoint bridge", () => {
  it("resolves integration keys and enabled required services", () => {
    const integration = {
      manifest: { endpointConfigKeys: { motis: "customEndpoint" } },
      config: { customEndpoint: "http://config.example" },
    };
    const env = { MOTIS_URL: "http://env.example:9000" };
    const required = vi.fn(() => ({ url: "http://motis.registry:8080", enabled: true }));
    expect(resolveIntegrationPlatformEndpoint(integration, required, "motis", env)).toEqual({
      url: "http://motis.registry:8080",
      source: "service",
    });
    expect(required).toHaveBeenCalledWith("motis");
    expect(
      resolveIntegrationPlatformEndpoint(
        integration,
        () => ({ url: "http://disabled", enabled: false }),
        "motis",
        env,
      ),
    ).toEqual({
      url: "http://config.example",
      source: "setting",
    });
    const bare = { ...integration, config: {} };
    expect(resolveIntegrationPlatformEndpoint(bare, () => null, "motis", env)).toEqual({
      url: "http://env.example:9000",
      source: "operator",
    });
    expect(resolveIntegrationPlatformEndpoint(bare, () => null, "motis", {})).toBeNull();
  });
});

it("harness and bridge resolve capability endpoints from the holder without requiredService", () => {
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: [{ serviceId: "regol-server", url: "http://openmapx-regol-server:8080" }],
    allowPublicOverpass: false,
  });
  try {
    const required = vi.fn(() => ({ url: "http://stale", enabled: true }));
    const expected = { url: "http://openmapx-regol-server:8080", source: "service" };
    expect(
      resolveIntegrationPlatformEndpoint({ manifest: {}, config: {} }, required, "overpass"),
    ).toEqual(expected);
    expect(required).not.toHaveBeenCalled();
    expect(createMockIntegrationContext().resolvePlatformEndpoint("overpass")).toEqual(expected);
  } finally {
    setOsmQueryEngineState(null);
  }
});

describe("search endpoint admission", () => {
  const absent = () => null;
  const local = (id: string) =>
    id === "tachyon" ? { enabled: true, url: "http://tachyon:8789" } : null;
  const endpoint = "https://api.overpass.ch/v1/geocode";
  const config = {
    overpassChMode: "primary",
    overpassChPlan: "paid-approved",
    overpassChKey: "fixture",
  };

  it("represents no provider and Tachyon alone without a hosted fallback", () => {
    expect(defaultGeocodingOrder()).toEqual([]);
    expect(resolvePhotonEndpoints({}, absent, {})).toEqual([]);
    expect(
      resolveIntegrationPlatformEndpoint(
        { manifest: { id: "geocoding-photon" }, config: {} },
        absent,
        "photon",
        {},
      ),
    ).toBeNull();
    expect(resolvePhotonEndpoints({}, local, {}).map((e) => e.sourceId)).toEqual(["tachyon"]);
    expect(resolvePhotonEndpoints(config, local, {}).map((e) => e.sourceId)).toEqual([
      "overpass-ch-geocoding",
    ]);
    for (const overpassChMode of ["manual", "outage"]) {
      const backup = { ...config, overpassChMode };
      expect(resolvePhotonEndpoints(backup, local, {}).map((e) => e.sourceId)).toEqual(["tachyon"]);
      expect(resolvePhotonEndpoints(backup, absent, {})).toEqual([]);
    }
  });

  it("binds paid Photon access to its exact HTTPS product and a separate key", () => {
    expect(resolvePhotonEndpoints(config, absent, {})).toEqual([
      {
        url: endpoint,
        source: "setting",
        sourceId: "overpass-ch-geocoding",
        rejectRedirects: true,
      },
    ]);
    for (const invalid of [
      { overpassChPlan: undefined },
      { overpassChKey: "" },
      { overpassChKey: "a\nb" },
      { overpassChMode: "off" },
    ]) {
      expect(resolvePhotonEndpoints({ ...config, ...invalid }, absent, {})).toEqual([]);
    }
  });

  it("binds operator control to a single destination", () => {
    const controlledEndpoint = "https://search.example.local/geo";
    expect(
      resolvePhotonEndpoints({ controlledEndpoint }, absent, { PHOTON_URL: controlledEndpoint })[0]
        ?.url,
    ).toBe(controlledEndpoint);
    expect(
      resolvePhotonEndpoints({ controlledEndpoint }, absent, {
        PHOTON_URL: `${controlledEndpoint}/changed`,
      }),
    ).toEqual([]);
    expect(resolvePhotonEndpoints({ controlledEndpoint: endpoint, endpoint }, absent, {})).toEqual(
      [],
    );
  });
});
