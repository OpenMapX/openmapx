import {
  type LngLat,
  type MobileNavigationSession,
  type NavProgress,
  planTripStops,
  type Route,
  type SharedLink,
  tripArrival,
  tripStopsAhead,
} from "@openmapx/core/navigation";
import type { TripProgress } from "@openmapx/core/navigation/api";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { SessionEffect, SessionMutation } from "./sessionStore";
import type { ShareRefusal } from "./TripShareService";

/** How often the people with the link hear about a trip that is under way. */
const UPDATE_EVERY_MS = 20_000;

type Session = MobileNavigationSession;

const point = ([lng, lat]: LngLat) => ({ lat, lng });
const time = (ms: number) => new Date(ms).toISOString();

/** Where the trip ends, and when it gets there if that is known. */
function arrivalOf(session: Session): { destination: LngLat; arrivalMs: number } | null {
  if (session.kind === "transit") {
    const { captures, itinerary: stored } = session.payload.startPackage;
    const itinerary = stored as unknown as TripItinerary;
    const to = itinerary.legs.at(-1)?.to;
    if (!to) return null;
    const arrival = tripArrival(itinerary, captures, session.payload.tickState);
    return { destination: [to.lng, to.lat], arrivalMs: arrival?.arrivalMs ?? Number.NaN };
  }
  const { destinationWaypoints, journey, timing } = session.payload.startPackage;
  const route = session.payload.startPackage.route as unknown as Route;
  const destination = destinationWaypoints.at(-1);
  if (!destination) return null;
  const progress = session.payload.progress as unknown as NavProgress | null;
  // The session counts the drive alone, without the stays planned on the way.
  const arrivalMs =
    progress && journey?.schedules
      ? tripStopsAhead(planTripStops(route, destinationWaypoints, journey, timing), progress).at(-1)
          ?.arrivalMs
      : progress?.etaEpochMs;
  return { destination, arrivalMs: arrivalMs ?? Number.NaN };
}

/** What the people with the link get to know, or null while there is nothing to tell. */
export function sharedProgress(session: Session): TripProgress | null {
  if (session.status === "arrived")
    return {
      status: "arrived",
      arrivedAt: time(session.sharing?.arrivedAtMs ?? session.updatedAtMs),
    };
  const { lastAcceptedFix: fix } = session;
  const arrival = arrivalOf(session);
  if (session.status !== "active" || !arrival) return null;
  if (!fix) return { status: "waiting" };
  return {
    status: "active",
    position: point(fix.coords),
    positionAt: time(fix.timestampMs),
    destination: point(arrival.destination),
    mode: session.kind === "transit" ? "transit" : session.payload.startPackage.mode,
    arrivalAt: Number.isFinite(arrival.arrivalMs) ? time(arrival.arrivalMs) : null,
  };
}

/** What the page gets to know: the link and whose it is, never the key that writes the progress. */
export function shownSharing({ sharing }: Session): { sharing?: SharedLink } {
  if (!sharing) return {};
  const { token, ownerId, updateRequired } = sharing;
  return { sharing: { token, ownerId, ...(updateRequired && { updateRequired }) } };
}

/**
 * Tells the server that a shared trip is over, unless the people with the link
 * know that it arrived. The key travels along, for the session may be gone.
 */
export function endShareEffects({ sharing, status }: Session): SessionEffect[] {
  return sharing && status !== "arrived"
    ? [{ kind: "end-share", publishKey: sharing.publishKey }]
    : [];
}

function sharedWith<S extends Session>(session: S, sharing: Session["sharing"]): S {
  const { sharing: _before, ...rest } = session;
  return { ...rest, ...(sharing && { sharing }) } as S;
}

/** The next revision of a trip that is shared from now on, or no longer. */
export function sharingChanged(
  session: Session,
  sharing: Session["sharing"],
  nowMs: number,
): Session {
  return {
    ...sharedWith(session, sharing),
    revision: session.revision + 1,
    // A clock set back can put this before the start, which no session allows.
    updatedAtMs: Math.max(session.updatedAtMs, nowMs),
  };
}

/**
 * What a step of a trip means for the people who follow it: an update when the
 * last one is old or the trip arrived, and the end of the share once the trip
 * is simulated, because then nobody is where it says.
 */
export function withSharing(
  current: Session,
  mutation: SessionMutation,
  nowMs: number,
  simulated: boolean,
): SessionMutation {
  const { session, effects = [] } = mutation;
  const { sharing } = session;
  if (!sharing) return mutation;
  if (simulated)
    return {
      session: sharedWith(session, undefined),
      effects: [...effects, ...endShareEffects(current)],
    };
  const { askedAtMs, arrivedAtMs, ...share } = sharing;
  const turned = session.status !== current.status;
  const due =
    turned ||
    askedAtMs === undefined ||
    // A clock set back must not silence the trip.
    Math.abs(nowMs - askedAtMs) >= UPDATE_EVERY_MS;
  // A trip under way has nothing to tell before its first position, unless it has
  // told its arrival and takes that back.
  const tells =
    session.status === "arrived" ||
    (session.status === "active" && (askedAtMs !== undefined || !!session.lastAcceptedFix));
  if (!due || share.updateRequired || !tells) return mutation;
  // What the session does after the arrival must not move its time.
  const arrived = turned ? session.updatedAtMs : arrivedAtMs;
  return {
    session: sharedWith(session, {
      ...share,
      askedAtMs: nowMs,
      ...(session.status === "arrived" && arrived !== undefined && { arrivedAtMs: arrived }),
    }),
    effects: [...effects, { kind: "request-share-update" }],
  };
}

/** What becomes of a share whose update the server refused. */
export function shareRefused(
  session: Session,
  { publishKey, reason }: ShareRefusal,
  nowMs: number,
): SessionMutation | null {
  const { sharing } = session;
  if (sharing?.publishKey !== publishKey) return null;
  return {
    session: sharingChanged(
      session,
      reason === "over" ? undefined : { ...sharing, updateRequired: true },
      nowMs,
    ),
    effects: [{ kind: "publish-snapshot", immediate: true }],
  };
}
