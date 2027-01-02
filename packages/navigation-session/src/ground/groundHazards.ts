import {
  type ActiveRouteAlert,
  ALERT_LABEL_KEY,
  appendToLedger,
  CAMERA_RESTRICTED_COUNTRIES,
  countriesBetweenMeters,
  formatIncidentAnnouncement,
  formatMeasurementDistance,
  type GroundMobileSession,
  type IncidentAlert,
  incidentAt,
  labelledIncidentType,
  type MobileNavigationSession,
  type NavProgress,
  progressBucket,
  type RoadAlert,
  type RoadHazards,
  type RouteCountrySpan,
  SILENT_ALERT_TYPES,
  selectActiveAlert,
  shouldRerouteForClosure,
} from "@openmapx/core/navigation";
import { createTranslator } from "@openmapx/i18n/navigationCuesCompact";
import type { SessionEffect, SessionMutation } from "../sessionStore";
import { MAX_CUE_ID_LENGTH, MAX_SPEECH_TEXT_LENGTH } from "../speech";
import type { HazardAnswer, HazardOutcome } from "./GroundHazardService";
import { MAX_CUE_AGE_MS } from "./groundCue";
import { alongMeters } from "./groundReferences";
import { routeLine } from "./routeLine";

/**
 * What lies on the road ahead: incidents and closures from the server's
 * road-condition sources, and cameras, crossings and the like from the map.
 * This is when to ask for them, how an answer is committed, which one to warn
 * of now, and whether a closure is a reason to leave the route.
 */

/** Ask again this often, so that new incidents and closures appear during the trip. */
const REFRESH_MS = 120_000;
/** Incidents further ahead are nothing to act on yet. */
export const INCIDENT_LOOKAHEAD_METERS = 25_000;
/** The largest distance at which an alert from the map can become active. */
export const MAX_ALERT_APPROACH_METERS = 500;
/**
 * How far around the approach to a camera a country on the route still counts:
 * a matched point has the country of its road's end, which can lie past a border.
 */
const BORDER_MARGIN_METERS = 1_000;
/** The wait after a reroute before a closure is a reason for the next one. */
const CLOSURE_REROUTE_WAIT_MS = 60_000;

type Along = GroundMobileSession["payload"];

export function wantsIncidents({ startPackage }: Along): boolean {
  return startPackage.settings.incidentAlerts || startPackage.settings.avoidIncidents;
}

/** What is left of the incidents once their deadlines are kept: none needs an answer to end. */
export function unexpired(
  incidents: RoadHazards["incidents"],
  nowMs: number,
): RoadHazards["incidents"] {
  return incidents.filter(
    ({ expiresAtMs }) => typeof expiresAtMs !== "number" || expiresAtMs > nowMs,
  );
}

/** An incident as it is at this moment; null when there is nothing to warn of now. */
const judged = (incident: RoadHazards["incidents"][number], nowMs: number) =>
  incidentAt(incident as unknown as IncidentAlert, nowMs);

/** On foot only level crossings matter: the others tell people to slow down or give way. */
function wantsCameras({ startPackage }: Along): boolean {
  return startPackage.settings.speedCameraAlerts && startPackage.mode !== "walking";
}

/** The request for the hazards ahead, when the last one is old or for a stretch behind. */
export function askForHazards(
  session: GroundMobileSession,
  nowMs: number,
): { session: GroundMobileSession; effects: SessionEffect[] } {
  const { startPackage, hazardsAsked: asked } = session.payload;
  const bucket = progressBucket(alongMeters(session) ?? 0);
  const ageMs = asked ? Math.abs(nowMs - asked.atMs) : Number.POSITIVE_INFINITY;
  const due = !asked || bucket > asked.bucket || ageMs >= REFRESH_MS;
  if (!due || session.connectivity === "offline") return { session, effects: [] };
  // Only a trip that stood still, because the app or the page was closed, has not asked for so long.
  const payload = ageMs >= 2 * REFRESH_MS ? withoutIncidents(session.payload) : session.payload;
  return {
    session: { ...session, payload: { ...payload, hazardsAsked: { atMs: nowMs, bucket } } },
    effects: [{ kind: "request-hazards", routeId: startPackage.routeId }],
  };
}

/**
 * The mutation that keeps an answer, or null when it belongs to another route.
 *
 * Only a complete answer proves that nothing else is there. An incomplete one
 * can add or update a warning, but withdraws none it leaves out. What it leaves
 * out still ends at its own deadline.
 */
export function applyGroundHazards(
  session: MobileNavigationSession,
  outcome: HazardOutcome,
  nowMs: number,
): SessionMutation | null {
  if (session.kind !== "ground") return null;
  const { startPackage } = session.payload;
  if (startPackage.routeId !== outcome.routeId) return null;

  const held = startPackage.hazards;
  const hazards: RoadHazards = {
    // During an outage the answer is as old as the incidents that were dropped with it.
    ...(session.connectivity === "offline"
      ? (held ?? NO_INCIDENTS)
      : withIncidents(held, outcome.incidents, nowMs)),
    alerts: merged(held?.alerts ?? [], outcome.alerts),
  };
  const { hazardsAsked, ...payload } = session.payload;
  // The route's countries can become known while the request is under way. Where
  // they turn out to have a gap, the next one looks them up.
  const unanswered = outcome.alerts.items.some(
    (alert) => !alert.countries && needsCountries(alert, session.payload),
  );
  return {
    session: {
      ...session,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      payload: {
        ...payload,
        startPackage: { ...startPackage, hazards },
        ...(hazardsAsked && !unanswered && { hazardsAsked }),
      },
    },
    effects: [{ kind: "publish-snapshot", immediate: true }],
  };
}

