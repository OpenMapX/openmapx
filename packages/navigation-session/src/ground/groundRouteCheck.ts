import {
  FASTER_ROUTE_DEFAULTS,
  fittingAlternatives,
  formatDuration,
  type GroundMobileSession,
  type GuidedRoute,
  type MobileNavigationSession,
  type NavProgress,
  type Route,
  routeFingerprint,
  selectFasterRoute,
  withRouteTiming,
} from "@openmapx/core/navigation";
import { createTranslator } from "@openmapx/i18n";
import type { ProcessorMutation } from "../processor";
import type { SessionEffect } from "../sessionStore";
import type { RouteCheckOutcome } from "./GroundRouteCheckService";
import { tripOnRoute } from "./groundDirections";

/**
 * Comparing the followed route with what the router would plan now. Where the
 * router knows the traffic, that keeps the arrival time current; and a route
 * that is clearly faster is offered to the driver, who takes or declines it.
 */

/** How often to ask whether a better route exists. */
const CHECK_INTERVAL_MS = 300_000;
/** How long an offer stands before a trip that switches by itself takes it. */
const AUTO_ACCEPT_MS = 10_000;

type GroundPayload = GroundMobileSession["payload"];

/** Whether the driver is where the trip says, so that a comparison means something. */
function onItsWay({ status, connectivity, payload }: GroundMobileSession): boolean {
  return (
    status === "active" &&
    connectivity !== "offline" &&
    payload.startPackage.mode === "driving" &&
    payload.progress !== null &&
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
    effects: [
      {
        kind: "request-route-check",
        requestId: routeFingerprint(payload.startPackage.route.geometry),
      },
    ],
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

/**
 * The mutation that commits a comparison, or null when it belongs to another
 * session or route or the driver has left the route meanwhile. A route is
 * offered only while `visible`: behind a hidden screen nobody sees the offer,
 * and it could be taken without having been seen.
 */
export function applyRouteCheck(
  session: MobileNavigationSession,
  outcome: RouteCheckOutcome,
  nowMs: number,
  visible: boolean,
): ProcessorMutation | null {
  if (!outcome.ok || session.kind !== "ground" || session.sessionId !== outcome.sessionId)
    return null;
  const { startPackage } = session.payload;
  if (routeFingerprint(startPackage.route.geometry) !== outcome.requestId || !onItsWay(session))
    return null;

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
  const offered = faster && tripOnRoute(session, outcome.answer, faster.route, outcome.waypoints);
  // An offer that no snapshot can carry beside the route could be taken without having been seen.
  if (!faster || !offered || !fittingAlternatives(startPackage.route, [offered.route]).length)
    return { session: checked, effects: [publish] };

  const offer = {
    // An offer that still stands is updated, not announced a second time.
    offerId: held?.offerId ?? `${session.sessionId}:offer:${checked.revision}`,
    offeredAtMs: held?.offeredAtMs ?? nowMs,
    startPackage: offered,
    savedSeconds: faster.savedSeconds,
  };
  return {
    session: {
      ...checked,
      payload: { ...payload, startPackage: { ...payload.startPackage, offer } },
    },
    effects: [
      ...(held || !startPackage.settings.voiceEnabled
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

/** The session without its offer. Withdrawing one is no answer to it, so another may follow. */
export function withoutOffer(session: GroundMobileSession): GroundMobileSession {
  const { startPackage } = session.payload;
  if (!startPackage.offer) return session;
  const { offer: _withdrawn, ...guided } = startPackage as GuidedRoute;
  return { ...session, payload: { ...session.payload, startPackage: guided } };
}

/** When the offer is taken without an answer, or null while it waits for one. */
export function offerAcceptAtMs({ startPackage }: GroundPayload): number | null {
  const { offer, routeSelectionIntent, settings } = startPackage;
  // A route the driver picked is only ever changed by the driver.
  if (!offer || !settings.autoSwitchFasterRoutes || routeSelectionIntent !== "automatic")
    return null;
  return offer.offeredAtMs + AUTO_ACCEPT_MS;
}

/** How long after its time an offer may still be taken without an answer. */
const MAX_ACCEPT_DELAY_MS = 5_000;

/** What becomes of an offer nobody has answered: taken, withdrawn, or left standing. */
export function offerDue(
  payload: GroundPayload,
  nowMs: number,
  visible: boolean,
): "accept" | "withdraw" | null {
  if (!payload.startPackage.offer) return null;
  if (!visible) return "withdraw";
  const acceptAtMs = offerAcceptAtMs(payload);
  if (acceptAtMs === null || nowMs < acceptAtMs) return null;
  // The trip slept through the moment. The offer belongs to where it was then.
  return nowMs - acceptAtMs > MAX_ACCEPT_DELAY_MS ? "withdraw" : "accept";
}

/** The mutation that takes an offer off the screen, for the rest of the trip when it was declined. */
export function endOffer(
  session: GroundMobileSession,
  nowMs: number,
  declined: boolean,
): ProcessorMutation {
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
