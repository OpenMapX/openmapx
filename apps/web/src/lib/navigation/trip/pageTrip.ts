import { useSettingsStore } from "@openmapx/core";
import {
  MOBILE_PROTOCOL_MAX,
  type NativeToWebPayload,
  type WebToNativeMessage,
  webToNativeSchema,
} from "@openmapx/core/navigation";
import { apiClient } from "@openmapx/core/navigation/api";
import {
  type CommandResponse,
  type ConnectivityState,
  createProcessorRegistry,
  createTripHost,
  MemorySessionStore,
  type RawLocation,
  SerialExecutor,
} from "@openmapx/navigation-session";
import { clientLog } from "../../clientLog";
import { useNavRecordingStore } from "../navRecordingStore";
import { speakOnce, stopSpeaking } from "../useNavigationVoice";
import { tripSettings } from "./groundPackage";
import type { SavedTrip, TripCheckpoint } from "./tripCheckpoint";

/**
 * The trip session of a browser page.
 *
 * It is the session the installed app runs outside the page, on what a browser
 * offers: speech synthesis, the page's own visibility and a trip in memory with
 * a checkpoint. The page watches the position and holds the screen itself.
 */

export type PageTripNews = {
  [T in "snapshot.update" | "session.stopped"]: { type: T; payload: NativeToWebPayload<T> };
}["snapshot.update" | "session.stopped"];

export interface PageTrip {
  dispatch(
    command: Pick<WebToNativeMessage, "type" | "payload" | "sessionId" | "revision">,
  ): Promise<CommandResponse | null>;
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

export function createPageTrip(
  checkpoint: TripCheckpoint,
  onNews: (news: PageTripNews) => void,
): PageTrip {
  const repository = new MemorySessionStore("page");
  let commands = 0;
  const nothing = async () => {};

  const host = createTripHost({
    core: { repository, processors: createProcessorRegistry(), executor: new SerialExecutor() },
    client: apiClient,
    bridge: {
      send(type, payload, options) {
        // A command gets its reply from `dispatch`, but a snapshot is also news of the trip.
        if (
          type === "snapshot.update" ||
          (type === "session.stopped" && options?.forMessageId === undefined)
        ) {
          // Whatever fails on a screen that shows the trip must not end the trip.
          queueMicrotask(() => onNews({ type, payload } as PageTripNews));
        }
        return "sent";
      },
    },
    permissions: {
      // The browser asks when the page starts to watch the position.
      state: async () => "foreground",
      requestForStart: async () => "foreground-only",
      startContext: () => ({ kind: "phone", activityVisible: true }),
      isAppActive: () => document.visibilityState === "visible",
    },
    // The page watches the position for as long as it shows a live trip.
    driver: { start: nothing, stop: nothing, updateProfile: nothing, isRunning: async () => true },
    audio: {
      speak: async (_cueId, text, locale, wait) =>
        speakOnce(text, locale, useSettingsStore.getState().voiceName, { wait }),
      stop: async () => stopSpeaking(),
    },
    // Nothing can remind the rider while the page is closed.
    alerts: { reconcile: nothing, cancelSession: nothing },
    connectivity: browserConnectivity,
    keepAwake: { activate: nothing, deactivate: nothing },
    onPublished: (session) => checkpoint.save(session),
    onSessionEnded: () => checkpoint.clear(),
    plansRoutes: () => useNavRecordingStore.getState().replay === null,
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
    commands += 1;
    const message = webToNativeSchema.parse({
      ...command,
      protocolVersion: MOBILE_PROTOCOL_MAX,
      messageId: `page-${commands}`,
      channelNonce: "page",
      sentAtMs: Date.now(),
    });
    return host.coordinator.dispatch(message);
  };

  return {
    dispatch,
    locate: (fix) => host.coordinator.handleLocationBatch({ locations: [fix] }),
    async resume({ ownerId, session }) {
      // What is known of the connection is from the page before.
      const { ok } = await repository.createPreparing({ ...session, connectivity: "unknown" });
      if (!ok) return;
      checkpoint.ownerId = ownerId;
      // Without a connection an offered route and the incidents ahead count for nothing.
      await host.coordinator.connectivityChanged();
      // The traveller may have changed the settings since. This also shows the trip.
      await dispatch({
        type: "settings.update",
        payload: tripSettings(document.documentElement.lang),
      });
    },
  };
}
