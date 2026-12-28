// @vitest-environment jsdom

import type {
  BoundingBox,
  CategoryPlace,
  DataSourceResult,
  LngLat,
  OverpassFilter,
  Route,
} from "@openmapx/core";
import { act, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nth, renderHookWithQuery } from "@/test";

interface Pending {
  key: string;
  signal: AbortSignal;
  bbox: BoundingBox;
  resolve: (value: { results: CategoryPlace[]; partial: boolean; truncated?: boolean }) => void;
  reject: (error: Error) => void;
}

const search = vi.hoisted(() => ({
  pending: [] as Pending[],
  calls: [] as string[],
  filterCalls: [] as string[],
  fuel: [] as {
    resolve: (value: { data: DataSourceResult[] }) => void;
    reject: (error: Error) => void;
  }[],
}));
const directions = vi.hoisted(() => vi.fn());

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  const options = (kind: string, value: string, bbox: BoundingBox, lang?: string) => ({
    queryKey: [kind, value, bbox, lang] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const key = `${kind}:${value}:${bbox.west.toFixed(3)}`;
        (kind === "filter-search" ? search.filterCalls : search.calls).push(key);
        search.pending.push({ key, bbox, signal, resolve, reject });
      }),
    gcTime: 300_000,
    retry: false,
  });
  return {
    ...actual,
    fetchDirections: directions,
    categorySearchQueryOptions: (category: string, bbox: BoundingBox, lang?: string) =>
      options("category-search", category, bbox, lang),
    filterSearchQueryOptions: (filter: OverpassFilter, bbox: BoundingBox, lang?: string) =>
      options("filter-search", JSON.stringify(filter), bbox, lang),
    useDataSources: () => ({ data: { sources: [{ id: "fuel" }] }, isError: false }),
    dataSourceSearchQueryOptions: (sourceId: string, bbox: BoundingBox, filters: object) => ({
      queryKey: ["data-source-search", sourceId, bbox, filters] as const,
      queryFn: () =>
        new Promise((resolve, reject) => {
          search.fuel.push({ resolve, reject });
        }),
      gcTime: 300_000,
    }),
  };
});

import {
  PLANNED_SEARCH_CONCURRENCY,
  usePlannedRouteSearch,
  usePlannedStopDetour,
} from "./usePlannedRouteSearch";

/** Due east along the equator; 1 km ≈ 1/111.32°. */
const KM = 1 / 111.32;
const eastLine = (km: number): LngLat[] =>
  Array.from({ length: km + 1 }, (_, i) => [i * KM, 0] as LngLat);
const place = (id: string, km: number, offMeters = 100): CategoryPlace => ({
  id,
  name: id,
  coordinates: [km * KM, offMeters / 111_320],
});
const settle = async (index: number, results: CategoryPlace[], extra: object = {}) => {
  await act(async () => {
    nth(search.pending, index).resolve({ results, partial: false, ...extra });
  });
};

beforeEach(() => {
  search.pending = [];
  search.calls = [];
  search.filterCalls = [];
  search.fuel = [];
  directions.mockReset();
});

