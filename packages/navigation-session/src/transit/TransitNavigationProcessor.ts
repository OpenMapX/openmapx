import {
  appendToLedger,
  type FixInput,
  freshTransitTickState,
  itineraryTimeMs,
  type JourneyStopLike,
  lngLatSchema,
  MAX_MESSAGE_BYTES,
  mergeTransitRefresh,
  prepareTransitProgress,
  refreshTransitCaptures,
  repairTransitWalk,
  type TransitMobileSession,
  type TransitNavigationStartPackage,
  type TransitRiderAction,
  transitProgressFromTick,
  transitRidePrompt,
  transitStartPackageSchema,
  type WalkRoute,
  type WalkRouteStep,
} from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { z } from "zod";
import type { ProcessorPreparation, TransitProcessor, WalkRepairRoute } from "../processor";
import type { SessionMutation } from "../sessionStore";
import { transitFullSnapshot } from "../snapshots/transitSnapshot";
import {
  isCurrentGeneration,
  onRefreshFailed,
  onRefreshRequested,
  onRefreshSucceeded,
  type RefreshRuntime,
  shouldRefresh,
} from "./refreshState";
import type { RefreshOutcome } from "./TransitRefreshService";
import { processTransitBatch, TransitItineraryCache } from "./transitBatch";
import {
  transitConnectionCueEffect,
  transitRideCueEffect,
  transitUpcomingSkipCueEffect,
} from "./transitCue";
import {
  createTransitPreparingSession,
  refreshTokenOf,
  validateTransitStartPackage,
} from "./transitSession";

type TransitMutation = SessionMutation<TransitMobileSession>;

/**
 * Transit navigation, as the coordinator sees it.
 *
 * Same contract as ground: no storage, no I/O, no speech. It receives a session
 * and returns the next one, which is what lets a recorded trace and a real
 * journey produce identical results.
 *
 * Two things differ from ground, and both come from the nature of the mode. A
 * rider underground produces no position for twenty minutes, so a tick with no
 * fix is normal rather than exceptional. And the itinerary can change under the
 * rider — a delay, a platform change, a cancellation — so the session carries a
 * rotating token that nothing else uses.
 */
export class TransitNavigationProcessor implements TransitProcessor {
  readonly kind = "transit" as const;
  // Wake-ups update freshness while retaining physical leg ownership.
  readonly needsScheduleTicks = true;

  private readonly cache = new TransitItineraryCache();
  /** The session this process has already ticked; see `reviveAfterUpdate`. */
  private tickedSession: string | null = null;

  /**
   * The app or server may have been updated since the refusal. Try once
   * on the first tick of a restored session, then stop again on another 426.
   */
  private reviveAfterUpdate(session: TransitMobileSession): TransitMobileSession {
    const firstTick = this.tickedSession !== session.sessionId;
    this.tickedSession = session.sessionId;
    const refresh = session.payload.refresh;
    if (!firstTick || !refresh.updateRequired) return session;
    return {
      ...session,
      payload: {
        ...session.payload,
        refresh: {
          status: "ready",
          generation: refresh.generation,
          attempts: 0,
          outdated: true,
        },
      },
    };
  }

  prepare(
    startPackage: TransitNavigationStartPackage,
    context: { sessionId: string; nowMs: number; permissionMode: "background" | "foreground-only" },
  ): ProcessorPreparation {
    const validated = validateTransitStartPackage(startPackage);
    if (!validated.ok) return { ok: false, code: validated.code };

    return {
      ok: true,
      session: createTransitPreparingSession(
        validated.startPackage,
        { sessionId: context.sessionId, permissionMode: context.permissionMode },
        context.nowMs,
      ),
    };
  }

  processFixes(
    session: TransitMobileSession,
    fixes: readonly FixInput[],
    nowMs: number,
  ): TransitMutation {
    const { session: next, effects = [] } = processTransitBatch({
      session: this.reviveAfterUpdate(session),
      fixes,
      nowMs,
      cache: this.cache,
    });
    const refreshed = withRefresh(next, nowMs);
    return {
      session: refreshed.session,
      effects: [...effects, ...(refreshed.effects ?? [])],
    };
  }

