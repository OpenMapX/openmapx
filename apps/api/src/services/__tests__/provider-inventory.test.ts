import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { installScopedRequestGuard } from "@openmapx/core/http/fetchJson";
import {
  createNoopLogger,
  createPassthroughCache,
  fakeHttpClient,
} from "@openmapx/integration-framework/testing";
import { expect, it, vi } from "vitest";
import { searchNextbike } from "../../../../../integrations/bike-sharing/providers/nextbike-client";
import { loadStations } from "../../../../../packages/noaa-coops-data/stations";
import { allowProviderRequest, installProviderAccess } from "../provider-access";
import { supportsOperation } from "../provider-operations";
import { localOrLink } from "../provider-policy";

// Public credits, data-only sources, separately configured destinations and
// unqualified services without their own hosted rule. A new source needs a
// dispatch fixture or an explicit place here. This list never grants access.
const noHostedRule = {
  "bike-sharing": ["citybikes", "db-bike", "donkey", "entur-mobility", "gbfs"],
  "car-sharing": [
    "be-cambio",
    "be-coopstroom",
    "be-degage",
    "ca-communauto",
    "de-cambio",
    "de-nw-bielefeld",
    "de-nw-wuppertal",
    "de-stadtteilauto",
    "entur-mobility",
    "gbfs",
  ],
  "food-delivery": ["ubereats"],
  "geocoding-db-ris": ["db-ris-stations"],
  "geocoding-entur": [
    "entur-geocoder",
    "entur-geocoder-custom-poi",
    "entur-geocoder-kartverket-addresses",
    "entur-geocoder-kartverket-place-names",
    "entur-geocoder-nsr",
    "entur-geocoder-osm",
  ],
  "geocoding-photon": ["komoot"],
  "knowledge-marine-weather": [
    "open-meteo-marine",
    "open-meteo-marine-mfwam",
    "open-meteo-marine-smoc",
  ],
  "knowledge-ourairports": ["ourairports"],
  "live-transit-db-ris": ["db-ris-maps"],
  "live-transit-entur": ["entur-live-situations", "entur-live-vehicles"],
  "live-transit-siri-sx-ch": ["opentransportdata-ch-siri-sx"],
  "map-details": ["osm-street-detail"],
  "overlay-hiking": ["waymarked-trails"],
  "overlay-ourairports": ["ourairports"],
  "overlay-winter-sports": ["opensnowmap"],
  "ride-gofs": [
    "ca-taxi-montreal",
    "gofs",
    "gofs-custom-1",
    "gofs-custom-2",
    "gofs-custom-3",
    "gofs-registry",
  ],
  "ride-partner": ["karhoo", "yango"],
  "routing-valhalla": ["stadia-maps"],
  "scooter-sharing": ["de-nw-mobidrom-scooter", "entur-mobility", "felyx", "gbfs"],
  "transit-dynamic-registry": [
    "digitransit",
    "peatus",
    "regional-operators",
    "stadtnavi",
    "torino",
    "trufi",
  ],
  "transit-entur": [
    "entur-geocoder",
    "entur-geocoder-nsr",
    "entur-journey-planner",
    "entur-nsr",
    "entur-vehicles",
  ],
  "transit-mobility-database": ["mobilitydatabase"],
  "transit-opentransportdata-ch": [
    "opentransportdata-ch-formation",
    "opentransportdata-ch-go-realtime",
    "opentransportdata-ch-go-siri-sx",
    "opentransportdata-ch-gtfs-rt",
    "opentransportdata-ch-gtfs-sa",
    "opentransportdata-ch-gtfs-static",
    "opentransportdata-ch-master-data",
    "opentransportdata-ch-occupancy-forecast",
    "opentransportdata-ch-ojp",
    "opentransportdata-ch-ojp-fare",
    "opentransportdata-ch-ojp-geometry-osm",
    "opentransportdata-ch-siri-sx",
  ],
  "transit-ris-routing": ["db-ris-routing"],
  "transit-tfl": ["tfl"],
  "weather-met-norway": ["met-norway"],
  "weather-open-meteo": ["open-meteo"],
  "weather-open-meteo-air-quality": ["open-meteo-air-quality"],
};

