// @vitest-environment jsdom

import {
  type BoundingBox,
  type LngLat,
  PROGRESS_BUCKET_METERS,
  prepareRouteMatcher,
  progressBucket,
  progressBucketStartMeters,
  type RoadAlert,
  type RoadAlertType,
  selectActiveAlert,
  snapPreparedRoute,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import type { NavIncidentResource } from "@openmapx/integration-framework/react";
import type { Route } from "@openmapx/provider-kit/routing";
import { act, renderHook } from "@testing-library/react";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";

type PaddedRouteAheadBounds = typeof import("@openmapx/core").paddedRouteAheadBounds;

const fetchRoadAlerts = vi.fn();
const paddedRouteAheadBoundsSpy = vi.fn();
// Defaults to the real implementation (assigned inside the mock factory,
// where `actual` is in scope); a test may override `.impl` to force a
// synthetic — but still deterministic — box for a given window.
const paddedRouteAheadBoundsOverride: { impl: PaddedRouteAheadBounds | null } = { impl: null };
let countryValue: string | null | undefined;
const useCountryFromCoordinatesSpy =
  vi.fn<(coordinates: LngLat | null, enabled: boolean) => { data: string | null | undefined }>();

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    fetchRoadAlerts: (...a: unknown[]) => fetchRoadAlerts(...a),
    paddedRouteAheadBounds: ((...a: Parameters<PaddedRouteAheadBounds>) => {
      paddedRouteAheadBoundsSpy(...a);
      const impl = paddedRouteAheadBoundsOverride.impl ?? actual.paddedRouteAheadBounds;
      return impl(...a);
    }) as PaddedRouteAheadBounds,
    useCountryFromCoordinates: (...a: [LngLat | null, boolean]) =>
      useCountryFromCoordinatesSpy(...a),
  };
});

import { useNavAlerts } from "./useNavAlerts";

const noIncidents: NavIncidentResource = {
  incidents: [],
  status: "disabled",
  routeIdentity: null,
  successfulRevision: 0,
};

// A straight ~2226 m east-west route at the equator.
const geometry: [number, number][] = [
  [0, 0],
  [0.02, 0],
];

/** Where a point lands on a route, by the same prepared matcher the hook uses. */
const snapOnRoute = (line: LngLat[], point: LngLat) =>
  snapPreparedRoute(prepareRouteMatcher(line), point);

/** ~33 m of longitude or latitude at the equator. */
const ROAD_HALF = 0.0003;

/**
 * An alert at `lng` on the route's own road (running east, the way's forward
 * direction), applying both ways unless told otherwise.
 */
function onRoad(
  id: string,
  lng: number,
  type: RoadAlertType = "stop",
  flags: { forward: boolean; backward: boolean } = { forward: true, backward: true },
) {
  return {
    id,
    type,
    lat: 0,
    lng,
    roads: [
      {
        wayId: 1,
        line: [
          [lng - ROAD_HALF, 0],
          [lng, 0],
          [lng + ROAD_HALF, 0],
        ] as LngLat[],
        anchorIndex: 1,
        ...flags,
      },
    ],
  };
}
function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    distance: 2226,
    duration: 200,
    geometry,
    legs: [],
    mode: "driving",
    steps: [{ instruction: "Head east", distance: 2226, duration: 200, coordinates: geometry }],
    ...overrides,
  } as unknown as Route;
}

function start(route: Route, alongMeters = 0, speedMps = 20) {
  useNavigationStore.getState().stopNavigation();
  useNavigationStore
    .getState()
    .startGroundNavigation(route, "driving", [nth(geometry, 0), nth(geometry, 1)]);
  useNavigationStore.getState().applyProgress({
    snapped: geometry[0],
    alongMeters,
    deviationMeters: 0,
    segmentIndex: 0,
    etaEpochMs: Date.now() + 60_000,
    bearing: 90,
    speedMps,
  } as never);
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  fetchRoadAlerts.mockReset().mockResolvedValue([]);
  paddedRouteAheadBoundsSpy.mockReset();
  paddedRouteAheadBoundsOverride.impl = null;
  countryValue = undefined;
  useCountryFromCoordinatesSpy.mockReset().mockImplementation((_coordinates, enabled) => ({
    data: enabled ? countryValue : undefined,
  }));
  useNavigationStore.getState().stopNavigation();
  useSettingsStore.setState({ speedCameraAlerts: false, incidentAlerts: false });
});

