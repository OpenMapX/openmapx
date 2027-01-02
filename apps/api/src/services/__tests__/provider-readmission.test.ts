import type { UpstreamRuntime } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  installHostCapabilities,
} from "@openmapx/integration-framework/testing";
import { createRisClient } from "@openmapx/mobility-core/ris-client";
import { expect, it } from "vitest";
import { createDbRisGeocodingService } from "../../../../../integrations/geocoding-db-ris/provider";
import { createEnturTransitProvider } from "../../../../../integrations/transit-entur/provider";
import * as tfl from "../../../../../integrations/transit-tfl/provider";
import {
  createEnturClient,
  createEnturGeocoderSources,
} from "../../../../../packages/entur-client/src/index";
import { allowProviderRequest, installProviderAccess } from "../provider-access";

type Call = { method: string; url: string };
function admits(owner: string, sources: string[], calls: readonly Call[], approved = sources) {
  const dispose = installProviderAccess(() => ({
    ready: true,
    revision: "readmission",
    enabled: new Set([owner]),
    approved: new Set(approved),
    localOnly: false,
    denied: new Set(),
    blocked: new Set(),
  }));
  try {
    return calls.map(({ method, url }) =>
      allowProviderRequest(
        owner,
        new URL(url),
        sources.map((sourceId) => ({ sourceId })),
        false,
        { method: method.startsWith("post") ? "POST" : "GET", hasBody: method.startsWith("post") },
      ),
    );
  } finally {
    dispose();
  }
}
const upstreamRuntime = {
  admitSharedRequest: async () => ({ allowed: true, remaining: 1 }),
  deferSharedRequests: async () => undefined,
} as unknown as UpstreamRuntime;
const quiet = (work: Promise<unknown>) => work.catch(() => undefined);

it("admits every read of the TfL client and nothing else on its host", async () => {
  const http = fakeHttpClient(() => ({ status: 200, headers: {}, body: "[]" }));
  const access = tfl.createTflAccess(
    installHostCapabilities(createMockIntegrationContext({ http, config: { apiKey: "fixture" } }), {
      upstreamRuntime,
    }),
  );
  await quiet(tfl.getStops(access, 51.5, -0.12, 500));
  await quiet(tfl.getStop(access, "tfl:940GZZLUVIC"));
  await quiet(tfl.searchByName(access, "King's Cross / St Pancras", 5));
  await quiet(tfl.getRouteAlerts(access, "tfl:victoria"));
  await quiet(tfl.getRouteStopSequence(access, "tfl:victoria"));
  await quiet(tfl.getStopAlerts(access, "tfl:940GZZLUVIC"));
  await quiet(tfl.getDepartures(access, "tfl:940GZZLUVIC", 5));
  const paths = http.calls.map(({ url }) => new URL(url).pathname);
  expect(paths).toEqual(
    expect.arrayContaining([
      "/StopPoint",
      "/StopPoint/940GZZLUVIC",
      "/StopPoint/Search/King's%20Cross%20%2F%20St%20Pancras",
      "/Line/victoria/Status",
      "/StopPoint/940GZZLUVIC/Arrivals",
      "/StopPoint/940GZZLUVIC/Disruption",
    ]),
  );
  expect(paths.some((path) => path.includes("/Route/Sequence/"))).toBe(true);
  expect(admits("transit-tfl", ["tfl"], http.calls)).toEqual(http.calls.map(() => true));
  expect(
    admits(
      "transit-tfl",
      ["tfl"],
      [
        { method: "get", url: "https://api.tfl.gov.uk/Journey/JourneyResults/a/to/b" },
        { method: "post", url: "https://api.tfl.gov.uk/StopPoint" },
      ],
    ),
  ).toEqual([false, false]);
});

