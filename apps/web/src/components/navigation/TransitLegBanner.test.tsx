// @vitest-environment jsdom

import {
  readRouteMatcherCounters,
  resetRouteMatcherCounters,
  setRouteMatcherCounting,
  type TransitProgress,
  useNavigationStore,
} from "@openmapx/core";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));
vi.mock("./TransitTransferCard", () => ({ TransitTransferCard: () => null }));
vi.mock("@/lib/navigation/navNotify", () => ({
  notifyGetOff: vi.fn(),
  playAlarmTone: vi.fn(),
}));

const journeyStops = [
  { stopId: "s0", name: "Board", lat: 0, lng: 0 },
  { stopId: "s1", name: "Middle", lat: 0, lng: 0.002 },
  { stopId: "s2", name: "Later", lat: 0, lng: 0.003 },
  { stopId: "s3", name: "Alight", lat: 0, lng: 0.004 },
];

import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { CHANNEL_GLOBAL } from "@/lib/mobile/mobileShellEnvironment";
import { notifyGetOff, playAlarmTone } from "@/lib/navigation/navNotify";
import { moveTrip, showTransitTrip } from "@/test/trips";
import { TransitLegBanner } from "./TransitLegBanner";

/** A leg on a fresh geometry array, so its index is genuinely built here. */
const freshLeg = (): TripLeg =>
  ({
    mode: "bus",
    startTime: "",
    endTime: "",
    tripId: "t:1",
    from: { name: "Board", lat: 0, lng: 0, stopId: "s0" },
    to: { name: "Alight", lat: 0, lng: 0.004, stopId: "s3" },
    route: { id: "r", shortName: "12", longName: "Twelve", mode: "bus", operatorName: "Op" },
    geometry: {
      type: "LineString",
      coordinates: [
        [0, 0],
        [0.002, 0],
        [0.004, 0],
      ],
    },
  }) as TripLeg;

const progressAt = (lng: number): TransitProgress => ({
  currentLegIndex: 0,
  snapped: [lng, 0],
  fractionAlongLeg: lng / 0.004,
  deviationMeters: 0,
  arrived: false,
  phase: "riding",
  stopCursor: 1,
  confidence: "gps",
});

const tripAlong = (...legs: TripLeg[]) => ({ legs }) as TripItinerary;

beforeEach(() =>
  showTransitTrip(tripAlong(freshLeg()), {
    transitCaptures: [
      {
        legIndex: 0,
        tripId: "t:1",
        status: "captured",
        capturedAtMs: Date.now(),
        stops: journeyStops,
      },
    ],
  }),
);
afterEach(() => useNavigationStore.getState().clearTrip());

describe("TransitLegBanner shared cursor ownership", () => {
  beforeEach(() => {
    resetRouteMatcherCounters();
    setRouteMatcherCounting(true);
  });

  afterEach(() => {
    setRouteMatcherCounting(false);
    resetRouteMatcherCounters();
  });

  it("does not rebuild or resnap geometry across progress re-renders", () => {
    const leg = freshLeg();
    const { rerender } = render(
      <TransitLegBanner leg={leg} legIndex={0} transitProgress={progressAt(0.0002)} />,
    );
    expect(readRouteMatcherCounters().preparations).toBe(0);

    // Five progress updates as the rider moves along the leg.
    for (let i = 1; i <= 5; i++) {
      rerender(
        <TransitLegBanner leg={leg} legIndex={0} transitProgress={progressAt(0.0002 * i)} />,
      );
    }

    const counters = readRouteMatcherCounters();
    expect(counters.preparations).toBe(0);
    // Each render snaps the rider plus every stop of the leg against that index.
    expect(counters.snaps).toBe(0);
  });

  it("does not rebuild geometry when the banner moves on", () => {
    const first = freshLeg();
    const { rerender } = render(
      <TransitLegBanner leg={first} legIndex={0} transitProgress={progressAt(0.0002)} />,
    );
    expect(readRouteMatcherCounters().preparations).toBe(0);

    const second = freshLeg();
    rerender(<TransitLegBanner leg={second} legIndex={1} transitProgress={progressAt(0.0002)} />);
    rerender(<TransitLegBanner leg={second} legIndex={1} transitProgress={progressAt(0.0006)} />);

    expect(readRouteMatcherCounters().preparations).toBe(0);
  });
});