  repairTransitWalk(
    session: TransitMobileSession,
    legIndex: number,
    walkRoute: WalkRepairRoute,
    nowMs: number,
  ): TransitMutation | { ok: false; code: string } {
    if (
      session.payload.tickState.currentLegIndex !== legIndex ||
      session.payload.tickState.phase !== "walking"
    )
      return { ok: false, code: "invalid-state" };
    const route = checkedWalkRoute(walkRoute);
    if (!route) return { ok: false, code: "invalid-route" };
    const itinerary = repairTransitWalk(
      storedItinerary(session.payload.startPackage.itinerary),
      legIndex,
      route,
    );
    if (!itinerary) return { ok: false, code: "invalid-route" };
    const tickState = {
      ...session.payload.tickState,
      currentWalkStepIndex: 0,
      walkRevision: (session.payload.tickState.walkRevision ?? 0) + 1,
      repairedWalkLegIndex: legIndex,
      reachedStepEnd: false,
      distanceToNextStepMeters: route.steps[0]?.distance,
      offPlan: false,
    };
    const progress = transitProgressFromTick(
      {
        ...tickState,
        ...(session.lastAcceptedFix ? { lastAcceptedFix: session.lastAcceptedFix } : {}),
      },
      prepareTransitProgress(itinerary),
    );
    return {
      session: {
        ...session,
        revision: session.revision + 1,
        updatedAtMs: nowMs,
        payload: {
          ...session.payload,
          navigationDataRevision: (session.payload.navigationDataRevision ?? 0) + 1,
          startPackage: { ...session.payload.startPackage, itinerary: { ...itinerary } },
          tickState,
          progress: { ...progress },
        },
      },
      effects: [{ kind: "publish-snapshot", immediate: true }],
    };
  }

  transitAction(
    session: TransitMobileSession,
    action: TransitRiderAction,
    nowMs: number,
  ): TransitMutation | { ok: false; code: string } {
    const { actionRejected, ...mutation } = processTransitBatch({
      session,
      fixes: [],
      nowMs,
      cache: this.cache,
      action,
    });
    return actionRejected ? { ok: false, code: "invalid-action" } : mutation;
  }

  replace(
    session: TransitMobileSession,
    replacement: unknown,
    nowMs: number,
  ): TransitMutation | { ok: false; code: string } {
    if (session.status !== "active" && session.status !== "preparing") {
      return { ok: false, code: "not-active" };
    }
    const validated = validateTransitStartPackage(replacement);
    if (!validated.ok) return { ok: false, code: validated.code };

    // Everything indexed by the old itinerary goes with it, including the
    // prepared index and — critically — the rotating token, which belongs to the
    // journey that produced it and is useless against a different one.
    this.cache.invalidate();
    return applyTransitReplacement(session, validated.startPackage, nowMs);
  }

  applyRefresh(
    session: TransitMobileSession,
    outcome: RefreshOutcome,
    nowMs: number,
  ): TransitMutation | null {
    const { refresh } = session.payload;
    if (refresh.status !== "in-flight" || !isCurrentGeneration(refresh, outcome)) return null;

    const refreshed = outcome.ok ? adoptRefresh(session, outcome, nowMs) : null;
    // Leave room for escaped channel, session and message IDs (128 code
    // units each), revision and snapshot envelope. Check before persisting.
    const fits =
      refreshed &&
      new TextEncoder().encode(
        JSON.stringify(transitFullSnapshot({ ...session, payload: refreshed })),
      ).byteLength <=
        MAX_MESSAGE_BYTES - 4096;
    const payload = (fits && refreshed) || {
      ...session.payload,
      refresh: onRefreshFailed(
        refresh,
        // An unusable stops-only answer never spent the itinerary token.
        outcome.ok ? (outcome.capturesOnly ? "retryable" : "rejected") : outcome.failure,
        nowMs,
        !!session.payload.refreshToken,
      ),
    };
    // A terminal itinerary chain must not prevent the same owner polling journey evidence.
    // A refused protocol did not spend the token: it is good for the try after an update.
    if (payload.refresh.status === "broken" && !payload.refresh.updateRequired)
      payload.refreshToken = null;
    const next = { ...session, revision: session.revision + 1, updatedAtMs: nowMs, payload };
    // Someone who stands still at the stop, or rides underground, may get no fix that speaks:
    // of a cancelled ride that runs after all, or of a delay that costs the connection.
    const { spoken } = session.cueLedger;
    const cues = [
      transitRideCueEffect(next, payload.tickState),
      transitConnectionCueEffect(next, payload.tickState),
      transitUpcomingSkipCueEffect(next, payload.tickState.currentLegIndex),
    ]
      .filter((cue) => cue !== null)
      .filter(({ cueId }) => !spoken.includes(cueId));
    if (cues.length)
      next.cueLedger = {
        ...session.cueLedger,
        spoken: appendToLedger(
          spoken,
          cues.map(({ cueId }) => cueId),
        ),
      };
    return {
      session: next,
      effects: [
        ...(payload.startPackage.settings.voiceEnabled ? cues.map(({ effect }) => effect) : []),
        { kind: "reconcile-alerts", sessionId: session.sessionId },
        { kind: "publish-snapshot", immediate: true },
      ],
    };
  }

