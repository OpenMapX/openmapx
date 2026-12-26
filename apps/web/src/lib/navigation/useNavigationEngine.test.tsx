// @vitest-environment jsdom

import {
  createNavigationSessionSnapshot,
  type FixInput,
  type IncidentAlert,
  type NavProgress,
  type RouteStep,
  readRouteMatcherCounters,
  remainingWaypoints,
  resetRouteMatcherCounters,
  setRouteMatcherCounting,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { createTranslator } from "@openmapx/i18n";
import type { NavIncidentResource } from "@openmapx/integration-framework/react";
import type { Route } from "@openmapx/provider-kit/routing";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { useNavigationEngine } from "./useNavigationEngine";

/** No live incident data — most of this file exercises fix/reroute plumbing unrelated to it. */
const disabledResource: NavIncidentResource = {
  incidents: [],
  status: "disabled",
  routeIdentity: null,
  successfulRevision: 0,
};

function resourceWith(overrides: Partial<NavIncidentResource>): NavIncidentResource {
  return { ...disabledResource, ...overrides };
}

function closureIncident(id: string): IncidentAlert {
  return {
    id,
    type: "traffic_incident",
    coord: [0.002, 0],
    alongMeters: 200,
    kind: "closure",
    eventType: "closure",
    severity: "major",
    origin: "feed",
    headline: [{ lang: "en", text: `closure ${id}` }],
    closesRoad: true,
    geometry: { type: "Point", coordinates: [0.002, 0] },
    approach: { leadSec: 20, minM: 400, maxM: 1500 },
  };
}

let locale = "en";

vi.mock("next-intl", () => ({
  useTranslations: () => createTranslator(locale, "navigation"),
  useLocale: () => locale,
}));

let fixHandler: ((fix: FixInput) => void) | null = null;
vi.mock("../useWatchPosition", () => ({
  useWatchPosition: (_active: boolean, onFix: (f: FixInput) => void) => {
    fixHandler = onFix;
  },
}));
const speak = vi.fn();
vi.mock("./useNavigationVoice", () => ({ useNavigationVoice: () => speak }));
const fetchDirections = vi.fn();
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return { ...actual, fetchDirections: (...a: unknown[]) => fetchDirections(...a) };
});

const geometry: [number, number][] = [
  [0, 0],
  [0.002, 0],
  [0.004, 0],
];
const route = {
  distance: 444,
  duration: 60,
  geometry,
  legs: [],
  mode: "driving",
  steps: [
    { instruction: "Head east", distance: 222, duration: 30, coordinates: geometry.slice(0, 2) },
    { instruction: "Arrive", distance: 222, duration: 30, coordinates: geometry.slice(1, 3) },
  ],
} as unknown as Route;

function offRouteFixes(timestampOffset = 0, reported: Partial<FixInput> = {}): FixInput[] {
  const fixes: FixInput[] = [
    { coords: [0.001, 0.002], accuracy: 5, speed: 15, timestampMs: timestampOffset + 1000 },
    { coords: [0.0012, 0.002], accuracy: 5, speed: 15, timestampMs: timestampOffset + 2000 },
    { coords: [0.0014, 0.002], accuracy: 5, speed: 15, timestampMs: timestampOffset + 3000 },
    { coords: [0.0016, 0.002], accuracy: 5, speed: 15, timestampMs: timestampOffset + 4000 },
    { coords: [0.0018, 0.002], accuracy: 5, speed: 15, timestampMs: timestampOffset + 5000 },
    { coords: [0.002, 0.002], accuracy: 5, speed: 15, timestampMs: timestampOffset + 6000 },
  ];
  return fixes.map((fix) => ({ ...fix, ...reported }));
}

async function triggerOffRoute(
  timestampOffset = 0,
  reported?: Partial<FixInput>,
): Promise<FixInput[]> {
  const fixes = offRouteFixes(timestampOffset, reported);
  await act(async () => {
    for (const fix of fixes) fixHandler?.(fix);
    await Promise.resolve();
    await Promise.resolve();
  });
  return fixes;
}