afterEach(() => {
  useNavigationStore.getState().stopNavigation();
  useSettingsStore.setState({ speedCameraAlerts: false, incidentAlerts: false });
});

describe("useNavAlerts — bounded ahead window", () => {
  it("queries a window keyed on the current progress bucket, not the whole route", async () => {
    // 40 km route so a bucket well past the start is meaningfully different
    // from "from the beginning".
    const longGeometry: [number, number][] = [
      [0, 0],
      [0.4, 0],
    ];
    const route = makeRoute({ distance: 44_500, geometry: longGeometry });
    start(route, 12_000);
    renderHook(() => useNavAlerts(noIncidents));
    await flush();

    const bucket = progressBucket(12_000);
    expect(bucket).toBeGreaterThan(0);
    const expectedStart = progressBucketStartMeters(bucket);
    const calls = paddedRouteAheadBoundsSpy.mock.calls;
    expect(calls.some((call) => call[0] === longGeometry && call[1] === expectedStart)).toBe(true);
    // Never the route-start-anchored call the old whole-route bbox used.
    expect(calls.some((call) => call[0] === longGeometry && call[1] === 0)).toBe(false);
  });

  it("splits an oversized window into subwindows instead of dropping every alert", async () => {
    // A synthetic box whose area scales with the requested lookahead: the full
    // 5.5 km window is oversized (1.1 deg²), one halving brings it under the
    // 0.6 deg² cap, so exactly two boxes should be queried.
    paddedRouteAheadBoundsOverride.impl = (
      _geometry: LngLat[],
      fromAlongMeters: number,
      lookaheadMeters: number,
    ): BoundingBox[] => {
      const west = fromAlongMeters / 1000;
      const east = west + lookaheadMeters / 5000;
      return [{ west, east, south: 0, north: 1 }];
    };
    const route = makeRoute();
    start(route, 0);

    fetchRoadAlerts.mockImplementation((...args: unknown[]) => {
      const box = args[0] as BoundingBox;
      // Only the second (further-along) subwindow's response carries this
      // alert, ~100 m ahead (well inside a stationary "stop" alert's ~120 m
      // approach window at 20 m/s) — it must still make it into the merged
      // result.
      if (box.west > 0) {
        return Promise.resolve([onRoad("second-window", 0.0009)]);
      }
      return Promise.resolve([]);
    });

    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    expect(fetchRoadAlerts).toHaveBeenCalledTimes(2);
    expect(result.current?.alert.id).toBe("second-window");
  });

  it("discards a stale response when the route changes mid-fetch", async () => {
    const routeA = makeRoute();
    start(routeA, 0);

    let releaseA: (v: unknown[]) => void = () => {};
    fetchRoadAlerts.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseA = resolve;
        }),
    );
    const { result, rerender } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    const routeB = makeRoute({ distance: 3000 });
    fetchRoadAlerts.mockResolvedValue([onRoad("route-b-alert", 0.0009)]);
    act(() => {
      useNavigationStore.getState().applyReroute(routeB);
      // Rerouting clears old progress, so provide the new route's first accepted fix.
      useNavigationStore.getState().applyProgress({
        snapped: geometry[0],
        alongMeters: 0,
        deviationMeters: 0,
        segmentIndex: 0,
        etaEpochMs: Date.now() + 60_000,
        bearing: 90,
        speedMps: 20,
      } as never);
    });
    rerender();
    await flush();

    expect(result.current?.alert.id).toBe("route-b-alert");

    // Route A's stale response arrives after route B's fetch has already
    // resolved; it must not overwrite route B's data.
    act(() => releaseA([onRoad("route-a-alert", 0.0009)]));
    await flush();

    expect(result.current?.alert.id).toBe("route-b-alert");
  });
});

