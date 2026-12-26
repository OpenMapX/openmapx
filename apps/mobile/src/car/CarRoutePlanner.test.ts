import { carDestinationsSchema, MOBILE_PROTOCOL_MAX } from "@openmapx/core/navigation";
import { ApiClientError, createApiClient, fetchDirections } from "@openmapx/core/navigation/api";
import { groundSessionFixture } from "@openmapx/navigation-session/testing";
import { createLocationDriver } from "../location/createLocationDriver";
import { CarRoutePlanner } from "./CarRoutePlanner";

jest.mock("@openmapx/core/navigation/api", () => ({
  ...jest.requireActual("@openmapx/core/navigation/api"),
  createApiClient: jest.fn(() => ({})),
  fetchDirections: jest.fn(),
}));
jest.mock("../location/createLocationDriver", () => ({ createLocationDriver: jest.fn() }));
const preferences = carDestinationsSchema.parse({
  account: "a",
  recent: [],
  saved: [],
  locale: "de",
  units: "imperial",
  avoidHighways: true,
  avoidTolls: true,
  avoidFerries: false,
  avoidClosures: true,
  voiceEnabled: true,
  keepScreenOn: true,
  voiceTiming: "normal",
});
const destination = { id: "d", label: "Place", coordinates: [13, 52] };
beforeEach(() => jest.clearAllMocks());
it("rejects missing background permission before requesting a fix or route", async () => {
  const getCurrentFix = jest.fn();
  (createLocationDriver as jest.Mock).mockReturnValue({
    getPermissionState: async () => "foreground",
    getCurrentFix,
  });
  const planner = new CarRoutePlanner("https://example.com", jest.fn(), () => ({
    kind: "background",
  }));
  await expect(planner.plan(destination, preferences)).rejects.toThrow("phone-setup");
  expect(getCurrentFix).not.toHaveBeenCalled();
  expect(fetchDirections).not.toHaveBeenCalled();
});
it("fetches outside the authority, omits credentials, preserves preferences and discards late completion after stop", async () => {
  (createLocationDriver as jest.Mock).mockReturnValue({
    getPermissionState: async () => "background",
    getCurrentFix: async () => ({ coords: [12, 51], timestampMs: Date.now(), accuracy: 5 }),
  });
  let complete: (value: unknown) => void = () => {};
  const requested = new Promise<void>((resolve) => {
    (fetchDirections as jest.Mock).mockImplementation(() => {
      resolve();
      return new Promise((done) => {
        complete = done;
      });
    });
  });
  const coordinator = jest.fn();
  const planner = new CarRoutePlanner("https://example.com", coordinator, () => ({
    kind: "background",
  }));
  const pending = planner.plan(destination, preferences);
  await requested;
  planner.cancel();
  complete({ routes: [] });
  expect(await pending).toBeNull();
  expect(coordinator).not.toHaveBeenCalled();
  expect(await planner.start(0)).toBeNull();
  expect(createApiClient).toHaveBeenCalledWith({
    baseUrl: "https://example.com",
    credentials: "omit",
    redirect: "error",
    headerInterceptor: expect.any(Function),
  });
  const { headerInterceptor } = (createApiClient as jest.Mock).mock.calls[0][0];
  expect(headerInterceptor()).toEqual({
    "X-OpenMapX-Mobile-Protocol": String(MOBILE_PROTOCOL_MAX),
  });
  expect(fetchDirections).toHaveBeenCalledWith(
    expect.objectContaining({
      mode: "driving",
      lang: "de",
      units: "imperial",
      avoidHighways: true,
      avoidTolls: true,
      avoidClosures: true,
    }),
    expect.anything(),
    expect.objectContaining({ signal: expect.anything() }),
  );
});
it("validates a real route package and starts only through the shared coordinator", async () => {
  const route = { ...groundSessionFixture().payload.startPackage.route, contributors: [] };
  (createLocationDriver as jest.Mock).mockReturnValue({
    getPermissionState: async () => "background",
    getCurrentFix: async () => ({ coords: [12, 51], timestampMs: Date.now(), accuracy: 5 }),
  });
  (fetchDirections as jest.Mock).mockResolvedValue({ routes: [route] });
  const startCarTrip = jest.fn(async () => ({ type: "session.started" }));
  const context = { kind: "car", hostAuthorized: true, locationServiceStartAllowed: true } as const;
  const planner = new CarRoutePlanner(
    "https://example.com",
    async () => ({ startCarTrip }) as never,
    () => context,
  );
  const preview = await planner.plan(destination, preferences);
  expect(preview).toEqual([
    {
      coordinates: route.geometry,
      contributors: [],
      credit: "",
      durationSeconds: 300,
      distanceMeters: 1200,
    },
  ]);
  expect(planner.previewRoutes()).toEqual([{ coordinates: route.geometry, contributors: [] }]);
  await planner.start(0, "previous-session");
  expect(startCarTrip).toHaveBeenCalledWith(
    expect.objectContaining({
      locale: "de",
      units: "imperial",
      mode: "driving",
      journey: expect.objectContaining({
        waypoints: [
          { lng: 12, lat: 51, label: "" },
          { lng: 13, lat: 52, label: "Place" },
        ],
      }),
    }),
    expect.any(Function),
    expect.any(Function),
    "previous-session",
  );
});