describe("useNavigationEngine", () => {
  beforeEach(() => {
    useNavigationStore.getState().stopNavigation();
    // Live road-conditions polling writes to the store from a resolved promise,
    // which would otherwise sprinkle unrelated publications over a fix.
    useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false });
    fixHandler = null;
    fetchDirections.mockReset();
    speak.mockClear();
    locale = "en";
    useNavigationStore.setState({ voiceEnabled: true });
    useSettingsStore.setState({ units: "metric" });
  });

  function speakManeuver(step: Partial<RouteStep>, longitude = 0.0011) {
    const withSpeech = {
      ...route,
      steps: [nth(route.steps, 0), { ...nth(route.steps, 1), ...step }],
    };
    useNavigationStore.getState().startGroundNavigation(withSpeech, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => fixHandler?.({ coords: [longitude, 0], accuracy: 5, speed: 0, timestampMs: 1000 }));
    return useNavigationStore.getState().progress;
  }

  it.each([
    ["en", "metric", "In 100 metres, Advance alert"],
    ["de", "metric", "In 100 Metern, Advance alert"],
    ["en", "imperial", "In 350 feet, Advance alert"],
    ["de", "imperial", "In 350 Fuß, Advance alert"],
  ] as const)("formats advance speech in %s with %s units", (language, units, expected) => {
    locale = language;
    useSettingsStore.setState({ units });
    speakManeuver({
      instruction: "Written",
      verbalAlert: "Advance alert",
      verbalPre: "Pre-transition",
      verbalSuccinct: "Succinct",
    });
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith(expected);
  });

  it("speaks pre-transition text without distance at the imminent turn", () => {
    speakManeuver(
      { instruction: "Written", verbalAlert: "Alert", verbalPre: "Pre-transition" },
      0.0018,
    );
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith("Pre-transition");
  });

  it.each([
    [
      { instruction: "Written", verbalAlert: " ", verbalPre: "  Pre-transition  " },
      "In 100 metres, Pre-transition",
    ],
    [{ instruction: "Written", verbalAlert: 42, verbalPre: null }, "In 100 metres, Written"],
  ] as const)("skips malformed or blank verbal fields", (step, expected) => {
    speakManeuver(step as Partial<RouteStep>);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith(expected);
  });

  describe("references", () => {
    const turn = {
      instruction: "Written",
      verbalAlert: "Turn right onto Main Street.",
      maneuver: { type: "turn", modifier: "right" },
    } as Partial<RouteStep>;

    /** The near cue for `turn`, ~100 m before it, with the store set up by `prepare`. */
    function speakWith(
      prepare: (route: Route) => void,
      mode: "driving" | "walking" = "driving",
    ): void {
      const withSpeech = {
        ...route,
        steps: [nth(route.steps, 0), { ...nth(route.steps, 1), ...turn }],
      };
      useNavigationStore.getState().startGroundNavigation(withSpeech, mode, [
        [0, 0],
        [0.004, 0],
      ]);
      const active = useNavigationStore.getState().route;
      if (active) prepare(active);
      renderHook(() => useNavigationEngine(disabledResource));
      act(() => fixHandler?.({ coords: [0.0011, 0], accuracy: 5, speed: 0, timestampMs: 1000 }));
    }

    const matched = { signalSpans: [{ from: 0, to: 444 }] };

    it("the near cue names the second traffic light", () => {
      speakWith(() => useNavigationStore.setState({ signalsAlong: [150, 215], ...matched }));
      expect(speak).toHaveBeenCalledWith(
        "At the second traffic light, turn right onto Main Street.",
      );
    });

    it("the near cue names a landmark when no light qualifies", () => {
      speakWith((active) =>
        useNavigationStore.setState({
          signalsAlong: [],
          ...matched,
          landmarkReferences: {
            route: active,
            byStep: { 1: { stepIndex: 1, category: "fuel", brand: "Aral" } },
          },
        }),
      );
      expect(speak).toHaveBeenCalledWith(
        "At the Aral petrol station, turn right onto Main Street.",
      );
    });

    it("ignores landmarks looked up for another route", () => {
      speakWith(() =>
        useNavigationStore.setState({
          landmarkReferences: {
            route: { ...route },
            byStep: { 1: { stepIndex: 1, category: "fuel", brand: "Aral" } },
          },
        }),
      );
      expect(speak).toHaveBeenCalledWith("In 100 metres, Turn right onto Main Street.");
    });

    it("plain distance when the match window failed", () => {
      speakWith(() => useNavigationStore.setState({ signalsAlong: [150, 215], signalSpans: [] }));
      expect(speak).toHaveBeenCalledWith("In 100 metres, Turn right onto Main Street.");
    });

    it("walking cues never get references", () => {
      speakWith(
        () => useNavigationStore.setState({ signalsAlong: [150, 215], ...matched }),
        "walking",
      );
      expect(speak).toHaveBeenCalledTimes(1);
      expect(speak).not.toHaveBeenCalledWith(expect.stringContaining("traffic light"));
    });
  });

  it.each(["", "   ", "x".repeat(241)])(
    "preserves navigation progression without unusable speech",
    (instruction) => {
      const progress = speakManeuver({ instruction });
      expect(progress?.currentStepIndex).toBe(0);
      expect(speak).not.toHaveBeenCalled();
    },
  );

  it("shows the arrival of the latest answer for the road", () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    renderHook(() => useNavigationEngine(disabledResource));
    const fix = { coords: [0.002, 0] as [number, number], accuracy: 5, speed: 15 };
    act(() => fixHandler?.({ ...fix, timestampMs: 1000 }));
    expect(useNavigationStore.getState().progress?.etaEpochMs).toBeCloseTo(31_000, -2);

    const steps = route.steps.map((step) => ({ ...step, duration: 300 }));
    useNavigationStore
      .getState()
      .setRouteTiming({ route: { ...route, steps, duration: 600 }, fromMeters: 0 });
    act(() => fixHandler?.({ ...fix, timestampMs: 2000 }));
    expect(useNavigationStore.getState().progress?.durationRemaining).toBeCloseTo(300, 0);
    expect(useNavigationStore.getState().progress?.etaEpochMs).toBeCloseTo(302_000, -2);
  });

  it("requests a reroute and applies the new route when off-route", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    const route2 = { ...route, distance: 999 } as Route;
    fetchDirections.mockResolvedValue({ routes: [route2], activeRouteIndex: 0 });
    renderHook(() => useNavigationEngine(disabledResource));
    // Enough moving, off-route fixes (each ~222 m off the line) to accrue the
    // off-route score past the reroute threshold. They advance east, parallel to
    // the route, so this reads as a deviation rather than a wrong-way turn.
    const offFixes = await triggerOffRoute();
    expect(fetchDirections).toHaveBeenCalled();
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({
        // The fifth fix reaches the score threshold. A reroute must start at
        // that raw GPS position, not its projection onto the obsolete route.
        waypoints: [nth(offFixes, 4).coords, [0.004, 0]],
        avoidClosures: false,
        units: "metric",
      }),
    );
    expect(useNavigationStore.getState().route?.distance).toBe(999);
  });

  it.each([
    ["the reported direction of travel", { heading: 95 }, 95],
    ["no direction when the receiver reports none", {}, undefined],
  ])("asks for a new route with %s", async (_case, reported, expected) => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    fetchDirections.mockResolvedValue({ routes: [route], activeRouteIndex: 0 });
    renderHook(() => useNavigationEngine(disabledResource));
    await triggerOffRoute(0, reported);
    expect(fetchDirections).toHaveBeenCalledTimes(1);
    expect(fetchDirections.mock.calls[0]?.[0]).toMatchObject({ heading: expected });
  });

  it("leaves the direction out when the traveller stands still by the time it can ask", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    fetchDirections.mockResolvedValue({ routes: [route], activeRouteIndex: 0 });
    renderHook(() => useNavigationEngine(disabledResource));
    useNavigationStore.setState({ connectivity: "offline" });
    await triggerOffRoute(0, { heading: 95 });
    expect(fetchDirections).not.toHaveBeenCalled();

    useNavigationStore.setState({ connectivity: "online", rerouteUnavailable: false });
    await act(async () =>
      fixHandler?.({
        coords: [0.002, 0.002],
        accuracy: 5,
        speed: 0,
        heading: 211,
        timestampMs: 7000,
      }),
    );
    expect(fetchDirections).toHaveBeenCalledTimes(1);
    expect(fetchDirections.mock.calls[0]?.[0]).toMatchObject({ heading: undefined });
  });

  it("replaces the alternatives of the route it left with those of the answer", async () => {
    const left = { ...route, distance: 555 } as Route;
    const fresh = { ...route, distance: 999 } as Route;
    const freshAlternative = { ...route, distance: 1_111 } as Route;
    fetchDirections.mockResolvedValue({ routes: [freshAlternative, fresh], activeRouteIndex: 1 });
    useNavigationStore.getState().startGroundNavigation(
      route,
      "driving",
      [
        [0, 0],
        [0.004, 0],
      ],
      [left],
    );
    expect(useNavigationStore.getState().routes).toEqual([route, left]);
    renderHook(() => useNavigationEngine(disabledResource));
    await triggerOffRoute();
    expect(useNavigationStore.getState()).toMatchObject({
      route: fresh,
      routes: [fresh, freshAlternative],
      activeRouteIndex: 0,
    });
  });

  it("adopts the captured remaining itinerary and cannot resurrect visited stops", async () => {
    const a: [number, number] = [0.001, 0];
    const b: [number, number] = [0.003, 0];
    const destination: [number, number] = [0.004, 0];
    useNavigationStore
      .getState()
      .startGroundNavigation(route, "driving", [[0, 0], a, b, destination]);
    const replacement = { ...route, geometry: [[0.0018, 0.002], b, destination] } as Route;
    fetchDirections.mockResolvedValue({ routes: [replacement], activeRouteIndex: 0 });
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => fixHandler?.({ coords: a, accuracy: 5, speed: 15, timestampMs: 0 }));
    const fixes = await triggerOffRoute();
    const captured = [nth(fixes, 4).coords, b, destination];
    expect(fetchDirections).toHaveBeenCalledWith(expect.objectContaining({ waypoints: captured }));
    const state = useNavigationStore.getState();
    expect(state.destinationWaypoints).toEqual(captured);
    expect(state.progress).toBeNull();
    expect(
      remainingWaypoints(replacement.geometry, state.destinationWaypoints, [0.002, 0.002], 0),
    ).toEqual([[0.002, 0.002], b, destination]);
  });

  it("keeps a stop that a detour passed without visiting it", async () => {
    const stop: [number, number] = [0.0012, 0];
    const destination: [number, number] = [0.004, 0];
    useNavigationStore
      .getState()
      .startGroundNavigation(route, "driving", [[0, 0], stop, destination]);
    fetchDirections.mockResolvedValue({ routes: [route], activeRouteIndex: 0 });
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => fixHandler?.({ coords: [0.0005, 0], accuracy: 5, speed: 15, timestampMs: 0 }));
    const fixes = await triggerOffRoute();
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({ waypoints: [nth(fixes, 4).coords, stop, destination] }),
    );
  });

  it("keeps the old route and suppresses directions while offline", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    useNavigationStore.getState().setConnectivity("offline");
    renderHook(() => useNavigationEngine(disabledResource));
    await triggerOffRoute();
    expect(fetchDirections).toHaveBeenCalledTimes(0);
    expect(useNavigationStore.getState().route?.distance).toBe(444);
    expect(useNavigationStore.getState().rerouteUnavailable).toBe(true);
    expect(useNavigationStore.getState().status).toBe("navigating");
  });

  it("allows one deliberate retry after connectivity returns", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    useNavigationStore.getState().setConnectivity("online");
    useNavigationStore.getState().setRerouteUnavailable(true);
    useNavigationStore.getState().requestRerouteRetry();
    const route2 = { ...route, distance: 1111 } as Route;
    fetchDirections.mockResolvedValue({ routes: [route2], activeRouteIndex: 0 });
    renderHook(() => useNavigationEngine(disabledResource));
    await triggerOffRoute();
    expect(fetchDirections).toHaveBeenCalledTimes(1);
    expect(useNavigationStore.getState().route?.distance).toBe(1111);
    expect(useNavigationStore.getState().rerouteUnavailable).toBe(false);
  });

  it("returns to the old route state after a network failure", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    fetchDirections.mockRejectedValue(new TypeError("Failed to fetch"));
    renderHook(() => useNavigationEngine(disabledResource));

    await triggerOffRoute();

    const state = useNavigationStore.getState();
    expect(state.status).toBe("navigating");
    expect(state.route).toBe(route);
    expect(state.destinationWaypoints).toEqual([
      [0, 0],
      [0.004, 0],
    ]);
    expect(state.rerouteFailedNonce).toBe(1);
    expect(state.rerouteUnavailable).toBe(true);
  });

  it("ignores a reroute that completes after navigation stops", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    let resolveResponse: (response: { routes: Route[]; activeRouteIndex: number }) => void =
      () => {};
    fetchDirections.mockReturnValue(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );
    renderHook(() => useNavigationEngine(disabledResource));

    await triggerOffRoute();
    act(() => useNavigationStore.getState().stopNavigation());
    await act(async () => {
      resolveResponse({ routes: [{ ...route, distance: 999 } as Route], activeRouteIndex: 0 });
      await Promise.resolve();
    });

    expect(useNavigationStore.getState().status).toBe("idle");
    expect(useNavigationStore.getState().route).toBeNull();
  });

  it("ignores a reroute that completes after the engine unmounts", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    let resolveResponse: (response: { routes: Route[]; activeRouteIndex: number }) => void =
      () => {};
    fetchDirections.mockReturnValue(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );
    const { unmount } = renderHook(() => useNavigationEngine(disabledResource));

    await triggerOffRoute();
    unmount();
    await act(async () => {
      resolveResponse({ routes: [{ ...route, distance: 999 } as Route], activeRouteIndex: 0 });
      await Promise.resolve();
    });

    expect(useNavigationStore.getState().status).toBe("navigating");
    expect(useNavigationStore.getState().route).toBe(route);
    expect(useNavigationStore.getState().destinationWaypoints).toEqual([
      [0, 0],
      [0.004, 0],
    ]);
  });

  it("cannot replace the itinerary after another route wins", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    let resolveResponse: (response: { routes: Route[]; activeRouteIndex: number }) => void =
      () => {};
    fetchDirections.mockReturnValue(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );
    renderHook(() => useNavigationEngine(disabledResource));
    await triggerOffRoute();
    const captured: [number, number][] = [
      [0.003, 0.002],
      [0.004, 0],
    ];
    const replacement = { ...route, geometry: captured } as Route;
    act(() =>
      useNavigationStore
        .getState()
        .applyReroute(replacement, undefined, undefined, undefined, captured),
    );
    await act(async () => {
      resolveResponse({ routes: [{ ...route, distance: 999 } as Route], activeRouteIndex: 0 });
    });
    expect(useNavigationStore.getState().route).toBe(replacement);
    expect(useNavigationStore.getState().destinationWaypoints).toEqual(captured);
  });

  it("leaves rerouting when the rider picks an alternative while the reroute is in flight", async () => {
    const alternative = { ...route, distance: 777 } as Route;
    useNavigationStore.getState().startGroundNavigation(
      route,
      "driving",
      [
        [0, 0],
        [0.004, 0],
      ],
      [alternative],
    );
    let resolveResponse: (response: { routes: Route[]; activeRouteIndex: number }) => void =
      () => {};
    fetchDirections.mockReturnValue(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );
    renderHook(() => useNavigationEngine(disabledResource));
    await triggerOffRoute();
    expect(useNavigationStore.getState().status).toBe("rerouting");

    act(() => useNavigationStore.getState().selectRoute(1));
    expect(useNavigationStore.getState().status).toBe("navigating");
    await act(async () => {
      resolveResponse({ routes: [{ ...route, distance: 999 } as Route], activeRouteIndex: 0 });
    });
    expect(useNavigationStore.getState()).toMatchObject({
      status: "navigating",
      route: alternative,
    });
  });

  it("suppresses concurrent reroute attempts", async () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", [
      [0, 0],
      [0.004, 0],
    ]);
    let resolveResponse: (response: { routes: Route[]; activeRouteIndex: number }) => void =
      () => {};
    fetchDirections.mockReturnValue(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );
    renderHook(() => useNavigationEngine(disabledResource));

    await triggerOffRoute();
    await triggerOffRoute(10_000);
    expect(fetchDirections).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveResponse({ routes: [{ ...route, distance: 999 } as Route], activeRouteIndex: 0 });
      await Promise.resolve();
    });
  });

  it("waits out the delay after a failed reroute before asking again", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      useNavigationStore.getState().startGroundNavigation(route, "driving", [
        [0, 0],
        [0.004, 0],
      ]);
      fetchDirections.mockRejectedValueOnce(new Error("Server error 500"));
      fetchDirections.mockResolvedValue({
        routes: [{ ...route, distance: 999 } as Route],
        activeRouteIndex: 0,
      });
      renderHook(() => useNavigationEngine(disabledResource));

      await triggerOffRoute();
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchDirections).toHaveBeenCalledTimes(1);

      // The engine asks again, inside the first retry delay of three seconds.
      vi.setSystemTime(102_000);
      await triggerOffRoute(10_000);
      expect(fetchDirections).toHaveBeenCalledTimes(1);

      vi.setSystemTime(104_100);
      await triggerOffRoute(20_000);
      expect(fetchDirections).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks on the first off-route fix after the delay, without the engine's backoff on top", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      useNavigationStore.getState().startGroundNavigation(route, "driving", [
        [0, 0],
        [0.004, 0],
      ]);
      fetchDirections.mockRejectedValueOnce(new Error("Server error 500"));
      fetchDirections.mockResolvedValue({
        routes: [{ ...route, distance: 999 } as Route],
        activeRouteIndex: 0,
      });
      renderHook(() => useNavigationEngine(disabledResource));
      await triggerOffRoute();
      await act(async () => {
        await Promise.resolve();
      });
      // Still off route inside the delay: the engine asks and is held back.
      vi.setSystemTime(102_000);
      await triggerOffRoute(10_000);
      expect(fetchDirections).toHaveBeenCalledTimes(1);

      vi.setSystemTime(104_100);
      await act(async () => {
        fixHandler?.({ coords: [0.0022, 0.002], accuracy: 5, speed: 15, timestampMs: 17_000 });
        await Promise.resolve();
      });

      expect(fetchDirections).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enters a cooldown after three successful reroutes in the churn window", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      useNavigationStore.getState().startGroundNavigation(route, "driving", [
        [0, 0],
        [0.004, 0],
      ]);
      fetchDirections.mockImplementation(async () => ({
        routes: [{ ...route, distance: 500 + fetchDirections.mock.calls.length } as Route],
        activeRouteIndex: 0,
      }));
      renderHook(() => useNavigationEngine(disabledResource));

      await triggerOffRoute();
      await triggerOffRoute(10_000);
      await triggerOffRoute(20_000);
      expect(fetchDirections).toHaveBeenCalledTimes(3);

      await triggerOffRoute(30_000);
      expect(fetchDirections).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("useNavigationEngine fix publications", () => {
  const waypoints: [number, number][] = [
    [0, 0],
    [0.004, 0],
  ];
  // On the first geometry segment, ~111 m along the route.
  const onRouteFix: FixInput = { coords: [0.001, 0], accuracy: 5, timestampMs: 1000 };

  beforeEach(() => {
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false });
    fixHandler = null;
    fetchDirections.mockReset();
    speak.mockClear();
    locale = "en";
    useNavigationStore.setState({ voiceEnabled: true });
    useSettingsStore.setState({ units: "metric" });
  });

  /** Deliver one fix and report how many times the store notified subscribers. */
  function publicationsForFix(fix: FixInput): number {
    let count = 0;
    const unsubscribe = useNavigationStore.subscribe(() => {
      count += 1;
    });
    act(() => fixHandler?.(fix));
    unsubscribe();
    return count;
  }

  it("publishes one combined update for an accepted driving fix", () => {
    const limited = { ...route, segmentSpeedLimits: [50, 70] } as Route;
    useNavigationStore.getState().startGroundNavigation(limited, "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));

    expect(publicationsForFix(onRouteFix)).toBe(1);
    const s = useNavigationStore.getState();
    expect(s.progress?.currentStepIndex).toBe(0);
    expect(s.weakGps).toBe(false);
    expect(s.offRoute).toBe(false);
    expect(s.currentSpeedLimit).toBe(50);
    expect(s.coasting).toBe(false);
  });

  it("clears the speed limit once the driver is off the route", () => {
    const limited = { ...route, segmentSpeedLimits: [50, 70] } as Route;
    useNavigationStore.getState().startGroundNavigation(limited, "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => fixHandler?.(onRouteFix));
    expect(useNavigationStore.getState().currentSpeedLimit).toBe(50);

    const [lng, lat] = onRouteFix.coords;
    act(() =>
      fixHandler?.({
        ...onRouteFix,
        coords: [lng + 0.002, lat + 0.002],
        timestampMs: onRouteFix.timestampMs + 5_000,
      }),
    );
    expect(useNavigationStore.getState().offRoute).toBe(true);
    expect(useNavigationStore.getState().currentSpeedLimit).toBeNull();
  });

  it("falls back to the live map-matched speed limit", () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));
    useNavigationStore.getState().setLiveSpeedLimits([80, 100]);

    expect(publicationsForFix(onRouteFix)).toBe(1);
    expect(useNavigationStore.getState().currentSpeedLimit).toBe(80);
  });

  it("falls back to the step speed limit when nothing is indexed by segment", () => {
    const stepLimited = {
      ...route,
      steps: [{ ...route.steps[0], speedLimit: 30 }, route.steps[1]],
    } as Route;
    useNavigationStore.getState().startGroundNavigation(stepLimited, "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));

    expect(publicationsForFix(onRouteFix)).toBe(1);
    expect(useNavigationStore.getState().currentSpeedLimit).toBe(30);
  });

  it("clears the speed limit for walking in that same update", () => {
    const limited = { ...route, segmentSpeedLimits: [50, 70] } as Route;
    useNavigationStore.getState().startGroundNavigation(limited, "walking", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));
    useNavigationStore.getState().setSpeedLimit(99);

    expect(publicationsForFix(onRouteFix)).toBe(1);
    const s = useNavigationStore.getState();
    expect(s.currentSpeedLimit).toBeNull();
    expect(s.progress?.currentStepIndex).toBe(0);
  });

  it("keeps coasting alive for a coasted fix, and one publication", () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));
    useNavigationStore.getState().setCoasting(true);

    expect(publicationsForFix({ ...onRouteFix, coasted: true })).toBe(1);
    const s = useNavigationStore.getState();
    expect(s.coasting).toBe(true);
    expect(s.progress?.alongMeters).toBeGreaterThan(0);
  });

  it("keeps the last progress on an accuracy-rejected fix and stops republishing", () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => fixHandler?.(onRouteFix));
    const accepted = useNavigationStore.getState().progress;

    // Way past the driving accuracy cap, so the fix never becomes progress.
    const rejected: FixInput = { coords: [0.0015, 0], accuracy: 500, timestampMs: 2000 };
    expect(publicationsForFix(rejected)).toBe(1);
    expect(useNavigationStore.getState().weakGps).toBe(true);
    expect(useNavigationStore.getState().progress).toBe(accepted);

    // Weak GPS is already flagged; a second bad fix must not publish again.
    expect(publicationsForFix({ ...rejected, timestampMs: 3000 })).toBe(0);
    expect(useNavigationStore.getState().progress).toBe(accepted);
  });
});

