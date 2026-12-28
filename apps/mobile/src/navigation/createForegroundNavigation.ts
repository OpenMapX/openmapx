import type { WebToNativeMessage } from "@openmapx/core/navigation";
import {
  type ConnectivityDriver,
  createAlertPort,
  createTripHost,
  type DiagnosticType,
  isTripMessage,
  type NavigationCoordinator,
  type NotificationScheduler,
  profileForSession,
  type SessionEnded,
} from "@openmapx/navigation-session";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import * as Notifications from "expo-notifications";
import type { MobileLocale } from "../../config/nativeCopy";
import { createNativeApiClient } from "../api/nativeApiClient";
import type { NavigationAudio } from "../audio/navigationAudio";
import { getNavigationAudio, isNavigationAudioAvailable } from "../audio/navigationAudioModule";
import {
  type AuxiliaryCommandHandler,
  answerCommand,
  createTripCommandAnswerer,
} from "../bridge/answerCommand";
import type { BridgePort } from "../bridge/bridgePort";
import type { ShellDescription } from "../bridge/nativeBridge";
import { publishCarState } from "../car/publishCarState";
import { simulatedSessionId } from "../car/testDrive";
import { NetInfoConnectivityDriver } from "../connectivity/NetInfoConnectivityDriver";
import { DiagnosticRepository } from "../diagnostics/DiagnosticRepository";
import {
  NavigationRecoveryController,
  type RecoveryEvent,
} from "../lifecycle/NavigationRecoveryController";
import type { AppActivity } from "../location/backgroundSafeDriver";
import { appActivity, createLocationDriver } from "../location/createLocationDriver";
import { readLocationPermissionSnapshot } from "../location/ExpoLocationDriver";
import type { LocationDriver } from "../location/LocationDriver";
import { profileFor } from "../location/profiles";
import { ExpoNotificationScheduler } from "../notifications/ExpoNotificationScheduler";
import { PermissionController, type PermissionUi } from "../permissions/permissionController";
import type { PermissionSnapshot } from "../permissions/permissionMachine";
import { withPermissionPrompt } from "../permissions/permissionPromptLock";
import { currentPlatform } from "../platform/currentPlatform";
import { type Database, getDatabase } from "../storage/database";
import { foregroundCoordinator, registerForegroundCoordinator } from "./foregroundCoordinator";
import { clearNavigationSurface, reconcileNavigationSurface } from "./surfaces/createSurfacePort";
import { getTripCore } from "./tripCore";

/**
 * The app's trip host: `createTripHost` over one set of device ports, with what
 * only a phone has to handle around it. That is permission, location while the
 * screen is off, the get-off notification, the trip card and a trip that
 * outlived its process.
 *
 * The visible app, the Android Auto runtime and a process the operating system
 * starts for a background location batch all compose through here, over the
 * same repository and executor and the same location driver, so Android's
 * background restrictions and the alerts behave the same whichever runtime owns
 * a batch. The visible app's ports
 * reach its page: replies and snapshots go over the bridge and the start flow
 * shows the native permission screens. While that composition exists, the
 * background task hands its location batches to it, so the page sees progress
 * as it happens. `createInvisibleNavigation` composes the other two.
 */

export interface ForegroundNavigationOptions {
  webOrigin: string;
  apiOrigin: string;
  locale: MobileLocale;
  /** Sends a message to the page; reports whether it was sent or queued. */
  send: BridgePort["send"];
  permissionUi: PermissionUi;
  isAppActive(): boolean;
  /** Whether a native screen lies over the page, which then shows the user nothing. */
  isPageCovered?(): boolean;
  /** Answers the page's one-shot requests, beside the navigation queue. */
  auxiliary: AuxiliaryCommandHandler;
  /**
   * Told when guidance starts, or stops while its session remains (an
   * arrival). Each change is reported once.
   */
  onNavigatingChanged(navigating: boolean): void;
  /** Told once whenever a session ends, whoever ended it. */
  onSessionEnded?(ended: SessionEnded): void;
  registerAsForeground?: boolean;
  /** Replaces device services; production binds the Expo modules. */
  device?: Partial<ForegroundDevice>;
}

