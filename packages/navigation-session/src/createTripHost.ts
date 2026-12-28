import {
  type MobileNavigationSession,
  REROUTE_IN_FLIGHT_STALE_MS,
} from "@openmapx/core/navigation";
import type { ApiClient } from "@openmapx/core/navigation/api";
import { ConfirmedConnectivity } from "./connectivity/ConfirmedConnectivity";
import type { ConnectivityDriver } from "./connectivity/ConnectivityDriver";
import { createRemoteWork } from "./createRemoteWork";
import {
  type AlertPort,
  type AudioPort,
  type DiagnosticSink,
  EffectRunner,
  type LocationDriverPort,
} from "./effects";
import { GroundCoastingScheduler } from "./ground/GroundCoastingScheduler";
import { GroundHazardService } from "./ground/GroundHazardService";
import { GroundNavigationProcessor } from "./ground/GroundNavigationProcessor";
import { GroundReferenceService } from "./ground/GroundReferenceService";
import { GroundRerouteService } from "./ground/GroundRerouteService";
import { GroundRouteCheckService } from "./ground/GroundRouteCheckService";
import { NavigationCoordinator } from "./NavigationCoordinator";
import type { PagePort, PermissionPort, SessionEnded } from "./navigationCoordinatorTypes";
import type { NavigationProcessors } from "./processor";
import type { SerialExecutor } from "./serialExecutor";
import type { NavigationSessionStore } from "./sessionStore";
import { createSnapshotPublisher } from "./snapshots/createSnapshotPublisher";
import { TripShareService } from "./TripShareService";
import { TransitNavigationProcessor } from "./transit/TransitNavigationProcessor";
import { type RefreshOutcome, TransitRefreshService } from "./transit/TransitRefreshService";

/**
 * A trip, composed once from the ports of the platform it runs on.
 *
 * The browser page, the installed app, its Android Auto runtime and the process
 * the operating system starts for a background location batch all compose
 * through here. Progress, prompts, reroutes, itinerary refreshes and snapshots
 * are therefore the same everywhere; a host supplies only what its platform
 * does differently: where the trip is stored, where positions come from, what
 * speaks, what alerts and what keeps the screen on.
 */

/** How long a visible public transport trip goes without a position before it is looked at anyway. */
const TRANSIT_TICK_MS = 5_000;

/** What every composition over the same stored trip shares. */
export interface TripCore {
  repository: NavigationSessionStore;
  processors: NavigationProcessors;
  /** The queue every mutation of the trip runs on. */
  executor: SerialExecutor;
}

export function createProcessors(): NavigationProcessors {
  return { ground: new GroundNavigationProcessor(), transit: new TransitNavigationProcessor() };
}

export interface TripHostOptions {
  core: TripCore;
  /** Reaches the trip's server. No request of a trip needs an identity. */
  client: ApiClient;
  /** The page that shows the trip. */
  page: PagePort;
  /** Whether the user can see the trip now. Only then does the puck coast and is a route offered. */
  isVisible(): boolean;
  /** The location permission and stream. Absent where the page has both by itself. */
  permissions?: PermissionPort;
  driver?: LocationDriverPort;
  audio: AudioPort;
  /** What can remind the rider while the page is closed, if anything can. */
  alerts?: AlertPort;
  /** Whether the internet is reachable, as the platform reports it. */
  connectivity: ConnectivityDriver;
  /** The screen's wake lock, unless the page holds it by itself. Both calls are idempotent. */
  keepAwake?: { activate(): Promise<void>; deactivate(): Promise<void> };
  /** Brings a surface outside the page, such as a trip card, in line with the trip. */
  reconcileSurface?(): Promise<void>;
  /** Another screen that follows the trip, such as the car's. */
  publishElsewhere?(nowMs: number, immediate: boolean): Promise<void>;
  /** Told after each publish while a trip exists; its end is `onSessionEnded`. */
  onPublished?(session: MobileNavigationSession): void;
  onSessionEnded?(ended: SessionEnded): void;
  /** Whether new routes may be asked for. A recorded trip that is replayed brings its own. */
  plansRoutes?(): boolean;
  /** Whether the trip's positions are made up. Such a trip is not shared. */
  simulated?(session: MobileNavigationSession): boolean;
  /** How often the page hears about ordinary progress; by default no more than once a second. */
  progressIntervalMs?: number;
  /**
   * Commits an itinerary answer. Only the answer carries the replacement for a
   * spent refresh token, so a host that may be gone by then hands it to the one
   * that took over. Defaults to this host's coordinator.
   */
  applyTransitRefresh?(outcome: RefreshOutcome): Promise<void>;
  diagnostics: DiagnosticSink;
  clock(): number;
  /** Runs `callback` once after `delayMs` of clock time; returns a cancel function. */
  schedule(callback: () => void, delayMs: number): () => void;
  newSessionId?(): string;
}