describe("useNavigationEngine after a reload", () => {
  const outAndBack = {
    ...route,
    geometry: [geometry[0], geometry[2], geometry[0]],
    distance: 888,
    steps: [
      {
        instruction: "Head east",
        distance: 444,
        duration: 60,
        coordinates: [
          [0, 0],
          [0.004, 0],
        ],
      },
      {
        instruction: "Turn around",
        distance: 444,
        duration: 60,
        coordinates: [
          [0.004, 0],
          [0, 0],
        ],
      },
    ],
  } as unknown as Route;

  /** Drives, reloads the page and returns the progress with the first position after that. */
  function progressAfterReload(
    track: Partial<FixInput>[],
    position: [number, number],
    { trip = outAndBack, stored = (progress: NavProgress | null) => progress } = {},
  ) {
    const waypoints: [number, number][] = [
      [0, 0],
      [0.004, 0],
      [0, 0],
    ];
    const store = useNavigationStore.getState();
    store.stopNavigation();
    store.startGroundNavigation(trip, "driving", waypoints);
    const { unmount } = renderHook(() => useNavigationEngine(disabledResource));
    act(() => {
      for (const [i, fix] of track.entries())
        fixHandler?.({
          coords: [0, 0],
          accuracy: 5,
          speed: 11,
          timestampMs: 1000 * (i + 1),
          ...fix,
        });
    });
    const before = useNavigationStore.getState();
    unmount();

    act(() =>
      store.restoreGroundNavigation(
        createNavigationSessionSnapshot({
          ownerId: null,
          route: trip,
          routes: [trip],
          activeRouteIndex: 0,
          routeSelectionIntent: "automatic",
          mode: "driving",
          routeOptions: before.routeOptions,
          routeProvider: null,
          destinationWaypoints: waypoints,
          progress: stored(before.progress),
          packageIds: [],
          startedAtMs: 1000,
          updatedAtMs: 6000,
        }),
      ),
    );
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => fixHandler?.({ coords: position, accuracy: 5, timestampMs: 60_000 }));
    return { before: before.progress, after: useNavigationStore.getState().progress };
  }

  it("resumes on the return leg of a trip that goes back along the same road", () => {
    const track = [0.0038, 0.0039, 0.004, 0.0039, 0.0038, 0.0037].map((longitude, i) => ({
      coords: [longitude, 0] as [number, number],
      heading: i < 3 ? 90 : 270,
    }));
    const { before, after } = progressAfterReload(track, [0.0035, 0]);
    expect(before?.currentStepIndex).toBe(1);
    expect(after?.currentStepIndex).toBe(1);
    expect(after?.distanceRemaining).toBeCloseTo(0.0035 * 111_195, -1);
  });

  it("resumes before the turnaround when only an estimate had passed it", () => {
    const track = [0.0036, 0.0037, 0.0038, 0.0039, 0.004, 0.0039, 0.0038].map((longitude, i) => ({
      coords: [longitude, 0] as [number, number],
      heading: i < 5 ? 90 : 270,
      ...(i > 1 && { accuracy: 1, coasted: true }),
    }));
    const { before, after } = progressAfterReload(track, [0.0037, 0]);
    expect(before?.distanceRemaining).toBeLessThan(444);
    expect(after?.currentStepIndex).toBe(0);
    expect(after?.distanceRemaining).toBeCloseTo((0.0003 + 0.004) * 111_195, -1);
  });

  it("begins a round trip at its start when it had not reached the route before", () => {
    const corners: [number, number][] = [
      [0, 0],
      [0, 0.004],
      [0.003, 0.004],
      [0.003, 0],
      [0, 0],
    ];
    const roundTrip = { ...outAndBack, geometry: corners, distance: 1557 } as unknown as Route;
    const { before, after } = progressAfterReload(
      [{ coords: [0.0001, -0.0006] }],
      [0.00005, 0.00001],
      { trip: roundTrip },
    );
    expect(before?.alongMeters).toBeGreaterThan(1500);
    expect(after?.alongMeters).toBeLessThan(10);
  });

  it("restores the visits of a later pass that the trip can still return from", () => {
    const laterPasses = [{ alongMeters: 700, visitedMeters: 200 }];
    const { after } = progressAfterReload([{ coords: [0.001, 0] }], [0.001, 0], {
      stored: (progress) => progress && { ...progress, visitedMeters: 800, laterPasses },
    });
    expect(after).toMatchObject({ visitedMeters: 800, laterPasses });
  });

  it("keeps the visits of a trip that an earlier version stored", () => {
    const track = [0.001, 0.002, 0.003].map((longitude) => ({
      coords: [longitude, 0] as [number, number],
    }));
    const { before, after } = progressAfterReload(track, [0.001, 0.002], {
      stored: (progress) =>
        progress && { ...progress, onRouteMeters: undefined, visitedMeters: undefined },
    });
    expect(after?.visitedMeters).toBe(before?.alongMeters);
  });
});