/**
 * Everything this composition needs from the phone itself.
 *
 * Each member is the narrowest boundary the composition already depended on,
 * so a test can substitute the device while the coordinator, repository,
 * processors and effect ports above it stay the shipped ones.
 */
export interface ForegroundDevice {
  /**
   * The location stream and the permission grants it reports. Production's
   * driver never restarts a running Android stream while the app is in the
   * background (`withBackgroundSafeProfiles`); `app` activation re-applies the
   * session's cadence.
   */
  driver: LocationDriver;
  /** Reads the location grant, including whether it is precise. */
  readLocationPermission(): Promise<PermissionSnapshot>;
  audio: Pick<NavigationAudio, "speak" | "stop">;
  speechAvailable(): boolean;
  notifications: {
    scheduler: NotificationScheduler;
    permission(): Promise<{ granted: boolean; canAskAgain: boolean }>;
    /** Asks the user; resolves with whether the grant now exists. */
    request(): Promise<boolean>;
  };
  /** Opens the durable store when this is the first composition in the process. */
  openStorage(): Promise<Database>;
  /** When the user comes back to the app. */
  app: AppActivity;
  /** Whether the internet is reachable, as the platform reports it. */
  connectivity: ConnectivityDriver;
  /** Which platform's location profiles and permission flow apply. */
  platform: ReturnType<typeof currentPlatform>;
  /** The screen's wake lock. Both calls are idempotent. */
  keepAwake: { activate(): Promise<void>; deactivate(): Promise<void> };
  clock(): number;
  /** Runs `callback` once after `delayMs` of clock time; returns a cancel function. */
  schedule(callback: () => void, delayMs: number): () => void;
}

/** Scopes this composition's wake lock, so releasing it cannot release anyone else's. */
const KEEP_AWAKE_TAG = "openmapx-navigation";

function productionDevice(): ForegroundDevice {
  const clock = () => Date.now();
  return {
    driver: createLocationDriver(),
    readLocationPermission: readLocationPermissionSnapshot,
    audio: getNavigationAudio(),
    speechAvailable: isNavigationAudioAvailable,
    notifications: {
      scheduler: new ExpoNotificationScheduler(clock),
      permission: async () => {
        const current = await Notifications.getPermissionsAsync();
        return { granted: current.granted, canAskAgain: current.canAskAgain };
      },
      request: async () => (await Notifications.requestPermissionsAsync()).granted,
    },
    openStorage: getDatabase,
    app: appActivity,
    connectivity: new NetInfoConnectivityDriver(),
    platform: currentPlatform(),
    keepAwake: {
      activate: () => activateKeepAwakeAsync(KEEP_AWAKE_TAG),
      deactivate: () => deactivateKeepAwake(KEEP_AWAKE_TAG),
    },
    clock,
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  };
}

export interface ForegroundNavigation {
  coordinator: NavigationCoordinator;
  /**
   * Handles a command from the page. Navigation commands enter the
   * coordinator's queue; one-shot requests are answered beside it, so a
   * permission prompt or a sign-in never holds up location batches.
   */
  dispatch(command: WebToNativeMessage): Promise<void>;
  capabilities(): ShellDescription["capabilities"];
  /** The trip a page can show, which one that was only prepared is not. */
  activeSession(): Promise<ShellDescription["activeSession"]>;
  /**
   * Whether a start waits for the user to grant the location. It holds the queue
   * until then, so nothing that covers its question may wait for the queue.
   */
  isAskingToStart(): boolean;
  /**
   * Re-reads visibility and the durable session for the work that runs only
   * while the user can see the trip: keep-awake, coasting and a route on offer.
   * Call it when the app's visibility changes, when a native screen covers or
   * uncovers the page, and after anything outside this composition resumed or
   * ended the session.
   */
  reviewForegroundWork(): Promise<void>;
  /**
   * Reconciles a session that outlived its process or the app's visibility,
   * and the user's answers to the recovery screen. Ends go through the
   * coordinator, so they reach the page and keep-awake like any other end.
   */
  recovery: Pick<NavigationRecoveryController, "reconcile" | "resume" | "end">;
  /** Records a native message that failed its schema and was not sent. */
  reportInvalidSend(type: string): void;
  dispose(): void;
}

