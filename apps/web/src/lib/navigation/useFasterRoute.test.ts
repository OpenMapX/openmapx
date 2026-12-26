// @vitest-environment jsdom

import {
  readRouteMatcherCounters,
  remainingWaypoints,
  resetRouteMatcherCounters,
  setRouteMatcherCounting,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNavRecordingStore } from "./navRecordingStore";

const fetchDirections = vi.fn();
vi.mock("@openmapx/core", async () => {
  const actual = await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core");
  return { ...actual, fetchDirections: (...a: unknown[]) => fetchDirections(...a) };
});

vi.mock("next-intl", () => ({ useLocale: () => "en" }));

import { useFasterRoute } from "./useFasterRoute";

const routeOf = (duration: number, lat: number) => ({
  distance: 20_000,
  duration,
  geometry: [
    [0, lat],
    [0.09, lat],
    [0.18, lat],
  ] as [number, number][],
  legs: [],
  steps: [],
  mode: "driving" as const,
});

const start = (mode: "driving" | "walking" = "driving") => {
  useNavigationStore.getState().stopNavigation();
  useNavigationStore.getState().startGroundNavigation(
    routeOf(3600, 0),
    mode,
    [
      [0, 0],
      [0.18, 0],
    ],
    [],
    undefined,
    {
      routeOptions: {
        avoidHighways: true,
        avoidTolls: true,
        avoidFerries: true,
        avoidClosures: true,
      },
    },
  );
  useNavigationStore.getState().applyProgress({
    snapped: [0.045, 0],
    alongMeters: 5_000,
    deviationMeters: 0,
    segmentIndex: 0,
    etaEpochMs: Date.now() + 4_500_000,
    durationRemaining: 4_500,
    bearing: 90,
    speedMps: 30,
  } as never);
};

beforeEach(() => {
  vi.useFakeTimers();
  fetchDirections.mockReset();
  fetchDirections.mockResolvedValue({ routes: [], waypoints: [], activeRouteIndex: 0 });
  useSettingsStore.setState({ fasterRoutes: true });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  start();
});

afterEach(() => {
  vi.useRealTimers();
  useNavigationStore.getState().stopNavigation();
  useNavRecordingStore.setState({ replaying: false });
});

