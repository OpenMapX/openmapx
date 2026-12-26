import {
  CAMERA_RESTRICTED_COUNTRIES,
  countriesBetweenMeters,
  cumulativeDistances,
  formatIncidentAnnouncement,
  formatMeasurementDistance,
  type GroundMobileSession,
  type IncidentAlert,
  type MobileNavigationSession,
  type NavProgress,
  progressBucket,
  type RoadAlert,
  type RoadAlertType,
  type RoadHazards,
  type RouteCountrySpan,
  routeFingerprint,
  SILENT_ALERT_TYPES,
  selectActiveAlert,
  shouldRerouteForClosure,
} from "@openmapx/core/navigation";
import { createTranslator } from "@openmapx/i18n";
import type { ProcessorMutation } from "../processor";
import type { SessionEffect } from "../sessionStore";
import { MAX_CUE_ID_LENGTH, MAX_SPEECH_TEXT_LENGTH } from "../speech";
import type { HazardAnswer, HazardOutcome } from "./GroundHazardService";
import { MAX_CUE_AGE_MS } from "./groundCue";
import { alongMeters } from "./groundReferences";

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

const LABEL_KEY: Record<Exclude<RoadAlertType, "traffic_incident">, string> = {
  speed_camera: "alertSpeedCamera",
  railway_crossing: "alertRailwayCrossing",
  stop: "alertStop",
  give_way: "alertGiveWay",
  pedestrian_crossing: "alertPedestrianCrossing",
  traffic_calming: "alertTrafficCalming",
  tunnel: "alertTunnel",
};

type Along = GroundMobileSession["payload"];

export function wantsIncidents({ startPackage }: Along): boolean {
  return startPackage.settings.incidentAlerts || startPackage.settings.avoidIncidents;
}

/** On foot only level crossings matter: the others tell people to slow down or give way. */
export function wantsCameras({ startPackage }: Along): boolean {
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
    effects: [
      { kind: "request-hazards", requestId: routeFingerprint(startPackage.route.geometry) },
    ],
  };
}

/**
 * The mutation that keeps an answer, or null when it belongs to another
 * session or route.
 *
 * Only a complete answer proves that nothing else is there. An incomplete one
 * can add or update a warning, but neither withdraws one it leaves out nor
 * counts as the state the route was planned with.
 */
