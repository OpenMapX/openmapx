import {
  checkScopedRequest,
  fetchJson,
  installScopedRequestGuard,
} from "@openmapx/core/http/fetchJson";
import type { IntegrationContext, TransitProvider } from "@openmapx/integration-framework";
import { fakeHttpClient } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TRANSPORT_APIS_GITHUB_TREE_URL,
  TRANSPORT_APIS_JSDELIVR_CDN_BASE,
  TRANSPORT_APIS_JSDELIVR_PKG_URL,
  TRANSPORT_APIS_RAW_BASE,
} from "../../../../../integrations/transit-dynamic-registry/pin";
import { createMbtaClient } from "../../../../../integrations/transit-mbta/client";
import { createMbtaProvider } from "../../../../../integrations/transit-mbta/provider";
import exactTrip from "../../../../../integrations/transit-motis/__tests__/fixtures/re1-26839-transitous-trip.json";
import { setupCloud } from "../../../../../integrations/transit-motis/cloud";
import { createTransitousInstance } from "../../../../../integrations/transit-motis/instances";
import { isAllowedHost } from "../../routes/image-hosts";
import type { RequestFacts } from "../../utils/integration-http-transport";
import {
  acceptRemoteCatalogue,
  admitRemote,
  allowProviderRequest,
  completeDiscovery,
  enterProviderRequest,
  hostedSourceAllowed,
  installProviderAccess,
  policyChanged,
  providerNamespace,
} from "../provider-access";
import {
  activateBinding,
  type RemoteBinding,
  resolveRemoteBinding,
} from "../remote-service-binding";
import { createRedisUpstreamRuntime } from "../upstream-runtime";

