import {
  FASTER_ROUTE_DEFAULTS,
  fittingAlternatives,
  formatDuration,
  type GroundMobileSession,
  type GuidedRoute,
  type LngLat,
  type MobileNavigationSession,
  type NavProgress,
  type Route,
  routeFingerprint,
  selectFasterRoute,
  withRouteTiming,
} from "@openmapx/core/navigation";
import { createTranslator } from "@openmapx/i18n/navigationCuesCompact";
import type { SessionEffect, SessionMutation } from "../sessionStore";
import type { RouteCheckOutcome } from "./GroundRouteCheckService";
import { tripOnRoute } from "./groundDirections";

/**
 * Comparing the followed route with what the router would plan now. Where the
 * router knows the traffic, that keeps the arrival time current; and a route
 * that is clearly faster is offered to the driver, who takes or declines it.
 */

/** How often to ask whether a better route exists. */
const CHECK_INTERVAL_MS = 300_000;

type GroundPayload = GroundMobileSession["payload"];

/**
 * Whether the driver is where the trip says, so that a comparison means something.
 * Aboard a ferry it means nothing: the nearest road is one that cannot be reached.
 */
function onItsWay({ status, connectivity, payload }: GroundMobileSession): boolean {
  return (
    status === "active" &&
    connectivity !== "offline" &&
    payload.startPackage.mode === "driving" &&
    payload.progress !== null &&
    !payload.progress.onFerry &&
    !payload.offRoute &&
    !payload.coasting &&
    !payload.weakGps
  );
}

/** Whether the driver wants to hear of a faster route. */
export function wantsOffers({ startPackage, offersDeclined }: GroundPayload): boolean {
  return startPackage.settings.fasterRoutes && !offersDeclined;
}

/**
 * Whether the router may know the traffic. Only one that does adds the duration
 * without it. A plan for chosen times has none even then, so its router is
 * asked once to find out.
 */
export function mayKnowTraffic({ startPackage, trafficKnown }: GroundPayload): boolean {
  const { route, journey } = startPackage;
  return (
    trafficKnown ??
    (route.baselineDuration !== undefined || !!journey?.timeMode || !!journey?.schedules)
  );
}

/** The request to compare the route again, when the last one is long enough ago. */
export function askForRouteCheck(
  session: GroundMobileSession,
  nowMs: number,
): { session: GroundMobileSession; effects: SessionEffect[] } {
  const { payload } = session;
  const lastMs = payload.routeCheckedAtMs ?? session.startedAtMs;
  if (Math.abs(nowMs - lastMs) < CHECK_INTERVAL_MS) return { session, effects: [] };
  if (!onItsWay(session) || !(mayKnowTraffic(payload) || wantsOffers(payload)))
    return { session, effects: [] };
  return {
    session: { ...session, payload: { ...payload, routeCheckedAtMs: nowMs } },
    effects: [{ kind: "request-route-check", routeId: payload.startPackage.routeId }],
  };
}

/** The payload with its remaining time and arrival by the last known traffic. */
export function withTraffic(payload: GroundPayload): GroundPayload {
  const { progress, startPackage } = payload;
  if (!progress || !startPackage.timing) return payload;
  return {
    ...payload,
    progress: {
      ...withRouteTiming(
        progress as unknown as NavProgress,
        startPackage.route as unknown as Route,
        startPackage.timing,
      ),
    },
  };
}

/** Whether two answers from different points of one road go the same way from there on. */
function sameWayOn(held: { geometry: unknown[] }, next: { geometry: unknown[] }): boolean {
  const ahead = next.geometry.slice(1) as LngLat[];
  const heldAhead = held.geometry.slice(-ahead.length) as LngLat[];
  return ahead.length > 0 && routeFingerprint(heldAhead) === routeFingerprint(ahead);
}