export function applyGroundHazards(
  session: MobileNavigationSession,
  outcome: HazardOutcome,
  nowMs: number,
): ProcessorMutation | null {
  if (!outcome.ok || session.kind !== "ground" || session.status !== "active") return null;
  if (session.sessionId !== outcome.sessionId) return null;
  const { startPackage } = session.payload;
  if (routeFingerprint(startPackage.route.geometry) !== outcome.requestId) return null;

  const held = startPackage.hazards;
  const hazards: RoadHazards = {
    // During an outage the answer is as old as the incidents that were dropped with it.
    ...(session.connectivity === "offline"
      ? (held ?? NO_INCIDENTS)
      : withIncidents(held, outcome.incidents)),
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
  answer: Extract<HazardOutcome, { ok: true }>["incidents"],
): Omit<RoadHazards, "alerts"> {
  if (!answer) return NO_INCIDENTS;
  const { complete, noSource } = answer;
  const incidents = merged(held?.incidents ?? [], answer);
  const known = held?.knownIncidentIds ?? (complete ? incidents.map(({ id }) => id) : undefined);
  return {
    incidents,
    incidentsComplete: complete,
    // An instance without a source has none that failed.
    incidentsMissing: !complete && !noSource,
    ...(known && { knownIncidentIds: known }),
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

const lengths = new WeakMap<object, number>();

/** The length of the route's line, by which alerts and countries are placed. */
function lengthOf({ startPackage }: Along): number {
  const { geometry } = startPackage.route;
  const known = lengths.get(geometry);
  if (known !== undefined) return known;
  const length = cumulativeDistances(geometry).at(-1) ?? 0;
  lengths.set(geometry, length);
  return length;
}

/** The part of the route whose countries decide whether a camera may be warned of. */
export function cameraStretch(camera: { alongMeters: number }, along: Along) {
  const approachMeters = Math.max(0, camera.alongMeters - MAX_ALERT_APPROACH_METERS);
  return {
    approachMeters,
    fromMeters: approachMeters - BORDER_MARGIN_METERS,
    toMeters: Math.min(camera.alongMeters + BORDER_MARGIN_METERS, lengthOf(along)),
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
  if (!spans || (spans.at(-1)?.toMeters ?? 0) < toMeters) return null;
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
  const countries = known.includes(null)
    ? [...known.filter((code) => code !== null), ...(camera.countries ?? [null])]
    : known;
  return (
    countries.length > 0 &&
    countries.every((code) => code !== null && !CAMERA_RESTRICTED_COUNTRIES.has(code.toLowerCase()))
  );
}

/** The most important alert the traveller is approaching, or null. */
function approachingAlert({ connectivity, payload }: GroundMobileSession) {
  const { hazards, mode, settings } = payload.startPackage;
  if (!hazards || !payload.progress || payload.offRoute) return null;
  const { alongMeters: along, speedMps } = payload.progress as unknown as NavProgress;
  const incidents = settings.incidentAlerts && connectivity === "online" ? hazards.incidents : [];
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

/**
 * Brings the alert to show in line with where the traveller was at `fixAtMs`,
 * and speaks each one once. The ledger remembers it whether or not the voice was on, so
 * switching it on does not announce what has been on the screen for a while.
 */
export function followHazards(
  session: GroundMobileSession,
  fixAtMs: number,
  nowMs: number,
): { session: GroundMobileSession; effects: SessionEffect[] } {
  const active = approachingAlert(session);
  const { activeAlert: _previous, ...payload } = session.payload;
  if (!active) return { session: { ...session, payload }, effects: [] };

  const { alert } = active;
  const incident = alert.type === "traffic_incident" ? (alert as IncidentAlert) : null;
  const next: GroundMobileSession = {
    ...session,
    payload: {
      ...payload,
      activeAlert: {
        id: alert.id,
        type: alert.type,
        distanceMeters: active.distanceMeters,
        warn: active.warn,
        ...(incident && { eventType: incident.eventType }),
        ...(incident?.delaySeconds !== undefined && { delaySeconds: incident.delaySeconds }),
      },
    },
  };
  // Not tied to the route: a new one that passes the same place is no news.
  const cueId = `${session.sessionId}:alert:${alert.id}`.slice(0, MAX_CUE_ID_LENGTH);
  const { events } = session.cueLedger;
  // A position from a while ago does not tell how far it is now.
  const late = nowMs - fixAtMs > MAX_CUE_AGE_MS;
  if (late || SILENT_ALERT_TYPES.has(alert.type) || events.includes(cueId))
    return { session: next, effects: [] };

  const text = announcementOf(session, alert, active.distanceMeters);
  return {
    session: {
      ...next,
      cueLedger: { ...session.cueLedger, events: [...events, cueId].slice(-512) },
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
  if (alert.type !== "traffic_incident") return t(LABEL_KEY[alert.type]);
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
  const { activeAlert, startPackage, ...rest } = payload;
  const { hazards } = startPackage;
  return {
    ...rest,
    ...(activeAlert && activeAlert.type !== "traffic_incident" && { activeAlert }),
    startPackage: hazards?.incidents.length
      ? { ...startPackage, hazards: { ...hazards, incidents: [], incidentsComplete: false } }
      : startPackage,
  };
}

/**
 * Whether a closure that appeared after the route was planned lies ahead and
 * the traveller wants to go around it. Only a complete answer can say so.
 */
export function closureAhead(session: GroundMobileSession, nowMs: number): boolean {
  const { startPackage, tickState, offRoute } = session.payload;
  const { hazards, settings } = startPackage;
  const along = alongMeters(session);
  if (!settings.avoidIncidents || along === null || offRoute) return false;
  if (!hazards?.incidentsComplete || !hazards.knownIncidentIds) return false;
  const known = new Set(hazards.knownIncidentIds);
  const closed = (hazards.incidents as unknown as IncidentAlert[]).some(
    ({ id, closesRoad, alongMeters: at }) =>
      closesRoad && !known.has(id) && at > along && at - along <= INCIDENT_LOOKAHEAD_METERS,
  );
  return shouldRerouteForClosure(closed, tickState.lastRerouteAtMs, CLOSURE_REROUTE_WAIT_MS, nowMs);
}