function fixture() {
  const snapshot = {
    revision: "one",
    ready: true,
    localOnly: false,
    denied: new Set<string>(),
    approved: new Set<string>(),
    enabled: new Set(["photos-flickr"]),
    blocked: new Set<string>(),
  };
  const dispose = installProviderAccess(() => snapshot);
  return { snapshot, dispose };
}
afterEach(() => vi.unstubAllGlobals());
describe("provider access at dispatch", () => {
  it("admits the MBTA client's generated reads, including elevator and escalator lookups", async () => {
    const { snapshot, dispose } = fixture();
    const owner = "transit-mbta";
    const check = (url: URL, method = "GET") =>
      allowProviderRequest(owner, url, [{ sourceId: "mbta" }], false, { method });
    const http = fakeHttpClient(({ url }) =>
      new URL(url).pathname === "/stops/70067"
        ? {
            data: {
              type: "stop",
              id: "70067",
              attributes: { name: "Harvard", latitude: 42.36, longitude: -71.06 },
            },
          }
        : { data: [] },
    );
    const provider = createMbtaProvider(
      createMbtaClient({
        apiKey: "fixture",
        http,
        signal: new AbortController().signal,
        isSourceAllowed: async () => true,
        upstreamRuntime: createRedisUpstreamRuntime(
          { get: async () => null, set: async () => null, eval: async () => [1, "999"] },
          { namespace: "test", integrationId: owner },
        ),
      }),
    );
    try {
      snapshot.enabled.add(owner);
      snapshot.approved.add("mbta");
      await provider.probe();
      await provider.getStops(42.36, -71.06, 500);
      await provider.getStop("mb:70067");
      await provider.getDepartures("mb:70067", 10);
      await provider.getVehiclePositions("mb:Red");
      await provider.getAlerts({ stopId: "mb:70067" });
      await provider.getAlerts({ routeId: "mb:Red" });
      await provider.getFacilities("mb:70067");
      const targets = http.calls.map((call) => new URL(call.url));
      expect(targets.at(-1)?.searchParams.get("filter[type]")).toBe("ELEVATOR,ESCALATOR");
      for (const target of targets) {
        expect(check(target), target.pathname).toBe(true);
        expect(check(target, "POST")).toBe(false);
      }
      expect(check(new URL("https://api-v3.mbta.com/facilities/other"))).toBe(false);
      snapshot.approved.clear();
      expect(check(new URL("https://api-v3.mbta.com/facilities"))).toBe(false);
    } finally {
      dispose();
    }
  });
  it("admits everything the hosted timetable asks as the transit engine", async () => {
    const { snapshot, dispose } = fixture();
    const http = fakeHttpClient(({ url }) => (url.includes("/api/v6/trip?") ? exactTrip : {}));
    let provider: TransitProvider | undefined;
    setupCloud(
      {
        http,
        registerTransitProvider: (registered: TransitProvider) => {
          provider = registered;
        },
      } as unknown as IntegrationContext,
      createTransitousInstance({ transitousUrl: "https://api.transitous.org", http }),
      "primary",
    );
    const [leg] = exactTrip.legs;
    const at = { lat: 50.94, lng: 6.96 };
    const queryTime = "2026-11-06T20:00:00Z";
    const lookups: Record<string, () => Promise<unknown> | undefined> = {
      "/api/v6/map/stops": () => provider?.getStopsInBbox?.([6.9, 50.9, 7, 51]),
      "/api/v1/geocode": () => provider?.searchStopsByName?.("Köln"),
      "/api/v6/stoptimes": () => provider?.getDepartures?.("mo:a", 60),
      "/api/v6/plan": () => provider?.planTrip?.({ from: at, to: { lat: 50.77, lng: 6.09 } }),
      "/api/v6/trip": () => provider?.getVehicleJourney?.("mo:a"),
      "/api/v6/map/trips": () => provider?.getVehicleRadar?.([6.9, 50.9, 7, 51]),
      "/api/v1/rentals": () => provider?.refreshRentalFormFactors?.(),
      "/api/debug/transfers": () => provider?.getStopTransfers?.("mo:a"),
      "/api/v6/one-to-all": () =>
        provider?.getReachabilitySurface?.({
          origin: at,
          queryTime,
          direction: "depart-at",
          thresholdsMinutes: [15],
          walkProfileId: "foot-1.2-cap-900-v1",
        }),
      "/api/v6/refresh-itinerary": () =>
        provider?.resolveTrip?.({
          reference: {
            datasetEpoch: "",
            legs: [
              {
                tripId: `mo:${leg?.tripId}`,
                fromStopId: `mo:${leg?.from.stopId}`,
                toStopId: `mo:${leg?.to.stopId}`,
                scheduledDeparture: leg?.from.scheduledDeparture ?? "",
                scheduledArrival: leg?.to.scheduledArrival ?? "",
              },
            ],
          },
        }),
    };
    try {
      snapshot.enabled.add("transit-motis");
      const allowed = (call: { url: string; method: string }) =>
        allowProviderRequest(
          "transit-motis",
          new URL(call.url),
          [{ sourceId: "transitous" }],
          false,
          { method: call.method.startsWith("post") ? "POST" : "GET", hasBody: "body" in call },
        );
      for (const [path, lookup] of Object.entries(lookups)) {
        http.calls.length = 0;
        await lookup()?.catch(() => null);
        const paths = http.calls.map((call) => new URL(call.url).pathname);
        expect(paths, path).toContain(path);
        snapshot.approved.clear();
        expect(http.calls.some(allowed), path).toBe(false);
        snapshot.approved.add("transitous");
        expect(http.calls.every(allowed), path).toBe(true);
      }
      const planByPost = {
        url: "https://api.transitous.org/api/v6/plan",
        method: "post",
        body: {},
      };
      expect(allowed(planByPost)).toBe(false);
    } finally {
      dispose();
    }
  });
  it("a shared host does not grant another photo source or a tile relay", () => {
    const { snapshot, dispose } = fixture();
    try {
      const flickr = new URL("https://live.staticflickr.com/image.jpg");
      expect(isAllowedHost(flickr)).toBe(false);
      snapshot.approved.add("flickr");
      expect(isAllowedHost(flickr)).toBe(false);
      snapshot.denied.add("flickr");
      expect(isAllowedHost(flickr)).toBe(false);
      for (const host of [
        "photos.app.goo.gl",
        "tile.openstreetmap.org",
        "photos.google.com",
        "lh3.googleusercontent.com",
      ])
        expect(isAllowedHost(new URL(`https://${host}`))).toBe(false);
      snapshot.localOnly = true;
      snapshot.denied.clear();
      expect(isAllowedHost(flickr)).toBe(false);
    } finally {
      dispose();
    }
  });
  it("blocks mixed, unready, revoked, misidentified and local-only operations", () => {
    const { snapshot, dispose } = fixture();
    try {
      const sources = [
        { sourceId: "x", url: "https://x.example" },
        { sourceId: "y", url: "https://y.example" },
      ];
      const allow = (host: string, local = false) =>
        allowProviderRequest("sample", new URL(`https://${host}`), sources, local);
      snapshot.enabled.add("transit-motis");
      snapshot.enabled.add("sample");
      snapshot.approved.add("transitous");
      const transit = (origin: string) =>
        allowProviderRequest("transit-motis", new URL(origin), [{ sourceId: "transitous" }], false);
      expect(transit("https://api.transitous.org.")).toBe(false);
      expect(transit("https://api.transitous.org/gtfs/foo")).toBe(false);
      expect(transit("https://api.transitous.org/api/v6/plan")).toBe(true);
      snapshot.approved.add("y");
      expect(allow("other.example")).toBe(false);
      snapshot.denied.add("x");
      expect(allow("x.example")).toBe(false);
      expect(allow("api.y.example")).toBe(false);
      // A credit alone is never permission to contact its publisher.
      expect(allow("y.example")).toBe(false);
      expect(allow("other.example")).toBe(false);
      expect(allow("PHOTON.KOMOOT.IO.", true)).toBe(false);
      expect(allow("api.overpass.ch", true)).toBe(false);
      snapshot.localOnly = true;
      expect(allow("api.y.example")).toBe(false);
      expect(allow("service", true)).toBe(true);
      snapshot.ready = false;
      snapshot.localOnly = false;
      expect(allow("api.y.example")).toBe(false);
    } finally {
      dispose();
    }
  });
  it("restricts review uploads to the approved, active Mangrove provider and exact endpoint", () => {
    const { snapshot, dispose } = fixture();
    const upload = "https://upload.mangrove.reviews/";
    const allow = (url = upload, id = "reviews-mangrove", sourceId = "mangrove") =>
      allowProviderRequest(id, new URL(url), [{ sourceId }], false, { method: "PUT" });
    try {
      snapshot.enabled.add("reviews-mangrove");
      snapshot.approved.add("mangrove-signer");
      expect(allow()).toBe(false);
      snapshot.approved.add("mangrove");
      expect(allow()).toBe(true);
      expect(allow(upload, "other")).toBe(false);
      expect(allow(upload, "reviews-mangrove", "mangrove-signer")).toBe(false);
      for (const url of [
        `${upload}other`,
        `${upload}?other=1`,
        "http://upload.mangrove.reviews/",
        "https://files.mangrove.reviews/",
      ])
        expect(allow(url)).toBe(false);
      snapshot.localOnly = true;
      expect(allow()).toBe(false);
      snapshot.localOnly = false;
      snapshot.enabled.clear();
      expect(allow()).toBe(false);
    } finally {
      dispose();
    }
  });

  it("binds paid accounts to the operation, source and exact host", () => {
    const { snapshot, dispose } = fixture();
    try {
      const allowed = (url: string) =>
        allowProviderRequest(
          "routing-valhalla",
          new URL(url),
          [{ sourceId: "overpass-ch-routing" }],
          false,
          { method: "POST" },
        );
      expect(allowed("https://api.overpass.ch/v1/routing/route")).toBe(false);
      snapshot.enabled.add("routing-valhalla");
      snapshot.approved.add("overpass-ch-routing");
      expect(allowed("https://api.overpass.ch/v1/routing/route")).toBe(true);
      expect(allowed("https://api.overpass.ch/v1/geocode/api")).toBe(false);
      expect(allowed("https://api.overpass.ch./v1/routing/route")).toBe(false);
      snapshot.denied.add("overpass-ch-routing");
      expect(allowed("https://api.overpass.ch/v1/routing/route")).toBe(false);
    } finally {
      dispose();
    }
  });
  it("cannot reuse a late result in a new revision", async () => {
    const { snapshot, dispose } = fixture();
    try {
      await new Promise<void>((resolve, reject) =>
        enterProviderRequest(() => {
          void Promise.resolve()
            .then(() => {
              snapshot.revision = "two";
              expect(policyChanged()).toBe(true);
              expect(hostedSourceAllowed("x")).toBe(false);
              expect(providerNamespace()).toBe("one");
            })
            .then(resolve, reject);
        }),
      );
      expect(providerNamespace()).toBe("two");
    } finally {
      dispose();
    }
  });
  it.each(["hotels", "restaurants"])(
    "admits %s to a place's own website only through the reader for it",
    (owner) => {
      const { snapshot, dispose } = fixture();
      const sources = [{ sourceId: "venue-website" }, { sourceId: "openstreetmap" }];
      const allowed = (
        url: string,
        request: Partial<RequestFacts> = { purpose: "venue-website" },
        id = owner,
      ) => allowProviderRequest(id, new URL(url), sources, false, { method: "GET", ...request });
      const website = "https://www.trattoria.example/menu?lang=de";
      try {
        snapshot.enabled.add(owner).add("photos-flickr");
        expect(allowed(website)).toBe(false);
        snapshot.approved.add("venue-website");
        expect(allowed(website)).toBe(true);
        // Without the reader, the approval opens nothing.
        expect(allowed(website, {})).toBe(false);
        expect(allowed(website, { purpose: "venue-website", method: "POST" })).toBe(false);
        expect(allowed(website, { purpose: "venue-website", hasBody: true })).toBe(false);
        expect(allowed(website, undefined, "photos-flickr")).toBe(false);
        for (const url of [
          "http://www.trattoria.example/",
          "https://www.trattoria.example:8443/",
          "https://user@www.trattoria.example/",
          "https://www.trattoria.example./",
          "https://api.transitous.org/api/v6/plan",
          "https://api.overpass.ch/v1/interpreter",
          "https://api.openweathermap.org/data/2.5/weather",
        ])
          expect(allowed(url), url).toBe(false);
        snapshot.localOnly = true;
        expect(allowed(website)).toBe(false);
        snapshot.localOnly = false;
        snapshot.denied.add("venue-website");
        expect(allowed(website)).toBe(false);
      } finally {
        dispose();
      }
    },
  );
  it("checks fixed-host helpers before access and at later destinations", async () => {
    const dispose = installScopedRequestGuard(() => false);
    vi.stubGlobal("fetch", vi.fn());
    try {
      expect(() => checkScopedRequest(new URL("https://other.example"))).toThrow();
      await expect(fetchJson("https://other.example")).rejects.toThrow("not authorized");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});

it.each([
  [
    "bike-sharing",
    "nextbike",
    "https://maps.nextbike.net/maps/nextbike-live.json",
    "https://www.nextbike.de/",
  ],
  [
    "knowledge-noaa-tides",
    "noaa-co-ops",
    "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions&units=english&application=OpenMapX",
    "https://tidesandcurrents.noaa.gov/",
  ],
  [
    "overlay-nautical",
    "noaa-co-ops",
    "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json",
    "https://tidesandcurrents.noaa.gov/",
  ],
] as const)("limits %s acquisition to its actual operation", (id, sourceId, url, credit) => {
  const { snapshot, dispose } = fixture();
  const allow = (target = url as string, method = "GET", owner = id as string) =>
    allowProviderRequest(owner, new URL(target), [{ sourceId, url: credit }], false, { method });
  try {
    snapshot.enabled.add(id);
    snapshot.approved.add(sourceId);
    expect(allow()).toBe(true);
    expect(allow(url, "POST")).toBe(false);
    expect(allow(credit)).toBe(false);
    expect(allow(new URL("/other", url).href)).toBe(false);
    expect(allow(url.replace("https://", "https://other."))).toBe(false);
    snapshot.enabled.add("other");
    expect(allow(url, "GET", "other")).toBe(false);
    snapshot.enabled.delete(id);
    expect(allow()).toBe(false);
    snapshot.enabled.add(id);
    snapshot.ready = false;
    expect(allow()).toBe(false);
  } finally {
    dispose();
  }
});

it("lets NOAA be asked for station data in UTC alone", () => {
  const { snapshot, dispose } = fixture();
  const credit = "https://tidesandcurrents.noaa.gov/";
  const allow = (timeZone: string) =>
    allowProviderRequest(
      "knowledge-noaa-tides",
      new URL(
        `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=9414290&product=predictions&interval=hilo&begin_date=20261224&range=96&datum=MLLW&units=english&time_zone=${timeZone}&format=json&application=OpenMapX`,
      ),
      [{ sourceId: "noaa-co-ops", url: credit }],
      false,
      { method: "GET" },
    );
  try {
    snapshot.enabled.add("knowledge-noaa-tides");
    snapshot.approved.add("noaa-co-ops");
    expect(allow("gmt")).toBe(true);
    expect(allow("lst_ldt")).toBe(false);
  } finally {
    dispose();
  }
});

it.each([
  [
    "knowledge-tides-canada",
    "dfo-iwls",
    "https://api-iwls.dfo-mpo.gc.ca/api/v1/stations?time-series-code=wlp",
  ],
  [
    "knowledge-tides-norway",
    "kartverket-sehavniva",
    "https://vannstand.kartverket.no/tideapi.php?tide_request=stationlist&type=perm&lang=en",
  ],
  ["overlay-hiking", "refuges-info", "https://www.refuges.info/api/bbox?bbox=0,0,1,1"],
  [
    "overlay-environment",
    "sensor-community",
    "https://data.sensor.community/airrohr/v1/filter/box=0,0,1,1&type=SDS011",
  ],
  [
    "overlay-schematic-transit",
    "loom-tiles",
    "https://loom.cs.uni-freiburg.de/tiles/tram/geo/0/0/0.mvt",
  ],
  ["weather-openweathermap", "openweathermap", "https://api.openweathermap.org/data/2.5/weather"],
  ["overlay-weather", "openweathermap", "https://tile.openweathermap.org/map/temp_new/0/0/0.png"],
  ["photos-flickr", "flickr", "https://api.flickr.com/services/rest/"],
  ["photos-wikimedia", "wikimedia", "https://commons.wikimedia.org/w/api.php"],
  [
    "street-level-imagery-mapillary",
    "mapillary",
    "https://tiles.mapillary.com/maps/vtp/mly1_public/2/0/0/0",
  ],
  ["photos-panoramax", "panoramax", "https://api.panoramax.xyz/api/search"],
  ["overlay-weather", "rainviewer", "https://api.rainviewer.com/public/weather-maps.json"],
  ["overlay-satellite", "nasa-gibs", "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/wmts.cgi"],
  ["knowledge-wikidata", "wikidata", "https://www.wikidata.org/w/api.php"],
  ["transit-dynamic-registry", "github", TRANSPORT_APIS_GITHUB_TREE_URL],
  ["transit-dynamic-registry", "github", `${TRANSPORT_APIS_RAW_BASE}/data/at/oebb.json`],
  ["transit-dynamic-registry", "jsdelivr", TRANSPORT_APIS_JSDELIVR_PKG_URL],
  ["transit-dynamic-registry", "jsdelivr", `${TRANSPORT_APIS_JSDELIVR_CDN_BASE}/data/at/oebb.json`],
  [
    "landmark-models-barrelman",
    "barrelman-landmarks",
    "https://landmarks.barrelman.dev/api/v1/latest.json",
  ],
  [
    "landmark-models-open-landmarks",
    "open-landmarks",
    "https://open-landmarks.benmaps.fr/api/v1/preview.json",
  ],
  ["transit-irail", "irail", "https://api.irail.be/v1/stations?format=json&lang=en"],
  ["transit-tfl", "tfl", "https://api.tfl.gov.uk/StopPoint?lat=51.5&lon=-0.1&radius=500&app_key=k"],
  [
    "geocoding-db-ris",
    "db-ris-stations",
    "https://apis.deutschebahn.com/db/apis/ris-stations/v1/stop-places/by-name/Berlin%20Hbf?limit=6",
  ],
  ["geocoding-entur", "entur-geocoder", "https://api.entur.io/geocoder/v3/autocomplete?q=Oslo"],
  ["transit-entur", "entur-geocoder", "https://api.entur.io/geocoder/v3/autocomplete?q=Oslo"],
  [
    "transit-entur",
    "entur-nsr",
    "https://api.entur.io/stop-places/v1/read/stop-places/NSR%3AStopPlace%3A337",
  ],
  [
    "knowledge-ourairports",
    "ourairports",
    "https://davidmegginson.github.io/ourairports-data/airports.csv",
  ],
  [
    "overlay-ourairports",
    "ourairports",
    "https://davidmegginson.github.io/ourairports-data/navaids.csv",
  ],
  ["transit-mbta", "mbta", "https://api-v3.mbta.com/predictions?filter[stop]=place-sstat"],
  ["transit-transitland", "transitland", "https://transit.land/api/v2/rest/stops"],
  [
    "knowledge-wikidata",
    "wikimedia-commons",
    "https://commons.wikimedia.org/w/api.php?action=query",
  ],
  [
    "knowledge-wikipedia",
    "wikimedia-commons",
    "https://commons.wikimedia.org/w/api.php?action=query",
  ],
  ["photos", "wikimedia-commons", "https://commons.wikimedia.org/w/api.php?action=query"],
  ["poi-search", "wikimedia-commons-logos", "https://commons.wikimedia.org/w/api.php?action=query"],
  ["overlay-nautical", "openseamap", "https://tiles.openseamap.org/seamark/0/0/0.png"],
  [
    "overlay-nautical",
    "openseamap",
    "https://depth.openseamap.org/geoserver/openseamap/wms?service=WMS&request=GetCapabilities",
  ],
  [
    "overlay-nautical",
    "gebco",
    "https://wms.gebco.net/mapserv?service=wms&request=getcapabilities",
  ],
  [
    "overlay-nautical",
    "noaa-ncds",
    "https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/NOAAChartDisplay/MapServer?f=json",
  ],
  [
    "overlay-nautical",
    "kartverket-sjokart",
    "https://wms.geonorge.no/skwms1/wms.sjokartraster2?service=WMS&request=GetCapabilities",
  ],
  [
    "overlay-nautical",
    "dfo-iwls",
    "https://api-iwls.dfo-mpo.gc.ca/api/v1/stations?time-series-code=wlp",
  ],
  [
    "overlay-nautical",
    "ioc-sealevel",
    "https://www.ioc-sealevelmonitoring.org/service.php?query=stationlist&format=json",
  ],
  [
    "overlay-nautical",
    "kartverket-sehavniva",
    "https://vannstand.kartverket.no/tideapi.php?tide_request=stationlist&type=perm&lang=en",
  ],
  [
    "overlay-nautical",
    "wsv-pegelonline",
    "https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations.json?timeseries=W&includeTimeseries=true&includeCharacteristicValues=true",
  ],
  ["knowledge-wikidata", "wikipedia", "https://de.wikipedia.org/api/rest_v1/page/summary/Kiel"],
  ["knowledge-wikipedia", "wikipedia", "https://en.wikipedia.org/api/rest_v1/page/summary/Kiel"],
  ["overlay-air-quality", "openaq", "https://api.openaq.org/v3/licenses"],
  [
    "air-quality-uk-air",
    "uk-air-current-site-levels",
    "https://uk-air.defra.gov.uk/assets/rss/current_site_levels.xml",
  ],
  [
    "air-quality-eccc",
    "eccc-aqhi-geomet",
    "https://api.weather.gc.ca/collections/aqhi-observations-realtime/items",
  ],
  [
    "overlay-traffic-tomtom",
    "tomtom",
    "https://api.tomtom.com/traffic/map/4/tile/flow/relative-delay/1/1/1.png",
  ],
  [
    "live-transit-delfi-siri",
    "delfi-siri-et-rhein-ruhr",
    "https://stc.traines.eu/mirror/german-delfi-siri/rhein-ruhr/latest-rhein-ruhr.siri.xml",
  ],
  [
    "knowledge-tides-pegelonline",
    "wsv-pegelonline",
    "https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations.json?timeseries=W&includeTimeseries=true&includeCharacteristicValues=true",
  ],
  ["overlay-environment", "opensensemap", "https://api.opensensemap.org/boxes?bbox=0,0,1,1"],
  [
    "knowledge-tides-ioc",
    "ioc-sealevel",
    "https://www.ioc-sealevelmonitoring.org/service.php?query=stationlist&format=json",
  ],
] as const)("limits %s reads to the reviewed client path", (owner, sourceId, url) => {
  const { snapshot, dispose } = fixture();
  try {
    snapshot.enabled.add(owner);
    snapshot.enabled.add("other");
    snapshot.approved.add(sourceId);
    const check = (target: string, method = "GET", id: string = owner) =>
      allowProviderRequest(id, new URL(target), [{ sourceId }], false, { method });
    expect(check(url)).toBe(true);
    expect(check(url, "POST")).toBe(false);
    expect(check(url, "GET", "other")).toBe(false);
    expect(check(new URL("/other", url).href)).toBe(false);
    expect(check(url.replace("https://", "https://other."))).toBe(false);
    snapshot.approved.clear();
    expect(check(url)).toBe(false);
  } finally {
    dispose();
  }
});

it("requires fresh discovery, purpose approval and the same installation after a proxy token change", () => {
  const base = "https://reports.internal:8443";
  const installation = { extensionId: "reports-pack", integrationId: "reports", version: "1.0.0" };
  const owner = {
    ...installation,
    files: [["manifest.json", "abc"]],
    revision: "installed",
    urlKeys: ["base"],
  };
  const definition = resolveRemoteBinding(
    owner,
    {
      ...installation,
      schemaVersion: 2,
      setting: "base",
      network: "private",
      privateAddresses: ["10.2.3.4"],
      auth: "proxy-bearer",
      operations: [
        { purpose: "discover", path: "/sources", query: {} },
        { purpose: "query", path: "/features", query: {} },
        { purpose: "health", path: "/status", query: {} },
      ],
    },
    { base },
  );
  if (!definition) throw Error("missing definition");
  const bindings = new Map<object, RemoteBinding>([[owner, definition]]);
  const snapshot = {
    revision: "initial",
    ready: true,
    localOnly: false,
    denied: new Set<string>(),
    approved: new Set<string>(),
    enabled: new Set(["reports"]),
    blocked: new Set<string>(),
    bindings,
  };
  const stop = installProviderAccess(() => snapshot);
  const allow = (path: string) => admitRemote(owner, new URL(path, base), { method: "GET" });
  try {
    snapshot.approved.add("remote.reports.discover");
    expect(allow("/sources")).toBe(false);
    bindings.set(owner, activateBinding(definition, "one"));
    expect(allow("/sources")).toBe(true);
    expect(allow("/status")).toBe(false);
    expect(allow("/features")).toBe(false);
    completeDiscovery(owner, new URL("/sources", base));
    expect(acceptRemoteCatalogue(owner)).toBe(true);
    snapshot.approved.add("remote.reports.query");
    expect(allow("/features")).toBe(true);
    expect(
      admitRemote({ ...owner }, new URL("/features", base), { method: "GET" }),
    ).toBeUndefined();
    snapshot.localOnly = true;
    expect(allow("/features")).toBe(false);
    snapshot.localOnly = false;
    bindings.set(owner, activateBinding(definition, "two"));
    expect(allow("/features")).toBe(false);
    snapshot.approved.clear();
    expect(allow("/sources")).toBe(false);
  } finally {
    stop();
  }
});