it("accounts for every shipped source outside local and link-only credits", () => {
  const root = join(import.meta.dirname, "../../../../../integrations");
  const uncovered: Record<string, string[]> = {};
  for (const dir of readdirSync(root)) {
    const file = join(root, dir, "manifest.json");
    if (dir.startsWith("_") || !existsSync(file)) continue;
    const owner = JSON.parse(readFileSync(file, "utf8"));
    for (const source of owner.dataSources ?? []) {
      if (localOrLink(owner, source) || supportsOperation(owner.id, source.sourceId)) continue;
      const ids = uncovered[owner.id] ?? [];
      ids.push(source.sourceId);
      uncovered[owner.id] = ids;
    }
  }
  for (const ids of Object.values(uncovered)) ids.sort();
  expect(uncovered).toEqual(noHostedRule);
});

it("keeps OpenTripPlanner restricted to managed or confirmed operator endpoints", () => {
  const id = "transit-otp";
  const source = { sourceId: "otp" };
  expect(localOrLink({ id }, source)).toBe(true);
  const dispose = installProviderAccess(() => ({
    ready: true,
    revision: "otp",
    enabled: new Set([id]),
    approved: new Set([source.sourceId]),
    localOnly: false,
    denied: new Set(),
    blocked: new Set(),
  }));
  try {
    const url = new URL("https://planner.example.org/otp/gtfs/v1");
    const request = { method: "POST", hasBody: true };
    expect(allowProviderRequest(id, url, [source], false, request)).toBe(false);
    expect(allowProviderRequest(id, url, [source], true, request)).toBe(true);
  } finally {
    dispose();
  }
});

it("checks actual Nextbike and NOAA acquisition URLs, including each station type", async () => {
  const enabled = new Set(["bike-sharing", "knowledge-noaa-tides", "overlay-nautical"]);
  const approved = new Set(["nextbike", "noaa-co-ops"]);
  const dispose = installProviderAccess(() => ({
    ready: true,
    revision: "inventory",
    enabled,
    approved,
    localOnly: false,
    denied: new Set(),
    blocked: new Set(),
  }));
  const release = installScopedRequestGuard((url, method) =>
    allowProviderRequest("bike-sharing", url, [{ sourceId: "nextbike" }], false, { method }),
  );
  const fetch = vi.fn(async () => Response.json({ countries: [] }));
  vi.stubGlobal("fetch", fetch);
  try {
    const bounds = { west: 0, east: 1, south: 0, north: 1 };
    await searchNextbike(bounds, createPassthroughCache());
    approved.delete("nextbike");
    await expect(searchNextbike(bounds, createPassthroughCache())).rejects.toThrow(
      "not authorized",
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    const http = fakeHttpClient(() => ({ stations: [] }));
    await loadStations(http, createPassthroughCache(), createNoopLogger(), [
      "water-level",
      "currents",
      "currents-predictions",
      "tide-predictions",
    ]);
    expect(http.calls).toHaveLength(4);
    for (const call of http.calls) {
      expect(call.method).toBe("get");
      const url = new URL(call.url);
      for (const [k, v] of Object.entries(call.options?.params ?? {}))
        url.searchParams.set(k, String(v));
      for (const owner of ["knowledge-noaa-tides", "overlay-nautical"]) {
        const admit = (target: URL) =>
          allowProviderRequest(owner, target, [{ sourceId: "noaa-co-ops" }], false);
        expect(admit(url)).toBe(true);
        const changed = new URL(url);
        changed.searchParams.set("type", "other");
        expect(admit(changed)).toBe(false);
      }
    }
  } finally {
    release();
    dispose();
    vi.unstubAllGlobals();
  }
});