it("admits the DB station reads, but not another DB product with the same key", async () => {
  const http = fakeHttpClient(() => ({ stopPlaces: [{ evaNumber: "8011160" }] }));
  const service = createDbRisGeocodingService(
    createRisClient({ clientId: "id", apiKey: "key" }, http),
  );
  await quiet(service.geocode("Berlin Hbf / S-Bahn"));
  await quiet(service.reverseGeocode(52.5, 13.4));
  expect(http.calls.length).toBeGreaterThanOrEqual(2);
  const station = "https://apis.deutschebahn.com/db/apis/ris-stations/v1";
  const calls = [
    ...http.calls,
    ...[
      "/stop-places/8011160",
      "/platforms/8011160",
      "/connecting-times/8011160",
      "/local-services/by-key?keyType=EVA&key=8011160",
    ].map((path) => ({ method: "get", url: station + path })),
  ];
  expect(admits("geocoding-db-ris", ["db-ris-stations"], calls)).toEqual(calls.map(() => true));
  expect(
    admits(
      "geocoding-db-ris",
      ["db-ris-stations"],
      [
        { method: "post", url: "https://apis.deutschebahn.com/db/apis/ris-routing/v2/multimodal" },
        {
          method: "get",
          url: "https://apis.deutschebahn.com/db/apis/ris-maps/v2/journey-positions/",
        },
      ],
    ),
  ).toEqual([false, false]);
});

it("admits what Entur's transit adapter asks, each product under its own approval", async () => {
  const stop = {
    id: "NSR:StopPlace:337",
    name: { value: "Oslo S", lang: "nor" },
    centroid: { location: { latitude: 59.91, longitude: 10.75 } },
    tariffZones: {
      tariffZoneRef: [{ ref: "RUT:FareZone:4" }, { ref: "RUT:TariffZone:1" }],
    },
    topographicPlaceRef: { ref: "KVE:TopographicPlace:0301" },
  };
  const http = fakeHttpClient(({ url }) => {
    const { pathname } = new URL(url);
    const body = pathname.startsWith("/stop-places")
      ? pathname.endsWith("/children") || pathname.endsWith("/parkings")
        ? []
        : stop
      : { data: {} };
    return { status: 200, headers: {}, body: JSON.stringify(body) };
  });
  const sourceIds = {
    journeyPlanner: "entur-journey-planner",
    vehicles: "entur-vehicles",
    geocoder: "entur-geocoder",
    nsr: "entur-nsr",
  };
  const isSourceAllowed = async () => true;
  const contributors = { "entur-geocoder": [], "entur-geocoder-nsr": [] };
  const client = createEnturClient({
    http,
    upstreamRuntime,
    config: {},
    sourceIds,
    contributors,
    isSourceAllowed,
  });
  const entur = createEnturTransitProvider(client, new AbortController().signal, {
    geocoderSources: createEnturGeocoderSources({ contributors, isSourceAllowed }),
  });
  await quiet(entur.isEnturTransitAvailable());
  await quiet(entur.searchByName("Oslo S"));
  await quiet(entur.getStopInfrastructure("entur:NSR:StopPlace:337"));
  const paths = http.calls.map(({ url }) => decodeURIComponent(new URL(url).pathname));
  expect(paths).toEqual(
    expect.arrayContaining([
      "/journey-planner/v3/graphql",
      "/realtime/v2/vehicles/graphql",
      "/geocoder/v3/autocomplete",
      "/stop-places/v1/read/stop-places/NSR:StopPlace:337",
      "/stop-places/v1/read/fare-zones/RUT:FareZone:4",
      "/stop-places/v1/read/topographic-places/KVE:TopographicPlace:0301",
    ]),
  );
  // The register no longer serves tariff zones, and its refusal failed the whole stop.
  expect(paths.some((path) => path.includes("tariff-zones"))).toBe(false);
  const sources = [...Object.values(sourceIds), "entur-geocoder-nsr"];
  const own = Object.values(sourceIds);
  expect(admits("transit-entur", sources, http.calls, own)).toEqual(http.calls.map(() => true));
  const withoutVehicles = own.filter((id) => id !== "entur-vehicles");
  expect(admits("transit-entur", sources, http.calls, withoutVehicles)).toEqual(
    http.calls.map(({ url }) => !url.includes("/vehicles/")),
  );
  const planner = "https://api.entur.io/journey-planner/v3/graphql";
  expect(
    admits("transit-entur", sources, [
      { method: "get", url: planner },
      { method: "post", url: `${planner}?debug=1` },
      { method: "post", url: "https://api.entur.io/mobility/v2/graphql" },
    ]),
  ).toEqual([false, false, false]);
  expect(
    admits(
      "live-transit-entur",
      ["entur-live-situations", "entur-live-vehicles"],
      [
        { method: "post", url: planner },
        { method: "post", url: "https://api.entur.io/realtime/v2/vehicles/graphql" },
      ],
    ),
  ).toEqual([true, true]);
});