describe("useNavAlerts — road-aware projection", () => {
  const route = makeRoute();

  it("surfaces an alert on the route's road at the route's own alongMeters", async () => {
    const alert = onRoad("onroute", 0.01);
    const expected = snapOnRoute(geometry, [alert.lng, alert.lat]);
    start(route, expected.alongMeters - 90, 20);
    fetchRoadAlerts.mockResolvedValue([alert]);

    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    expect(result.current?.alert.id).toBe("onroute");
    expect(result.current?.alert.alongMeters).toBeCloseTo(expected.alongMeters, 1);
    expect(result.current?.distanceMeters).toBeCloseTo(90, 1);
  });

  it("drops a stop sign on a side street a few metres off the route", async () => {
    // The side street leaves the route northward at lng 0.01; its stop sign
    // stands 7 m up it, for traffic heading back down to the route.
    const north = (metres: number) => metres / 110_574;
    const sideStreet = {
      id: "side-street",
      type: "stop" as const,
      lat: north(7),
      lng: 0.01,
      roads: [
        {
          wayId: 2,
          line: [
            [0.01, 0],
            [0.01, north(7)],
            [0.01, north(40)],
          ] as LngLat[],
          anchorIndex: 1,
          forward: false,
          backward: true,
        },
      ],
    };
    const junction = snapOnRoute(geometry, [0.01, 0]);
    start(route, junction.alongMeters - 60, 20);
    fetchRoadAlerts.mockResolvedValue([sideStreet]);

    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    expect(result.current).toBeNull();
  });

  it("drops an alert on the route's road that applies only to the opposite direction", async () => {
    const alert = onRoad("oncoming", 0.01, "stop", { forward: false, backward: true });
    const expected = snapOnRoute(geometry, [alert.lng, alert.lat]);
    start(route, expected.alongMeters - 90, 20);
    fetchRoadAlerts.mockResolvedValue([alert]);

    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    expect(result.current).toBeNull();
  });

  it("drops an alert whose answer carries no roads", async () => {
    const alert = { ...onRoad("no-roads", 0.01), roads: [] };
    const expected = snapOnRoute(geometry, [alert.lng, alert.lat]);
    start(route, expected.alongMeters - 90, 20);
    fetchRoadAlerts.mockResolvedValue([alert]);

    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    expect(result.current).toBeNull();
  });

  it("resolves duplicate coordinates deterministically, in input order", async () => {
    const a = onRoad("dupA", 0.01);
    const b = onRoad("dupB", 0.01);
    const expected = snapOnRoute(geometry, [a.lng, a.lat]);
    start(route, expected.alongMeters - 90, 20);
    fetchRoadAlerts.mockResolvedValue([a, b]);

    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();

    // Same priority and distance: input order breaks the tie, matching
    // `selectActiveAlert`'s documented behaviour.
    expect(result.current?.alert.id).toBe("dupA");
    expect(result.current?.alert.alongMeters).toBeCloseTo(expected.alongMeters, 1);
  });
});

describe("useNavAlerts — on foot", () => {
  it("warns of a level crossing but not of what only drivers must heed", async () => {
    const route = makeRoute({ mode: "walking" });
    fetchRoadAlerts.mockResolvedValue([onRoad("zebra", 0.0002, "pedestrian_crossing")]);
    start(route, 0, 1.4);
    act(() => useNavigationStore.setState({ mode: "walking" }));
    const { result, unmount } = renderHook(() => useNavAlerts(noIncidents));
    await flush();
    expect(result.current).toBeNull();
    unmount();

    fetchRoadAlerts.mockResolvedValue([
      onRoad("zebra", 0.0002, "pedestrian_crossing"),
      onRoad("rails", 0.0004, "railway_crossing"),
    ]);
    const crossing = renderHook(() => useNavAlerts(noIncidents));
    await flush();
    expect(crossing.result.current?.alert.id).toBe("rails");
  });
});

