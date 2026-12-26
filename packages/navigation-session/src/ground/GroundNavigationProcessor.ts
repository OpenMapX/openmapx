import {
  canRequestReroute,
  EMPTY_REROUTE_CHURN,
  type FixInput,
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  onBackOnRoute,
  onRerouteOffline,
  onRerouteRequested,
  onStillOffRoute,
} from "@openmapx/core/navigation";
import type { NavigationProcessor, ProcessorMutation, ProcessorPreparation } from "../processor";
import type { SessionEffect } from "../sessionStore";
import { GroundRouteCache, processGroundBatch } from "./groundBatch";
import { askForHazards, closureAhead, followHazards, withOldIncidents } from "./groundHazards";
import { askForNextReferences } from "./groundReferences";
import { applyGroundReplacement, validateGroundReplacement } from "./groundReplacement";
import { askForRouteCheck, withoutOffer, withTraffic } from "./groundRouteCheck";
import { createGroundPreparingSession, validateGroundStartPackage } from "./groundSession";

/**
 * Ground navigation, as the coordinator sees it.
 *
 * The processor owns no storage, performs no I/O and speaks to nothing. It
 * receives a session and returns the next one, which is what lets the same code
 * run against a recorded trace and a moving car and produce identical results.
 *
 * The one piece of mutable state it does hold is the prepared route index — a
 * single-entry cache of the active session's geometry, reused while the
 * coordinates are exactly unchanged, rebuilt after a process restart and
 * invalidated by any replacement.
 */
export class GroundNavigationProcessor implements NavigationProcessor<"ground"> {
  readonly kind = "ground" as const;
  // Position is the only evidence a road journey has.
  readonly needsScheduleTicks = false;

  private readonly cache = new GroundRouteCache();

  prepare(
    startPackage: GroundNavigationStartPackage,
    context: { sessionId: string; nowMs: number; permissionMode: "background" | "foreground-only" },
  ): ProcessorPreparation {
    const validated = validateGroundStartPackage(startPackage);
    if (!validated.ok) return { ok: false, code: validated.code };

    return {
      ok: true,
      session: createGroundPreparingSession(
        validated.startPackage,
        {
          sessionId: context.sessionId,
          locale: validated.startPackage.locale,
          units: validated.startPackage.units,
          permissionMode: context.permissionMode,
        },
        context.nowMs,
      ),
    };
  }

  processFixes(
    session: GroundMobileSession,
    fixes: readonly FixInput[],
    nowMs: number,
  ): ProcessorMutation {
    // The guards decide once for the batch. A refusal withholds the engine's
    // reroute rather than spending it, so it is asked for again on the next
    // off-route fix and sent as soon as the guard allows.
    const current = session.payload.reroute;
    const decision = canRequestReroute(
      current,
      session.payload.rerouteChurn ?? EMPTY_REROUTE_CHURN,
      session.connectivity,
      nowMs,
    );
    const outcome = processGroundBatch({
      session,
      fixes,
      nowMs,
      cache: this.cache,
      rerouteAllowed: decision.allow,
    });
    const { arrived, needsReroute, ...batch } = outcome;
    if (arrived) return batch;
    const { session: advanced, effects } = lookAhead(
      batch.session as GroundMobileSession,
      batch.effects ?? [],
      fixes.at(-1)?.timestampMs ?? nowMs,
      nowMs,
    );
    const mutation = { session: advanced, effects };
    const closed = !needsReroute && decision.allow && closureAhead(advanced, nowMs);
    if (!needsReroute && !closed) {
      const settled = advanced.payload.offRoute
        ? onStillOffRoute(current, nowMs, Math.random())
        : onBackOnRoute(current, nowMs);
      if (settled === current) return mutation;
      return changeReroute(mutation, advanced, settled);
    }

    if (!decision.allow) {
      if (decision.reason !== "offline" || current.status === "unavailable") return mutation;
      // Waiting for the network, which `onConnectivityRestored` retries.
      return changeReroute(mutation, advanced, onRerouteOffline(current));
    }

    // Recording the intent is all that happens here: the request itself is
    // network I/O, and running it inside the coordinator's queue would block
    // every later fix behind a socket.
    const requestId = `${session.sessionId}:reroute:${advanced.revision}`;
    const requested = changeReroute(
      mutation,
      closed ? rerouted(advanced, nowMs) : advanced,
      onRerouteRequested(current, requestId, nowMs),
    );
    return {
      ...requested,
      effects: [...(requested.effects ?? []), { kind: "request-reroute", requestId }],
    };
  }

