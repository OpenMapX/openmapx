import { describe, expect, it } from "vitest";
import { isSupportedMobileProtocol, MOBILE_PROTOCOL_MAX } from "../../navigation/mobileProtocol";
import type { ApiClient } from "../client";
import { fetchDirections } from "../directions";
import { API_ENDPOINTS } from "../endpoints";
import { fetchCountry } from "../geocodeCountry";
import { fetchGeocode } from "../geocoding";
import { fetchNavigationLandmarks } from "../navigationLandmarks";
import { fetchRoadAlerts } from "../roadAlerts";
import { fetchRoadConditionsWithStatus } from "../roadConditions";
import { fetchRouteMatchWindow } from "../routeAttributes";
import { fetchVehicleJourney, refreshTransitItinerary } from "../transit";
import { sendTripProgress } from "../tripProgress";
import { nativeClientOperations } from "./native-client/index";
import { sharingOperations } from "./sharing";

/** Records the one call a fetch function makes, answering with `reply`. */
function recordingClient(reply: unknown) {
  const calls: { method: "GET" | "POST"; path: string; payload: unknown }[] = [];
  const client = {
    get: async (path: string, params?: unknown) => {
      calls.push({ method: "GET", path, payload: params });
      return reply;
    },
    post: async (path: string, body: unknown) => {
      calls.push({ method: "POST", path, payload: body });
      return reply;
    },
  } as unknown as ApiClient;
  return { client, calls };
}