describe("TransitLegBanner while waiting at the boarding stop", () => {
  afterEach(() => vi.clearAllMocks());

  const waitingAt = (lng: number): TransitProgress => ({
    ...progressAt(lng),
    phase: "waiting-to-board",
  });

  it("does not ask the rider to board the final vehicle again after getting off elsewhere", () => {
    const leg = freshLeg();
    const { container, rerender } = render(
      <TransitLegBanner
        leg={leg}
        legIndex={0}
        transitProgress={{ ...progressAt(0), offPlan: true, phase: "transferring" }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(<TransitLegBanner leg={leg} legIndex={0} transitProgress={progressAt(0)} />);
    expect(screen.getByText("alightAt")).toBeTruthy();
  });

  it("names where to get off rather than the stop the rider stands at", () => {
    render(<TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={waitingAt(0)} />);
    expect(screen.getByText("alightAtCount")).toBeTruthy();
    expect(screen.queryByText("nextStop")).toBeNull();
  });

  it("names a skipped boarding stop without telling the rider to board", () => {
    const leg = freshLeg();
    showTransitTrip(tripAlong(leg), {
      transitCaptures: useNavigationStore.getState().transitCaptures.map((capture) => ({
        ...capture,
        stops: capture.stops.map((stop, i) => ({ ...stop, canceled: i === 0 })),
      })),
    });
    const { rerender } = render(
      <TransitLegBanner leg={leg} legIndex={0} transitProgress={waitingAt(0)} />,
    );
    expect(screen.getByText("rideStopSkipped")).toBeTruthy();
    expect(screen.queryByText("boardSelectedLine")).toBeNull();
    expect(screen.queryByText("alightAtCount")).toBeNull();
    rerender(
      <TransitLegBanner
        leg={{ ...leg, route: undefined }}
        legIndex={0}
        transitProgress={waitingAt(0)}
      />,
    );
    expect(screen.getByText("rideStopSkipped")).toBeTruthy();
    rerender(<TransitLegBanner leg={leg} legIndex={0} transitProgress={progressAt(0.0005)} />);
    expect(screen.queryByText("rideStopSkipped")).toBeNull();
    expect(screen.getByText(/^nextStop/)).toBeTruthy();
  });

  it("never tells the rider to get off at a skipped stop, even with an older proximity fix", () => {
    const leg = freshLeg();
    showTransitTrip(tripAlong(leg), {
      transitCaptures: useNavigationStore.getState().transitCaptures.map((capture) => ({
        ...capture,
        stops: capture.stops.map((stop) => ({ ...stop, canceled: stop.stopId === "s3" })),
      })),
    });
    const approaching = { ...progressAt(0.0035), approachingAlight: true, stopCursor: 3 };
    render(<TransitLegBanner leg={leg} legIndex={0} transitProgress={approaching} />);
    expect(screen.getByText("rideStopSkipped")).toBeTruthy();
    expect(screen.queryByText("alightAt")).toBeNull();
    expect(screen.queryByText("stopsToGo")).toBeNull();
    expect(screen.queryByText("alightNext")).toBeNull();
    expect(playAlarmTone).not.toHaveBeenCalled();
    expect(notifyGetOff).not.toHaveBeenCalled();
  });

  it("shows the next stop once aboard", () => {
    render(<TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={progressAt(0.0005)} />);
    expect(screen.getByText(/^nextStop/)).toBeTruthy();
  });

  it("leads with where to get off, and how far that is, once aboard", () => {
    const leg = { ...freshLeg(), endTime: new Date(Date.now() + 5 * 60_000).toISOString() };
    showTransitTrip(tripAlong(leg), {
      transitCaptures: useNavigationStore.getState().transitCaptures,
    });
    render(<TransitLegBanner leg={leg} legIndex={0} transitProgress={progressAt(0.0005)} />);
    expect(screen.getByText("alightAt")).toBeTruthy();
    expect(screen.getByText("rideRemaining")).toBeTruthy();
  });

  it("never sounds the get-off alarm before boarding", () => {
    const leg = freshLeg();
    const approaching = {
      ...waitingAt(0.0035),
      approachingAlight: true,
      stopCursor: 3,
    };
    const view = render(<TransitLegBanner leg={leg} legIndex={0} transitProgress={approaching} />);
    expect(playAlarmTone).not.toHaveBeenCalled();
    expect(notifyGetOff).not.toHaveBeenCalled();
    view.rerender(
      <TransitLegBanner
        leg={leg}
        legIndex={0}
        transitProgress={{ ...approaching, phase: "riding" }}
      />,
    );
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ["counts the stops for an older app that does not say so itself", undefined, 3, 1],
  ["hears an older app with stops left to go as not there yet", undefined, 2, 0],
  ["believes the trip that it is not there yet", false, 3, 0],
])("%s", (_case, approachingAlight, stopCursor, alarms) => {
  vi.clearAllMocks();
  const position: [number, number] = [0.0035, 0];
  render(
    <TransitLegBanner
      leg={freshLeg()}
      legIndex={0}
      transitProgress={{ ...progressAt(0.0035), position, stopCursor, approachingAlight }}
    />,
  );
  expect(playAlarmTone).toHaveBeenCalledTimes(alarms);
  expect(screen.queryAllByText("alightNext")).toHaveLength(alarms);
});

it("never sounds an alight alarm for a cancelled current service, even with riding progress", () => {
  vi.clearAllMocks();
  const leg = freshLeg();
  const approaching = {
    ...progressAt(0.0035),
    approachingAlight: true,
    stopCursor: 3,
  };
  const view = render(
    <TransitLegBanner
      leg={{ ...leg, cancelled: true }}
      legIndex={0}
      transitProgress={approaching}
    />,
  );
  expect(playAlarmTone).not.toHaveBeenCalled();
  expect(notifyGetOff).not.toHaveBeenCalled();
  view.rerender(<TransitLegBanner leg={leg} legIndex={0} transitProgress={approaching} />);
  expect(playAlarmTone).toHaveBeenCalledTimes(1);
});

it("names a cancelled service by its long name when the source leaves the short one empty", () => {
  const leg = freshLeg();
  if (leg.route) leg.route.shortName = "";
  render(
    <TransitLegBanner
      leg={{ ...leg, cancelled: true }}
      legIndex={0}
      transitProgress={progressAt(0.0035)}
    />,
  );
  expect(screen.getByText("Twelve: canceled")).toBeInTheDocument();
});

describe("TransitLegBanner get-off alarm", () => {
  const approaching = (legIndex = 0): TransitProgress => ({
    ...progressAt(0.0035),
    currentLegIndex: legIndex,
    approachingAlight: true,
    stopCursor: 3,
  });
  const onward: TripLeg = {
    ...freshLeg(),
    tripId: "t:2",
    from: { name: "Alight", lat: 0, lng: 0.004, stopId: "s3" },
    to: { name: "Zoo", lat: 0, lng: 0.006, stopId: "s4" },
    route: { shortName: "S8", longName: "" },
    headsign: "Hanau",
    interlineWithPrevious: true,
  };

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("shows where to stay aboard and wakes nobody while the vehicle continues as another line", () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const leg = freshLeg();
    const { rerender } = render(
      <TransitLegBanner
        leg={leg}
        legIndex={0}
        continuesAs={onward}
        transitProgress={approaching()}
      />,
    );
    expect(screen.getByText("stayOnBoard").closest('[role="status"]')).toHaveTextContent(
      "stayOnBoardS8towards",
    );
    expect(screen.queryByText("alightNext")).not.toBeInTheDocument();
    expect(playAlarmTone).not.toHaveBeenCalled();
    expect(notifyGetOff).not.toHaveBeenCalled();

    rerender(
      <TransitLegBanner
        leg={leg}
        legIndex={0}
        continuesAs={{ ...onward, intermodal: { transferType: "changeWithinVehicle" } }}
        transitProgress={approaching()}
      />,
    );
    expect(screen.getByText("checkTrainSection").closest('[role="status"]')).toHaveTextContent(
      "checkTrainSectionS8towards",
    );
    expect(playAlarmTone).not.toHaveBeenCalled();
    expect(notifyGetOff).not.toHaveBeenCalled();

    // The onward ride is cancelled, so this stop is the last one after all.
    const transfer = { nextLeg: { ...onward, cancelled: true }, walkSeconds: 0 };
    const banner = () => (
      <TransitLegBanner
        leg={leg}
        legIndex={0}
        transfer={transfer}
        transitProgress={approaching()}
      />
    );
    rerender(banner());
    rerender(banner());
    expect(screen.getByText("alightNext")).toBeInTheDocument();
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
    expect(notifyGetOff).toHaveBeenCalledTimes(1);
  });

  it("sounds without the ride's stop list too", () => {
    const { transitCaptures } = useNavigationStore.getState();
    useNavigationStore.setState({ transitCaptures: [] });
    const uncounted = { ...approaching(), stopCursor: 1 };
    const { rerender } = render(
      <TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={uncounted} />,
    );
    expect(screen.getByText("alightSoon")).toBeInTheDocument();

    // The list arrives, and the stops are counted only with the next position.
    act(() => useNavigationStore.setState({ transitCaptures }));
    expect(screen.getByText("alightSoon")).toBeInTheDocument();
    rerender(<TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={approaching()} />);
    expect(screen.getByText("alightNext")).toBeInTheDocument();
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
  });

  it("sounds only the tone while the page is in view", () => {
    render(<TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={approaching()} />);
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
    expect(notifyGetOff).not.toHaveBeenCalled();
  });

  it("leaves the alarm to the installed app", () => {
    const shell = {
      [CHANNEL_GLOBAL]: { nonce: "abc123" },
      addEventListener: () => {},
      removeEventListener: () => {},
      ReactNativeWebView: { postMessage: () => {} },
    };
    render(
      <MobileRuntimeProvider webBuildId="web-build-1" scope={shell}>
        <TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={approaching()} />
      </MobileRuntimeProvider>,
    );
    expect(screen.getByText("alightNext")).toBeInTheDocument();
    expect(playAlarmTone).not.toHaveBeenCalled();
  });

  it("warns of the final stop when the onward ride is so short that it is near at once", () => {
    const { from, to } = onward;
    showTransitTrip(tripAlong(freshLeg(), onward), {
      transitCaptures: [
        ...useNavigationStore.getState().transitCaptures,
        {
          legIndex: 1,
          tripId: "t:2",
          status: "captured",
          capturedAtMs: 0,
          stops: [from, to].map(({ stopId = "", name, lat, lng }) => ({ stopId, name, lat, lng })),
        },
      ],
    });
    const { rerender } = render(
      <TransitLegBanner
        leg={freshLeg()}
        legIndex={0}
        continuesAs={onward}
        transitProgress={approaching()}
      />,
    );
    expect(playAlarmTone).not.toHaveBeenCalled();
    const short = { ...approaching(1), stopCursor: 1 };
    rerender(<TransitLegBanner leg={onward} legIndex={1} transitProgress={short} />);
    rerender(<TransitLegBanner leg={onward} legIndex={1} transitProgress={{ ...short }} />);
    expect(playAlarmTone).toHaveBeenCalledTimes(1);
  });

  it("sounds again for the same leg of another journey", () => {
    const { rerender } = render(
      <TransitLegBanner leg={freshLeg()} legIndex={0} transitProgress={approaching()} />,
    );
    expect(playAlarmTone).toHaveBeenCalledTimes(1);

    const other = freshLeg();
    const { transitCaptures } = useNavigationStore.getState();
    act(() => showTransitTrip(tripAlong(other), { transitCaptures }));
    rerender(<TransitLegBanner leg={other} legIndex={0} transitProgress={progressAt(0.0002)} />);
    rerender(<TransitLegBanner leg={other} legIndex={0} transitProgress={approaching()} />);
    expect(playAlarmTone).toHaveBeenCalledTimes(2);
  });
});

it("shows and credits only the current ride's recent observation, then returns to planned crowding", () => {
  vi.useFakeTimers();
  try {
    const leg = { ...freshLeg(), occupancy: "low" as const };
    const progress = progressAt(0.0002);
    const occupancy = {
      level: "high" as const,
      observedAtMs: Date.now(),
      contributors: [{ sourceId: "capacity", name: "Passenger counts" }],
    };
    showTransitTrip(tripAlong(leg), {
      transitCaptures: [
        {
          legIndex: 0,
          tripId: "t:1",
          status: "captured",
          capturedAtMs: 0,
          stops: journeyStops,
          occupancy,
        },
      ],
    });
    const credits = () => JSON.stringify(useMapAttributionStore.getState().byLayer);
    const { rerender } = render(
      <TransitLegBanner leg={leg} legIndex={0} transitProgress={progress} />,
    );
    expect(screen.getByLabelText("highOccupancy")).toBeTruthy();
    expect(credits()).toContain("Passenger counts");
    rerender(
      <TransitLegBanner
        leg={leg}
        legIndex={0}
        transitProgress={{ ...progress, currentLegIndex: 2 }}
      />,
    );
    expect(screen.getByLabelText("lowOccupancy")).toBeTruthy();
    expect(credits()).not.toContain("Passenger counts");
    const waiting = { ...progress, phase: "waiting-to-board" as const };
    const starts = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    rerender(
      <TransitLegBanner
        leg={{ ...leg, startTime: starts(45) }}
        legIndex={0}
        transitProgress={waiting}
      />,
    );
    expect(screen.getByLabelText("lowOccupancy")).toBeTruthy();
    rerender(
      <TransitLegBanner
        leg={{ ...leg, startTime: starts(2) }}
        legIndex={0}
        transitProgress={waiting}
      />,
    );
    expect(screen.getByLabelText("highOccupancy")).toBeTruthy();
    act(() => moveTrip({ liveDataUnavailable: true }));
    expect(screen.getByLabelText("lowOccupancy")).toBeTruthy();
    act(() => moveTrip({ liveDataUnavailable: false }));
    rerender(<TransitLegBanner leg={leg} legIndex={0} transitProgress={progress} />);
    expect(screen.getByLabelText("highOccupancy")).toBeTruthy();
    act(() => vi.advanceTimersByTime(120_000));
    expect(screen.getByLabelText("lowOccupancy")).toBeTruthy();
    expect(credits()).not.toContain("Passenger counts");
  } finally {
    vi.useRealTimers();
  }
});