  replace(
    session: GroundMobileSession,
    replacement: unknown,
    nowMs: number,
  ): ProcessorMutation | { ok: false; code: string } {
    const validated = validateGroundReplacement(session, replacement);
    if (!validated.ok) return { ok: false, code: validated.code };

    // Every geometry-indexed value belongs to the route that produced it, so the
    // cache is dropped along with them rather than left to answer for a road the
    // user is no longer on.
    this.cache.invalidate();
    return applyGroundReplacement(session, validated.startPackage, nowMs);
  }

  /** Nobody can tell offline whether the offered route is still faster, or the incident still there. */
  onConnectivityLost(session: GroundMobileSession, nowMs: number): ProcessorMutation {
    return {
      session: {
        ...session,
        revision: session.revision + 1,
        updatedAtMs: nowMs,
        connectivity: "offline",
        payload: withOldIncidents(withoutOffer(session).payload),
      },
    };
  }

  onConnectivityRestored(session: GroundMobileSession, nowMs: number): ProcessorMutation {
    // What the outage may have cost an answer about the road ahead is asked for
    // again with the next fix.
    const { hazardsAsked: _unanswered, ...payload } = withOldIncidents(session.payload);
    const restored: GroundMobileSession = {
      ...session,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      connectivity: "online",
      payload,
    };
    const { reroute, rerouteChurn = EMPTY_REROUTE_CHURN } = payload;
    // Only a reroute the network prevented is worth retrying. An idle or
    // in-flight one needs nothing, and a failed one waits for a later fix.
    if (
      reroute.status !== "unavailable" ||
      !canRequestReroute(reroute, rerouteChurn, "online", nowMs).allow
    )
      return { session: restored };

    const requestId = `${session.sessionId}:reroute:${restored.revision}`;
    return {
      session: withReroute(restored, onRerouteRequested(reroute, requestId, nowMs)),
      effects: [{ kind: "request-reroute", requestId }],
    };
  }
}

/** What follows from the new position for the road ahead: what to ask for, warn of or withdraw. */
function lookAhead(
  session: GroundMobileSession,
  batchEffects: readonly SessionEffect[],
  fixAtMs: number,
  nowMs: number,
): { session: GroundMobileSession; effects: SessionEffect[] } {
  let next: GroundMobileSession = { ...session, payload: withTraffic(session.payload) };
  let effects = [...batchEffects];
  // An offer starts from the route and needs a connection to be worth taking.
  if (next.payload.offRoute || next.connectivity === "offline") {
    const withdrawn = withoutOffer(next);
    if (withdrawn !== next) effects = atOnce(effects);
    next = withdrawn;
  }
  for (const step of [
    askForNextReferences,
    (current: GroundMobileSession) => askForHazards(current, nowMs),
    (current: GroundMobileSession) => followHazards(current, fixAtMs, nowMs),
    (current: GroundMobileSession) => askForRouteCheck(current, nowMs),
  ]) {
    const taken = step(next);
    next = taken.session;
    effects.push(...taken.effects);
  }
  return { session: next, effects };
}

/** The engine did not ask for this reroute, so its wait for the next one is started here. */
function rerouted(session: GroundMobileSession, nowMs: number): GroundMobileSession {
  const { payload } = session;
  return {
    ...session,
    payload: { ...payload, tickState: { ...payload.tickState, lastRerouteAtMs: nowMs } },
  };
}

function withReroute(
  session: GroundMobileSession,
  reroute: GroundMobileSession["payload"]["reroute"],
): GroundMobileSession {
  return { ...session, payload: { ...session.payload, reroute } };
}

/**
 * A change of the reroute reaches the page at once: the page shows its state,
 * and the fix that changed it may be the last.
 */
function changeReroute(
  mutation: ProcessorMutation,
  advanced: GroundMobileSession,
  reroute: GroundMobileSession["payload"]["reroute"],
): ProcessorMutation {
  return {
    session: withReroute(advanced, reroute),
    effects: atOnce(mutation.effects ?? []),
  };
}

function atOnce(effects: readonly SessionEffect[]): SessionEffect[] {
  return effects.map((effect) =>
    effect.kind === "publish-snapshot" ? { ...effect, immediate: true } : effect,
  );
}
