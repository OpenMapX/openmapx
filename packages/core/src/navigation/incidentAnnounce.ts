import type { IncidentAlert } from "./incidentProjection";

type Translate = (key: string, values?: Record<string, string>) => string;

/** Registry situation types with a label in the `navigation.incidentType` catalog. */
const LABELLED_TYPES = new Set([
  "accident",
  "breakdown",
  "vehicle_hazard",
  "obstruction",
  "fire",
  "works",
  "closure",
  "dimension",
  "access",
  "speed",
  "seasonal_load",
  "weather",
  "surface",
  "driving_condition",
  "hazard",
  "event",
  "operation",
  "fault",
  "incident",
  "chain_control",
  "pass",
  "congestion",
  "other",
]);

/** The incident's type as it is shown and spoken: one that has no label reads as "other". */
export function labelledIncidentType({ eventType }: Pick<IncidentAlert, "eventType">): string {
  return LABELLED_TYPES.has(eventType) ? eventType : "other";
}

/** The `navigation` catalog key naming an incident's type. */
export function incidentTypeLabelKey(alert: Pick<IncidentAlert, "eventType">): string {
  return `incidentType.${labelledIncidentType(alert)}`;
}

/**
 * Builds the spoken announcement for a traffic incident ahead, e.g.
 * "Roadworks ahead in 800 metres". A situation that closes the road appends a
 * "road closed" clause, whatever its type. One that nobody confirmed is said to
 * be a report, and nothing follows from it. Pure: the caller supplies the
 * already-formatted distance + an i18n `t` bound to the `navigation` namespace.
 */
export function formatIncidentAnnouncement(
  alert: Pick<IncidentAlert, "eventType" | "closesRoad" | "unconfirmed">,
  distance: string,
  t: Translate,
): string {
  const type = t(incidentTypeLabelKey(alert));
  if (alert.unconfirmed) return t("incidentReported", { type, distance });
  const base = t("incidentAhead", { type, distance });
  return alert.closesRoad ? `${base}. ${t("incidentRoadClosed")}` : base;
}
