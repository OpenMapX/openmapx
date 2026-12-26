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
import { offerAcceptAtMs } from "./ground/groundRouteCheck";
import { NavigationCoordinator } from "./NavigationCoordinator";
import type { BridgePort, PermissionPort, SessionEnded } from "./navigationCoordinatorTypes";
import { ProcessorRegistry } from "./processor";
import type { SerialExecutor } from "./serialExecutor";
import type { NavigationSessionStore } from "./sessionStore";
import { createPublishPort } from "./snapshots/createPublishPort";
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
  processors: ProcessorRegistry;
  /** The queue every mutation of the trip runs on. */
  executor: SerialExecutor;
}

export function createProcessorRegistry(): ProcessorRegistry {
  const processors = new ProcessorRegistry();
  processors.register(new GroundNavigationProcessor());
  processors.register(new TransitNavigationProcessor());
  return processors;
}

export interface TripHostOptions {
  core: TripCore;
  /** Reaches the trip's server. No request of a trip needs an identity. */
  client: ApiClient;
  bridge: BridgePort;
  /** `isAppActive` also decides whether the screen is held and the puck coasts. */
  permissions: PermissionPort;
  driver: LocationDriverPort;
  audio: AudioPort;
  alerts: AlertPort;
  /** Whether the internet is reachable, as the platform reports it. */
  connectivity: ConnectivityDriver;
  /** The screen's wake lock. Both calls are idempotent. */
  keepAwake: { activate(): Promise<void>; deactivate(): Promise<void> };
  /** Brings a surface outside the page, such as a trip card, in line with the trip. */
  reconcileSurface?(): Promise<void>;
  /** Another screen that follows the trip, such as the car's. */
  publishElsewhere?(nowMs: number, immediate: boolean): Promise<void>;
  /** Told after each publish while a trip exists; its end is `onSessionEnded`. */
  onPublished?(session: MobileNavigationSession): void;
  onSessionEnded?(ended: SessionEnded): void;
  /** Whether new routes may be asked for. A recorded trip that is replayed brings its own. */
  plansRoutes?(): boolean;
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
  let cancelOfferDue = () => {};
  let cancelTransitTick = () => {};

  const holdScreen = (wanted: boolean) => {
    if (wanted === screenHeld) return;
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

  /**
   * A faster route is offered only while the user can see it, and a trip that
   * switches by itself takes it once it has stood for a while.
   */
  const reviewOffer = (session: MobileNavigationSession | null, visible: boolean) => {
    cancelOfferDue();
    cancelOfferDue = () => {};
    if (session?.kind !== "ground" || !session.payload.startPackage.offer) return;
    const dueAtMs = visible ? offerAcceptAtMs(session.payload) : now();
    if (dueAtMs === null) return;
    const leftMs = dueAtMs - now();
    if (leftMs <= 0) void coordinator.settleOffer();
    else cancelOfferDue = schedule(() => reviewOffer(session, visible), leftMs);
  };

  /**
   * A rider underground gets no position, but what is shown still ages. A trip
   * that is not tracked, because it waits to be resumed, stands still.
   */
  const reviewTransitTick = (session: MobileNavigationSession | null) => {
    cancelTransitTick();
    cancelTransitTick = () => {};
    if (session?.kind !== "transit" || session.status !== "active") return;
    const tick = async () => {
      if (await driver.isRunning()) await coordinator.handleLocationBatch({ locations: [] });
    };
    cancelTransitTick = schedule(() => void tick().catch(() => undefined), TRANSIT_TICK_MS);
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
    const visible = !disposed && options.permissions.isAppActive();
    if (!disposed) {
      try {
        session = loaded === undefined ? await repository.loadActive(now()) : loaded;
        wanted =
          visible &&
          session?.status === "active" &&
          session.payload.startPackage.settings.keepScreenOn &&
          (screenHeld || (await driver.isRunning()));
      } catch {
        wanted = false;
      }
    }
    // Only the newest review decides; an older one may have read older state.
    if (review !== reviews || disposed) return;
    holdScreen(wanted);
    coaster.sync(session?.kind === "ground" ? session : null, visible ? "active" : "background");
    reviewRerouteExpiry(visible ? session : null);
    reviewOffer(session, visible);
    reviewTransitTick(visible ? session : null);
  };

  const connectivity = new ConfirmedConnectivity({ driver: options.connectivity, now, schedule });

  const publish = createPublishPort({
    repository,
    progressIntervalMs: options.progressIntervalMs,
    ...(options.reconcileSurface ? { reconcileSurface: options.reconcileSurface } : {}),
    ...(options.publishElsewhere ? { publishElsewhere: options.publishElsewhere } : {}),
    send: (type, payload) => {
      if (disposed) return false;
      const outcome = options.bridge.send(type, payload);
      return outcome === "sent" || outcome === "queued";
    },
    now,
  });

  const remote = createRemoteWork({
    repository,
    reroute: new GroundRerouteService({ client, now }),
    applyReroute: (outcome) => coordinator.applyReroute(outcome),
    references: new GroundReferenceService({ client }),
    applyReferences: (outcome) => coordinator.applyReferences(outcome),
    hazards: new GroundHazardService({ client }),
    applyHazards: (outcome) => coordinator.applyHazards(outcome),
    routeCheck: new GroundRouteCheckService({ client }),
    applyRouteCheck: (outcome) => coordinator.applyRouteCheck(outcome),
    visible: () => !disposed && options.permissions.isAppActive(),
    plansRoutes: () => options.plansRoutes?.() ?? true,
    transitRefresh: new TransitRefreshService({ client, now }),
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
            await publish.port.snapshot(immediate);
            const session = await repository.loadActive(now());
            if (session) options.onPublished?.(session);
            await reviewForegroundWork(session);
          },
        },
        remote: remote.port,
        diagnostics,
      }),
      bridge: options.bridge,
      permissions: options.permissions,
      driver,
      diagnostics,
      clock: now,
      schedule,
      newSessionId: options.newSessionId ?? randomSessionId,
      connectivity,
      onSessionEnded: (ended) => {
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
      cancelOfferDue();
      cancelTransitTick();
    },
  };
}