/** Permission screens for a runtime the user cannot see: every one is declined. */
const NO_PERMISSION_SCREENS: PermissionUi = {
  showDisclosure: async () => "dismiss",
  showSettingsRequired: async () => "dismiss",
  offerForegroundOnly: async () => "dismiss",
  showDenied: async () => {},
  openSystemSettings: async () => {},
};

/**
 * The same composition for a runtime with no page and no visible app: the
 * Android Auto runtime, or a process the operating system started for a
 * background location batch. Nothing reaches a page, no prompt is shown, the
 * screen is never held awake, and it does not take the batches the visible
 * app's composition would.
 */
export function createInvisibleNavigation(options: {
  webOrigin: string;
  apiOrigin: string;
  locale: MobileLocale;
  device?: Partial<ForegroundDevice>;
}): Promise<ForegroundNavigation> {
  return createForegroundNavigation({
    webOrigin: options.webOrigin,
    apiOrigin: options.apiOrigin,
    locale: options.locale,
    send: () => "dropped",
    permissionUi: NO_PERMISSION_SCREENS,
    isAppActive: () => false,
    auxiliary: async () => null,
    onNavigatingChanged: () => {},
    registerAsForeground: false,
    ...(options.device ? { device: options.device } : {}),
  });
}

export async function createForegroundNavigation(
  options: ForegroundNavigationOptions,
): Promise<ForegroundNavigation> {
  const device: ForegroundDevice = { ...productionDevice(), ...options.device };
  const { driver, audio } = device;
  const now = () => device.clock();

  let promptingForStart = false;
  let notificationsGranted = false;
  const refreshNotificationGrant = async () => {
    try {
      notificationsGranted = (await device.notifications.permission()).granted;
    } catch {
      notificationsGranted = false;
    }
    return notificationsGranted;
  };
  await refreshNotificationGrant();

  const core = await getTripCore(options.webOrigin, () => device.openStorage());
  const { repository, executor } = core;
  const diagnostics = new DiagnosticRepository(repository);
  const record = (type: DiagnosticType, fields: Record<string, unknown>) => {
    diagnostics.recordAsync(type, fields);
  };

  const permissions = new PermissionController({
    driver,
    platform: device.platform,
    ui: options.permissionUi,
    isAppActive: options.isAppActive,
    snapshot: () => device.readLocationPermission(),
  });

  let disposed = false;
  /**
   * Whether guidance is running, as the shell was last told. It follows the
   * committed row after every publish: active means guiding, anything else
   * (an arrival) means not. An end is reported separately, once, by
   * `onSessionEnded`; recovery outcomes set it without a report, because the
   * shell dispatches those outcomes itself.
   *
   * A recovery outcome that leaves an active session untracked (the stream
   * was not running, or the location grant was lost) holds it: the shell is
   * showing Resume or the permission screen, and a commit that has nothing to
   * do with tracking (a connectivity change, a late reroute or refresh answer)
   * must not report guidance as running. Only a resume, or the session's end,
   * lifts the hold.
   */
  let navigating = false;
  let heldByRecovery = false;
  const reportNavigating = (value: boolean) => {
    if (disposed || value === navigating || (value && heldByRecovery)) return;
    navigating = value;
    options.onNavigatingChanged(value);
  };

  const alerts = createAlertPort({
    repository,
    scheduler: device.notifications.scheduler,
    now,
    isAvailable: () => notificationsGranted,
    canSchedule: () => !disposed && !heldByRecovery,
  });

  const host = createTripHost({
    core,
    client: createNativeApiClient(options.apiOrigin),
    clock: now,
    schedule: (callback, delayMs) => device.schedule(callback, delayMs),
    connectivity: device.connectivity,
    keepAwake: device.keepAwake,
    page: {
      show: (snapshot) => {
        const outcome = options.send("snapshot.update", { snapshot });
        return outcome === "sent" || outcome === "queued";
      },
      ended: (ended) => {
        options.send("session.stopped", ended);
      },
    },
    isVisible: () => options.isAppActive() && !options.isPageCovered?.(),
    simulated: (session) => simulatedSessionId() === session.sessionId,
    permissions: {
      state: () => driver.getPermissionState(),
      // The whole flow is one prompt sequence, so no other prompt interleaves.
      requestForStart: () => {
        promptingForStart = true;
        return withPermissionPrompt(async () => {
          const decision = await permissions.requestForStart();
          // The tracking notification and the get-off alert both need the
          // notification permission on Android 13 and later; the start is the
          // moment it is asked for, once.
          if (decision !== "denied" && !(await refreshNotificationGrant())) {
            try {
              const asked = await device.notifications.permission();
              if (asked.canAskAgain) notificationsGranted = await device.notifications.request();
            } catch {
              // Navigation proceeds without alerts.
            }
          }
          return decision;
        }).finally(() => {
          promptingForStart = false;
        });
      },
    },
    driver: {
      start: async (permissionMode) => {
        const session = await repository.loadActive(now());
        driver.setLocale?.(session?.locale ?? options.locale);
        const profile = session ? profileForSession(session, now()) : "driving";
        await driver.start(profileFor(profile, device.platform.os), {
          foregroundOnly: permissionMode === "foreground-only",
        });
      },
      stop: () => driver.stop(),
      updateProfile: async (profile) => {
        // Starting is how a profile is applied, and only Resume may start a
        // stream that recovery left stopped. It reads the profile it needs then.
        if (heldByRecovery || !(await driver.isRunning())) return;
        const session = await repository.loadActive(now());
        driver.setLocale?.(session?.locale ?? options.locale);
        await driver.start(profileFor(profile, device.platform.os), {
          foregroundOnly: session?.permissionMode === "foreground-only",
        });
      },
      isRunning: () => driver.isRunning(),
    },
    audio: {
      speak: async (cueId, text, locale) => {
        const result = await audio.speak({ cueId, text, locale });
        // Only the stable result code is recorded, never the spoken text.
        record("audio.result", { result });
      },
      stop: () => audio.stop(),
    },
    alerts: {
      reconcile: async (sessionId) => {
        // A refresh may finish after recovery paused guidance. It can update
        // journey data but only resuming tracking may arm a new request.
        if (disposed) return;
        await alerts.reconcile(sessionId);
      },
      cancelSession: (sessionId) => alerts.cancelSession(sessionId),
    },
    reconcileSurface: () => reconcileNavigationSurface(repository),
    publishElsewhere: (nowMs, immediate) => publishCarState(repository, nowMs, immediate),
    onPublished: (session) => reportNavigating(session.status === "active"),
    onSessionEnded: (ended) => {
      navigating = false;
      heldByRecovery = false;
      options.onSessionEnded?.(ended);
    },
    // The current owner commits the answer, or this composition if no live one remains.
    applyTransitRefresh: (outcome) =>
      (foregroundCoordinator(options.webOrigin) ?? host.coordinator).applyTransitRefresh(outcome),
    diagnostics: { record },
  });
  const { coordinator } = host;

  const recoveryController = new NavigationRecoveryController({
    store: { inspect: (nowMs) => repository.inspectActive(nowMs) },
    sessions: {
      closeFinished: (sessionId) => coordinator.closeFinishedSession(sessionId),
      stop: (sessionId) => coordinator.stopNatively(sessionId),
    },
    driver: {
      permission: () => driver.getPermissionState(),
      running: () => driver.isRunning(),
      start: (profile, permissionMode) =>
        driver.start(profileFor(profile, device.platform.os), {
          foregroundOnly: permissionMode === "foreground-only",
        }),
      stop: () => driver.stop(),
    },
    stopAudio: () => audio.stop(),
    clearSurface: clearNavigationSurface,
    reconcileSurface: () => reconcileNavigationSurface(repository, options.isAppActive()),
    ownsDeviceWork: () => repository.ownsDeviceWork(),
    clearAlerts: () => {
      // Set the hold on the executor, before a queued refresh can run.
      heldByRecovery = true;
      return alerts.clear();
    },
    recoverAlerts: async (sessionId, running) => {
      heldByRecovery = !running;
      await refreshNotificationGrant();
      await alerts.reconcile(sessionId);
    },
    isAppActive: options.isAppActive,
    isStartPromptOpen: () => device.platform.os === "android" && promptingForStart,
    now,
    executor,
  });
  /** The shell shows a recovery outcome itself; this only keeps `navigating` in step. */
  const recovered = async (outcome: Promise<RecoveryEvent>) => {
    const event = await outcome;
    navigating = event === "session-started";
    heldByRecovery = event === "resume-required" || event === "permission-lost";
    return event;
  };

  const answerTripCommand = createTripCommandAnswerer({
    coordinator,
    repository,
    now,
    send: options.send,
  });

  let unregister = () => {};
  if (options.registerAsForeground === false) {
    // An app update can drop the trip a reminder was for. The visible app's
    // recovery takes such a reminder back; a runtime without it does so here,
    // before the first command or batch it was started for.
    void executor
      .run(async () => {
        if (!(await repository.loadActive(now()))) await alerts.clear();
      })
      .catch(() => record("typed.error", { scope: "effect", kind: "cancel-session-alerts" }));
  } else unregister = registerForegroundCoordinator(coordinator);
  // On Android a cadence change asked for in the background was not applied,
  // and the runtime that asked may no longer exist. Apply the session's cadence
  // whenever the app becomes active, including a cold open where the app is
  // already active before this subscribes. iOS applies changes in the
  // background, so it needs no refresh.
  let stopWatchingActivity = () => {};
  if (device.platform.os === "android") {
    stopWatchingActivity = device.app.onActive(() => {
      void coordinator.refreshLocationProfile();
    });
    if (device.app.isActive()) void coordinator.refreshLocationProfile();
  }

  return {
    coordinator,
    dispatch: (command) =>
      isTripMessage(command)
        ? answerTripCommand(command)
        : answerCommand(command, options.auxiliary, options.send),
    capabilities: () => ({
      groundNavigation: true,
      transitNavigation: true,
      transitActions: true,
      followsTracks: true,
      backgroundLocation: true,
      localNotifications: notificationsGranted,
      speech: device.speechAvailable(),
      tripSharing: true,
    }),
    activeSession: async () => {
      const session = await repository.loadActive(now());
      if (!session || session.status === "preparing") return null;
      return { sessionId: session.sessionId, revision: session.revision, kind: session.kind };
    },
    isAskingToStart: () => promptingForStart,
    reviewForegroundWork: () => host.reviewForegroundWork(),
    recovery: {
      reconcile: (visibility) => recovered(recoveryController.reconcile(visibility)),
      resume: () => recovered(recoveryController.resume()),
      end: () => recovered(recoveryController.end()),
    },
    reportInvalidSend: (type) => record("typed.error", { scope: "bridge-send", type }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unregister();
      stopWatchingActivity();
      host.dispose();
    },
  };
}
