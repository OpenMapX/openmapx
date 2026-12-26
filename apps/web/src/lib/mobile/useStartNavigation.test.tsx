import {
  apiClient,
  type Route,
  useDirectionsStore,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";

vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: { user: { id: "owner" } } }),
}));

const runtime = vi.hoisted(() => ({
  browserAuthority: false,
  state: "native-compatible",
  commands: { start: vi.fn(async () => undefined) },
}));

vi.mock("./MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => runtime,
}));

import { providerPlanSelection } from "../../../../../packages/core/src/travel-plans/__fixtures__/providerPlan";
import { NavigationViewLoadersContext } from "../navigation/navigationViewLoaders";
import { useStartNavigation } from "./useStartNavigation";

const route = {
  distance: 1_000,
  duration: 120,
  geometry: [
    [8.68, 50.11],
    [8.69, 50.12],
    [8.7, 50.13],
  ],
  steps: [],
  legs: [],
  mode: "driving",
} as unknown as Route;

it.each([
  [{}, "owner"],
  [{ continuationOwnerId: "driver" }, "driver"],
  [{ continuationOwnerId: null }, null],
  [{ continuationOwnerId: undefined }, undefined],
] as const)(
  "keeps the original owner when continuing browser guidance with %o",
  async (input, owner) => {
    runtime.browserAuthority = true;
    try {
      const { result } = renderHook(() => useStartNavigation());
      await act(() =>
        result.current.startGround({
          ...input,
          route,
          mode: "driving",
          destinationWaypoints: [[8.7, 50.13]],
          routeSelectionIntent: "automatic",
          routeOptions: {
            avoidTolls: false,
            avoidHighways: false,
            avoidFerries: false,
            avoidClosures: false,
          },
          locale: "en",
          units: "metric",
        }),
      );
      expect(useNavigationStore.getState().navigationOwnerId).toBe(owner);
    } finally {
      useNavigationStore.getState().stopNavigation();
      runtime.browserAuthority = false;
    }
  },
);

describe("useStartNavigation in a browser that shows trips", () => {
  const input = {
    route,
    mode: "driving" as const,
    destinationWaypoints: [[8.7, 50.13]] as [number, number][],
    routeSelectionIntent: "automatic" as const,
    routeOptions: {} as never,
    locale: "en" as const,
    units: "metric" as const,
  };
  beforeEach(() => {
    runtime.browserAuthority = true;
  });
  afterEach(() => {
    useNavigationStore.getState().stopNavigation();
    runtime.browserAuthority = false;
  });
  const mount = (ground: () => Promise<unknown>) =>
    renderHook(() => useStartNavigation(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <NavigationViewLoadersContext.Provider value={{ ground, transit: async () => {} }}>
          {children}
        </NavigationViewLoadersContext.Provider>
      ),
    });

  it("fetches the trip's screen before Start is pressed and starts once it is there", async () => {
    const screenLoad = Promise.withResolvers<void>();
    const ground = vi.fn(() => screenLoad.promise);
    const { result } = mount(ground);
    expect(ground).toHaveBeenCalled();

    const started = result.current.startGround(input);
    await Promise.resolve();
    expect(useNavigationStore.getState().status).toBe("idle");
    screenLoad.resolve();
    await act(async () => expect(await started).toEqual({ ok: true }));
    expect(useNavigationStore.getState().status).not.toBe("idle");
  });

  it("does not start a trip whose screen cannot be fetched", async () => {
    const { result } = mount(() => Promise.reject(new Error("offline")));
    await act(async () =>
      expect(await result.current.startGround(input)).toEqual({ ok: false, code: "unavailable" }),
    );
    expect(useNavigationStore.getState().status).toBe("idle");
  });
});