describe("useFasterRoute", () => {
  it("checks after five minutes, not before", async () => {
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(299_000));
    expect(fetchDirections).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(fetchDirections).toHaveBeenCalledTimes(1);
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({
        heading: 90,
        avoidHighways: true,
        avoidTolls: true,
        avoidFerries: true,
        avoidClosures: true,
      }),
    );
  });

  it("does not check when the setting is off", async () => {
    useSettingsStore.setState({ fasterRoutes: false });
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(310_000));
    expect(fetchDirections).not.toHaveBeenCalled();
  });

  it("withdraws a pending offer when the setting is turned off", () => {
    useNavigationStore.getState().proposeFasterRoute({
      route: routeOf(2700, 0),
      alternatives: [],
      savedSeconds: 900,
      proposedAtMs: Date.now(),
    });
    renderHook(() => useFasterRoute());
    act(() => useSettingsStore.setState({ fasterRoutes: false }));
    expect(useNavigationStore.getState().fasterRoute).toBeNull();
  });

  it("does not check when walking", async () => {
    start("walking");
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(310_000));
    expect(fetchDirections).not.toHaveBeenCalled();
  });

  it("does not check while off-route", async () => {
    useNavigationStore.getState().setOffRoute(true);
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(310_000));
    expect(fetchDirections).not.toHaveBeenCalled();
  });

  it("does not check while offline", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(310_000));
    expect(fetchDirections).not.toHaveBeenCalled();
  });

  it("checks again once the connection is back", async () => {
    renderHook(() => useFasterRoute());
    act(() => useNavigationStore.getState().setConnectivity("offline"));
    await act(async () => vi.advanceTimersByTimeAsync(301_000));
    expect(fetchDirections).not.toHaveBeenCalled();
    act(() => useNavigationStore.getState().setConnectivity("online"));
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    expect(fetchDirections).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "keeps the captured remaining itinerary until acceptance=%s",
    async (accept) => {
      const original: [number, number][] = [
        [0, 0],
        [0.02, 0],
        [0.12, 0],
        [0.18, 0],
      ];
      useNavigationStore.setState({ destinationWaypoints: original });
      const candidate = {
        ...routeOf(2700, 0),
        geometry: [
          [0.045, 0],
          [0.09, 0],
          [0.11, 0.009],
          [0.12, 0],
          [0.18, 0],
        ] as [number, number][],
      };
      fetchDirections.mockResolvedValue({
        routes: [candidate],
        waypoints: [],
        activeRouteIndex: 0,
      });
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(301_000));
      const captured = [
        [0.045, 0],
        [0.12, 0],
        [0.18, 0],
      ];
      expect(fetchDirections).toHaveBeenCalledWith(
        expect.objectContaining({ waypoints: captured }),
      );
      expect(useNavigationStore.getState().fasterRoute).not.toBeNull();
      expect(useNavigationStore.getState().fasterRoute?.savedSeconds).toBeGreaterThanOrEqual(300);
      expect(useNavigationStore.getState().destinationWaypoints).toEqual(original);
      act(() => {
        if (accept) useNavigationStore.getState().acceptFasterRoute();
        else useNavigationStore.getState().dismissFasterRoute();
      });
      const state = useNavigationStore.getState();
      expect(state.destinationWaypoints).toEqual(accept ? captured : original);
      if (accept) {
        expect(state.progress).toBeNull();
        expect(
          remainingWaypoints(candidate.geometry, state.destinationWaypoints, [0.05, 0], 0),
        ).toEqual([
          [0.05, 0],
          [0.12, 0],
          [0.18, 0],
        ]);
      }
    },
  );

  describe("in the installed app", () => {
    const snapshot = (revision: number) =>
      useNavigationStore.getState().applyNativeFullSnapshot({
        sessionId: "trip",
        revision,
        fingerprint: "followed",
        kind: "ground",
        status: "navigating",
        mode: "driving",
        route: { ...routeOf(3600, 0), legs: [{} as never] },
        journey: {
          version: 2,
          mode: "driving",
          waypoints: [
            { lng: 0, lat: 0 },
            { lng: 0.18, lat: 0 },
          ],
          avoidTolls: true,
        },
        progress: {
          snapped: [0.045, 0],
          alongMeters: 5_000,
          etaEpochMs: Date.now() + 4_500_000,
          speedMps: 30,
        } as never,
      });
    const detour = [
      [0.045, 0],
      [0.09, 0],
      [0.11, 0.009],
      [0.18, 0],
    ];
    beforeEach(() => {
      useSettingsStore.setState({ units: "imperial" });
      snapshot(1);
    });
    afterEach(() => {
      useSettingsStore.setState({ units: "metric" });
      vi.restoreAllMocks();
      useNavigationStore.getState().clearNativeReadModel();
      useNavigationStore.setState({ navigationAuthority: "browser" });
    });

    it("offers a route planned with the journey's stops and options", async () => {
      fetchDirections.mockResolvedValue({
        routes: [{ ...routeOf(2_700, 0), geometry: detour }],
        waypoints: [],
        activeRouteIndex: 0,
        provider: "other",
      });
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(301_000));
      expect(fetchDirections).toHaveBeenCalledWith(
        expect.objectContaining({
          waypoints: [
            [0.045, 0],
            [0.18, 0],
          ],
          avoidTolls: true,
          avoidHighways: false,
          units: "imperial",
        }),
      );
      expect(useNavigationStore.getState().fasterRoute?.provider).toBe("other");
    });

    it("neither checks nor keeps an offer while the page is hidden", async () => {
      useNavigationStore.getState().proposeFasterRoute({
        route: routeOf(2700, 0),
        alternatives: [],
        savedSeconds: 900,
        proposedAtMs: Date.now(),
      });
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      renderHook(() => useFasterRoute());
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(310_000));
      expect(fetchDirections).not.toHaveBeenCalled();
    });

    it("drops an answer that arrives after the page was hidden", async () => {
      let answer!: (value: unknown) => void;
      fetchDirections.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(301_000));
      expect(fetchDirections).toHaveBeenCalledTimes(1);
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      await act(async () => {
        answer({ routes: [{ ...routeOf(2_700, 0), geometry: detour }], provider: "other" });
      });
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });
  });

  describe("with a router that knows the traffic", () => {
    const from: [number, number] = [0.045, 0];
    const via: [number, number] = [0.11, 0];
    const end: [number, number] = [0.18, 0];
    const aheadOf = (duration: number, middle: [number, number]) => ({
      ...routeOf(duration, 0),
      baselineDuration: 2000,
      geometry: [from, [0.09, 0], middle, end] as [number, number][],
    });
    const thisRoad = (duration: number) => aheadOf(duration, via);
    const otherRoad = (duration: number) => aheadOf(duration, [0.11, 0.02]);
    const answer = (...routes: unknown[]) => ({ routes, waypoints: [], activeRouteIndex: 0 });
    const check = async () => {
      // The first position arrives after the start.
      const { progress } = useNavigationStore.getState();
      useNavigationStore.setState({ progress: null });
      renderHook(() => useFasterRoute());
      act(() => useNavigationStore.setState({ progress }));
      await act(async () => vi.advanceTimersByTimeAsync(301_000));
    };

    beforeEach(() => {
      const followed = {
        ...routeOf(3600, 0),
        baselineDuration: 3600,
        geometry: [[0, 0], [0.09, 0], via, end] as [number, number][],
      };
      const { progress } = useNavigationStore.getState();
      useNavigationStore.setState({ route: followed });
      if (progress) {
        useNavigationStore.getState().applyProgress({
          ...progress,
          etaEpochMs: Date.now() + 300_000 + 3_000_000,
          durationRemaining: 3_300,
        });
      }
    });

    it("keeps the time of an answer for the same road", async () => {
      const newer = thisRoad(4000);
      fetchDirections.mockResolvedValue(answer(newer));
      await check();
      expect(fetchDirections).toHaveBeenCalledTimes(1);
      expect(useNavigationStore.getState().routeTiming).toEqual({
        route: newer,
        fromMeters: 5_000,
      });
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });

    it("asks at once after a reload, which keeps the place but not the newer time", async () => {
      fetchDirections.mockResolvedValue(answer(thisRoad(4000)));
      await act(async () => renderHook(() => useFasterRoute()));
      expect(fetchDirections).toHaveBeenCalledTimes(1);
      const { progress } = useNavigationStore.getState();
      expect(((progress?.etaEpochMs ?? 0) - Date.now()) / 1000).toBeCloseTo(4000, 0);
    });

    describe("on a trip planned for a chosen time", () => {
      beforeEach(() => {
        const { route } = useNavigationStore.getState();
        if (!route) throw new Error("no route");
        useNavigationStore.setState({
          route: { ...route, baselineDuration: undefined },
          journey: {
            version: 2,
            mode: "driving",
            waypoints: [
              { lng: 0, lat: 0 },
              { lng: 0.18, lat: 0 },
            ],
            timeMode: "depart",
            tripTime: "2026-01-01T08:00",
          },
        });
        useSettingsStore.setState({ fasterRoutes: false });
      });

      it("keeps the arrival current, also with offers turned off", async () => {
        fetchDirections.mockResolvedValue(answer(thisRoad(4000)));
        await check();
        expect(useNavigationStore.getState().routeTiming?.route.duration).toBe(4000);
      });

      it("stops asking a router that does not know the traffic", async () => {
        const unaware = { ...thisRoad(4000), baselineDuration: undefined };
        fetchDirections.mockResolvedValue(answer(unaware));
        await check();
        await act(async () => vi.advanceTimersByTimeAsync(600_000));
        expect(fetchDirections).toHaveBeenCalledTimes(1);
        expect(useNavigationStore.getState().routeTiming).toBeNull();
      });
    });

    it("asks only the router the route came from", async () => {
      useNavigationStore.setState({ routeProvider: "routing-valhalla" });
      fetchDirections
        .mockResolvedValueOnce(answer(otherRoad(3300)))
        .mockResolvedValueOnce(answer(thisRoad(4800)));
      await check();
      expect(fetchDirections.mock.calls.map(([query]) => query.provider)).toEqual([
        "routing-valhalla",
        "routing-valhalla",
      ]);
    });

    it("offers the way round a jam that appeared on the road ahead", async () => {
      // 50 minutes were left. With the jam it is 80, and the other road takes 55.
      fetchDirections
        .mockResolvedValueOnce(answer(otherRoad(3300)))
        .mockResolvedValueOnce(answer(thisRoad(4800)));
      await check();
      expect(fetchDirections).toHaveBeenCalledTimes(2);
      expect(fetchDirections).toHaveBeenLastCalledWith(
        expect.objectContaining({ waypoints: [from, via, end], heading: 90, avoidTolls: true }),
      );
      const { routeTiming, fasterRoute } = useNavigationStore.getState();
      expect(routeTiming?.route.duration).toBe(4800);
      expect(fasterRoute).toMatchObject({ savedSeconds: 1500, destinationWaypoints: [from, end] });
      expect(fasterRoute?.route.duration).toBe(3300);
    });

    describe("in the installed app", () => {
      beforeEach(() => {
        useNavigationStore.setState({
          navigationAuthority: "native",
          journey: {
            version: 2,
            mode: "driving",
            waypoints: [
              { lng: 0, lat: 0 },
              { lng: 0.18, lat: 0 },
            ],
          },
        });
      });
      afterEach(() => useNavigationStore.setState({ navigationAuthority: "browser" }));

      it("offers the way round a jam and leaves the arrival to the app", async () => {
        fetchDirections
          .mockResolvedValueOnce(answer(otherRoad(3300)))
          .mockResolvedValueOnce(answer(thisRoad(4800)));
        await check();
        expect(useNavigationStore.getState().fasterRoute?.savedSeconds).toBe(1500);
        expect(useNavigationStore.getState().routeTiming).toBeNull();
      });

      it("asks no second time once offers are turned off", async () => {
        fetchDirections.mockImplementationOnce(async () => {
          useSettingsStore.setState({ fasterRoutes: false });
          return answer(otherRoad(3300));
        });
        await check();
        expect(fetchDirections).toHaveBeenCalledTimes(1);
      });

      it("asks nothing with offers turned off", async () => {
        useSettingsStore.setState({ fasterRoutes: false });
        await check();
        expect(fetchDirections).not.toHaveBeenCalled();
      });
    });

    it("does not offer a route that the current road now matches", async () => {
      fetchDirections.mockResolvedValue(answer(otherRoad(2000), thisRoad(2100)));
      await check();
      expect(fetchDirections).toHaveBeenCalledTimes(1);
      expect(useNavigationStore.getState().routeTiming?.route.duration).toBe(2100);
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });

    it.each([
      ["leaves the current road", () => Promise.resolve(answer(aheadOf(4800, [0.11, -0.02])))],
      ["fails", () => Promise.reject(new Error("timeout"))],
    ])("compares with the arrival shown when the second request %s", async (_, second) => {
      fetchDirections.mockResolvedValueOnce(answer(otherRoad(2000))).mockImplementationOnce(second);
      await check();
      expect(useNavigationStore.getState().routeTiming).toBeNull();
      expect(useNavigationStore.getState().fasterRoute?.savedSeconds).toBeCloseTo(1000, 0);
    });

    it("asks in the last minutes too, where a jam can still be ahead", async () => {
      const { progress } = useNavigationStore.getState();
      if (progress) {
        useNavigationStore.getState().applyProgress({
          ...progress,
          etaEpochMs: Date.now() + 300_000 + 240_000,
        });
      }
      fetchDirections
        .mockResolvedValueOnce(answer(otherRoad(480)))
        .mockResolvedValueOnce(answer(thisRoad(1200)));
      await check();
      expect(useNavigationStore.getState().fasterRoute?.savedSeconds).toBe(720);
    });

    it("updates an unanswered offer without announcing it again, then withdraws it", async () => {
      fetchDirections
        .mockResolvedValueOnce(answer(otherRoad(3300)))
        .mockResolvedValueOnce(answer(thisRoad(4800)))
        .mockResolvedValueOnce(answer(otherRoad(3000), thisRoad(4000)))
        .mockResolvedValueOnce(answer(otherRoad(2900), thisRoad(3000)));
      await check();
      const first = useNavigationStore.getState().fasterRoute;
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(useNavigationStore.getState().fasterRoute).toMatchObject({
        savedSeconds: 1000,
        proposedAtMs: first?.proposedAtMs,
      });
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });

    it("does not offer a road the driver has almost reached when the answer arrives", async () => {
      // The other road leaves 5 km ahead of where it was asked for.
      fetchDirections
        .mockResolvedValueOnce(answer(otherRoad(3300)))
        .mockImplementationOnce(async () => {
          const { progress } = useNavigationStore.getState();
          if (progress) {
            useNavigationStore.getState().applyProgress({ ...progress, alongMeters: 9_500 });
          }
          return answer(thisRoad(4800));
        });
      await check();
      expect(useNavigationStore.getState().routeTiming?.fromMeters).toBe(5_000);
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });

    it("takes no time from a router without the traffic", async () => {
      fetchDirections.mockResolvedValue(answer({ ...thisRoad(1000), baselineDuration: undefined }));
      await check();
      expect(fetchDirections).toHaveBeenCalledTimes(1);
      expect(useNavigationStore.getState().routeTiming).toBeNull();
    });

    it.each([
      ["after an offer was declined", () => useNavigationStore.getState().dismissFasterRoute()],
      ["with offers turned off", () => useSettingsStore.setState({ fasterRoutes: false })],
    ])("keeps the arrival current %s, without a new offer", async (_, prepare) => {
      prepare();
      fetchDirections
        .mockResolvedValueOnce(answer(otherRoad(3300)))
        .mockResolvedValueOnce(answer(thisRoad(4800)));
      await check();
      expect(useNavigationStore.getState().routeTiming?.route.duration).toBe(4800);
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });
  });

  it("asks once when the router does not know the traffic", async () => {
    fetchDirections.mockResolvedValue({
      routes: [routeOf(4400, 0.02)],
      waypoints: [],
      activeRouteIndex: 0,
    });
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(301_000));
    expect(fetchDirections).toHaveBeenCalledTimes(1);
    expect(useNavigationStore.getState().routeTiming).toBeNull();
  });

  it("does not check while replaying a recording", async () => {
    useNavRecordingStore.setState({ replaying: true });
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(310_000));
    expect(fetchDirections).not.toHaveBeenCalled();
  });

  it("withdraws a pending offer when the driver goes off-route", () => {
    useNavigationStore.getState().proposeFasterRoute({
      route: routeOf(2700, 0),
      alternatives: [],
      savedSeconds: 900,
      proposedAtMs: Date.now(),
    });
    renderHook(() => useFasterRoute());
    act(() => useNavigationStore.getState().setOffRoute(true));
    expect(useNavigationStore.getState().fasterRoute).toBeNull();
  });

  it("suppresses faster-route polling for the rest of the trip after dismissal", async () => {
    renderHook(() => useFasterRoute());
    act(() => {
      useNavigationStore.getState().proposeFasterRoute({
        route: routeOf(2700, 0),
        alternatives: [],
        savedSeconds: 900,
        proposedAtMs: Date.now(),
      });
    });
    act(() => {
      useNavigationStore.getState().dismissFasterRoute();
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_800_000));
    expect(fetchDirections).not.toHaveBeenCalled();
    act(() => {
      useNavigationStore.getState().applyReroute(routeOf(3600, 0.5));
      useNavigationStore.getState().applyProgress({
        snapped: [0.045, 0.5],
        alongMeters: 5_000,
        deviationMeters: 0,
        segmentIndex: 0,
        etaEpochMs: Date.now() + 4_500_000,
        bearing: 90,
        speedMps: 30,
      } as never);
    });
    await act(async () => vi.advanceTimersByTimeAsync(300_001));
    expect(fetchDirections).toHaveBeenCalledTimes(1);
  });

  it("survives a failed fetch without proposing", async () => {
    fetchDirections.mockRejectedValue(new Error("offline"));
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(301_000));
    expect(useNavigationStore.getState().fasterRoute).toBeNull();
  });

  describe("remaining-time floor", () => {
    // The first tick fires exactly CHECK_INTERVAL_MS (300 s) after render, so
    // an eta set to `now + 300_000 + N * 1000` reads as N seconds remaining
    // at check time.
    function setRemainingAtFirstCheck(seconds: number) {
      useNavigationStore.getState().applyProgress({
        snapped: [0.045, 0],
        alongMeters: 5_000,
        deviationMeters: 0,
        segmentIndex: 0,
        etaEpochMs: Date.now() + 300_000 + seconds * 1000,
        bearing: 90,
        speedMps: 30,
      } as never);
    }

    it("does not check when 299 s would remain (below the 300 s floor)", async () => {
      setRemainingAtFirstCheck(299);
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(fetchDirections).not.toHaveBeenCalled();
    });

    it("does not check when exactly 300 s would remain (at the floor)", async () => {
      setRemainingAtFirstCheck(300);
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(fetchDirections).not.toHaveBeenCalled();
    });

    it("withdraws an unanswered offer when too little of the trip is left to save", async () => {
      setRemainingAtFirstCheck(299);
      useNavigationStore.getState().proposeFasterRoute({
        route: routeOf(2700, 0),
        alternatives: [],
        savedSeconds: 900,
        proposedAtMs: Date.now(),
      });
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });

    it("checks when more than 300 s would remain", async () => {
      setRemainingAtFirstCheck(301);
      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(fetchDirections).toHaveBeenCalledTimes(1);
    });
  });

  it("does not overlap a slow request with the next tick", async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    fetchDirections.mockReturnValue(
      new Promise((r) => {
        resolveFirst = r;
      }),
    );
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    expect(fetchDirections).toHaveBeenCalledTimes(1);

    // The next tick fires while the first request is still in flight.
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    expect(fetchDirections).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({ routes: [], waypoints: [], activeRouteIndex: 0 });
    });
  });

  describe("index ownership", () => {
    beforeEach(() => {
      resetRouteMatcherCounters();
      setRouteMatcherCounting(true);
    });

    afterEach(() => {
      setRouteMatcherCounting(false);
      resetRouteMatcherCounters();
    });

    it("indexes the active route once, and the corridor and the routes along it once per check", async () => {
      // A stop in the middle, so waypoint pruning really projects onto the route.
      useNavigationStore.getState().stopNavigation();
      useNavigationStore.getState().startGroundNavigation(routeOf(3600, 0), "driving", [
        [0, 0],
        [0.09, 0],
        [0.18, 0],
      ]);
      useNavigationStore.getState().applyProgress({
        snapped: [0.045, 0],
        alongMeters: 5_000,
        deviationMeters: 0,
        segmentIndex: 0,
        etaEpochMs: Date.now() + 4_500_000,
        bearing: 90,
        speedMps: 30,
      } as never);
      // Two candidates that stay in the corridor, each with plenty of vertices:
      // no offer fires, and no vertex may build an index of its own.
      const following = (duration: number) => ({
        ...routeOf(duration, 0),
        geometry: Array.from({ length: 12 }, (_, i) => [0.045 + i * 0.0122, 0] as [number, number]),
      });
      fetchDirections.mockResolvedValue({
        routes: [following(3400), following(3500)],
        waypoints: [],
        activeRouteIndex: 0,
      });

      renderHook(() => useFasterRoute());
      await act(async () => vi.advanceTimersByTimeAsync(301_000));
      // The route index the hook owns, plus the corridor sliced for this check
      // and the two candidates.
      expect(readRouteMatcherCounters().preparations).toBe(4);

      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      // Only the freshly sliced corridor is new; the route index is reused, and
      // the second answer has the same candidates.
      expect(readRouteMatcherCounters().preparations).toBe(5);
      expect(useNavigationStore.getState().fasterRoute).toBeNull();
    });
  });

  it("discards a result whose route changed while in flight", async () => {
    let resolve: (v: unknown) => void = () => {};
    fetchDirections.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    renderHook(() => useFasterRoute());
    await act(async () => vi.advanceTimersByTimeAsync(301_000));
    act(() => {
      useNavigationStore
        .getState()
        .applyReroute(routeOf(3000, 0.5), undefined, undefined, undefined, [
          [0.045, 0.5],
          [0.18, 0.5],
        ]);
      resolve({
        routes: [
          {
            ...routeOf(2000, 0),
            geometry: [
              [0.045, 0],
              [0.09, 0],
              [0.11, 0.009],
              [0.18, 0],
            ],
          },
        ],
        waypoints: [],
        activeRouteIndex: 0,
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(useNavigationStore.getState().fasterRoute).toBeNull();
    expect(useNavigationStore.getState().destinationWaypoints).toEqual([
      [0.045, 0.5],
      [0.18, 0.5],
    ]);
  });
});
