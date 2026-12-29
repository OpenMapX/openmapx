/**
 * Shared MOTIS `Alert` → canonical {@link ServiceAlert} mapper. Used by both the
 * baseline planning adapter (to attach alerts to itinerary legs) and the
 * realtime provider (stop-alert lookups), so the two can't drift on which
 * fields survive: MOTIS carries `url`, `cause` and TTS text the old per-provider
 * mapper discarded.
 */

import type { Alert, AlertEffect, AlertSeverityLevel } from "@motis-project/motis-client";
import { stableHash } from "./stable-hash.js";
import type { AlertSeverity, ServiceAlert } from "./types/transit.js";

/** Effects that change a trip; most feeds state them but no severity. */
const SERVICE_CHANGES: ReadonlySet<AlertEffect> = new Set<AlertEffect>([
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "SIGNIFICANT_DELAYS",
  "DETOUR",
  "MODIFIED_SERVICE",
  "STOP_MOVED",
]);

export function mapMotisAlertSeverity(
  level?: AlertSeverityLevel,
  effect?: AlertEffect,
): AlertSeverity {
  switch (level) {
    case "SEVERE":
      return "severe";
    case "WARNING":
      return "warning";
    case "INFO":
      return "info";
    default:
      return effect && SERVICE_CHANGES.has(effect) ? "warning" : "info";
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function decodeEntity(entity: string, name: string): string {
  if (!name.startsWith("#")) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
}

/** What a formatting tag leaves in the text. Any other tag stays. */
const TAG_TEXT: Readonly<Record<string, string>> = {
  br: "\n",
  ...Object.fromEntries(
    ["p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6"].flatMap((tag) => [
      [tag, ""],
      [`/${tag}`, "\n\n"],
    ]),
  ),
  ...Object.fromEntries(
    ["a", "b", "i", "u", "em", "strong", "span", "font", "img"].flatMap((tag) => [
      [tag, ""],
      [`/${tag}`, ""],
    ]),
  ),
};

/**
 * An alert's text without the markup some operators publish. Only formatting
 * tags are removed, so that a name in angle brackets ("Laplace <RER>") stays.
 */
function plainText(text: string | undefined): string {
  return (
    (text ?? "")
      // Line breaks wrap the text; only an empty line separates paragraphs.
      .replace(/\s+/g, (space) => (space.split("\n").length > 2 ? "\n\n" : " "))
      .replace(/<(\/?[a-z]+[1-6]?)\b[^<>]*>/gi, (tag, name) => TAG_TEXT[name.toLowerCase()] ?? tag)
      .replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, decodeEntity)
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/**
 * The title and the remaining text. Many feeds leave the title empty or repeat
 * the start of the text there; its first sentence is then the title.
 */
function titleAndText(alert: Alert): { title: string; description?: string } {
  const title = plainText(alert.headerText);
  const text = plainText(alert.descriptionText);
  if (!text.startsWith(title.replace(/…$|\.{3}$/, "").trimEnd())) {
    return { title, description: text || undefined };
  }
  const end = text.search(/(?<=[.!?])\s(?=\p{Lu})|\n/u);
  if (end < 0) return { title: text };
  return { title: text.slice(0, end), description: text.slice(end).trim() };
}

/** Feeds write an open end as the start of the epoch. */
function knownTime(time: string | undefined): string | undefined {
  return time && Date.parse(time) > 0 ? time : undefined;
}

export interface MapMotisAlertOptions {
  /** Prepended to the id seed to namespace ids by source (e.g. "mr:"). */
  idPrefix?: string;
  /** Source ids that produced the alert. */
  providers?: string[];
  affectedRouteIds?: string[];
  affectedStopIds?: string[];
}

export function mapMotisAlert(alert: Alert, opts: MapMotisAlertOptions = {}): ServiceAlert {
  const periods = (alert.impactPeriod ?? []).flatMap((range) => {
    const period = { start: knownTime(range.start), end: knownTime(range.end) };
    return period.start || period.end ? [period] : [];
  });
  const { title, description } = titleAndText(alert);
  // Most feeds give an alert no code. MOTIS repeats it at every departure it
  // concerns, so its content identifies it.
  const id = alert.code ?? stableHash(JSON.stringify([title, description, periods[0]?.start]));

  return {
    id: `${opts.idPrefix ?? ""}${id}`,
    providers: opts.providers ?? [],
    severity: mapMotisAlertSeverity(alert.severityLevel, alert.effect),
    effect: alert.effect ?? alert.effectDetail ?? undefined,
    cause: alert.cause ?? alert.causeDetail ?? undefined,
    title,
    description,
    ttsTitle: plainText(alert.ttsHeaderText) || undefined,
    ttsDescription: plainText(alert.ttsDescriptionText) || undefined,
    url: alert.url || undefined,
    imageUrl: alert.imageUrl || undefined,
    affectedRouteIds: opts.affectedRouteIds ?? [],
    affectedStopIds: opts.affectedStopIds ?? [],
    activePeriods: periods,
  };
}

/** Whether an alert applies at some time between two instants: feeds list planned works for months ahead. */
export function appliesBetween(
  { activePeriods }: Pick<ServiceAlert, "activePeriods">,
  from: number,
  to: number,
): boolean {
  return (
    activePeriods.length === 0 ||
    activePeriods.some(
      ({ start, end }) => (!start || Date.parse(start) <= to) && (!end || Date.parse(end) > from),
    )
  );
}

/** Station boards show service alerts for the next 24 hours. */
export function inStopAlertWindow(alert: ServiceAlert, now: number): boolean {
  return appliesBetween(alert, now, now + 24 * 60 * 60_000);
}