describe("useStartNavigation.startGround under native authority", () => {
  const initialTiming = useSettingsStore.getState().voiceGuidanceTiming;
  afterEach(() => {
    useSettingsStore.getState().setVoiceGuidanceTiming(initialTiming);
    runtime.commands.start.mockClear();
  });

  it("starts the native session with the user's voice timing", async () => {
    useSettingsStore.getState().setVoiceGuidanceTiming("late");
    const { result } = renderHook(() => useStartNavigation());

    await act(() =>
      result.current.startGround({
        route,
        mode: "driving",
        destinationWaypoints: [[8.7, 50.13]],
        routeSelectionIntent: "automatic",
        routeOptions: {} as never,
        locale: "en",
        units: "metric",
      }),
    );

    expect(runtime.commands.start).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ voiceTiming: "late" }),
      }),
    );
  });

  describe("voice references", () => {
    afterEach(() => useNavigationStore.getState().stopNavigation());

    const start = async (forRoute: Route) => {
      const { result } = renderHook(() => useStartNavigation());
      await act(() =>
        result.current.startGround({
          route: forRoute,
          mode: "driving",
          destinationWaypoints: [[8.7, 50.13]],
          routeSelectionIntent: "automatic",
          routeOptions: {} as never,
          locale: "en",
          units: "metric",
        }),
      );
      return runtime.commands.start.mock.calls.at(-1)?.[0 as never] as unknown as Record<
        string,
        unknown
      >;
    };

    it("hands the store's references for this route to the native session", async () => {
      useNavigationStore.setState({
        route,
        signalsAlong: [120],
        signalSpans: [{ from: 0, to: 1_000 }],
        landmarkReferences: {
          route,
          byStep: { 2: { stepIndex: 2, category: "fuel", brand: "Aral" } },
        },
        liveSpeedLimits: route.geometry.map(() => 50),
      });
      const startPackage = await start(route);
      expect(startPackage.signalsAlong).toEqual([120]);
      expect(startPackage.signalSpans).toEqual([{ from: 0, to: 1_000 }]);
      expect(startPackage.landmarkReferences).toEqual([
        { stepIndex: 2, category: "fuel", brand: "Aral" },
      ]);
      expect(startPackage.capturedLiveSpeedLimits).toEqual(route.geometry.slice(1).map(() => 50));
    });

    it("hands nothing over for another route", async () => {
      useNavigationStore.setState({
        route,
        signalsAlong: [120],
        signalSpans: [{ from: 0, to: 1_000 }],
        landmarkReferences: { route, byStep: { 2: { stepIndex: 2, category: "fuel" } } },
      });
      const startPackage = await start({ ...route });
      expect(startPackage).not.toHaveProperty("signalsAlong");
      expect(startPackage).not.toHaveProperty("landmarkReferences");
    });

    it("drops signal evidence beyond the package bounds rather than failing the start", async () => {
      useNavigationStore.setState({
        route,
        signalsAlong: Array.from({ length: 2_001 }, (_, i) => i),
        signalSpans: [{ from: 0, to: 1_000 }],
      });
      const startPackage = await start(route);
      expect(startPackage.kind).toBe("ground");
      expect(startPackage).not.toHaveProperty("signalsAlong");
      expect(startPackage).not.toHaveProperty("signalSpans");
    });
  });
});

it("fills an imported origin only for guidance and keeps the chosen destination on replan", async ({
  onTestFinished,
}) => {
  const planner = useDirectionsStore.getState();
  runtime.browserAuthority = true;
  onTestFinished(() => {
    runtime.browserAuthority = false;
    planner.close();
    useNavigationStore.getState().stopNavigation();
  });
  const place = { placeId: "osm:node/9" };
  planner.setWaypoint(1, [6.96, 50.94], "Museum", place);
  planner.insertWaypoint(1, [6.5, 50.9], "Cafe");
  const stops = useDirectionsStore.getState().waypoints;
  const selection = providerPlanSelection();
  expect(planner.openTransitSelection(selection)).toBe(true);
  const itinerary = selection.plan.data.itineraries[0];
  if (!itinerary) throw new Error("Missing itinerary");
  const { result } = renderHook(() => useStartNavigation());
  await act(() =>
    result.current.startTransit({ itinerary, client: apiClient, locale: "en", units: "metric" }),
  );
  const nav = useNavigationStore.getState();
  expect(nav.journey?.waypoints).toMatchObject([
    { lng: 6.091, lat: 50.768, label: "Provider Aachen" },
    { label: "Cafe" },
    { lng: 6.96, lat: 50.94, label: "Museum", place },
  ]);
  nav.replaceItinerary({ ...itinerary, id: "alternative" });
  expect(useNavigationStore.getState().journey?.waypoints.at(-1)?.place).toEqual(place);
  expect(useDirectionsStore.getState().waypoints).toBe(stops);
  expect(stops[0]?.coords).toBeNull();
});