describe("native client contract", () => {
  it("names the paths the native fetch functions call", () => {
    expect(nativeClientOperations.geocode.path).toBe(API_ENDPOINTS.geocode);
    expect(nativeClientOperations.directions.path).toBe(API_ENDPOINTS.directions);
    expect(nativeClientOperations.matchRoute.path).toBe(API_ENDPOINTS.routingMatch);
    expect(nativeClientOperations.navigationLandmarks.path).toBe(API_ENDPOINTS.navigationLandmarks);
    expect(nativeClientOperations.roadConditions.path).toBe(API_ENDPOINTS.roadConditions);
    expect(nativeClientOperations.navigationAlerts.path).toBe(API_ENDPOINTS.navigationAlerts);
    expect(nativeClientOperations.country.path).toBe(API_ENDPOINTS.geocodeCountry);
    expect(nativeClientOperations.refreshTransitPlan.path).toBe(API_ENDPOINTS.transitPlanRefresh);
    expect(nativeClientOperations.vehicleJourney.path).toBe(API_ENDPOINTS.transitVehicleJourney);
    expect(nativeClientOperations.recordTripProgress.path).toBe(API_ENDPOINTS.tripProgress);
  });

  it("describes the geocode request the app sends", async () => {
    const { client, calls } = recordingClient([]);
    await fetchGeocode(
      { q: "Alexanderplatz", lang: "de", proximity: [13.4, 52.5], limit: 10 },
      client,
    );
    expect(calls[0]?.path).toBe(nativeClientOperations.geocode.path);
    expect(() =>
      nativeClientOperations.geocode.request.query.parse(calls[0]?.payload),
    ).not.toThrow();
  });

  it.each([
    ["driving", {}],
    ["driving", { provider: "valhalla" }],
    ["cycling", { bikeProfile: "road", bikeSpeedKmh: 22.5 }],
  ] as const)("describes the %s directions request the app sends", async (mode, extra) => {
    const { client, calls } = recordingClient({ routes: [] });
    await fetchDirections(
      {
        waypoints: [
          [13.4, 52.5],
          [13.38, 52.51],
        ],
        mode,
        ...extra,
        heading: 271.6,
        units: "metric",
        lang: "en",
        avoidHighways: false,
        avoidTolls: true,
        avoidFerries: false,
        avoidClosures: true,
      },
      client,
    );
    expect(calls[0]?.path).toBe(nativeClientOperations.directions.path);
    expect(() =>
      nativeClientOperations.directions.request.query.parse(calls[0]?.payload),
    ).not.toThrow();
  });

  it("describes the match and landmark requests the app sends", async () => {
    const match = recordingClient({ geometry: [], edges: [], points: [] });
    await fetchRouteMatchWindow(
      [
        [13.4, 52.5],
        [13.41, 52.5],
      ],
      "driving",
      { client: match.client },
    );
    expect(match.calls[0]?.path).toBe(nativeClientOperations.matchRoute.path);
    expect(() =>
      nativeClientOperations.matchRoute.request.body.parse(match.calls[0]?.payload),
    ).not.toThrow();

    const landmarks = recordingClient({ results: [{ candidates: [] }] });
    await fetchNavigationLandmarks([{ lat: 52.5, lon: 13.4 }], { client: landmarks.client });
    expect(landmarks.calls[0]?.path).toBe(nativeClientOperations.navigationLandmarks.path);
    expect(() =>
      nativeClientOperations.navigationLandmarks.request.body.parse(landmarks.calls[0]?.payload),
    ).not.toThrow();
  });

  it("describes the requests about the road ahead the app sends", async () => {
    const conditions = recordingClient({ features: [] });
    await fetchRoadConditionsWithStatus([13.4, 52.5, 13.5, 52.6], { client: conditions.client });
    const alerts = recordingClient({ alerts: [] });
    await fetchRoadAlerts({ south: 52.5, west: 13.4, north: 52.6, east: 13.5 }, alerts);
    const country = recordingClient({ countryCode: "de" });
    await fetchCountry([13.4, 52.5], country.client);
    for (const [{ calls }, operation] of [
      [conditions, nativeClientOperations.roadConditions],
      [alerts, nativeClientOperations.navigationAlerts],
      [country, nativeClientOperations.country],
    ] as const) {
      expect(calls[0]?.path).toBe(operation.path);
      expect(() => operation.request.query.parse(calls[0]?.payload)).not.toThrow();
    }
  });

  it("describes the transit requests the app sends", async () => {
    const refresh = recordingClient({});
    await refreshTransitItinerary("token-1", refresh.client);
    expect(refresh.calls[0]?.path).toBe(nativeClientOperations.refreshTransitPlan.path);
    expect(() =>
      nativeClientOperations.refreshTransitPlan.request.body.parse(refresh.calls[0]?.payload),
    ).not.toThrow();

    const journey = recordingClient({});
    await fetchVehicleJourney({ tripId: "trip/1" }, journey.client);
    expect(journey.calls[0]).toEqual({
      method: "GET",
      path: nativeClientOperations.vehicleJourney.path.replace(":id", "trip%2F1"),
      payload: undefined,
    });
  });

  it("describes the progress of a shared trip the app sends, as the sharing contract does", async () => {
    const { client, calls } = recordingClient({ ok: true });
    await sendTripProgress(
      { publishKey: "K".repeat(43), revision: 3, progress: { status: "ended" } },
      client,
    );
    const { path, method, request } = nativeClientOperations.recordTripProgress;
    expect(calls[0]).toMatchObject({ method, path });
    expect(() => request.body.parse(calls[0]?.payload)).not.toThrow();
    expect(sharingOperations.recordTripProgress).toMatchObject({ method, path, request });
  });

  it("accepts responses with fields the app does not read", () => {
    expect(
      nativeClientOperations.geocode.responses[200].schema.parse([
        { label: "Alexanderplatz", coordinates: [13.41, 52.52], source: "photon" },
      ]),
    ).toHaveLength(1);
    expect(
      nativeClientOperations.directions.responses[200].schema.safeParse({
        routes: [],
        provider: "valhalla",
      }).success,
    ).toBe(true);
  });

  it("refuses an unsupported protocol with the stable code", () => {
    expect(
      nativeClientOperations.geocode.responses[426].schema.parse({
        error: "Update the app.",
        code: "MOBILE_PROTOCOL_UNSUPPORTED",
      }),
    ).toBeTruthy();
  });
});

describe("isSupportedMobileProtocol", () => {
  it("accepts only decimal versions inside the range", () => {
    expect(isSupportedMobileProtocol(String(MOBILE_PROTOCOL_MAX))).toBe(true);
    for (const value of [
      "0",
      String(MOBILE_PROTOCOL_MAX + 1),
      `0${MOBILE_PROTOCOL_MAX}`,
      `${MOBILE_PROTOCOL_MAX}.0`,
      ` ${MOBILE_PROTOCOL_MAX}`,
      `${MOBILE_PROTOCOL_MAX}, ${MOBILE_PROTOCOL_MAX}`,
      "",
      "x",
    ]) {
      expect(isSupportedMobileProtocol(value)).toBe(false);
    }
  });
});