  onConnectivityLost(session: TransitMobileSession, nowMs: number): TransitMutation {
    const { payload } = session;
    return {
      session: {
        ...session,
        revision: session.revision + 1,
        updatedAtMs: nowMs,
        connectivity: "offline",
        // A trip without live data has none that could get old.
        payload: canRefresh(session)
          ? { ...payload, refresh: { ...payload.refresh, outdated: true } }
          : payload,
      },
    };
  }

  onConnectivityRestored(session: TransitMobileSession, nowMs: number): TransitMutation {
    // Whatever the outage held back is asked for at once, rather than on the
    // next location batch; one not yet due waits for its time as usual.
    return withRefresh(
      {
        ...session,
        revision: session.revision + 1,
        updatedAtMs: nowMs,
        connectivity: "online",
      },
      nowMs,
    );
  }
}

/** The trip with its live data looked after: what is given up, and what is asked for now. */
function withRefresh(session: TransitMobileSession, nowMs: number): TransitMutation {
  const { refreshToken } = session.payload;
  const refreshable = canRefresh(session);
  const keep = (refresh: RefreshRuntime, token = refreshToken): TransitMobileSession => ({
    ...session,
    payload: { ...session.payload, refresh, refreshToken: token },
  });

  let { refresh }: { refresh: RefreshRuntime } = session.payload;
  if (!refreshToken) {
    refresh = {
      ...refresh,
      ambiguousAttempts: undefined,
      firstAttemptAtMs: undefined,
      // A refused protocol refuses capture polling too; only an update helps.
      ...(refresh.status === "broken" && refreshable && !refresh.updateRequired
        ? { status: "ready" as const, attempts: 0, outdated: true as const }
        : {}),
    };
  }
  if (refresh.status === "in-flight" && nowMs >= (refresh.nextAttemptAtMs ?? Infinity))
    refresh = onRefreshFailed(refresh, "ambiguous", nowMs, !!refreshToken);

  const decision = shouldRefresh({
    runtime: refresh,
    hasToken: refreshable,
    connectivity: session.connectivity,
    status: session.status,
    nowMs,
  });
  if (decision.refresh) {
    const requestId = `${session.sessionId}:refresh:${refresh.generation + 1}`;
    return {
      session: keep(onRefreshRequested(refresh, requestId, nowMs)),
      effects: [{ kind: "request-transit-refresh", requestId }],
    };
  }
  // The exhausted handle is retired. The journey and the polling of its stops go on.
  if (decision.reason === "broken" && refreshToken && !refresh.updateRequired)
    return { session: keep({ ...onRefreshSucceeded(refresh, nowMs), outdated: true }, null) };
  return { session: keep(refresh) };
}

/** Whether live data can still come: by the itinerary's token, or for a ride with known stops. */
function canRefresh({ payload }: TransitMobileSession): boolean {
  return (
    !!payload.refreshToken ||
    payload.startPackage.captures.some(
      ({ legIndex }) => legIndex >= payload.tickState.currentLegIndex,
    )
  );
}

