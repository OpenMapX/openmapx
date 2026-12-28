import {
  itemAt,
  type NavigationRouteOptions,
  type NavRecording,
  type Route,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useNavRecordingStore } from "../navRecordingStore";
import { useNavSimStore } from "../navSimStore";
import { groundPackage, tripLocale } from "./groundPackage";
import type { PageTripChannel } from "./pageTripChannel";
import type { TripCommands } from "./tripCommands";
import { endTrip } from "./tripSnapshots";

/** The longest pause between two recorded fixes that is kept. */
const MAX_GAP_MS = 10_000;

const NO_OPTIONS: NavigationRouteOptions = {
  avoidHighways: false,
  avoidTolls: false,
  avoidFerries: false,
  avoidClosures: false,
};

/** The trip along a recorded route; where it leads matters only for a reroute, and none is asked for. */
function recordedTrip(route: Route, { mode, followsTrack }: NavRecording) {
  const built = groundPackage({
    route,
    mode,
    followsTrack,
    destinationWaypoints: [
      itemAt(route.geometry, 0, "recorded route start"),
      itemAt(route.geometry, route.geometry.length - 1, "recorded route end"),
    ],
    routeOptions: NO_OPTIONS,
    routeSelectionIntent: "userSelected",
    locale: tripLocale(document.documentElement.lang),
    units: useSettingsStore.getState().units,
  });
  if (!built.ok) throw new Error(`recorded route: ${built.code}`);
  return built.startPackage;
}

/** Waits, but no longer than the replay goes on. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

/**
 * Drives a recording again: a new trip on the recorded route gets the recorded
 * fixes at their original pace (divided by the playback rate) and takes each
 * recorded reroute where it happened. The trip plans no routes of its own while
 * a recording is replayed.
 *
 * It takes over: a trip under way ends. When the replay ends, or is stopped,
 * its trip ends too, except that an arrival stays on screen.
 */
export async function replayTrip(
  recording: NavRecording,
  commands: TripCommands,
  pageTrip: PageTripChannel,
): Promise<void> {
  // One that cannot be replayed must not end the trip under way.
  const recorded = recordedTrip(recording.route, recording);
  const reroutes = recording.reroutes.map(({ afterFixCount, route }) => ({
    afterFixCount,
    trip: recordedTrip(route, recording),
  }));
  const replay = new AbortController();
  // Until its trip has ended, the page leaves the positions to the replay.
  useNavRecordingStore.setState({ replay });
  try {
    if (useNavigationStore.getState().status !== "idle") await commands.stop();
    const sessionId = await commands.start(recorded, {
      prepared: () => pageTrip.belongsTo(undefined),
    });
    const running = () =>
      !replay.signal.aborted &&
      useNavigationStore.getState().tripSessionId === sessionId &&
      useNavigationStore.getState().status !== "arrived";
    // Ending the trip ends the replay at once, however long the next pause is.
    const unsubscribe = useNavigationStore.subscribe(() => {
      if (!running()) replay.abort();
    });

    try {
      for (const [i, fix] of recording.fixes.entries()) {
        while (running() && reroutes[0] && reroutes[0].afterFixCount <= i) {
          const { trip } = reroutes.shift() as (typeof reroutes)[number];
          await commands.replace(trip, useNavigationStore.getState(), running);
        }
        if (!running()) break;
        // The trip lives now, not when it was recorded.
        const located = pageTrip.locate({ ...fix, timestampMs: Date.now() });
        const next = recording.fixes[i + 1];
        if (!next) {
          // It may be the arrival.
          await located;
          break;
        }
        const { playbackRate } = useNavSimStore.getState();
        const gap = Math.max(0, next.timestampMs - fix.timestampMs) / Math.max(0.1, playbackRate);
        await pause(Math.min(gap, MAX_GAP_MS), replay.signal);
      }
    } finally {
      unsubscribe();
      const { tripSessionId, status } = useNavigationStore.getState();
      if (tripSessionId === sessionId && status !== "arrived") {
        await commands.stop();
        endTrip(sessionId);
      }
    }
  } finally {
    useNavRecordingStore.setState({ replay: null });
  }
}