/**
 * The mutation that commits a comparison, or null when it belongs to another
 * route or the driver has left the route meanwhile. A route is offered only
 * while `visible`: behind a hidden screen nobody sees the offer, and it could
 * be taken without having been seen. For the same reason a trip that does not
 * run `inPage` offers none that no snapshot can carry beside the route.
 */
export function applyRouteCheck(
  session: MobileNavigationSession,
  outcome: RouteCheckOutcome,
  nowMs: number,
  visible: boolean,
  inPage: boolean,
): SessionMutation | null {
  if (session.kind !== "ground" || !onItsWay(session)) return null;
  const { startPackage } = session.payload;
  if (startPackage.routeId !== outcome.routeId) return null;

  const { offer: held, ...guided } = startPackage;
  const payload = withTraffic({
    ...session.payload,
    trafficKnown: outcome.trafficKnown,
    startPackage: { ...guided, ...(outcome.timing && { timing: outcome.timing }) },
  });
  const checked: GroundMobileSession = {
    ...session,
    revision: session.revision + 1,
    updatedAtMs: nowMs,
    payload,
  };
  const publish: SessionEffect = { kind: "publish-snapshot", immediate: true };

  const { alongMeters, speedMps } = payload.progress as unknown as NavProgress;
  const faster =
    visible && wantsOffers(payload)
      ? selectFasterRoute(outcome.divergent, outcome.remainingSeconds, {
          ...FASTER_ROUTE_DEFAULTS,
          speedMps,
          travelledMeters: alongMeters - outcome.fromMeters,
        })
      : null;
  const offered =
    faster && tripOnRoute(session, outcome.answer, faster.route, outcome.waypoints, inPage);
  if (
    !faster ||
    !offered ||
    !fittingAlternatives(startPackage.route, [offered.route], inPage).length
  )
    return { session: checked, effects: [publish] };

  // An offer that still stands is updated, not announced a second time.
  const known = held && sameWayOn(held.startPackage.route, offered.route) ? held.offerId : null;
  const offer = {
    offerId: known ?? `${session.sessionId}:offer:${checked.revision}`,
    startPackage: offered,
    savedSeconds: faster.savedSeconds,
    divergesAtMeters: outcome.fromMeters + faster.divergenceMeters,
  };
  return {
    session: {
      ...checked,
      payload: { ...payload, startPackage: { ...payload.startPackage, offer } },
    },
    effects: [
      ...(known || !startPackage.settings.voiceEnabled
        ? []
        : [
            {
              kind: "speak" as const,
              cueId: offer.offerId,
              text: createTranslator(session.locale, "navigation")("fasterRouteAnnounce", {
                saving: formatDuration(offer.savedSeconds, session.locale),
              }),
              locale: session.locale,
              wait: true as const,
            },
          ]),
      publish,
    ],
  };
}

/** Whether an offered route can no longer be taken: the driver has passed the turn to it. */
export function offerPassed({ startPackage, progress }: GroundPayload): boolean {
  const along = (progress as unknown as NavProgress | null)?.alongMeters ?? 0;
  return !!startPackage.offer && along >= startPackage.offer.divergesAtMeters;
}

/** The session without its offer. Withdrawing one is no answer to it, so another may follow. */
export function withoutOffer(session: GroundMobileSession): GroundMobileSession {
  const { startPackage } = session.payload;
  if (!startPackage.offer) return session;
  const { offer: _withdrawn, ...guided } = startPackage as GuidedRoute;
  return { ...session, payload: { ...session.payload, startPackage: guided } };
}

/** The mutation that takes an offer off the screen. After a declined one, this route gets no other. */
export function endOffer(
  session: GroundMobileSession,
  nowMs: number,
  declined: boolean,
): SessionMutation<GroundMobileSession> {
  const { payload, ...rest } = withoutOffer(session);
  return {
    session: {
      ...rest,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      payload: { ...payload, ...(declined && { offersDeclined: true }) },
    },
    effects: [{ kind: "publish-snapshot", immediate: true }],
  };
}
