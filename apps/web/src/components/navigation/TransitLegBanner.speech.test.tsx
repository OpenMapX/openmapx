import { type TransitProgress, useNavigationStore } from "@openmapx/core";
import {
  type FixInput,
  freshTransitTickState,
  type TransitTransfer,
} from "@openmapx/core/navigation";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyGetOff, playAlarmTone } from "@/lib/navigation/navNotify";
import { nth } from "@/test";
import { TransitAlertBanner } from "./TransitAlertBanner";
import { TransitLegBanner } from "./TransitLegBanner";

const state = vi.hoisted(() => ({ speak: vi.fn() }));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({ time: (v: string) => v.slice(11, 16) }),
}));
vi.mock("@/lib/mobile/useMobileRuntime", () => ({
  useMobileRuntime: () => ({ browserAuthority: true }),
}));
vi.mock("@/lib/navigation/useNavigationVoice", async (importOriginal) => {
  const voice = await importOriginal<typeof import("@/lib/navigation/useNavigationVoice")>();
  return {
    useNavigationVoice: (locale: string): ReturnType<typeof voice.useNavigationVoice> => {
      const speak = voice.useNavigationVoice(locale);
      return (...prompt) => {
        state.speak(...prompt);
        speak(...prompt);
      };
    },
  };
});
vi.mock("@/lib/navigation/navNotify", () => ({ notifyGetOff: vi.fn(), playAlarmTone: vi.fn() }));
vi.mock("./TransitTransferCard", () => ({ TransitTransferCard: () => null }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useVehicleJourney: () => ({ data: undefined, isError: false, isFetching: false }),
}));

const ride: TripLeg = {
  mode: "rail",
  tripId: "trip-1",
  startTime: "2026-10-07T08:05:00Z",
  endTime: "2026-10-07T08:20:00Z",
  from: { name: "Hauptbahnhof", stopId: "a", lat: 50.11, lng: 8.68, platformCode: "3" },
  to: { name: "Messe", stopId: "b", lat: 50.11, lng: 8.64 },
  route: { shortName: "S1", longName: "" },
  headsign: "Wiesbaden",
  geometry: { type: "LineString", coordinates: [] },
};
const walk: TripLeg = {
  mode: "walking",
  startTime: "2026-10-07T08:00:00Z",
  endTime: "2026-10-07T08:05:00Z",
  from: { name: "Home", lat: 50.11, lng: 8.69 },
  to: ride.from,
  geometry: { type: "LineString", coordinates: [] },
};
const S1 = "Board the S1 towards Wiesbaden on platform 3";

function progressAt(
  legIndex: number,
  phase: TransitProgress["phase"],
  extra: { lng?: number; offPlan?: boolean } = {},
): TransitProgress {
  return {
    currentLegIndex: legIndex,
    snapped: [extra.lng ?? 8.68, 50.11],
    position: [extra.lng ?? 8.68, 50.11],
    fractionAlongLeg: 0,
    phase,
    confidence: "gps",
    stopCursor: 1,
    deviationMeters: 0,
    arrived: false,
    offPlan: extra.offPlan,
  };
}

function banner(
  leg: TripLeg,
  legIndex: number,
  phase: TransitProgress["phase"],
  extra: {
    lng?: number;
    transfer?: TransitTransfer;
    offPlan?: boolean;
    continuesAs?: TripLeg;
  } = {},
) {
  return (
    <TransitLegBanner
      leg={leg}
      legIndex={legIndex}
      transfer={extra.transfer}
      continuesAs={extra.continuesAs}
      transitProgress={progressAt(legIndex, phase, extra)}
    />
  );
}
/** The banner with the news about the trip below it, as navigation shows them. */
function bannerWithNews(
  legs: TripLeg[],
  transitProgress: TransitProgress | null,
  extra?: { transfer?: TransitTransfer; continuesAs?: TripLeg },
) {
  const legIndex = transitProgress?.currentLegIndex ?? 0;
  return (
    <>
      <TransitLegBanner
        leg={nth(legs, legIndex)}
        legIndex={legIndex}
        transitProgress={transitProgress}
        {...extra}
      />
      <TransitAlertBanner
        itinerary={{ legs } as TripItinerary}
        currentLegIndex={legIndex}
        transitProgress={transitProgress}
      />
    </>
  );
}
const spoken = () => state.speak.mock.calls.map(([text]) => text);