describe("usePlannedRouteSearch", () => {
  it("retires previous areas on a route change and excludes a distant stop", async () => {
    // A short polyline on the route from Aachen to Cologne and two synthetic cafés.
    const aachen: LngLat[] = [
      [6.084, 50.775],
      [6.13, 50.82],
      [6.2, 50.86],
    ];
    const nearby: CategoryPlace = { id: "near", name: "Café", coordinates: [6.13, 50.821] };
    const far: CategoryPlace = { id: "far", name: "Other café", coordinates: [6.13, 50.8] };
    let line = eastLine(10);
    const { result, rerender } = renderHookWithQuery(() =>
      usePlannedRouteSearch(line, { category: "cafes" }, "en", "driving"),
    );
    await waitFor(() => expect(search.pending).toHaveLength(1));
    line = aachen;
    rerender();
    await waitFor(() => expect(search.pending).toHaveLength(2));
    expect(nth(search.pending, 0).signal.aborted).toBe(true);
    await settle(0, [place("retired", 1)]);
    await settle(1, [far, nearby]);
    await waitFor(() => expect(result.current.results).toHaveLength(1));
    expect(nth(result.current.results, 0).place.id).toBe("near");
    expect(nth(result.current.results, 0).deviationMeters).toBeLessThan(1000);
  });

  it("keeps closer to a walking route, in the area it asks for and in the results", async () => {
    const geometry = eastLine(5);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "toilets" }, "en", "walking"),
    );
    await waitFor(() => expect(search.pending).toHaveLength(1));
    expect(nth(search.pending, 0).bbox.north * 111_320).toBeLessThan(600);
    await settle(0, [place("close", 2, 400), place("far", 3, 900)]);
    await waitFor(() => expect(result.current.isSearching).toBe(false));
    expect(result.current.results.map((r) => r.place.id)).toEqual(["close"]);
  });

  it("issues no request without a search", () => {
    const geometry = eastLine(60);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, null, "en", "driving"),
    );
    expect(search.calls).toEqual([]);
    expect(result.current.results).toEqual([]);
    expect(result.current.isSearching).toBe(false);
  });

  it("keeps at most two areas in flight, in route order", async () => {
    const geometry = eastLine(60);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "ev_charging" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(2));
    expect(result.current).toMatchObject({ totalChunks: 3, settledChunks: 0, isSearching: true });
    expect(search.pending.map((p) => p.bbox.west < 1 * KM)).toEqual([true, false]);
    await settle(0, []);
    await waitFor(() => expect(search.calls).toHaveLength(3));
    expect(nth(search.pending, 2).bbox.east).toBeGreaterThan(59 * KM);
  });

  it("merges overlapping areas once each, in route order, within the corridor", async () => {
    const geometry = eastLine(40);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "preset:amenity/fuel" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(2));
    await settle(1, [place("late", 30), place("shared", 25)]);
    await settle(0, [place("shared", 25), place("early", 5), place("far-off", 10, 2000)]);
    await waitFor(() => expect(result.current.isSearching).toBe(false));
    expect(result.current.results.map((r) => r.place.id)).toEqual(["early", "shared", "late"]);
    expect(nth(result.current.results, 0).alongMeters).toBeCloseTo(5000, -2);
    expect(result.current).toMatchObject({
      settledChunks: 2,
      failedChunks: 0,
      truncated: false,
      incomplete: false,
      capped: false,
    });
  });

  it("reports how far a very long route was searched", async () => {
    const geometry = eastLine(1200);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "hotels" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(2));
    expect(result.current).toMatchObject({
      capped: true,
      searchedMeters: 1_000_000,
      totalChunks: 40,
    });
  });

  it("does not let a failed area block the rest, and retries only that area", async () => {
    const geometry = eastLine(60);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "parking" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(2));
    await act(async () => nth(search.pending, 0).reject(new Error("overpass_unavailable")));
    await waitFor(() => expect(search.calls).toHaveLength(3));
    await settle(1, [place("p", 30)]);
    await settle(2, [], { truncated: true });
    await waitFor(() => expect(result.current.isSearching).toBe(false));
    expect(result.current).toMatchObject({ failedChunks: 1, truncated: true, settledChunks: 3 });
    expect(result.current.results.map((r) => r.place.id)).toEqual(["p"]);
    act(() => result.current.retry());
    await waitFor(() => expect(search.calls).toHaveLength(4));
    expect(search.calls[3]).toBe(search.calls[0]);
  });

  it("does not refetch every cached area at once when the search is shown again", async () => {
    const geometry = eastLine(60);
    const first = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "hotels" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(2));
    await settle(0, []);
    await settle(1, []);
    await waitFor(() => expect(search.calls).toHaveLength(3));
    await settle(2, []);
    first.unmount();
    await first.queryClient.invalidateQueries();
    const before = search.calls.length;
    const again = renderHookWithQuery(
      () => usePlannedRouteSearch(geometry, { category: "hotels" }, "en", "driving"),
      { queryClient: first.queryClient },
    );
    await act(async () => {});
    expect(search.calls.length - before).toBeLessThanOrEqual(PLANNED_SEARCH_CONCURRENCY);
    expect(again.result.current.isSearching).toBe(false);
  });

  it("retries failed areas two at a time", async () => {
    const geometry = eastLine(60);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "parking" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(2));
    await act(async () => nth(search.pending, 0).reject(new Error("down")));
    await act(async () => nth(search.pending, 1).reject(new Error("down")));
    await waitFor(() => expect(search.calls).toHaveLength(3));
    await act(async () => nth(search.pending, 2).reject(new Error("down")));
    await waitFor(() => expect(result.current.failedChunks).toBe(3));
    act(() => result.current.retry());
    await waitFor(() => expect(search.calls).toHaveLength(5));
    await act(async () => {});
    expect(search.calls).toHaveLength(5);
    await settle(3, []);
    await waitFor(() => expect(search.calls).toHaveLength(6));
    await settle(4, []);
    await settle(5, []);
    await waitFor(() => expect(result.current.failedChunks).toBe(0));
    await waitFor(() => expect(result.current.isSearching).toBe(false), { timeout: 3000 });
    expect(search.calls).toHaveLength(6);
  });

  it("marks a partial area answer as incomplete", async () => {
    const geometry = eastLine(20);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "cafes" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(1));
    await settle(0, [], { partial: true });
    await waitFor(() => expect(result.current.incomplete).toBe(true));
  });

  it("searches a chain with the filter search", async () => {
    const geometry = eastLine(20);
    const filter: OverpassFilter = {
      selectors: [{ tags: [{ key: "brand:wikidata", op: "=", value: "Q1" }] }],
    };
    renderHookWithQuery(() => usePlannedRouteSearch(geometry, { filter }, "en", "driving"));
    await waitFor(() => expect(search.filterCalls).toHaveLength(1));
    expect(search.calls).toEqual([]);
  });

  it("looks up the prices of the fuel stations it lists", async () => {
    const geometry = eastLine(20);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "preset:amenity/fuel" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(1));
    await settle(0, [place("aral", 5), place("jet", 15)]);
    await waitFor(() => expect(search.fuel.length).toBeGreaterThan(0));
    expect(result.current.results.map((r) => r.place.id)).toEqual(["aral", "jet"]);
    expect(result.current.fuelPrices?.get("aral")).toEqual({ status: "loading" });
    await act(async () =>
      nth(search.fuel, 0).resolve({
        data: [
          {
            id: "tk-aral",
            name: "Aral",
            coordinates: place("aral", 5).coordinates,
            source: "tankerkoenig",
            variant: "open",
            labelSummary: { $t: "summary.priceAge" },
            sortValues: { diesel: 1.559 },
          },
        ],
      }),
    );
    await waitFor(() => expect(result.current.fuelPrices?.get("aral")?.status).toBe("priced"));
  });

  it("makes no fuel lookup for other kinds of stop or a chain", async () => {
    const geometry = eastLine(20);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "parking" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(1));
    await settle(0, [place("p", 5)]);
    await waitFor(() => expect(result.current.isSearching).toBe(false));
    const filter: OverpassFilter = {
      selectors: [{ tags: [{ key: "brand:wikidata", op: "=", value: "Q1" }] }],
    };
    renderHookWithQuery(() => usePlannedRouteSearch(geometry, { filter }, "en", "driving"));
    await waitFor(() => expect(search.filterCalls).toHaveLength(1));
    await act(async () =>
      nth(search.pending, 1).resolve({ results: [place("q", 5)], partial: false }),
    );
    await act(async () => {});
    expect(search.fuel).toEqual([]);
    expect(result.current.fuelPrices).toBeNull();
  });

  it("keeps listing fuel stations when their price lookup fails", async () => {
    const geometry = eastLine(20);
    const { result } = renderHookWithQuery(() =>
      usePlannedRouteSearch(geometry, { category: "preset:amenity/fuel" }, "en", "driving"),
    );
    await waitFor(() => expect(search.calls).toHaveLength(1));
    await settle(0, [place("aral", 5)]);
    await waitFor(() => expect(search.fuel).toHaveLength(1));
    await act(async () => nth(search.fuel, 0).reject(new Error("fuel_unavailable")));
    // No answer carried a price, so the failed stop gets no marker rather than "unknown".
    await waitFor(() => expect(result.current.fuelPrices?.has("aral")).toBe(false));
    expect(result.current.results.map((r) => r.place.id)).toEqual(["aral"]);
    expect(result.current.failedChunks).toBe(0);
    expect(result.current.isSearching).toBe(false);
  });
});

