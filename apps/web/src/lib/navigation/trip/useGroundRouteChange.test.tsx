import { type JourneyIntent, type Route, useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";
import { showGroundTrip, TEST_TRIP } from "@/test/trips";

const runtime = vi.hoisted(() => ({
  commands: null as null | { replace: ReturnType<typeof vi.fn> },
}));

vi.mock("next-intl", () => ({ useLocale: () => "de" }));
vi.mock("../../mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { useGroundRouteChange } from "./useGroundRouteChange";

const step = {
  distance: 1000,
  duration: 60,
  instruction: "Drive east.",
  coordinates: [
    [8, 50],
    [8.01, 50],
  ],
  maneuver: { type: "depart", location: [8, 50] },
} as unknown as Route["steps"][number];
const routeAt = (lat: number): Route => ({
  distance: 1000,
  duration: 60,
  geometry: [
    [8, 50],
    [8.005, lat],
    [8.01, 50],
  ],
  legs: [{ distance: 1000, duration: 60, geometry: [], steps: [step] }],
  steps: [step],
  mode: "driving",
});
const [followed, scenic, quiet] = [routeAt(50), routeAt(50.01), routeAt(50.02)];
const journey: JourneyIntent = {
  version: 2,
  mode: "driving",
  waypoints: [
    { lng: 8, lat: 50 },
    { lng: 8.01, lat: 50, label: "Museum" },
  ],
  avoidTolls: true,
};
const show = (planId = "followed") =>
  showGroundTrip(followed, {
    planId,
    routes: [followed, scenic, quiet],
    routeProvider: "routing-fixture",
    journey,
  });

describe("useGroundRouteChange", () => {
  beforeEach(() => {
    useNavigationStore.getState().clearTrip();
    runtime.commands = {
      replace: vi.fn(async () => undefined),
    };
    show();
  });

  it("has the trip follow the chosen route and leaves the page to its snapshot", async () => {
    const roadConditionImpact = {
      availability: "current" as const,
      evaluatedAt: "2026-09-12T12:00:00Z",
      validUntil: "2099-09-12T12:00:00Z",
      reasons: [],
    };
    useNavigationStore.setState({ roadConditionImpact });
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(runtime.commands?.replace).toHaveBeenCalledTimes(1);
    expect(runtime.commands?.replace.mock.calls[0]?.[0]).toMatchObject({
      kind: "ground",
      mode: "driving",
      route: { geometry: scenic.geometry },
      alternatives: [{ geometry: followed.geometry }, { geometry: quiet.geometry }],
      destinationWaypoints: [
        [8, 50],
        [8.01, 50],
      ],
      routeProvider: "routing-fixture",
      roadConditionImpact,
      routeSelectionIntent: "userSelected",
      routeOptions: { avoidTolls: true, avoidHighways: false },
      journey,
      locale: "de",
    });
    expect(useNavigationStore.getState()).toMatchObject({ route: followed });
  });

  it("sends nothing for the route already followed", async () => {
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(0));

    expect(runtime.commands?.replace).not.toHaveBeenCalled();
  });

  it("names the route that the driver saw when choosing another", async () => {
    const { result } = renderHook(() => useGroundRouteChange());
    await act(() => result.current.selectRoute(1));
    expect(runtime.commands?.replace.mock.calls[0]?.[1]).toMatchObject({
      tripSessionId: TEST_TRIP,
      tripPlanId: "followed",
    });
  });

  it("says whether the trip took the route, and passes on whether it is still wanted", async () => {
    const { result } = renderHook(() => useGroundRouteChange());
    const next = {
      trip: useNavigationStore.getState(),
      route: scenic,
      destinationWaypoints: [[8, 50]] as [number, number][],
      routeOptions: {} as never,
      journey,
      routeSelectionIntent: "userSelected" as const,
      wanted: () => false,
    };

    await expect(result.current.replaceRoute(next)).resolves.toBe(true);
    expect(runtime.commands?.replace.mock.calls[0]?.[2]()).toBe(false);
    runtime.commands?.replace.mockRejectedValue(new Error("refused"));
    await expect(result.current.replaceRoute(next)).resolves.toBe(false);
  });
});
