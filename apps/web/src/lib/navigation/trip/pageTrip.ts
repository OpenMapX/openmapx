import { useSettingsStore } from "@openmapx/core";
import type { NativeSnapshotWire } from "@openmapx/core/navigation";
import { apiClient } from "@openmapx/core/navigation/api";
import {
  type ConnectivityState,
  createProcessors,
  createTripHost,
  MemorySessionStore,
  type RawLocation,
  SerialExecutor,
  type TripCommand,
  type TripReply,
  withProcessor,
} from "@openmapx/navigation-session";
import { clientLog } from "../../clientLog";
import { useNavRecordingStore } from "../navRecordingStore";
import { useNavSimStore } from "../navSimStore";
import { speakOnce, stopSpeaking } from "../useNavigationVoice";
import { groundNavigationSettings, tripLocale } from "./groundPackage";
import type { SavedTrip, TripCheckpoint } from "./tripCheckpoint";

/**
 * The trip session of a browser page.
 *
 * It is the session the installed app runs outside the page, on what a browser
 * offers: speech synthesis, the page's own visibility and a trip in memory with
 * a checkpoint. The page watches the position and holds the screen itself, and
 * nothing can remind a rider while it is closed.
 */

/** The screens of the page that show the trip. */
export interface TripScreen {
  show(snapshot: NativeSnapshotWire): void;
  /** The trip ended without a command to end it. */
  ended(sessionId: string): void;
}

export interface PageTrip {
  dispatch(command: TripCommand): Promise<TripReply>;
  locate(fix: RawLocation): Promise<void>;
  /** Goes on with a trip from before the page was loaded; does nothing while one is under way. */
  resume(saved: SavedTrip): Promise<void>;
}

const browserConnectivity = {
  current: (): ConnectivityState => (navigator.onLine ? "online" : "offline"),
  subscribe(listener: (state: ConnectivityState) => void) {
    const report = () => listener(browserConnectivity.current());
    window.addEventListener("online", report);
    window.addEventListener("offline", report);
    return () => {
      window.removeEventListener("online", report);
      window.removeEventListener("offline", report);
    };
  },
};

export function createPageTrip(checkpoint: TripCheckpoint, screen: TripScreen): PageTrip {
  const repository = new MemorySessionStore("page");
  const processors = createProcessors();
  // Whatever fails on a screen that shows the trip must not end the trip.
  const show = (snapshot: NativeSnapshotWire) => queueMicrotask(() => screen.show(snapshot));
  const replaying = () => useNavRecordingStore.getState().replay !== null;

  const host = createTripHost({
    core: { repository, processors, executor: new SerialExecutor() },
    client: apiClient,
    page: {
      inPage: true,
      show(snapshot) {
        show(snapshot);
        return true;
      },
      ended: ({ sessionId }) => queueMicrotask(() => screen.ended(sessionId)),
    },
    // A replay moves by its recording alone, so nothing coasts between its positions.
    isVisible: () => document.visibilityState === "visible" && !replaying(),
    audio: {
      speak: async (_cueId, text, locale, wait) =>
        speakOnce(text, locale, useSettingsStore.getState().voiceName, { wait }),
      stop: async () => stopSpeaking(),
    },
    connectivity: browserConnectivity,
    onPublished: (session) => checkpoint.save(session),
    onSessionEnded: () => checkpoint.clear(),
    plansRoutes: () => !replaying(),
    simulated: ({ kind }) =>
      replaying() || (kind === "ground" && useNavSimStore.getState().enabled),
    progressIntervalMs: 0,
    diagnostics: {
      record(type, fields) {
        // The session goes on after a failure, which would otherwise leave no trace.
        if (type === "typed.error") clientLog.warn("Navigation failure", fields);
      },
    },
    clock: () => Date.now(),
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  });

  document.addEventListener("visibilitychange", () => void host.reviewForegroundWork());

  const dispatch: PageTrip["dispatch"] = async (command) => {
    const reply = await host.coordinator.dispatch(command);
    // What the page asked to see is news of the trip like any other.
    if (reply.type === "snapshot.update") show(reply.payload.snapshot);
    return reply;
  };

  return {
    dispatch,
    locate: (fix) => host.coordinator.handleLocationBatch({ locations: [fix] }),
    async resume({ ownerId, session: saved }) {
      // What was going on while the page was closed is as unknown as after an outage:
      // the offered route and the incidents ahead count for nothing.
      const { session } = withProcessor(processors, saved, (processor, trip) =>
        processor.onConnectivityLost(trip, Date.now()),
      );
      const connectivity = navigator.onLine ? "unknown" : "offline";
      const { ok } = await repository.createPreparing({ ...session, connectivity });
      if (!ok) return;
      checkpoint.ownerId = ownerId;
      // The traveller may have changed the settings since. This also shows the trip.
      await dispatch({
        type: "settings.update",
        payload: {
          ...groundNavigationSettings(),
          units: useSettingsStore.getState().units,
          locale: tripLocale(document.documentElement.lang),
        },
      });
    },
  };
}