test("maps planning failures to the car's distinct messages", () => {
  const { carPlanError } = require("./CarRoutePlanner");
  expect(carPlanError(new Error("phone-setup"))).toBe("phone-setup");
  expect(carPlanError(new Error("location-unavailable"))).toBe("location-unavailable");
  expect(carPlanError(new Error("no-route"))).toBe("no-route");
  expect(carPlanError(new TypeError("Network request failed"))).toBe("network");
  expect(carPlanError(Object.assign(new Error("x"), { name: "ApiRequestAbortedError" }))).toBe(
    "network",
  );
  expect(carPlanError(Object.assign(new Error("x"), { name: "ApiClientError", status: 400 }))).toBe(
    "no-route",
  );
  expect(carPlanError(Object.assign(new Error("x"), { name: "ApiClientError", status: 503 }))).toBe(
    "unavailable",
  );
  expect(carPlanError(new ApiClientError(426, { code: "MOBILE_PROTOCOL_UNSUPPORTED" }, null))).toBe(
    "update-required",
  );
});

it("plans a test drive from the given origin without reading the phone's position", async () => {
  const route = { ...groundSessionFixture().payload.startPackage.route, contributors: [] };
  const getCurrentFix = jest.fn();
  (createLocationDriver as jest.Mock).mockReturnValue({
    getPermissionState: async () => "background",
    getCurrentFix,
  });
  (fetchDirections as jest.Mock).mockClear().mockResolvedValue({ routes: [route] });
  const planner = new CarRoutePlanner(
    "https://example.com",
    async () => ({}) as never,
    () => ({ kind: "car", hostAuthorized: true, locationServiceStartAllowed: true }),
  );
  await planner.plan(destination, preferences, [13.4105, 52.5219]);
  expect(getCurrentFix).not.toHaveBeenCalled();
  expect(fetchDirections).toHaveBeenCalledWith(
    expect.objectContaining({ waypoints: [[13.4105, 52.5219], destination.coordinates] }),
    expect.anything(),
    expect.anything(),
  );
  expect(planner.candidateGeometry(0)).toEqual(route.geometry);
  expect(planner.candidateGeometry(5)).toBeNull();
});

