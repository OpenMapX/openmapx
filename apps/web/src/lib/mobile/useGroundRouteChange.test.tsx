import { type JourneyIntent, type Route, useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";

const runtime = vi.hoisted(() => ({
  browserAuthority: false,
  commands: null as null | {
    replace: ReturnType<typeof vi.fn>;
    requestSnapshot: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("next-intl", () => ({ useLocale: () => "de" }));
vi.mock("./MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { CommandError } from "./navigationCommands";
import { useGroundRouteChange } from "./useGroundRouteChange";

const routeAt = (lat: number): Route => ({
  distance: 1000,
  duration: 60,
  geometry: [
    [8, 50],
    [8.005, lat],
    [8.01, 50],
  ],
  legs: [{ distance: 1000, duration: 60, steps: [] } as never],
  steps: [],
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
const conflict = () => new CommandError("rejected", "revision-conflict");

describe("useGroundRouteChange", () => {
  beforeEach(() => {
    useNavigationStore.getState().clearNativeReadModel();
    runtime.browserAuthority = false;
    runtime.commands = {
      replace: vi.fn(async () => ({ sessionId: "trip", revision: 9 })),
      requestSnapshot: vi.fn(async () => undefined),
    };
    snapshot(1);
  });

  it("switches the page's own trip without the app", async () => {
    runtime.browserAuthority = true;
    const selectRoute = vi.spyOn(useNavigationStore.getState(), "selectRoute");
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(selectRoute).toHaveBeenCalledWith(1);
    expect(runtime.commands?.replace).not.toHaveBeenCalled();
    selectRoute.mockRestore();
  });

  it("has the app follow the chosen route and leaves the page to its snapshot", async () => {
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

    expect(runtime.commands?.replace).not.toHaveBeenCalled();
  });

  it("offers the route again when a position overtook the command", async () => {
    runtime.commands?.replace.mockRejectedValueOnce(conflict());
    runtime.commands?.requestSnapshot.mockImplementation(async () => snapshot(2));
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(runtime.commands?.replace).toHaveBeenCalledTimes(2);
  });

  it("gives up when the app follows another route meanwhile", async () => {
    runtime.commands?.replace.mockRejectedValue(conflict());
    runtime.commands?.requestSnapshot.mockImplementation(async () => snapshot(2, "rerouted"));
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(runtime.commands?.replace).toHaveBeenCalledTimes(1);
  });

  it("asks for the trip's state after any other refusal", async () => {
    runtime.commands?.replace.mockRejectedValue(new CommandError("timeout"));
    const { result } = renderHook(() => useGroundRouteChange());

    await act(() => result.current.selectRoute(1));

    expect(runtime.commands?.replace).toHaveBeenCalledTimes(1);
    expect(runtime.commands?.requestSnapshot).toHaveBeenCalledTimes(1);
  });
});