describe("useNavigationEngine route index ownership", () => {
  const waypoints: [number, number][] = [
    [0, 0],
    [0.004, 0],
  ];

  // A fresh geometry array per route, so the index is genuinely built for it
  // rather than served from the factory's identity cache by an earlier test.
  const freshRoute = (): Route => {
    const geom: [number, number][] = [
      [0, 0],
      [0.002, 0],
      [0.004, 0],
    ];
    return { ...route, geometry: geom } as Route;
  };

  beforeEach(() => {
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false });
    fixHandler = null;
    fetchDirections.mockReset();
    speak.mockClear();
    locale = "en";
    useNavigationStore.setState({ voiceEnabled: true });
    useSettingsStore.setState({ units: "metric" });
    resetRouteMatcherCounters();
    setRouteMatcherCounting(true);
  });

  afterEach(() => {
    setRouteMatcherCounting(false);
    resetRouteMatcherCounters();
  });

  it("indexes the active route once for a whole run of fixes", () => {
    useNavigationStore.getState().startGroundNavigation(freshRoute(), "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));

    act(() => {
      for (let i = 1; i <= 12; i++) {
        fixHandler?.({ coords: [0.0002 * i, 0], accuracy: 5, speed: 12, timestampMs: 1000 * i });
      }
    });

    const counters = readRouteMatcherCounters();
    expect(counters.preparations).toBe(1);
    // One snap per accepted fix, all against that single index.
    expect(counters.snaps).toBe(12);
  });

  it("keeps the same index through a 4 Hz coast", () => {
    vi.useFakeTimers();
    try {
      useNavigationStore.getState().startGroundNavigation(freshRoute(), "driving", waypoints);
      renderHook(() => useNavigationEngine(disabledResource));
      act(() => {
        fixHandler?.({ coords: [0.0005, 0], accuracy: 5, speed: 12, timestampMs: Date.now() });
      });
      const afterRealFix = readRouteMatcherCounters().snaps;

      // Past the coast start delay, then two seconds of synthetic 4 Hz fixes.
      act(() => vi.advanceTimersByTime(3_500));
      act(() => vi.advanceTimersByTime(2_000));

      const counters = readRouteMatcherCounters();
      expect(counters.preparations).toBe(1);
      expect(useNavigationStore.getState().coasting).toBe(true);
      expect(counters.snaps).toBeGreaterThanOrEqual(afterRealFix + 8);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps navigation active when coasting enters the arrival range", () => {
    vi.useFakeTimers();
    try {
      useNavigationStore.getState().startGroundNavigation(freshRoute(), "driving", waypoints);
      renderHook(() => useNavigationEngine(disabledResource));
      act(() => {
        fixHandler?.({ coords: [0.001, 0], accuracy: 5, speed: 15, timestampMs: Date.now() });
      });

      act(() => vi.advanceTimersByTime(30_000));
      const estimated = useNavigationStore.getState();
      expect(estimated.progress?.distanceRemaining).toBeLessThan(35);
      expect(estimated.coasting).toBe(true);
      expect(estimated.status).toBe("navigating");

      act(() => {
        fixHandler?.({ coords: [0.004, 0], accuracy: 5, timestampMs: Date.now() });
      });
      expect(useNavigationStore.getState().status).toBe("arrived");
      expect(useNavigationStore.getState().coasting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("indexes the replacement route exactly once after a reroute", () => {
    useNavigationStore.getState().startGroundNavigation(freshRoute(), "driving", waypoints);
    renderHook(() => useNavigationEngine(disabledResource));
    act(() => {
      fixHandler?.({ coords: [0.0005, 0], accuracy: 5, speed: 12, timestampMs: 1000 });
    });
    expect(readRouteMatcherCounters().preparations).toBe(1);

    act(() => useNavigationStore.getState().applyReroute(freshRoute()));
    act(() => {
      for (let i = 1; i <= 6; i++) {
        fixHandler?.({ coords: [0.0002 * i, 0], accuracy: 5, speed: 12, timestampMs: 2000 + i });
      }
    });

    expect(readRouteMatcherCounters().preparations).toBe(2);
  });
});

describe("useNavigationEngine incident-resource baseline", () => {
  const waypoints: [number, number][] = [
    [0, 0],
    [0.004, 0],
  ];

  beforeEach(() => {
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: true });
    fixHandler = null;
    fetchDirections.mockReset();
    speak.mockClear();
    locale = "en";
    useNavigationStore.setState({ voiceEnabled: true });
    useSettingsStore.setState({ units: "metric" });
    fetchDirections.mockResolvedValue({ routes: [route], activeRouteIndex: 0 });
  });

  afterEach(() => {
    useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false });
  });

  it("reroutes once a later fresh revision reveals a genuinely new closure", () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", waypoints);
    const { rerender } = renderHook(({ resource }) => useNavigationEngine(resource), {
      initialProps: {
        resource: resourceWith({
          status: "fresh",
          successfulRevision: 1,
          incidents: [closureIncident("c1")],
        }),
      },
    });
    act(() => fixHandler?.({ coords: [0.001, 0], accuracy: 5, speed: 10, timestampMs: 1000 }));

    rerender({
      resource: resourceWith({
        status: "fresh",
        successfulRevision: 2,
        incidents: [closureIncident("c1"), closureIncident("c2")],
      }),
    });

    // The closure lies ahead on a route that runs east.
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({ avoidClosures: true, heading: 90 }),
    );
  });

  it.each([1500, 2500])(
    "retains ordered retraced stops in a closure replacement at %im",
    async (alongMeters) => {
      const origin: [number, number] = [0, 0];
      const a: [number, number] = [0.02, 0];
      const b: [number, number] = [0.01, 0];
      const destination: [number, number] = [0.03, 0];
      const from: [number, number] = [0.0175, 0];
      const retraced = { ...route, geometry: [origin, b, a, b, destination] } as Route;
      const captured = alongMeters === 1500 ? [from, a, b, destination] : [from, b, destination];
      const replacement = { ...route, geometry: captured } as Route;
      fetchDirections.mockResolvedValue({ routes: [replacement], activeRouteIndex: 0 });
      useNavigationStore
        .getState()
        .startGroundNavigation(retraced, "driving", [origin, a, b, destination]);
      const { rerender } = renderHook(({ resource }) => useNavigationEngine(resource), {
        initialProps: { resource: resourceWith({ status: "fresh", successfulRevision: 1 }) },
      });
      act(() =>
        useNavigationStore.getState().applyProgress({ snapped: from, alongMeters } as never),
      );
      await act(async () => {
        rerender({
          resource: resourceWith({
            status: "fresh",
            successfulRevision: 2,
            incidents: [closureIncident("future-closure")],
          }),
        });
      });
      expect(fetchDirections).toHaveBeenCalledWith(
        expect.objectContaining({ waypoints: captured, avoidClosures: true }),
      );
      expect(useNavigationStore.getState().destinationWaypoints).toEqual(captured);
      expect(useNavigationStore.getState().route).toBe(replacement);
      expect(
        remainingWaypoints(
          replacement.geometry,
          useNavigationStore.getState().destinationWaypoints,
          from,
          0,
        ),
      ).toEqual(captured);
    },
  );

  it("a stale revision never arms an empty baseline nor triggers a reroute", () => {
    useNavigationStore.getState().startGroundNavigation(route, "driving", waypoints);
    const { rerender } = renderHook(({ resource }) => useNavigationEngine(resource), {
      initialProps: { resource: resourceWith({ status: "loading" }) },
    });
    act(() => fixHandler?.({ coords: [0.001, 0], accuracy: 5, speed: 10, timestampMs: 1000 }));

    // A stale revision surfaces an incident before any fetch has succeeded —
    // must not be mistaken for the baseline, and must not fire a reroute either.
    rerender({ resource: resourceWith({ status: "stale", incidents: [closureIncident("c1")] }) });
    expect(fetchDirections).not.toHaveBeenCalled();

    // The first genuinely fresh revision arms the baseline INCLUDING that
    // closure, since it's present at the moment the baseline is captured.
    rerender({
      resource: resourceWith({
        status: "fresh",
        successfulRevision: 1,
        incidents: [closureIncident("c1")],
      }),
    });
    expect(fetchDirections).not.toHaveBeenCalled();
  });
});