describe("usePlannedStopDetour", () => {
  const geometry = eastLine(20);
  const waypoints: LngLat[] = [
    [0, 0],
    [10 * KM, 0],
    [20 * KM, 0],
  ];
  const routeOf = (seconds: number) => ({
    routes: [{ distance: seconds * 10, duration: seconds, geometry, legs: [], steps: [] }],
    provider: "valhalla",
  });

  it("compares the stop with the displayed route, requested like it", async () => {
    directions.mockImplementation(async () => routeOf(1180));
    const candidate = { id: "aral", coordinates: [15 * KM, 0.0005] as LngLat };
    const displayed = { ...routeOf(1000).routes[0], mode: "motorcycle" } as unknown as Route;
    const { result } = renderHookWithQuery(() =>
      usePlannedStopDetour({
        route: displayed,
        waypoints,
        candidate,
        provider: "valhalla",
        request: { mode: "motorcycle", avoidHighways: true, avoidTolls: true, lang: "de" },
      }),
    );
    await waitFor(() => expect(result.current.detour?.kind).toBe("network"));
    expect(result.current.detour).toMatchObject({ kind: "network", seconds: 180 });
    const requests = directions.mock.calls.map(([request]) => request as { waypoints: LngLat[] });
    expect(requests.map((r) => r.waypoints)).toEqual([
      [waypoints[0], waypoints[1], candidate.coordinates, waypoints[2]],
    ]);
    expect(requests[0]).toMatchObject({
      mode: "motorcycle",
      avoidHighways: true,
      avoidTolls: true,
      lang: "de",
      provider: "valhalla",
    });
  });

  it("cancels the old detour even if a reroute retains its endpoints, midpoint, distance and duration", async () => {
    directions.mockImplementation(() => new Promise(() => {}));
    let line = geometry;
    const { rerender } = renderHookWithQuery(() =>
      usePlannedStopDetour({
        route: { ...nth(routeOf(1000).routes, 0), geometry: line, mode: "driving" },
        waypoints,
        candidate: { id: "stop", coordinates: [15 * KM, 0.0005] },
        provider: "valhalla",
        request: { mode: "driving", lang: "en" },
      }),
    );
    await waitFor(() => expect(directions).toHaveBeenCalledOnce());
    const previous = directions.mock.calls[0]?.[2].signal;
    line = geometry.map((point, index) => (index === 4 ? [4 * KM, 0.001] : point));
    rerender();
    expect(previous.aborted).toBe(true);
    await waitFor(() => expect(directions).toHaveBeenCalledTimes(2));
  });

  it("requests a baseline when the displayed route's provider is unknown", async () => {
    directions.mockImplementation(async (request: unknown) =>
      routeOf((request as { waypoints: LngLat[] }).waypoints.length === 3 ? 1000 : 1180),
    );
    const { result } = renderHookWithQuery(() =>
      usePlannedStopDetour({
        route: routeOf(900).routes[0] as unknown as Route,
        waypoints,
        candidate: { id: "aral", coordinates: [15 * KM, 0.0005] },
        request: { mode: "driving", lang: "en" },
      }),
    );
    await waitFor(() => expect(result.current.detour?.kind).toBe("network"));
    expect(directions).toHaveBeenCalledTimes(2);
    expect(result.current.detour).toMatchObject({ seconds: 180 });
  });

  it("does not request anything without a selected stop", () => {
    renderHookWithQuery(() =>
      usePlannedStopDetour({
        route: routeOf(900).routes[0] as unknown as Route,
        waypoints,
        candidate: null,
        request: { mode: "driving", lang: "en" },
      }),
    );
    expect(directions).not.toHaveBeenCalled();
  });
});
