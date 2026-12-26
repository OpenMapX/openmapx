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
import { groundPackage } from "./groundPackage";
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
function recordedTrip(route: Route, { mode }: NavRecording) {
  const built = groundPackage({
    route,
    mode,
    destinationWaypoints: [
      itemAt(route.geometry, 0, "recorded route start"),
      itemAt(route.geometry, route.geometry.length - 1, "recorded route end"),
    ],
    routeOptions: NO_OPTIONS,
    routeSelectionIntent: "userSelected",
    locale: document.documentElement.lang === "de" ? "de" : "en",
    units: useSettingsStore.getState().units,
  });
  if (!built.ok) throw new Error(`recorded route: ${built.code}`);
  return built.startPackage;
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
  const { startReplay, stopReplay } = useNavRecordingStore.getState();
  const replaying = () => useNavRecordingStore.getState().replaying;
  startReplay();
  try {
    if (useNavigationStore.getState().status !== "idle") await commands.stop();
    await pageTrip.startFor(undefined);
    const { sessionId } = await commands.start(recordedTrip(recording.route, recording));
    const running = () =>
      replaying() &&
      useNavigationStore.getState().tripSessionId === sessionId &&
      useNavigationStore.getState().status !== "arrived";

    const reroutes = [...recording.reroutes];
    for (const [i, fix] of recording.fixes.entries()) {
      while (reroutes[0] && reroutes[0].afterFixCount <= i) {
        const { route } = reroutes.shift() as (typeof reroutes)[number];
        await commands.replaceRoute(recordedTrip(route, recording), running);
      }
      if (!running()) break;
      // The trip lives now, not when it was recorded.
      pageTrip.locate({ ...fix, timestampMs: Date.now() });
      const next = recording.fixes[i + 1];
      if (!next) break;
      const { playbackRate } = useNavSimStore.getState();
      const gap = Math.max(0, next.timestampMs - fix.timestampMs) / Math.max(0.1, playbackRate);
      await new Promise((resolve) => setTimeout(resolve, Math.min(gap, MAX_GAP_MS)));
    }
    const { tripSessionId, status } = useNavigationStore.getState();
    if (tripSessionId === sessionId && status !== "arrived") {
      await commands.stop();
      endTrip(sessionId);
    }
  } finally {
    stopReplay();
  }
}