export interface TripHost {
  coordinator: NavigationCoordinator;
  /**
   * Re-reads visibility and the stored trip for the work that runs only while
   * the user can see it: keep-awake and coasting. Call it when the visibility
   * changes and after anything outside this host resumed or ended the trip.
   */
  reviewForegroundWork(): Promise<void>;
  dispose(): void;
}

/** Random enough to be unique, and meaningless on its own. */
function randomSessionId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createTripHost(options: TripHostOptions): TripHost {
  const { client, diagnostics, driver, keepAwake } = options;
  const { repository, processors, executor } = options.core;
  const now = () => options.clock();
  const schedule: TripHostOptions["schedule"] = (callback, delayMs) =>
    options.schedule(callback, delayMs);

  let disposed = false;
  let screenHeld = false;
  let reviews = 0;
  let cancelRerouteExpiry = () => {};
  let cancelTransitTick = () => {};

  const visible = () => !disposed && options.isVisible();

  const holdScreen = (wanted: boolean) => {
    if (!keepAwake || wanted === screenHeld) return;
    screenHeld = wanted;
    if (wanted) {
      keepAwake.activate().catch(() => {
        // Not held after all; the next review asks again.
        screenHeld = false;
      });
    } else {
      keepAwake.deactivate().catch(() => undefined);
    }
  };

  /**
   * A request ends with its answer or its own timeout, unless the process that
   * sent it is gone. The page would then say that a route is on its way until
   * the next fix, which someone who has stopped may not get.
   */
  const reviewRerouteExpiry = (session: MobileNavigationSession | null) => {
    cancelRerouteExpiry();
    cancelRerouteExpiry = () => {};
    if (session?.kind !== "ground" || session.payload.reroute.status !== "in-flight") return;
    const leftMs =
      (session.payload.reroute.requestedAtMs ?? 0) + REROUTE_IN_FLIGHT_STALE_MS - now();
    // The reroute rules also give up a request that a corrected clock puts in the future.
    if (leftMs <= 0 || leftMs > REROUTE_IN_FLIGHT_STALE_MS) {
      void coordinator.expireOverdueReroute();
      return;
    }
    // The clock may be set back while this waits, so the time left is read again then.
    cancelRerouteExpiry = schedule(() => reviewRerouteExpiry(session), leftMs);
  };

  /** A rider underground gets no position, but what is shown still ages. */
  const reviewTransitTick = (session: MobileNavigationSession | null) => {
    cancelTransitTick();
    cancelTransitTick = () => {};
    if (session?.kind !== "transit" || session.status !== "active") return;
    cancelTransitTick = schedule(() => void coordinator.passTime(), TRANSIT_TICK_MS);
  };

  /**
   * Keep-awake and coasting follow the stored trip, not what a page last heard.
   * The screen is held only while the user can see the trip, it is active and
   * tracked, and its keep-screen-on setting is on. The puck coasts only while
   * it can be seen and the trip allows it (`canCoast`). Both are checked again
   * after every publish, so a setting, a new fix, an arrival or an end takes
   * effect with the commit that caused it.
   *
   * `loaded` is the stored trip when the caller has just read it. The driver is
   * asked only when the screen is not already held: a held screen was checked
   * against a running stream, and anything that stops the stream for an active
   * trip also ends that trip or its visibility.
   */
  const reviewForegroundWork = async (loaded?: MobileNavigationSession | null) => {
    const review = ++reviews;
    let wanted = false;
    let session: MobileNavigationSession | null = null;
    const seen = visible();
    if (!disposed) {
      try {
        session = loaded === undefined ? await repository.loadActive(now()) : loaded;
        wanted =
          seen &&
          session?.status === "active" &&
          session.payload.startPackage.settings.keepScreenOn &&
          (screenHeld || ((await driver?.isRunning()) ?? true));
      } catch {
        wanted = false;
      }
    }
    // Only the newest review decides; an older one may have read older state.
    if (review !== reviews || disposed) return;
    holdScreen(wanted);
    coaster.sync(session?.kind === "ground" ? session : null, seen ? "active" : "background");
    reviewRerouteExpiry(seen ? session : null);
    reviewTransitTick(seen ? session : null);
    // A faster route is offered only while the user can see it.
    if (!seen && session?.kind === "ground" && session.payload.startPackage.offer)
      void coordinator.withdrawOffer();
  };

  const connectivity = new ConfirmedConnectivity({ driver: options.connectivity, now, schedule });

  const publish = createSnapshotPublisher({
    repository,
    page: {
      inPage: options.page.inPage,
      show: (snapshot) => !disposed && options.page.show(snapshot),
    },
    now,
    progressIntervalMs: options.progressIntervalMs,
    reconcileSurface: options.reconcileSurface,
    publishElsewhere: options.publishElsewhere,
  });

  const remote = createRemoteWork({
    repository,
    reroute: new GroundRerouteService({ client, inPage: options.page.inPage === true }),
    applyReroute: (outcome) => coordinator.applyReroute(outcome),
    references: new GroundReferenceService({ client }),
    applyReferences: (outcome) => coordinator.applyReferences(outcome),
    hazards: new GroundHazardService({ client }),
    applyHazards: (outcome) => coordinator.applyHazards(outcome),
    routeCheck: new GroundRouteCheckService({ client }),
    applyRouteCheck: (outcome) => coordinator.applyRouteCheck(outcome),
    share: new TripShareService({ client }),
    applyShareRefusal: (refusal) => coordinator.applyShareRefusal(refusal),
    offline: () => connectivity.confirmed() === "offline",
    visible,
    plansRoutes: () => options.plansRoutes?.() ?? true,
    transitRefresh: new TransitRefreshService({ client }),
    applyTransitRefresh:
      options.applyTransitRefresh ?? ((outcome) => coordinator.applyTransitRefresh(outcome)),
    now,
    diagnostics,
    track: (work) => coordinator.trackRemoteWork(work),
  });

  const coordinator = new NavigationCoordinator(
    {
      repository,
      processors,
      effects: new EffectRunner({
        ...(options.reconcileSurface ? { reconcileSurface: options.reconcileSurface } : {}),
        driver,
        audio: options.audio,
        alerts: options.alerts,
        publish: {
          snapshot: async (immediate) => {
            if (disposed) return;
            const session = await publish(immediate);
            if (session) options.onPublished?.(session);
            await reviewForegroundWork(session);
          },
        },
        remote: remote.port,
        diagnostics,
      }),
      page: options.page,
      isVisible: visible,
      permissions: options.permissions,
      driver,
      diagnostics,
      clock: now,
      schedule,
      newSessionId: options.newSessionId ?? randomSessionId,
      connectivity,
      simulated: (session) => options.simulated?.(session) ?? false,
      onSessionEnded: (ended) => {
        // An answer about the trip that is over changes nothing.
        remote.abortRouteWork();
        options.onSessionEnded?.(ended);
        void reviewForegroundWork(null);
      },
    },
    executor,
  );

  const coaster = new GroundCoastingScheduler({
    now,
    schedule,
    dispatch: (fix, origin) => {
      void coordinator.handleCoastedFix(fix, origin);
    },
  });

  const stopWatchingConnectivity = connectivity.start();
  const stopApplyingConnectivity = connectivity.onConfirmed(() => {
    void coordinator.connectivityChanged();
  });

  return {
    coordinator,
    reviewForegroundWork: () => reviewForegroundWork(),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      remote.abortRouteWork();
      stopApplyingConnectivity();
      stopWatchingConnectivity();
      holdScreen(false);
      coaster.stop();
      cancelRerouteExpiry();
      cancelTransitTick();
    },
  };
}
