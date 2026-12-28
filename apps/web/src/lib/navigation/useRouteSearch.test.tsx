// @vitest-environment jsdom

import {
  ApiRequestAbortedError,
  apiClient,
  type BoundingBox,
  type DirectionsResult,
  type JourneyIntent,
  type OverpassFilter,
  readRouteMatcherCounters,
  resetRouteMatcherCounters,
  setRouteMatcherCounting,
  type TripSnapshot,
  useCategorySearch,
  useNavigationStore,
} from "@openmapx/core";
import type { Route } from "@openmapx/provider-kit/routing";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { nth, renderHookWithQuery } from "@/test";
import { moveTrip, showGroundTrip } from "@/test/trips";

vi.mock("next-intl", () => ({ useLocale: () => "en" }));
// Fuel prices have their own tests (useRouteSearch.fuel.test.tsx).
vi.mock("./useRouteFuelPrices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useRouteFuelPrices")>()),
  useRouteFuelPrices: () => null,
}));
const directions = vi.hoisted(() => vi.fn());
const replaceRoute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/trip/useGroundRouteChange", () => ({
  useGroundRouteChange: () => ({ replaceRoute }),
}));

// POIs along the corridor, standing in for the category search response.
type Poi = { id: string; name: string; coordinates: [number, number] };
const places: [Poi, Poi, Poi] = [
  { id: "a", name: "A", coordinates: [0.001, 0.0002] },
  { id: "b", name: "B", coordinates: [0.002, -0.0003] },
  { id: "c", name: "C", coordinates: [0.003, 0.0001] },
];
let searchedArea: BoundingBox | null = null;
let categoryPlaces: (Poi & { routingEntrance?: [number, number] })[] = places;
const edge: Poi = { id: "edge", name: "Boundary", coordinates: [180, 10] };
const east: Poi[] = [{ id: "east", name: "East", coordinates: [179.995, 10] }, edge];
const west: Poi[] = [edge, { id: "west", name: "West", coordinates: [-179.995, 10] }];
const acrossDateLine = (box: BoundingBox | null) => {
  if (box?.east === 180) return east;
  if (box?.west === -180) return west;
  return null;
};

// A deliberately different-shaped fixture for the filter search response —
// different ids, names, coordinates, *and* length (2 vs 3) from `places`. If
// the filter-path render below ever picked up `places` instead — e.g. because
// `active` inside useRouteSearch stopped selecting `useFilterSearch` — the
// results would come back as 3 items with `places`' ids, not 2 with these,
// and the assertions below would catch it.
const filterPlaces: Poi[] = [
  { id: "x", name: "X", coordinates: [0.0015, 0.0004] },
  { id: "y", name: "Y", coordinates: [0.0035, -0.0002] },
];

// Most of these tests only exercise the category path, so this starts (and is
// reset to) disabled/no-data — that also means it never needs a real
// QueryClientProvider. The filter-branch test below swaps in real data.
let filterSearchResult: {
  data?: { results: Poi[] };
  isLoading: boolean;
  isError: boolean;
} = {
  data: undefined,
  isLoading: false,
  isError: false,
};

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    fetchDirections: directions,
    useCategorySearch: vi.fn((_category: string | null, bbox: BoundingBox | null) => {
      if (bbox) searchedArea = bbox;
      return {
        data: { results: acrossDateLine(bbox) ?? categoryPlaces },
        isLoading: false,
        isError: false,
      };
    }),
    useFilterSearch: (_filter: OverpassFilter | null, bbox: BoundingBox | null) => {
      const results = acrossDateLine(bbox);
      return results ? { data: { results }, isLoading: false, isError: false } : filterSearchResult;
    },
  };
});

import type { GroundRouteReplacement } from "./trip/useGroundRouteChange";
import { useRouteSearch } from "./useRouteSearch";

const waypoints: [number, number][] = [
  [0, 0],
  [0.004, 0],
];