/**
 * The payload after a refresh answer for the journey being followed, or null
 * when the answer describes another journey or fails the start package schema.
 *
 * Live service updates replace the itinerary, except that an active walking
 * repair keeps its own route. Captured stops keep the occurrences the rider is
 * following and take the refetched predictions. A walk whose target or route
 * changed restarts its guidance from the first step.
 */
function adoptRefresh(
  session: TransitMobileSession,
  outcome: Extract<RefreshOutcome, { ok: true }>,
  nowMs: number,
): TransitMobileSession["payload"] | null {
  const { startPackage, tickState } = session.payload;
  const parsed = transitStartPackageSchema.safeParse({
    ...startPackage,
    itinerary: outcome.itinerary,
  });
  if (!parsed.success) return null;
  const current = storedItinerary(startPackage.itinerary);
  const merged = mergeTransitRefresh(
    current,
    storedItinerary(parsed.data.itinerary),
    tickState.currentLegIndex,
    tickState.repairedWalkLegIndex === tickState.currentLegIndex
      ? (tickState.walkRevision ?? 0)
      : 0,
  );
  if (!merged) return null;

  // Some providers cancel every call when a service is withdrawn. Once it
  // runs again, those flags no longer describe individual skips. Clear them
  // before applying any fresh stop reports, including on later rides.
  const previous = startPackage.captures.map((capture) => {
    const { legIndex, stops } = capture;
    if (
      !current.legs[legIndex]?.cancelled ||
      merged.itinerary.legs[legIndex]?.cancelled ||
      !stops.length ||
      !stops.every((stop) => stop.canceled)
    )
      return capture;
    return { ...capture, stops: stops.map((stop) => ({ ...stop, canceled: undefined })) };
  });
  const refreshed = { ...parsed.data, itinerary: { ...merged.itinerary }, captures: previous };
  const captures = refreshTransitCaptures(
    previous,
    current.legs,
    // Each stop is read defensively: one without a usable id and position is skipped.
    outcome.journeys as Readonly<Record<string, readonly JourneyStopLike[] | undefined>>,
    itineraryTimeMs(refreshed.itinerary),
    outcome.occupancyByTrip,
  );
  const captured = transitStartPackageSchema.safeParse({ ...refreshed, captures });
  // Parsing clones the stops. Compare the original objects to count only
  // updates whose ridden stop sequence matched and passed validation.
  const refreshedLegIndices = captured.success
    ? captures.flatMap((capture, i) => (capture === previous[i] ? [] : [capture.legIndex]))
    : [];
  if (outcome.capturesOnly && !refreshedLegIndices.length) return null;
  const updated = captured.success ? captured.data : refreshed;
  // A reinstated stop needs a new boarding cue, just like a reinstated service.
  const { currentLegIndex } = tickState;
  const reinstated =
    merged.reinstated ||
    (tickState.phase === "waiting-to-board" &&
      transitRidePrompt(current, currentLegIndex, startPackage.captures)?.kind === "skipped" &&
      transitRidePrompt(merged.itinerary, currentLegIndex, updated.captures)?.kind === "board");
  const payload: TransitMobileSession["payload"] = {
    ...session.payload,
    startPackage: updated,
    navigationDataRevision: (session.payload.navigationDataRevision ?? 0) + 1,
    refreshToken: outcome.capturesOnly
      ? session.payload.refreshToken
      : refreshTokenOf(merged.itinerary),
    refresh: {
      ...onRefreshSucceeded(session.payload.refresh, nowMs),
      ...(outcome.capturesOnly && { refreshedLegIndices }),
      // An answer that was on its way when the connection was lost ages from then on.
      ...((outcome.isStale || session.connectivity === "offline") && { outdated: true }),
    },
    tickState: {
      ...tickState,
      ...(reinstated && { legEnteredAtMs: nowMs }),
      // An itinerary refresh replaces inactive walks, including the final
      // walk after undoing an early alight. A stops-only poll leaves it intact.
      ...(!outcome.capturesOnly &&
        tickState.repairedWalkLegIndex !== currentLegIndex && {
          repairedWalkLegIndex: undefined,
        }),
    },
  };
  if (!merged.resetWalk) return payload;

  const walkTick = {
    ...tickState,
    currentWalkStepIndex: 0,
    reachedStepEnd: false,
    distanceToNextStepMeters: undefined,
    walkRevision: (tickState.walkRevision ?? 0) + 1,
    repairedWalkLegIndex: undefined,
  };
  const progress = transitProgressFromTick(
    {
      ...walkTick,
      ...(session.lastAcceptedFix ? { lastAcceptedFix: session.lastAcceptedFix } : {}),
    },
    prepareTransitProgress(merged.itinerary),
  );
  return { ...payload, tickState: walkTick, progress: { ...progress } };
}