/** What a browser's speech engine still has to say. */
function speechQueue() {
  let queue: string[] = [];
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      constructor(readonly text: string) {}
    },
  );
  vi.stubGlobal("speechSynthesis", {
    speak: ({ text }: { text: string }) => queue.push(text),
    cancel: () => {
      queue = [];
    },
  });
  return () => queue;
}

beforeEach(() => {
  state.speak.mockReset();
  vi.mocked(playAlarmTone).mockClear();
  useNavigationStore.setState({
    navigationAuthority: "browser",
    kind: "transit",
    status: "navigating",
    voiceEnabled: true,
    transitTickState: freshTransitTickState(0),
    transitCaptures: [
      {
        legIndex: 1,
        tripId: "trip-1",
        status: "captured",
        capturedAtMs: 0,
        stops: [
          { stopId: "a", name: "Hauptbahnhof", lat: 50.11, lng: 8.68, platform: "3" },
          { stopId: "b", name: "Messe", lat: 50.11, lng: 8.64 },
        ],
      },
    ],
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("spoken transit prompts", () => {
  it("prompts for a ride once it is the current leg and stays silent on the rider's taps", () => {
    const transfer = {
      nextLeg: { ...ride, tripId: "trip-2", route: { shortName: "U4", longName: "" } },
      walkSeconds: 60,
    };
    const { rerender } = render(banner(walk, 0, "walking"));
    expect(spoken()).toEqual([]);
    rerender(banner(ride, 1, "waiting-to-board", { transfer }));
    expect(spoken()).toEqual([S1]);
    rerender(banner(ride, 1, "riding", { transfer }));
    expect(spoken()).toEqual([S1]);
    rerender(banner(ride, 1, "riding", { transfer, lng: 8.641 }));
    expect(spoken()).toEqual([S1, "Get off at Messe and change to the U4"]);
    rerender(banner({ ...walk, from: ride.to }, 2, "walking", { lng: 8.641 }));
    expect(state.speak).toHaveBeenCalledTimes(2);
  });

  it("prompts for a ride without a trip id after a walk", () => {
    const { rerender } = render(banner(walk, 0, "walking"));
    rerender(banner({ ...ride, tripId: undefined }, 1, "waiting-to-board"));
    expect(spoken()).toEqual([S1]);
  });

  it("does not prompt for boarding after a ride the rider boarded before the walk to it ended", () => {
    const { rerender } = render(banner(walk, 0, "walking"));
    rerender(banner(ride, 1, "riding"));
    rerender(banner(ride, 1, "transferring"));
    expect(spoken()).toEqual([]);
  });

  it("keeps the next ride's prompt through a tap well before the stop", () => {
    const next: TripLeg = {
      ...ride,
      tripId: "trip-2",
      from: ride.to,
      route: { shortName: "U4", longName: "" },
      headsign: "Bockenheim",
    };
    const { rerender } = render(banner(ride, 1, "riding"));
    rerender(banner(next, 2, "waiting-to-board", { offPlan: true }));
    rerender(banner(ride, 1, "riding"));
    expect(spoken()).toEqual([]);
    rerender(banner(next, 2, "waiting-to-board", { offPlan: false }));
    expect(spoken()).toEqual(["Board the U4 towards Bockenheim"]);
  });

  describe("with the rider's own taps", () => {
    const next: TripLeg = {
      ...ride,
      tripId: "trip-2",
      from: ride.to,
      route: { shortName: "U4", longName: "" },
      headsign: "Bockenheim",
    };
    const U4 = "Board the U4 towards Bockenheim";
    const itinerary: TripItinerary = {
      startTime: ride.startTime,
      endTime: ride.endTime,
      duration: 900,
      transfers: 1,
      walkDistance: 0,
      legs: [ride, next],
    };
    const START = Date.parse(ride.startTime);
    const OLD_FIX: FixInput = {
      coords: [8.67, 50.11],
      accuracy: 10,
      timestampMs: START - 60_000,
    };

    function Trip() {
      const progress = useNavigationStore((s) => s.transitProgress);
      const index = progress?.currentLegIndex ?? 0;
      const leg = useNavigationStore((s) => s.itinerary)?.legs[index];
      return leg ? (
        <TransitLegBanner leg={leg} legIndex={index} transitProgress={progress} />
      ) : null;
    }
    const tap = (type: "board" | "alight" | "undo") =>
      act(() => {
        vi.advanceTimersByTime(5_000);
        const { applyTransitAction, transitTickState } = useNavigationStore.getState();
        const undone = type === "undo" ? transitTickState?.lastAction?.legIndex : undefined;
        const legIndex = undone ?? transitTickState?.currentLegIndex ?? 0;
        expect(applyTransitAction({ type, legIndex })).toBe(true);
      });

    beforeEach(() => {
      vi.useFakeTimers({ now: START });
      useNavigationStore.setState({
        itinerary,
        transitCaptures: [],
        transitProgress: null,
        transitTickState: freshTransitTickState(START, itinerary),
      });
    });
    afterEach(() => vi.useRealTimers());

    it.each([
      ["without a position", {}],
      ["with an old position", { lastAcceptedFix: OLD_FIX }],
    ])("prompts again at the real change after an undone early tap %s", (_, position) => {
      useNavigationStore.setState({
        transitTickState: { ...freshTransitTickState(START, itinerary), ...position },
      });
      render(<Trip />);
      tap("board");
      tap("alight");
      expect(spoken()).toEqual([U4]);
      tap("undo");
      tap("alight");
      expect(spoken()).toEqual([U4, U4]);
    });

    it("prompts again when the ride just announced is cancelled and then runs after all", () => {
      const refresh = (cancelled: boolean) =>
        act(() => {
          vi.advanceTimersByTime(5_000);
          const legs = [{ ...ride, cancelled }, next];
          useNavigationStore.getState().updateItinerary({ ...itinerary, legs });
        });
      render(<Trip />);
      tap("board");
      tap("undo");
      refresh(false);
      refresh(true);
      expect(spoken()).toEqual([S1]);
      refresh(false);
      expect(spoken()).toEqual([S1, S1]);
      refresh(false);
      tap("board");
      tap("undo");
      expect(spoken()).toEqual([S1, S1]);
    });

    it("does not repeat the prompt when the tap on board is undone", () => {
      render(<Trip />);
      tap("board");
      tap("alight");
      tap("board");
      tap("undo");
      expect(spoken()).toEqual([U4]);
    });
  });

  it.each([
    ["after a walk", [walk, ride], progressAt(0, "walking"), progressAt(1, "waiting-to-board")],
    ["at the start of the trip", [ride], null, progressAt(0, "waiting-to-board")],
  ])("says a change of platform after the prompt to board %s", (_, legs, before, after) => {
    const queue = speechQueue();
    const changed = legs.map((leg) =>
      leg === ride ? { ...ride, from: { ...ride.from, scheduledPlatformCode: "2" } } : leg,
    );
    const { rerender } = render(bannerWithNews(changed, before));
    rerender(bannerWithNews(changed, after));
    expect(queue()).toEqual([S1, "S1: platform 3 (was 2)"]);
  });

  it("says that the onward ride is cancelled after the prompt to get off, not instead of it", () => {
    const queue = speechQueue();
    const nearStop = (cancelled: boolean) => {
      const onward: TripLeg = {
        ...ride,
        tripId: "trip-2",
        from: ride.to,
        route: { shortName: "S8", longName: "" },
        interlineWithPrevious: true,
        cancelled,
      };
      return bannerWithNews(
        [walk, ride, onward],
        progressAt(1, "riding", { lng: 8.641 }),
        cancelled ? { transfer: { nextLeg: onward, walkSeconds: 0 } } : { continuesAs: onward },
      );
    };
    const { rerender } = render(nearStop(false));
    expect(queue()).toEqual(["Stay on board at Messe, this service continues as the S8"]);
    rerender(nearStop(true));
    expect(queue()).toEqual(["Get off at the next stop, Messe", "S8 is canceled"]);
  });

  it("asks the rider to stay aboard where the vehicle continues as another line", () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const continuesAs: TripLeg = {
      ...ride,
      tripId: "trip-2",
      from: ride.to,
      route: { shortName: "S8", longName: "" },
      headsign: "Hanau",
      interlineWithPrevious: true,
    };
    const { rerender } = render(banner(ride, 1, "riding", { continuesAs }));
    expect(screen.queryByText(/Get off/)).not.toBeInTheDocument();
    rerender(banner(ride, 1, "riding", { continuesAs, lng: 8.641 }));
    expect(spoken()).toEqual(["Stay on board at Messe, this service continues as the S8"]);
    expect(screen.getByText("Stay on board").closest('[role="status"]')).toHaveTextContent(
      "Stay on boardS8towards Hanau",
    );
    expect(screen.queryByText(/Get off/)).not.toBeInTheDocument();
    expect(playAlarmTone).not.toHaveBeenCalled();
    expect(notifyGetOff).not.toHaveBeenCalled();

    // The onward ride is cancelled, so this stop is the last one after all.
    const transfer = { nextLeg: { ...continuesAs, cancelled: true }, walkSeconds: 0 };
    rerender(banner(ride, 1, "riding", { transfer, lng: 8.641 }));
    rerender(banner(ride, 1, "riding", { transfer, lng: 8.6405 }));
    expect(spoken().slice(1)).toEqual(["Get off at the next stop, Messe"]);
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
    expect(notifyGetOff).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("warns of the final stop when the onward ride is so short that it is near at once", () => {
    const zoo = { name: "Zoo", stopId: "c", lat: 50.11, lng: 8.634 };
    const onward: TripLeg = {
      ...ride,
      tripId: "trip-2",
      from: ride.to,
      to: zoo,
      route: { shortName: "S8", longName: "" },
      interlineWithPrevious: true,
    };
    useNavigationStore.setState(({ transitCaptures }) => ({
      transitCaptures: [
        ...transitCaptures,
        {
          legIndex: 2,
          tripId: "trip-2",
          status: "captured",
          capturedAtMs: 0,
          stops: [{ stopId: "b", name: "Messe", lat: 50.11, lng: 8.64 }, zoo],
        },
      ],
    }));
    const { rerender } = render(banner(ride, 1, "riding", { continuesAs: onward, lng: 8.64 }));
    expect(playAlarmTone).not.toHaveBeenCalled();
    rerender(banner(onward, 2, "riding", { lng: 8.64 }));
    rerender(banner(onward, 2, "riding", { lng: 8.639 }));
    expect(spoken().slice(1)).toEqual(["Get off at the next stop, Zoo"]);
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
  });

  it("does not catch up on a boarding prompt when voice is turned on later", () => {
    useNavigationStore.setState({ voiceEnabled: false });
    const { rerender, unmount } = render(banner(ride, 1, "waiting-to-board"));
    act(() => useNavigationStore.setState({ voiceEnabled: true }));
    rerender(banner(ride, 1, "waiting-to-board"));
    unmount();
    render(banner(ride, 1, "waiting-to-board"));
    expect(spoken()).toEqual([]);
  });
});