const NO_INCIDENTS: Omit<RoadHazards, "alerts"> = {
  incidents: [],
  incidentsComplete: false,
  incidentsMissing: false,
};

function withIncidents(
  held: RoadHazards | undefined,
  answer: HazardOutcome["incidents"],
  nowMs: number,
): Omit<RoadHazards, "alerts"> {
  if (!answer) return NO_INCIDENTS;
  const { complete, noSource } = answer;
  const incidents = unexpired(merged(held?.incidents ?? [], answer), nowMs);
  // Waiting for a complete answer could take the whole trip, with a source that
  // never answers. What closes the road from now on is new.
  const knownIncidentIds =
    held?.knownIncidentIds ??
    incidents.flatMap((incident) => (judged(incident, nowMs)?.closesRoad ? [incident.id] : []));
  return {
    incidents,
    incidentsComplete: complete,
    // An instance without a source has none that failed.
    incidentsMissing: !complete && !noSource,
    knownIncidentIds,
  };
}

/** What is known after an answer: all of a complete one, or what was known with its additions. */
function merged<T extends { id: string; alongMeters: number }>(
  held: T[],
  { items, complete }: HazardAnswer<{ id: string; alongMeters: number }>,
): T[] {
  const byId = new Map((complete ? [] : held).map((item) => [item.id, item]));
  for (const item of items) byId.set(item.id, item as T);
  return [...byId.values()].sort((a, b) => a.alongMeters - b.alongMeters);
}

/** The part of the route whose countries decide whether a camera may be warned of. */
export function cameraStretch(camera: { alongMeters: number }, along: Along) {
  const { lengthMeters } = routeLine(along.startPackage.route.geometry);
  const approachMeters = Math.max(0, camera.alongMeters - MAX_ALERT_APPROACH_METERS);
  return {
    approachMeters,
    fromMeters: Math.max(0, approachMeters - BORDER_MARGIN_METERS),
    toMeters: Math.min(camera.alongMeters + BORDER_MARGIN_METERS, lengthMeters),
  };
}

/** Whether the traveller wants a camera whose countries have to be looked up: the route's have a gap there. */
export function needsCountries(
  alert: Pick<RoadAlert, "type" | "alongMeters">,
  along: Along,
): boolean {
  if (alert.type !== "speed_camera" || !wantsCameras(along)) return false;
  const known = knownCountries(along.startPackage.routeCountries, cameraStretch(alert, along));
  return known?.includes(null) ?? false;
}

/** The countries of a stretch, or null while the route's are not known that far. */
function knownCountries(
  spans: readonly RouteCountrySpan[] | undefined,
  { fromMeters, toMeters }: { fromMeters: number; toMeters: number },
): (string | null)[] | null {
  if (!spans?.[0] || spans[0].fromMeters > fromMeters || (spans.at(-1)?.toMeters ?? 0) < toMeters)
    return null;
  return countriesBetweenMeters([...spans], fromMeters, toMeters);
}

/**
 * Whether the law of every country on the way to a camera permits the warning.
 * The route's own countries decide. Where they have a gap, both ends of the
 * approach were looked up. A country nobody knows does not permit it.
 */
function cameraPermitted(camera: RoadHazards["alerts"][number], along: Along): boolean {
  const known = knownCountries(along.startPackage.routeCountries, cameraStretch(camera, along));
  if (!known) return false;
  let countries = known;
  if (known.includes(null)) {
    if (camera.countries?.length !== 2) return false;
    countries = [...known.filter((code) => code !== null), ...camera.countries];
  }
  return (
    countries.length > 0 &&
    countries.every((code) => code !== null && !CAMERA_RESTRICTED_COUNTRIES.has(code.toLowerCase()))
  );
}

/** The most important alert the traveller is approaching, or null. Aboard a ferry nobody drives. */
function approachingAlert({ connectivity, payload }: GroundMobileSession, nowMs: number) {
  const { hazards, mode, settings } = payload.startPackage;
  if (!hazards || !payload.progress || payload.offRoute) return null;
  const { alongMeters: along, speedMps, onFerry } = payload.progress as unknown as NavProgress;
  if (onFerry) return null;
  // Judged now, and only where one can become active: a trip may hold thousands.
  const incidents =
    settings.incidentAlerts && connectivity === "online"
      ? hazards.incidents
          .filter(({ alongMeters: at }) => at > along && at - along <= INCIDENT_LOOKAHEAD_METERS)
          .flatMap((incident) => judged(incident, nowMs) ?? [])
      : [];
  const alerts = hazards.alerts.filter((alert) => {
    if (mode === "walking") return alert.type === "railway_crossing";
    if (alert.type !== "speed_camera") return true;
    return wantsCameras(payload) && cameraPermitted(alert, payload);
  });
  return selectActiveAlert(
    [...incidents, ...alerts] as unknown as RoadAlert[],
    along,
    speedMps,
    [],
  );
}