/**
 * The step fields the walk repair copies, which the bridge does not check.
 *
 * The page sends core `Route` steps. The bridge's schema makes a step's
 * instruction, distance and duration optional, and lets its coordinates and
 * maneuver through unchecked (it validates a `geometry` that route steps do not
 * carry), so they are checked here.
 */
const walkStepSchema = z.object({
  instruction: z.string(),
  distance: z.number(),
  duration: z.number(),
  coordinates: z.array(lngLatSchema),
  maneuver: z.object({ type: z.string(), modifier: z.string().optional() }).optional(),
});

/**
 * The walking route as the repair reads it, or null when a step lacks a field
 * the repair copies into the itinerary.
 *
 * The bridge has already validated the route's geometry, distance, duration and
 * mode, and the receipts on the route and each step.
 */
function checkedWalkRoute(route: WalkRepairRoute): WalkRoute | null {
  const steps: WalkRouteStep[] = [];
  for (const step of route.steps) {
    const checked = walkStepSchema.safeParse(step);
    if (!checked.success) return null;
    steps.push({
      ...checked.data,
      ...(step.contributors ? { contributors: step.contributors } : {}),
      ...(step.fieldContributors ? { fieldContributors: step.fieldContributors } : {}),
    });
  }
  return {
    mode: route.mode,
    distance: route.distance,
    duration: route.duration,
    geometry: route.geometry,
    steps,
    ...(route.contributors ? { contributors: route.contributors } : {}),
    ...(route.fieldContributors ? { fieldContributors: route.fieldContributors } : {}),
  };
}

/**
 * The start package keeps the server's itinerary as an open record; the
 * navigation helpers read it as the itinerary the server shaped.
 */
function storedItinerary(itinerary: Record<string, unknown>): TripItinerary {
  return itinerary as unknown as TripItinerary;
}

/**
 * Commits a replacement itinerary and resets everything the old one owned.
 *
 * The whole package is adopted or none of it: combining a new itinerary with an
 * old capture set, or a new capture set with an old token, produces a session
 * that describes a journey that never existed.
 */
export function applyTransitReplacement(
  session: TransitMobileSession,
  startPackage: TransitNavigationStartPackage,
  nowMs: number,
): TransitMutation {
  const refreshToken = refreshTokenOf(startPackage.itinerary);

  const next: TransitMobileSession = {
    ...session,
    revision: session.revision + 1,
    updatedAtMs: nowMs,
    // The last accepted fix stays: it is where the rider was, and older ones must not follow it.
    // The same trip chosen again has the same events, and all of its prompts are due anew.
    cueLedger: { spoken: [], events: [] },
    payload: {
      startPackage: structuredClone(startPackage),
      tickState: freshTransitTickState(nowMs, storedItinerary(startPackage.itinerary)),
      progress: null,
      confidence: "gps",
      refreshToken,
      // A new generation invalidates every request the old itinerary started,
      // so a reply that was already in flight cannot land on this session.
      refresh: {
        status: refreshToken || startPackage.captures.length ? "ready" : "broken",
        generation: session.payload.refresh.generation + 1,
        attempts: 0,
        ...(session.connectivity === "offline" && { outdated: true }),
      },
    },
  };

  return {
    session: next,
    effects: [
      // Superseded alerts are cancelled before anything new is scheduled: an
      // alighting alert for a train the rider is no longer on is worse than none.
      { kind: "cancel-session-alerts", sessionId: session.sessionId },
      { kind: "reconcile-alerts", sessionId: session.sessionId },
      { kind: "publish-snapshot", immediate: true },
    ],
  };
}