/** A route on a fresh geometry array, so its index is genuinely built here. */
const freshRoute = (): Route => {
  const geometry: [number, number][] = [
    [0, 0],
    [0.002, 0],
    [0.004, 0],
  ];
  return {
    distance: 444,
    duration: 60,
    geometry,
    legs: [],
    mode: "driving",
    steps: [],
  } as unknown as Route;
};

const journey: JourneyIntent = {
  version: 2,
  mode: "driving",
  waypoints: [
    { lng: 0, lat: 0 },
    { lng: 0.004, lat: 0, label: "Museum" },
  ],
  avoidTolls: true,
};
const follow = (route = freshRoute(), trip: Partial<TripSnapshot> = {}) =>
  showGroundTrip(route, { journey, ...trip });
/** The routes the trip was given to follow instead, which were still wanted then. */
const accepted: GroundRouteReplacement[] = [];
const sent = () => nth(accepted, -1);

const publishProgress = (alongMeters: number, bearing = 90) => {
  moveTrip({
    progress: {
      snapped: [alongMeters / 111_000, 0],
      alongMeters,
      deviationMeters: 0,
      segmentIndex: 0,
      etaEpochMs: Date.now() + 60_000,
      bearing,
      speedMps: 12,
    } as never,
  });
};

describe("useRouteSearch route index ownership", () => {
  it("uses the refreshed coordinate when selecting a place by its retained identity", async () => {
    const previous = { ...places[0], coordinates: [0.001, 0.0002] as [number, number] };
    const { result, rerender, unmount } = renderHook(() => useRouteSearch({ category: "fuel" }));
    categoryPlaces = places.map((p) =>
      p.id === previous.id ? { ...p, coordinates: [0.0019, 0] } : p,
    );
    rerender();
    await act(async () => {});
    directions.mockResolvedValue({
      waypoints,
      activeRouteIndex: 0,
      provider: "routing-fixture",
      routes: [freshRoute()],
    });
    await act(async () => {
      expect(await result.current.addStop(previous)).toBe(true);
    });
    unmount();
    expect(sent().destinationWaypoints[1]).toEqual([0.0019, 0]);
  });
  it("inserts the selected entrance after passed stops and keeps appointments aligned", async () => {
    const final = { lng: 0.004, lat: 0, label: "Museum", place: { placeId: "osm:node/9" } };
    const passed = { lng: -0.001, lat: 0, label: "Bakery" };
    // One leg is left, so only the destination is still ahead.
    const route = { ...freshRoute(), legs: [{}] } as unknown as Route;
    follow(route, {
      journey: {
        version: 2,
        mode: "driving",
        waypoints: [{ lng: -0.002, lat: 0 }, passed, final],
        schedules: [null, null, { dwellSeconds: 120 }],
      },
    });
    categoryPlaces = [
      { ...places[0], id: "a", routingEntrance: [0.0019, 0] },
      { ...places[0], id: "osm:node/2", routingEntrance: [0.0021, 0] },
    ];
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await act(async () => {});
    directions.mockResolvedValue({
      waypoints,
      activeRouteIndex: 0,
      provider: "routing-fixture",
      routes: [freshRoute()],
    });
    await act(async () => {
      expect(await result.current.addStop({ id: "osm:node/2", coordinates: [0.001, 0.0002] })).toBe(
        true,
      );
    });
    expect(sent().destinationWaypoints[1]).toEqual([0.0021, 0]);
    expect(sent().journey).toMatchObject({
      waypoints: [
        expect.anything(),
        passed,
        {
          label: "A",
          lng: 0.001,
          lat: 0.0002,
          place: { placeId: "osm:node/2", routingEntrance: [0.0021, 0] },
        },
        final,
      ],
      schedules: [null, null, null, { dwellSeconds: 120 }],
    });
  });
  it("adds a stop from the current direction of travel, not from where detours were measured", async () => {
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await act(async () => {});
    expect(directions.mock.calls[0]?.[0]).toMatchObject({ heading: 90 });

    act(() => publishProgress(40, 75));
    directions.mockClear();
    await act(async () => {
      await result.current.addStop(places[2]);
    });
    expect(directions.mock.calls[0]?.[0]).toMatchObject({
      waypoints: [[40 / 111_000, 0], places[2].coordinates, waypoints[1]],
      heading: 75,
    });
  });
  it("pins and retains the baseline-selected provider when the active route has none", async () => {
    directions.mockResolvedValue({
      waypoints,
      activeRouteIndex: 0,
      provider: "routing-a",
      routes: [freshRoute()],
    });
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await waitFor(() => expect(nth(result.current.results, 0).detour?.kind).toBe("network"));
    directions.mockClear();
    await act(async () => {
      expect(await result.current.addStop(places[0])).toBe(true);
    });
    expect(nth(directions.mock.calls, 0)[0]).toMatchObject({ provider: "routing-a" });
    expect(sent().routeProvider).toBe("routing-a");
  });
  it("rejects an old entrance after the selected candidate target refreshes", async () => {
    const { result, rerender } = renderHook(() => useRouteSearch({ category: "fuel" }));
    let finish!: (value: DirectionsResult) => void;
    let requested = false;
    directions.mockImplementation(() => {
      if (requested) return Promise.reject(new Error("offline"));
      requested = true;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.addStop(places[0]);
    });
    const signal = (directions.mock.calls.at(-1)?.[2] as { signal: AbortSignal }).signal;
    categoryPlaces = places.map((p) => (p.id === "a" ? { ...p, coordinates: [0.0019, 0] } : p));
    rerender();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      finish({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      });
      expect(await pending).toBe(false);
    });
    expect(accepted).toEqual([]);
  });
  beforeEach(() => {
    vi.mocked(useCategorySearch).mockReset();
    directions.mockReset().mockRejectedValue(new Error("offline"));
    accepted.length = 0;
    replaceRoute.mockReset().mockImplementation(async (next) => {
      if (!next.wanted()) return false;
      accepted.push(next);
      return true;
    });
    useNavigationStore.getState().clearTrip();
    follow();
    resetRouteMatcherCounters();
    setRouteMatcherCounting(true);
  });

  it.each([
    ["walking", 500, ["close"]],
    ["cycling", 1200, ["close", "far"]],
  ] as const)("asks for and keeps what lies within reach on a %s route", (mode, meters, found) => {
    follow(freshRoute(), { mode, journey: { ...journey, mode } });
    categoryPlaces = [
      { id: "close", name: "Close", coordinates: [0.002, 400 / 111_320] },
      { id: "far", name: "Far", coordinates: [0.003, 1000 / 111_320] },
    ];
    const { result } = renderHook(() => useRouteSearch({ category: "drinking_water" }));
    expect((searchedArea?.north ?? 0) * 110_540).toBeCloseTo(meters, 0);
    expect(result.current.results.map((poi) => poi.place.id)).toEqual(found);
  });

  function crossDateLine() {
    const route = freshRoute();
    route.geometry = [
      [179.99, 10],
      [179.995, 10],
      [-179.995, 10],
      [-179.99, 10],
    ];
    follow(route, {
      journey: {
        ...journey,
        waypoints: [
          { lng: 179.99, lat: 10 },
          { lng: -179.99, lat: 10 },
        ],
      },
    });
  }

  it.each(["category", "brand"])("searches both sides of the date line by %s", (source) => {
    crossDateLine();
    const filter: OverpassFilter = {
      selectors: [{ tags: [{ key: "brand:wikidata", op: "=", value: "Q1" }] }],
    };
    const { result } = renderHook(() =>
      useRouteSearch(source === "brand" ? { filter } : { category: "cafes" }),
    );
    expect(result.current.results.map((poi) => poi.place.id)).toEqual(["east", "edge", "west"]);
  });

  it("shows loading when a failed search automatically retries with no pins", async () => {
    const core = await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core");
    vi.mocked(useCategorySearch).mockImplementation(core.useCategorySearch);
    const retry = Promise.withResolvers<{ results: Poi[] }>();
    vi.spyOn(apiClient, "get")
      .mockRejectedValueOnce(new ApiRequestAbortedError("timeout"))
      .mockReturnValue(retry.promise);
    const { result, queryClient, unmount } = renderHookWithQuery(() =>
      useRouteSearch({ category: "cafes" }),
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    const refresh = queryClient.refetchQueries({ type: "active" });
    await waitFor(() => expect(result.current.isError).toBe(false));
    expect(result.current.isLoading).toBe(true);
    retry.resolve({ results: [] });
    await refresh;
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    unmount();
    queryClient.clear();
  });

  it("keeps a stop unreachable while checking new results, unless its entrance changes", async () => {
    directions.mockImplementation(async ({ waypoints }) => ({
      provider: "routing-fixture",
      routes: waypoints.length === 2 ? [freshRoute()] : [],
    }));
    categoryPlaces = [places[0]];
    const { result, rerender } = renderHook(() => useRouteSearch({ category: "cafes" }));
    const first = () => nth(result.current.results, 0);
    await waitFor(() => expect(first().detour?.kind).toBe("unreachable"));
    directions.mockReturnValue(new Promise(() => {}));
    categoryPlaces = [places[0], places[1]];
    rerender();
    expect(first().detour?.kind).toBe("unreachable");
    expect(nth(result.current.results, 1).detourPending).toBe(true);
    categoryPlaces = [{ ...places[0], routingEntrance: [0.0011, 0] }, places[1]];
    rerender();
    expect(first().detour).toBeUndefined();
  });

  it("keeps verified detours when a failed date line search area refreshes", async () => {
    crossDateLine();
    directions.mockImplementation(async ({ waypoints }) => ({
      provider: "routing-fixture",
      routes: waypoints[1][0] === 180 ? [] : [freshRoute()],
    }));
    const core = await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core");
    vi.mocked(useCategorySearch).mockImplementation(core.useCategorySearch);
    let response = Promise.withResolvers<{ results: Poi[] }>();
    vi.spyOn(apiClient, "get").mockImplementation(async (_, params) =>
      Number(params?.west) === -180 ? response.promise : { results: east },
    );
    const { result, rerender, queryClient, unmount } = renderHookWithQuery(
      (active: boolean) => useRouteSearch(active ? { category: "cafes" } : null),
      { initialProps: true },
    );
    const kinds = () => result.current.results.map((poi) => poi.detour?.kind);
    await waitFor(() => expect(result.current.results).toHaveLength(2));
    expect(result.current.isLoading).toBe(true);
    expect(directions).not.toHaveBeenCalled();
    response.reject(new ApiRequestAbortedError("timeout"));
    await waitFor(() => expect(kinds()).toEqual(["network", "unreachable"]));
    expect(result.current.isError).toBe(true);
    directions.mockClear();

    response = Promise.withResolvers();
    const refresh = queryClient.refetchQueries({ predicate: (q) => q.state.status === "error" });
    await waitFor(() => expect(result.current.isError).toBe(false));
    expect(kinds()).toEqual(["network", "unreachable"]);
    expect(result.current.isLoading).toBe(false);
    response.reject(new ApiRequestAbortedError("timeout"));
    await refresh;
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(directions).not.toHaveBeenCalled();

    // Clearing and repeating the search is a new intent, even with cached results.
    rerender(false);
    response = Promise.withResolvers();
    rerender(true);
    expect(result.current.isLoading).toBe(true);
    expect(directions).not.toHaveBeenCalled();
    response.resolve({ results: west });
    await waitFor(() => expect(kinds()).toEqual(["network", "unreachable", "network"]));
    unmount();
    queryClient.clear();
  });

  it("publishes network deltas and keeps provider/options on every comparison", async () => {
    const route = freshRoute();
    follow(route, {
      routeProvider: "routing-fixture",
      journey: { ...journey, avoidHighways: true, avoidFerries: true },
    });
    directions.mockImplementation(async (value: unknown) => {
      const { waypoints: points } = value as { waypoints: [number, number][] };
      return {
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [
          {
            ...route,
            duration: points.length === 2 ? 60 : 180,
            distance: points.length === 2 ? 444 : 1444,
          },
        ],
      };
    });
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await waitFor(() => expect(nth(result.current.results, 0).detour?.kind).toBe("network"));
    expect(nth(result.current.results, 0).detourSeconds).toBe(120);
    expect(nth(result.current.results, 0).detourMeters).toBe(1000);
    for (const [params, , options] of directions.mock.calls) {
      expect(params).toMatchObject({
        provider: "routing-fixture",
        heading: 90,
        avoidTolls: true,
        avoidHighways: true,
        avoidFerries: true,
        avoidClosures: true,
      });
      expect((options as { signal: AbortSignal } | undefined)?.signal).toBeInstanceOf(AbortSignal);
    }
    const calls = directions.mock.calls.length;
    for (let i = 1; i <= 5; i++) act(() => publishProgress(i * 10));
    expect(directions).toHaveBeenCalledTimes(calls);
  });

  it("invalidates a held network claim immediately after provider changes", async () => {
    const route = freshRoute();
    directions.mockResolvedValue({
      waypoints,
      activeRouteIndex: 0,
      provider: "routing-fixture",
      routes: [route],
    });
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await waitFor(() => expect(nth(result.current.results, 0).detour?.kind).toBe("network"));
    directions.mockReturnValue(new Promise(() => {}));
    act(() => useNavigationStore.setState({ routeProvider: "routing-other" }));
    expect(nth(result.current.results, 0).detour?.kind).not.toBe("network");
  });

  it("rejects a late added stop after another session starts with the same route", async () => {
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await act(async () => {});
    directions.mockClear();
    const original = useNavigationStore.getState().route;
    assert.exists(original);
    let finish!: (result: DirectionsResult) => void;
    directions.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.addStop(places[1]);
    });
    const finishStop = finish;
    act(() => {
      useNavigationStore.getState().clearTrip();
      follow(original, { sessionId: "another-trip" });
    });
    await act(async () => {
      finishStop({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      });
      expect(await pending).toBe(false);
    });
    expect(accepted).toEqual([]);
  });

  it("cancels its stop request and ignores a late answer", async () => {
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await act(async () => {});
    directions.mockClear();
    let finish!: (value: DirectionsResult) => void;
    directions.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.addStop(places[1]);
    });
    const finishStop = finish;
    const signal = (nth(directions.mock.calls, 0)[2] as { signal: AbortSignal } | undefined)
      ?.signal;
    act(() => result.current.cancelAddStop());
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finishStop({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      });
      expect(await pending).toBe(false);
    });
    expect(accepted).toEqual([]);
  });

  it("lets only the latest competing stop selection commit", async () => {
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    await act(async () => {});
    directions.mockClear();
    const finishes: ((value: DirectionsResult) => void)[] = [];
    directions.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishes.push(resolve);
        }),
    );
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.addStop(places[0]);
    });
    act(() => {
      second = result.current.addStop(places[2]);
    });
    expect(directions).toHaveBeenCalledTimes(2);
    await act(async () => {
      nth(
        finishes,
        1,
      )({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      });
      expect(await second).toBe(true);
    });
    await act(async () => {
      nth(
        finishes,
        0,
      )({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      });
      expect(await first).toBe(false);
    });
    expect(accepted).toHaveLength(1);
    expect(sent().destinationWaypoints).toEqual([
      waypoints[0],
      places[2].coordinates,
      waypoints[1],
    ]);
  });

  it("expires held estimates without polling the provider", async () => {
    vi.useFakeTimers();
    try {
      directions.mockResolvedValue({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      });
      const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
      await act(async () => {});
      expect(nth(result.current.results, 0).detour?.kind).toBe("network");
      const calls = directions.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(60_001));
      expect(nth(result.current.results, 0).detour?.kind).not.toBe("network");
      expect(directions).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("handing the new route to the trip", () => {
    const answer: DirectionsResult = {
      waypoints,
      activeRouteIndex: 0,
      provider: "routing-fixture",
      routes: [freshRoute()],
    };

    it("measures detours, then has the trip follow the route with the stop", async () => {
      directions.mockResolvedValue(answer);
      const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
      await waitFor(() => expect(nth(result.current.results, 0).detour?.kind).toBe("network"));
      const before = useNavigationStore.getState();
      const statuses = new Set<string>();
      const unsubscribe = useNavigationStore.subscribe((s) => statuses.add(s.status));
      await act(async () => {
        expect(await result.current.addStop(places[1])).toBe(true);
      });
      unsubscribe();

      expect(directions.mock.calls.at(-1)?.[0]).toMatchObject({
        waypoints: [[0, 0], places[1].coordinates, [0.004, 0]],
        avoidTolls: true,
        provider: "routing-fixture",
      });
      expect(replaceRoute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          route: answer.routes[0],
          destinationWaypoints: [[0, 0], places[1].coordinates, [0.004, 0]],
          routeProvider: "routing-fixture",
          journey: expect.objectContaining({
            waypoints: [
              journey.waypoints[0],
              expect.objectContaining({ label: "B", lng: 0.002, lat: -0.0003 }),
              journey.waypoints[1],
            ],
          }),
        }),
      );
      // The trip says itself what it follows; the page only shows it.
      expect(useNavigationStore.getState().route).toBe(before.route);
      expect(statuses).toEqual(new Set());
    });

    it("does not add a stop the driver has given up on", async () => {
      directions.mockResolvedValue(answer);
      let release!: (value: boolean) => void;
      replaceRoute.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
      let pending!: Promise<boolean>;
      await act(async () => {
        pending = result.current.addStop(places[1]);
      });
      const { wanted } = nth(replaceRoute.mock.calls, 0)[0] as { wanted: () => boolean };
      publishProgress(10);
      expect(wanted()).toBe(true);
      act(() => result.current.cancelAddStop());
      expect(wanted()).toBe(false);
      release(false);
      await expect(pending).resolves.toBe(false);
    });

    it("says when the trip keeps its route", async () => {
      directions.mockResolvedValue(answer);
      replaceRoute.mockResolvedValue(false);
      const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
      await act(async () => {
        expect(await result.current.addStop(places[1])).toBe(false);
      });
      expect(useNavigationStore.getState().rerouteFailedNonce).toBe(0);
    });

    it("drops the stop when the trip has rerouted meanwhile", async () => {
      const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
      await act(async () => {});
      let finish!: (value: DirectionsResult) => void;
      directions.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      let pending!: Promise<boolean>;
      act(() => {
        pending = result.current.addStop(places[1]);
      });
      const finishStop = finish;
      act(() => follow());
      await act(async () => {
        finishStop(answer);
        expect(await pending).toBe(false);
      });
      expect(accepted).toEqual([]);
    });

    it("keeps an added stop through position updates", async () => {
      const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
      await act(async () => {});
      directions.mockResolvedValue(answer);
      let pending!: Promise<boolean>;
      act(() => {
        pending = result.current.addStop(places[1]);
        publishProgress(10);
      });
      await act(async () => {
        expect(await pending).toBe(true);
      });
    });
  });

  it("aborts evaluation on unmount and never issues remaining candidate requests", async () => {
    let finish!: (value: DirectionsResult) => void;
    directions.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { unmount } = renderHook(() => useRouteSearch({ category: "fuel" }));
    const signal = (directions.mock.calls[0]?.[2] as { signal: AbortSignal } | undefined)?.signal;
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () =>
      finish({
        waypoints,
        activeRouteIndex: 0,
        provider: "routing-fixture",
        routes: [freshRoute()],
      }),
    );
    expect(directions).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setRouteMatcherCounting(false);
    resetRouteMatcherCounters();
    useNavigationStore.getState().clearTrip();
    filterSearchResult = { data: undefined, isLoading: false, isError: false };
    categoryPlaces = places;
  });

  it("selects the filter search over the category search when a filter is given", () => {
    // Same route, same progress (none published — both hooks read the default
    // alongMeters=0). The category and filter mocks return deliberately
    // different fixtures (`places` vs `filterPlaces`, 3 items vs 2, disjoint
    // ids), so the filter-path render's `results` can only match `filterPlaces`
    // if `active` inside useRouteSearch actually picked `useFilterSearch`. If
    // `active` were inverted or hardcoded to the category hook, this render
    // would come back with `places`' 3 ids instead and the assertions below
    // would fail.
    const { result: categoryResult } = renderHook(() => useRouteSearch({ category: "fuel" }));
    expect(categoryResult.current.results.length).toBe(places.length);
    expect(categoryResult.current.results.map((r) => r.place.id).sort()).toEqual(["a", "b", "c"]);
    expect(categoryResult.current.isLoading).toBe(false);
    expect(categoryResult.current.isError).toBe(false);

    filterSearchResult = { data: { results: filterPlaces }, isLoading: false, isError: false };
    const brandFilter: OverpassFilter = {
      selectors: [{ tags: [{ key: "brand:wikidata", op: "=", value: "Q1" }] }],
    };
    const { result: filterResult } = renderHook(() => useRouteSearch({ filter: brandFilter }));

    expect(filterResult.current.results.length).toBe(filterPlaces.length);
    expect(filterResult.current.results.map((r) => r.place.id).sort()).toEqual(["x", "y"]);
    expect(filterResult.current.isLoading).toBe(false);
    expect(filterResult.current.isError).toBe(false);
  });

  it("indexes the route once and reuses it for progress-only refreshes", () => {
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    expect(result.current.results.length).toBeGreaterThan(0);
    expect(readRouteMatcherCounters().preparations).toBe(1);

    // Five ~1 Hz position updates: each refilters the POIs against the live
    // along-distance, and none of them may rebuild the index.
    for (let i = 1; i <= 5; i++) {
      act(() => publishProgress(10 * i));
    }

    const counters = readRouteMatcherCounters();
    expect(counters.preparations).toBe(1);
    // Unchanged places are projected only once; each fix just refilters them.
    expect(counters.snaps).toBe(places.length);
  });

  it("updates ahead filtering and detour time without resnapping on speed changes", () => {
    const { result } = renderHook(() => useRouteSearch({ category: "fuel" }));
    const initial = result.current.results.find((r) => r.place.id === "b");
    if (!initial) throw new Error("missing initial POI");
    act(() => publishProgress(150));
    expect(result.current.results.map((r) => r.place.id)).toEqual(["b", "c"]);
    const slower = result.current.results.find((r) => r.place.id === "b");
    if (!slower) throw new Error("missing updated POI");
    expect(slower.detourSeconds).toBeCloseTo(initial.detourMeters / 12);
    act(() =>
      useNavigationStore.setState((state) => ({
        progress: state.progress ? { ...state.progress, speedMps: 24 } : null,
      })),
    );
    expect(nth(result.current.results, 0).detourSeconds).toBeCloseTo(slower.detourSeconds / 2);
    expect(readRouteMatcherCounters().snaps).toBe(places.length);
  });

  it("reprojects a new filter result array including changed coordinates", () => {
    const filter: OverpassFilter = {
      selectors: [{ tags: [{ key: "brand", op: "=", value: "x" }] }],
    };
    filterSearchResult = { data: { results: places }, isLoading: false, isError: false };
    const { result, rerender } = renderHook(() => useRouteSearch({ filter }));
    const initial = nth(result.current.results, 0).alongMeters;
    const refreshed = places.map((p) => ({
      ...p,
      coordinates: [p.coordinates[0] + 0.0005, p.coordinates[1]] as [number, number],
    }));
    filterSearchResult = { ...filterSearchResult, data: { results: refreshed } };
    rerender();
    expect(nth(result.current.results, 0).alongMeters).toBeGreaterThan(initial);
    expect(readRouteMatcherCounters().snaps).toBe(places.length * 2);
  });

  it("indexes the replacement route once when the route is swapped", () => {
    const { rerender } = renderHook(() => useRouteSearch({ category: "fuel" }));
    expect(readRouteMatcherCounters().preparations).toBe(1);

    act(() => follow());
    rerender();
    act(() => publishProgress(25));

    expect(readRouteMatcherCounters().preparations).toBe(2);
  });
});