describe("useNavAlerts — speed-camera country gate", () => {
  const route = makeRoute();
  const camera = onRoad("cam1", 0.01, "speed_camera");
  const setCountries = (...spans: [from: number, to: number, countryCode: string | null][]) =>
    useNavigationStore
      .getState()
      .setRouteCountries(
        spans.map(([fromMeters, toMeters, countryCode]) => ({ fromMeters, toMeters, countryCode })),
      );

  beforeEach(() => {
    const expected = snapOnRoute(geometry, [camera.lng, camera.lat]);
    start(route, expected.alongMeters - 90, 20);
    // The map-match has answered and found no country.
    setCountries([0, 2226, null]);
    fetchRoadAlerts.mockResolvedValue([camera]);
  });

  it("does not query the country while the setting is off", async () => {
    renderHook(() => useNavAlerts(noIncidents));
    await flush();
    const lastCall = useCountryFromCoordinatesSpy.mock.calls.at(-1);
    expect(lastCall?.[1]).toBe(false);
  });

  it("blocks the camera until the country resolves, then applies the correct region rule", async () => {
    const { result, rerender } = renderHook(() => useNavAlerts(noIncidents));
    await flush();
    expect(result.current).toBeNull(); // setting off: camera never shown

    // Toggle on mid-drive; the country hasn't resolved yet.
    act(() => useSettingsStore.setState({ speedCameraAlerts: true }));
    rerender();
    expect(result.current).toBeNull();

    // Resolves to a restricted country: still blocked.
    countryValue = "de";
    rerender();
    expect(result.current).toBeNull();

    // Resolves to a permitted country: now surfaced.
    countryValue = "us";
    rerender();
    expect(result.current?.alert.id).toBe("cam1");
  });

  it("stays silent until the map-match has answered for the way to the camera", async () => {
    useSettingsStore.setState({ speedCameraAlerts: true });
    // Both ends of the way would permit it.
    countryValue = "nl";
    useNavigationStore.getState().setRouteCountries(null);
    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();
    expect(result.current).toBeNull();
    act(() => setCountries([0, 1000, "NL"]));
    expect(result.current).toBeNull();
    // Past the camera, but a border just behind it would still count.
    act(() => setCountries([0, 1500, "NL"]));
    expect(result.current).toBeNull();
    act(() => setCountries([0, 780, "NL"], [790, 1050, "DE"], [1060, 2226, "NL"]));
    expect(result.current).toBeNull();
    act(() => setCountries([0, 2226, "NL"]));
    expect(result.current?.alert.id).toBe("cam1");
  });

  it("stays silent where no country is found", async () => {
    useSettingsStore.setState({ speedCameraAlerts: true });
    countryValue = null;
    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();
    expect(result.current).toBeNull();
  });

  it("asks for the countries where the warning can start and where the camera stands", async () => {
    useSettingsStore.setState({ speedCameraAlerts: true });
    renderHook(() => useNavAlerts(noIncidents));
    await flush();
    const [atStart, atCamera] = useCountryFromCoordinatesSpy.mock.calls.slice(-2);
    // 500 m before the camera, 1113 m along the route.
    expect(atStart?.[0]?.[0]).toBeCloseTo(0.0055, 4);
    expect(atCamera).toEqual([[0.01, 0], true]);
  });

  it("stays silent while a border lies on the way to the camera", async () => {
    useSettingsStore.setState({ speedCameraAlerts: true });
    useCountryFromCoordinatesSpy.mockImplementation((coordinates) => ({
      data: (coordinates?.[0] ?? 0) < 0.007 ? "de" : "nl",
    }));
    const { result } = renderHook(() => useNavAlerts(noIncidents));
    await flush();
    expect(result.current).toBeNull();
  });

  describe("with the countries along the route", () => {
    // 2004 m along the route. The warning can start at 1504 m, and a country
    // counts up to 1000 m before that.
    const farCamera = onRoad("cam1", 0.018, "speed_camera");

    const show = async (...countries: Parameters<typeof setCountries>) => {
      const { alongMeters } = snapOnRoute(geometry, [farCamera.lng, farCamera.lat]);
      start(route, alongMeters - 90, 20);
      fetchRoadAlerts.mockResolvedValue([farCamera]);
      useSettingsStore.setState({ speedCameraAlerts: true });
      setCountries(...countries);
      const { result } = renderHook(() => useNavAlerts(noIncidents));
      await flush();
      return result.current?.alert.id;
    };
    const lookedUp = () => useCountryFromCoordinatesSpy.mock.calls.at(-1)?.[1];

    it("warns after a border into a country that permits it", async () => {
      expect(await show([0, 400, "DE"], [450, 2226, "NL"])).toBe("cam1");
      expect(lookedUp()).toBe(false);
    });

    it("stays silent after a border into a country that restricts it", async () => {
      expect(await show([0, 400, "NL"], [450, 2226, "DE"])).toBeUndefined();
      expect(lookedUp()).toBe(false);
    });

    it("stays silent close to a border when either country restricts it", async () => {
      expect(await show([0, 800, "DE"], [900, 2226, "NL"])).toBeUndefined();
      expect(await show([0, 2100, "NL"], [2200, 2226, "DE"])).toBeUndefined();
    });

    it("looks the countries up where a part of the way has none", async () => {
      countryValue = "de";
      expect(await show([0, 1900, "NL"], [1910, 2226, null])).toBeUndefined();
      expect(await show([0, 1590, null], [1600, 2226, "NL"])).toBeUndefined();
      expect(lookedUp()).toBe(true);
      countryValue = "nl";
      expect(await show([0, 1590, null], [1600, 2226, "NL"])).toBe("cam1");
    });

    it("keeps to a country on the way, whatever the lookups say", async () => {
      countryValue = "nl";
      expect(await show([0, 1950, "DE"], [1960, 2226, null])).toBeUndefined();
    });

    it("counts both countries where a border lies between two points far apart", async () => {
      expect(await show([0, 0, "DE"], [2226, 2226, "NL"])).toBeUndefined();
      expect(await show([0, 0, "BE"], [2226, 2226, "NL"])).toBe("cam1");
      expect(lookedUp()).toBe(false);
    });
  });
});

describe("useNavAlerts — acquisition covers the selector's approach windows", () => {
  const upstreamTypes: RoadAlertType[] = [
    "speed_camera",
    "railway_crossing",
    "stop",
    "traffic_calming",
  ];
  it("fetches far enough beyond a progress bucket for every upstream alert approach window", async () => {
    const longGeometry: [number, number][] = [
      [0, 0],
      [0.4, 0],
    ];
    start(makeRoute({ distance: 44500, geometry: longGeometry }), 12000, 100000);
    renderHook(() => useNavAlerts(noIncidents));
    await flush();
    const window = paddedRouteAheadBoundsSpy.mock.calls.find(
      (args) => args[0] === longGeometry && Number(args[1]) > 0,
    );
    assert.isDefined(window, "the route-ahead bounds were never padded for the long route");
    const horizon = Number(window[2]) - PROGRESS_BUCKET_METERS;
    expect(horizon).toBeGreaterThanOrEqual(0);
    for (const type of upstreamTypes) {
      const beyond: RoadAlert = { id: type, type, coord: [0, 0], alongMeters: horizon + 1 };
      expect(selectActiveAlert([beyond], 0, 100000, [])).toBeNull();
    }
  });
});