it("keeps eight candidates, field-specific metrics and geometry spans independently", async () => {
  const provider = {
    sourceId: "p",
    name: "Provider",
    licensing: {
      version: 1 as const,
      bindings: [
        {
          scope: "data" as const,
          subject: "Routes",
          license: { kind: "spdx" as const, expression: "CC0-1.0" },
        },
      ],
    },
  };
  const edge = { sourceId: "e", name: "Geometry" };
  const route = {
    ...groundSessionFixture().payload.startPackage.route,
    contributors: [{ sourceId: "unused", name: "Not a displayed value" }],
    segmentSpeedLimits: [null, null],
    fieldContributors: {
      duration: [],
      distance: [provider, provider],
      label: [provider, provider],
      segmentSpeedLimits: [{ sourceId: "maptiler", name: "No speed values" }],
    },
    geometryContributors: [{ startIndex: 0, endIndex: 1, contributors: [edge] }],
  };
  (createLocationDriver as jest.Mock).mockReturnValue({
    getPermissionState: async () => "background",
  });
  (fetchDirections as jest.Mock).mockResolvedValue({ routes: Array(9).fill(route) });
  const planner = new CarRoutePlanner("https://example.com", jest.fn(), () => ({
    kind: "background",
  }));
  const rows = await planner.plan(destination, preferences, [12, 51]);
  expect(rows).toHaveLength(8);
  expect(rows?.[0]).toMatchObject({ credit: expect.stringContaining("Provider") });
  const preview = planner.previewRoutes();
  expect(preview[0]).toEqual({
    coordinates: route.geometry,
    fieldContributors: { label: [provider] },
    geometryContributors: route.geometryContributors,
  });
  expect(preview[7]).toEqual(preview[0]);

  const plain = {
    ...groundSessionFixture().payload.startPackage.route,
    contributors: [provider],
    segmentSpeedLimits: [50],
  };
  (fetchDirections as jest.Mock).mockResolvedValue({ routes: [plain] });
  await planner.plan(destination, preferences, [12, 51]);
  expect(planner.previewRoutes()[0]).toEqual({
    coordinates: plain.geometry,
    fieldContributors: { geometry: [provider], segmentSpeedLimits: [provider] },
  });
});

it("uses only the reviewed OSM data credit in native rows and refuses a changed licence", () => {
  const { carRowCredit } = require("./carRowCredit");
  const { dataSourceToAttribution } = require("@openmapx/mobility-core/contributors");
  const photon = dataSourceToAttribution(
    require("../../../../integrations/geocoding-photon/manifest.json").dataSources[0],
  );
  const valhalla = dataSourceToAttribution(
    require("../../../../integrations/routing-valhalla/manifest.json").dataSources[0],
  );
  expect(
    carRowCredit({ contributors: [photon], fieldContributors: { address: [] } }, ["label"], "en"),
  ).toBeNull();
  expect(
    carRowCredit({ contributors: [photon], fieldContributors: { label: [] } }, ["label"], "en"),
  ).toBe("");
  const osm = "© OpenStreetMap contributors (https://www.openstreetmap.org/copyright)";
  expect(carRowCredit({ contributors: [photon] }, ["label"], "en")).toBe(osm);
  expect(carRowCredit({ contributors: [valhalla] }, ["duration", "distance"], "de")).toBe(
    "Valhalla, © OpenStreetMap | openstreetmap.org/copyright",
  );
  const { carCreditText, buildAttributionPresentation } = require("@openmapx/core/attribution");
  const { OPENSTREETMAP_ATTRIBUTION } = require("@openmapx/mobility-core/attribution");
  const text = carCreditText(
    [OPENSTREETMAP_ATTRIBUTION, valhalla, photon].map((r) =>
      buildAttributionPresentation(r, "map"),
    ),
  );
  expect(text.match(/© OpenStreetMap contributors/g)).toHaveLength(1);
  expect(text.match(/Valhalla/g)).toHaveLength(1);
  expect(text).toContain("https://www.openstreetmap.org/copyright");
  expect(text).toContain("https://opendatacommons.org/licenses/odbl/1-0/");
  expect(text).toContain("https://github.com/valhalla/valhalla");
  expect(text).not.toContain("MIT");
  valhalla.licensing.bindings[1].notice = "Additional mandatory notice";
  expect(carRowCredit({ contributors: [valhalla] }, ["duration", "distance"], "en")).toBeNull();
});
