import { type JourneyIntent, type Route, useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";

const runtime = vi.hoisted(() => ({
  browserAuthority: false,
  commands: null as null | { replaceRoute: ReturnType<typeof vi.fn> },
}));

vi.mock("next-intl", () => ({ useLocale: () => "de" }));
vi.mock("./MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { useGroundRouteChange } from "./useGroundRouteChange";

const step = {
  distance: 1000,
  duration: 60,
  instruction: "Drive east.",
  geometry: [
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
const snapshot = (revision: number, fingerprint = "followed") =>
  useNavigationStore.getState().applyNativeFullSnapshot({
    sessionId: "trip",
    revision,
    fingerprint,
    kind: "ground",
    status: "navigating",
    mode: "driving",
    route: followed,
    routes: [followed, scenic, quiet],
    routeProvider: "routing-fixture",
    journey,
  });

describe("useGroundRouteChange", () => {
  beforeEach(() => {
    useNavigationStore.getState().clearNativeReadModel();
    runtime.browserAuthority = false;
    runtime.commands = {
      replaceRoute: vi.fn(async () => ({ sessionId: "trip", revision: 9 })),
    };
    snapshot(1);
  });

  it("switches the page's own trip without the app", async () => {
    runtime.browserAuthority = true;
    const selectRoute = vi.spyOn(useNavigationStore.getState(), "selectRoute");
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(selectRoute).toHaveBeenCalledWith(1);
    expect(runtime.commands?.replaceRoute).not.toHaveBeenCalled();
    selectRoute.mockRestore();
  });

  it("has the app follow the chosen route and leaves the page to its snapshot", async () => {
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(runtime.commands?.replaceRoute).toHaveBeenCalledTimes(1);
    expect(runtime.commands?.replaceRoute.mock.calls[0]?.[0]).toMatchObject({
      kind: "ground",
      mode: "driving",
      route: { geometry: scenic.geometry },
      alternatives: [{ geometry: followed.geometry }, { geometry: quiet.geometry }],
      destinationWaypoints: [
        [8, 50],
        [8.01, 50],
      ],
      routeProvider: "routing-fixture",
      routeSelectionIntent: "userSelected",
      routeOptions: { avoidTolls: true, avoidHighways: false },
      journey,
      locale: "de",
    });
    expect(useNavigationStore.getState()).toMatchObject({ route: followed, activeRouteIndex: 0 });
  });

  it("sends nothing for the route already followed", async () => {
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(0));

    expect(runtime.commands?.replaceRoute).not.toHaveBeenCalled();
  });

  it("sends the route only while the app follows the one it replaces", async () => {
    const { result } = renderHook(() => useGroundRouteChange());
    await act(() => result.current.selectRoute(1));
    const wanted = runtime.commands?.replaceRoute.mock.calls[0]?.[1] as () => boolean;

    snapshot(2);
    expect(wanted()).toBe(true);
    snapshot(3, "rerouted");
    expect(wanted()).toBe(false);
  });

  it("follows an accepted faster route and withdraws the offer", async () => {
    useNavigationStore.getState().proposeFasterRoute({
      route: scenic,
      alternatives: [quiet],
      destinationWaypoints: [
        [8.004, 50],
        [8.01, 50],
      ],
      provider: "other",
      savedSeconds: 600,
      proposedAtMs: 1,
    });
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.acceptFasterRoute("automatic"));

    expect(runtime.commands?.replaceRoute.mock.calls[0]?.[0]).toMatchObject({
      route: { geometry: scenic.geometry },
      alternatives: [{ geometry: quiet.geometry }],
      destinationWaypoints: [
        [8.004, 50],
        [8.01, 50],
      ],
      routeProvider: "other",
      routeSelectionIntent: "automatic",
      journey,
    });
    expect(useNavigationStore.getState()).toMatchObject({ route: followed, fasterRoute: null });
  });

  it("says whether the app took the route, and stops when it is no longer wanted", async () => {
    const { result } = renderHook(() => useGroundRouteChange());
    const next = {
      route: scenic,
      alternatives: [],
      waypoints: [[8, 50]] as [number, number][],
      options: {} as never,
      provider: null,
      journey,
      intent: "userSelected" as const,
      wanted: () => false,
    };

    await expect(result.current.replaceNativeRoute(next)).resolves.toBe(true);
    expect(runtime.commands?.replaceRoute.mock.calls[0]?.[1]()).toBe(false);
    runtime.commands?.replaceRoute.mockRejectedValue(new Error("refused"));
    await expect(result.current.replaceNativeRoute(next)).resolves.toBe(false);
  });
});