/** The alert to show now, with the distance left to it. */
export function activeAlertOf(
  session: GroundMobileSession,
  nowMs: number,
): ActiveRouteAlert | null {
  const active = approachingAlert(session, nowMs);
  if (!active) return null;
  const { alert, distanceMeters, warn } = active;
  const incident = alert.type === "traffic_incident" ? (alert as IncidentAlert) : null;
  return {
    id: alert.id,
    type: alert.type,
    distanceMeters,
    // A report is worth a look, not an alarm.
    warn: warn && !incident?.unconfirmed,
    ...(incident?.unconfirmed && { unconfirmed: true }),
    ...(incident && { eventType: labelledIncidentType(incident) }),
    ...(incident?.delaySeconds !== undefined && { delaySeconds: incident.delaySeconds }),
  };
}

/**
 * Speaks the alert the traveller is approaching, once. The ledger remembers it
 * whether or not the voice was on, so switching it on does not announce what
 * has been on the screen for a while.
 */
export function followHazards(
  session: GroundMobileSession,
  nowMs: number,
): { session: GroundMobileSession; effects: SessionEffect[] } {
  const nothing = { session, effects: [] };
  const active = approachingAlert(session, nowMs);
  if (!active || SILENT_ALERT_TYPES.has(active.alert.type)) return nothing;
  // A position from a while ago does not tell how far it is now.
  const seenAtMs = session.payload.coasting ? nowMs : (session.lastAcceptedFix?.timestampMs ?? 0);
  if (nowMs - seenAtMs > MAX_CUE_AGE_MS) return nothing;
  // Not tied to the route: a new one that passes the same place is no news. That
  // the road is closed is, also to who has heard of the works that close it.
  const cueOf = (kind: "alert" | "closed") =>
    `${session.sessionId}:${kind}:${active.alert.id}`.slice(0, MAX_CUE_ID_LENGTH);
  const cueId = cueOf((active.alert as Partial<IncidentAlert>).closesRoad ? "closed" : "alert");
  const { events } = session.cueLedger;
  if (events.includes(cueId) || events.includes(cueOf("closed"))) return nothing;

  const text = announcementOf(session, active.alert, active.distanceMeters);
  return {
    session: {
      ...session,
      cueLedger: { ...session.cueLedger, events: appendToLedger(events, [cueId]) },
    },
    effects:
      session.payload.startPackage.settings.voiceEnabled && text.length <= MAX_SPEECH_TEXT_LENGTH
        ? // A turn prompt of the same fix comes first and is not cut off.
          [{ kind: "speak", cueId, text, locale: session.locale, wait: true }]
        : [],
  };
}

function announcementOf(
  { locale, units }: GroundMobileSession,
  alert: RoadAlert,
  distanceMeters: number,
): string {
  const t = createTranslator(locale, "navigation");
  if (alert.type !== "traffic_incident") return t(ALERT_LABEL_KEY[alert.type]);
  return formatIncidentAnnouncement(
    alert as IncidentAlert,
    formatMeasurementDistance(distanceMeters, units, locale),
    t,
  );
}

/**
 * The payload without the incidents ahead, which nobody can tell to be there
 * still after an outage or a break. Alerts from the map stay, and so does the
 * knowledge of what the route was planned with.
 */
export function withoutIncidents(payload: Along): Along {
  const { startPackage } = payload;
  const { hazards } = startPackage;
  if (!hazards?.incidents.length) return payload;
  return {
    ...payload,
    startPackage: {
      ...startPackage,
      hazards: { ...hazards, incidents: [], incidentsComplete: false },
    },
  };
}

/**
 * Whether a closure lies ahead that did not close the road when the route was
 * planned, and the traveller wants to go around it. It counts whatever else an
 * answer may lack, and from the moment it closes the road: that is what a new
 * route would avoid. Aboard a ferry it waits until a measured position is on a
 * road to turn into.
 */
export function closureAhead(session: GroundMobileSession, nowMs: number): boolean {
  const { startPackage, tickState, progress, offRoute, coasting } = session.payload;
  const { hazards, settings } = startPackage;
  const along = alongMeters(session);
  if (!settings.avoidIncidents || along === null || offRoute || coasting) return false;
  if (progress?.onFerry) return false;
  if (!hazards?.knownIncidentIds) return false;
  const known = new Set(hazards.knownIncidentIds);
  const closed = hazards.incidents.some(
    (incident) =>
      incident.alongMeters > along &&
      incident.alongMeters - along <= INCIDENT_LOOKAHEAD_METERS &&
      !known.has(incident.id) &&
      judged(incident, nowMs)?.closesRoad === true,
  );
  return shouldRerouteForClosure(closed, tickState.lastRerouteAtMs, CLOSURE_REROUTE_WAIT_MS, nowMs);
}
