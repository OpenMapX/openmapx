import { parseElapsedDurationSeconds } from "@openmapx/mobility-core/duration";
import { z } from "zod";
import type {
  LocalizedText,
  RoadConditionEvent,
  RoadConditionSchedule,
  RoadConditionValidity,
} from "../types/roadConditions";
import { localDateInZone, roadOccurrenceInstant } from "../utils/wallClock";

/**
 * The host's mirror of the OpenConditions model `Effect`: what a situation
 * does to traffic, one typed rule per effect. The provider sends records 1:1;
 * this module validates each effect at the boundary and answers the questions
 * consumers ask of one: is it in force at an instant, which vehicles does it
 * bind, does it close the road for cars, what speed does it cap.
 *
 * Schemas are open (unknown keys are kept, not rejected) so a producer minor
 * version that adds a field still reads; a kind or field this host does not
 * know fails validation and the effect is replaced by an `unsupported` one,
 * which is restriction evidence: never routed, shown as unsupported.
 */

const TEXT_LIMIT = 4096;

const localizedText = z
  .array(z.object({ lang: z.string().min(1), text: z.string().max(TEXT_LIMIT) }))
  .min(1);
const quantity = z.object({ value: z.number(), unit: z.string().min(1) });

export const roadConditionScheduleSchema = z.object({
  repeatFrequency: z.string().optional(),
  repeatCount: z.number().int().positive().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  duration: z.string().optional(),
  byDay: z.array(z.string()).optional(),
  byMonth: z.array(z.number().int()).optional(),
  byMonthDay: z.array(z.number().int()).optional(),
  exceptDate: z.array(z.string()).optional(),
  scheduleTimezone: z.string().min(1),
});

export const roadConditionValiditySchema = z.object({
  status: z.enum(["planned", "active", "suspended", "ended", "cancelled", "unknown"]),
  start: z.string().optional(),
  end: z.string().optional(),
  estimatedEnd: z.string().optional(),
  periods: z.array(roadConditionScheduleSchema).min(1).optional(),
  exceptions: z.array(roadConditionScheduleSchema).min(1).optional(),
  endedReason: z.string().optional(),
});

export const VEHICLE_CLASSES = [
  "motor_vehicle",
  "car",
  "van",
  "truck",
  "hgv",
  "bus",
  "coach",
  "motorcycle",
  "moped",
  "bicycle",
  "pedestrian",
  "trailer",
  "caravan",
  "agricultural",
  "emergency",
  "taxi",
  "oversize",
  "abnormal_load",
] as const;

const DIMENSIONS = [
  "height",
  "width",
  "length",
  "gross_weight",
  "laden_weight",
  "axle_load",
  "axle_count",
  "trailer_count",
] as const;

const vehicleSelector = z.object({
  class: z.enum(VEHICLE_CLASSES).optional(),
  usage: z.string().optional(),
  fuel: z.string().optional(),
  emission: z.object({ scheme: z.string(), values: z.array(z.string()) }).optional(),
  when: z
    .array(
      z.object({
        dimension: z.enum(DIMENSIONS),
        operator: z.enum(["lt", "lte", "eq", "gte", "gt"]),
        value: quantity,
      }),
    )
    .optional(),
  hazmat: z
    .object({
      adrTunnelCategory: z.string().optional(),
      unClasses: z.array(z.string()).optional(),
      placarded: z.boolean().optional(),
    })
    .optional(),
  hovMin: z.number().int().optional(),
  raw: z.array(z.string()).optional(),
});

/**
 * Which vehicles an effect binds. "all": every vehicle, minus `except`.
 * "classes": the vehicles `include` selects (selectors OR-ed, fields inside
 * one AND-ed), minus `except`. "unknown": the source restricts some vehicles
 * but did not say which.
 */
export const vehicleApplicabilitySchema = z.object({
  kind: z.enum(["all", "classes", "unknown"]),
  include: z.array(vehicleSelector).min(1).optional(),
  except: z.array(vehicleSelector).min(1).optional(),
  raw: z.array(z.string()).optional(),
});

const issue = z.object({
  code: z.string().min(1),
  sourcePath: z.string(),
  sourceText: z.string().max(TEXT_LIMIT).optional(),
});

const common = {
  id: z.string().min(1),
  v: z.number().int().positive(),
  sourceRecordRef: z.string().optional(),
  location: z
    .object({
      geometry: z.unknown().optional(),
      areaDescription: localizedText.optional(),
    })
    .optional(),
  applicability: vehicleApplicabilitySchema,
  direction: z
    .object({
      value: z.string(),
      basis: z.string().optional(),
      compass: z.string().optional(),
      bearingDeg: z.number().optional(),
      loop: z.string().optional(),
      toward: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
  laneScope: z.array(z.object({ index: z.number().int(), type: z.string().optional() })).optional(),
  validity: roadConditionValiditySchema.optional(),
  compliance: z.enum(["mandatory", "advisory", "unknown"]),
  normalization: z.enum(["complete", "partial", "unsupported"]),
  actionStatus: z.string().optional(),
  issues: z.array(issue).min(1).optional(),
};

const LANE_STATUSES = [
  "open",
  "closed",
  "alternating",
  "shift_left",
  "shift_right",
  "merge_left",
  "merge_right",
  "narrowed",
  "contraflow",
] as const;

export const roadConditionEffectSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common,
    kind: z.literal("closure"),
    scope: z.enum([
      "road",
      "carriageway",
      "ramp",
      "junction",
      "bridge",
      "tunnel",
      "sidewalk",
      "cycleway",
      "rest_area",
      "facility",
    ]),
  }),
  z.object({
    ...common,
    kind: z.literal("lane_restriction"),
    lanesTotal: z.number().int().positive().optional(),
    lanesClosed: z.number().int().nonnegative().optional(),
    /** Lanes restricted fully or partially; a closed lane is a restricted one, not every restricted lane is closed. */
    lanesRestricted: z.number().int().nonnegative().optional(),
    /** Lanes that remain fully usable. */
    lanesOperational: z.number().int().nonnegative().optional(),
    lanes: z
      .array(
        z.object({
          index: z.number().int(),
          type: z.string().optional(),
          status: z.enum(LANE_STATUSES),
        }),
      )
      .optional(),
    vehicleImpact: z.string().min(1),
  }),
  z.object({
    ...common,
    kind: z.literal("speed_limit"),
    limit: quantity,
    advisory: z.boolean().optional(),
    displayed: z.boolean().optional(),
  }),
  z.object({
    ...common,
    kind: z.literal("delay"),
    delay: quantity.optional(),
    /** The band a delay falls in where its length is not given (`between_ten_minutes_and_thirty_minutes`, …). */
    delayBand: z.string().min(1).optional(),
    /** How a delay is described where its length is not (`long_delays`, …). */
    delayType: z.string().min(1).optional(),
    queueLength: quantity.optional(),
    los: z.string().optional(),
    capacityRemainingPct: z.number().min(0).max(100).optional(),
  }),
  z.object({
    ...common,
    kind: z.literal("access"),
    mode: z.string().min(1),
    chainLevel: z.enum(["R1", "R2", "R3"]).optional(),
  }),
  z.object({
    ...common,
    kind: z.literal("dimension_limit"),
    dimension: z.enum(DIMENSIONS),
    value: quantity,
    operator: z.enum(["lt", "lte"]),
    meaning: z.enum(["maximum_permitted", "physical_limit"]),
  }),
  z.object({
    ...common,
    kind: z.literal("hazmat"),
    mode: z.enum(["prohibited", "restricted"]),
    adrTunnelCategory: z.enum(["B", "C", "D", "E"]).optional(),
    unClasses: z.array(z.string()).optional(),
  }),
  z.object({
    ...common,
    kind: z.literal("detour"),
    description: localizedText.optional(),
    geometry: z.unknown().optional(),
    signed: z.boolean().optional(),
    via: z
      .array(z.object({ ref: z.string().optional(), name: localizedText.optional() }))
      .optional(),
  }),
  z.object({ ...common, kind: z.literal("contraflow") }),
  z.object({ ...common, kind: z.literal("advisory"), text: localizedText }),
  z.object({ ...common, kind: z.literal("unsupported"), summary: localizedText.optional() }),
]);

export type RoadConditionEffect = z.output<typeof roadConditionEffectSchema>;
export type VehicleApplicability = z.output<typeof vehicleApplicabilitySchema>;

/**
 * An effect the host could not read: kept as `unsupported` restriction
 * evidence, so a rule this host does not understand is never mistaken for
 * the absence of a rule.
 */
function unreadable(raw: unknown, index: number): RoadConditionEffect {
  const id =
    raw !== null && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
      ? (raw as { id: string }).id
      : `effects[${index}]`;
  return {
    id,
    kind: "unsupported",
    v: 1,
    applicability: { kind: "unknown" },
    compliance: "unknown",
    normalization: "unsupported",
    issues: [{ code: "unsupported_type", sourcePath: `effects[${index}]` }],
  };
}

/** Validates a provider's effects; each one that does not read becomes `unsupported`. */
export function readRoadConditionEffects(raw: unknown): RoadConditionEffect[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((effect, i) => {
    const parsed = roadConditionEffectSchema.safeParse(effect);
    return parsed.success ? parsed.data : unreadable(effect, i);
  });
}

/**
 * Restriction evidence: a rule whose vehicles or meaning the source did not
 * fully give. It is shown, never routed, and never widened to all traffic.
 */
export function isRestrictionEvidence(effect: RoadConditionEffect): boolean {
  return effect.applicability.kind === "unknown" || effect.normalization !== "complete";
}

/** An effect that binds some vehicles only, or is a vehicle rule in itself. */
export function isVehicleSpecific(effect: RoadConditionEffect): boolean {
  return (
    effect.kind === "dimension_limit" ||
    effect.kind === "hazmat" ||
    effect.kind === "unsupported" ||
    effect.applicability.kind !== "all"
  );
}

const CAR_CLASSES = new Set(["car", "motor_vehicle"]);
const selectsCars = (selectors: VehicleApplicability["include"]) =>
  selectors?.some(
    (s) =>
      s.class !== undefined &&
      CAR_CLASSES.has(s.class) &&
      Object.keys(s).every((k) => k === "class" || k === "raw"),
  ) ?? false;
/**
 * Whether an exception could spare an ordinary car: it names cars, or names
 * no class and selects by what a vehicle is (weight, fuel, occupancy), which
 * a car may meet. An exception by usage alone (emergency services, residents,
 * deliveries) excepts a purpose, not cars, so through traffic stays closed.
 */
const sparesCars = (s: NonNullable<VehicleApplicability["except"]>[number]) =>
  s.class !== undefined
    ? CAR_CLASSES.has(s.class)
    : Object.keys(s).some((k) => k !== "usage" && k !== "raw");
const excludesCars = (selectors: VehicleApplicability["except"]) =>
  selectors?.some(sparesCars) ?? false;

/**
 * Whether an effect binds every passenger car: all vehicles, or a class
 * selection naming cars unconditionally, and no exception that could spare a
 * car. OpenConditions' Valhalla exclusions decide the same.
 */
export function bindsEveryCar(applicability: VehicleApplicability): boolean {
  if (applicability.kind === "unknown") return false;
  if (excludesCars(applicability.except)) return false;
  return applicability.kind === "all" || selectsCars(applicability.include);
}

/** Closure scopes that close no part of the carriageway cars drive on. */
const NON_CARRIAGEWAY_SCOPES = new Set(["sidewalk", "cycleway", "rest_area", "facility"]);

/**
 * Whether an effect closes the road to passenger cars: a closure of a
 * carriageway element, or every lane closed, binding every car, fully read.
 */
export function closesRoadForCars(effect: RoadConditionEffect): boolean {
  if (isRestrictionEvidence(effect) || !bindsEveryCar(effect.applicability)) return false;
  if (effect.kind === "closure") return !NON_CARRIAGEWAY_SCOPES.has(effect.scope);
  return effect.kind === "lane_restriction" && effect.vehicleImpact === "all_lanes_closed";
}

/** Exceptions that let a car in to reach a place on the road ("Anlieger frei"). */
const LOCAL_ACCESS_USAGES = new Set(["local_access", "residents"]);

/**
 * Whether an effect closes the road to through traffic but excepts local
 * access: a route may still start or end on it, or pass it to reach a place
 * only reachable through it.
 */
export function isLocalAccessClosure(effect: RoadConditionEffect): boolean {
  if (!closesRoadForCars(effect)) return false;
  return (
    effect.applicability.except?.some(
      (s) =>
        s.usage !== undefined &&
        LOCAL_ACCESS_USAGES.has(s.usage) &&
        Object.keys(s).every((k) => k === "usage" || k === "raw"),
    ) ?? false
  );
}

/** The speed an effect caps every car to, in km/h; undefined when it caps none. */
export function speedCapKph(effect: RoadConditionEffect): number | undefined {
  if (effect.kind !== "speed_limit" || effect.advisory === true) return undefined;
  if (isRestrictionEvidence(effect) || !bindsEveryCar(effect.applicability)) return undefined;
  return effect.limit.unit === "km/h" ? effect.limit.value : undefined;
}

const MS_PER_DAY = 86_400_000;
// Integer UTC day number for 0000-01-01 (lower bound of 4-digit YYYY-MM-DD dates).
const MIN_ISO_YEAR_DAY = -719_528;
const HH_MM_PATTERN = /^(\d{1,2}):(\d{2})/;

function parseHhMm(s: string | undefined): number | null {
  if (!s) return null;
  const m = HH_MM_PATTERN.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const ICAL_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function iCalDayBit(code: string): number {
  switch (code) {
    case "SU":
      return 1 << 0;
    case "MO":
      return 1 << 1;
    case "TU":
      return 1 << 2;
    case "WE":
      return 1 << 3;
    case "TH":
      return 1 << 4;
    case "FR":
      return 1 << 5;
    case "SA":
      return 1 << 6;
    default:
      return 0;
  }
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * Parses the leading `YYYY-MM-DD` calendar date of `value` into an integer UTC
 * day number (days since 1970-01-01), or `null` if the prefix is not a valid
 * Gregorian calendar date in `0000-01-01..9999-12-31`.
 */
function parseIsoCalendarDay(value: string): number | null {
  if (value.length < 10 || value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) {
    return null;
  }
  const y0 = value.charCodeAt(0) - 48;
  const y1 = value.charCodeAt(1) - 48;
  const y2 = value.charCodeAt(2) - 48;
  const y3 = value.charCodeAt(3) - 48;
  const m0 = value.charCodeAt(5) - 48;
  const m1 = value.charCodeAt(6) - 48;
  const d0 = value.charCodeAt(8) - 48;
  const d1 = value.charCodeAt(9) - 48;
  if (
    y0 < 0 ||
    y0 > 9 ||
    y1 < 0 ||
    y1 > 9 ||
    y2 < 0 ||
    y2 > 9 ||
    y3 < 0 ||
    y3 > 9 ||
    m0 < 0 ||
    m0 > 9 ||
    m1 < 0 ||
    m1 > 9 ||
    d0 < 0 ||
    d0 > 9 ||
    d1 < 0 ||
    d1 > 9
  ) {
    return null;
  }
  const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  const month = m0 * 10 + m1;
  const day = d0 * 10 + d1;
  if (month < 1 || month > 12 || day < 1) return null;
  let maxDay = 31;
  if (month === 2) {
    maxDay = isLeapYear(year) ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDay = 30;
  }
  if (day > maxDay) return null;

  // Howard Hinnant's civil-from-days inverse: days since 1970-01-01.
  const yr = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

/** Formats an integer UTC day number (days since 1970-01-01) as `YYYY-MM-DD`. */
function formatUtcDay(dayNumber: number): string {
  const z = dayNumber + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const year = y + (m <= 2 ? 1 : 0);
  const yearStr = year < 1000 ? String(year).padStart(4, "0") : String(year);
  const monthStr = m < 10 ? `0${m}` : String(m);
  const dayStr = d < 10 ? `0${d}` : String(d);
  return `${yearStr}-${monthStr}-${dayStr}`;
}

/** iCal weekday code for a local "YYYY-MM-DD" date (UTC-parsed -> calendar day). */
function iCalDayOf(localDate: string): string | undefined {
  const d = new Date(`${localDate}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? undefined : ICAL_DAY[d.getUTCDay()];
}

function addDaysLocal(localDate: string, delta: number): string {
  const d = new Date(`${localDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** Elapsed duration -> milliseconds, retaining null for the schedule fallback. */
function durationToMs(iso: string | undefined): number | null {
  const weeks = /^P(\d+)W(\d+D)?(T.*)?$/.exec(iso ?? "");
  if (weeks)
    iso = `P${Number(weeks[1]) * 7 + Number(weeks[2]?.slice(0, -1) ?? 0)}D${weeks[3] ?? ""}`;
  const seconds = parseElapsedDurationSeconds(iso);
  if (seconds === undefined) return null;
  const milliseconds = seconds * 1000;
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

/** Length of each occurrence: explicit `duration`, else endTime - startTime
 * (overnight-aware), else the whole day. */
function occurrenceDurationMs(schedule: RoadConditionSchedule): number {
  const explicit = durationToMs(schedule.duration);
  if (explicit != null) return explicit;
  const s = parseHhMm(schedule.startTime);
  const e = parseHhMm(schedule.endTime);
  if (s != null && e != null) {
    let mins = e - s;
    if (mins <= 0) mins += 24 * 60;
    return mins * 60_000;
  }
  return 24 * 3_600 * 1_000;
}

/** Whether the recurrence has an occurrence STARTING on local date `d`. */
function occurrenceStartsOn(schedule: RoadConditionSchedule, d: string): boolean {
  if (schedule.byMonth?.length && !schedule.byMonth.includes(Number(d.slice(5, 7)))) return false;
  if (schedule.byMonthDay?.length && !schedule.byMonthDay.includes(Number(d.slice(8, 10))))
    return false;
  if (schedule.startDate && d < schedule.startDate.slice(0, 10)) return false;
  if (schedule.endDate && d > schedule.endDate.slice(0, 10)) return false;
  if (schedule.exceptDate?.some((x) => x.slice(0, 10) === d)) return false;
  if (schedule.byDay && schedule.byDay.length > 0) {
    const ical = iCalDayOf(d);
    if (!ical || !schedule.byDay.includes(ical)) return false;
  }
  return true;
}

// A DATEX suffix describes the local wall clock at publication. The named
// schedule zone determines the offset on the day the vehicle crosses.
function wallTime(value: string) {
  const match = /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(
    value.trim(),
  );
  if (!match?.[1] || Number(match[1]) > 23) return null;
  return [match[1].padStart(2, "0"), match[2], match[3] ?? "00"].join(":");
}

function recurrenceDays(rule: RoadConditionSchedule) {
  const frequency = rule.repeatFrequency ?? "P1D";
  const ms = durationToMs(frequency);
  if (!ms || !Number.isSafeInteger(ms) || ms % MS_PER_DAY !== 0) return null;
  const interval = ms / MS_PER_DAY;
  const weekly = /^P\d+W$/.test(frequency) && Boolean(rule.byDay?.length);
  if ((interval === 1 || (weekly && interval === 7)) && rule.repeatCount === undefined)
    return () => true;
  const first = rule.startDate ? parseIsoCalendarDay(rule.startDate) : null;
  if (first === null) return null;
  // Day zero is Thursday. Start the first week on its preceding Monday.
  const anchor = weekly ? first - ((((first + 3) % 7) + 7) % 7) : first;
  const inCycle = (day: number) => day >= first && (day - anchor) % interval < (weekly ? 7 : 1);
  let cursor = first;
  let remaining = rule.repeatCount;
  let last = Infinity;
  return (day: number) => {
    if (!inCycle(day) || day > last) return false;
    if (remaining === undefined) return true;
    // Count only starts surviving exclusions, even for an overnight period.
    while (cursor <= day && remaining > 0) {
      if (inCycle(cursor) && occurrenceStartsOn(rule, formatUtcDay(cursor)) && --remaining === 0)
        last = cursor;
      cursor++;
    }
    return day <= last;
  };
}

// Calendar-filtered counts require a scan from the first possible start.
// Bound work on untrusted input and flag longer counted windows as incomplete.
const MAX_COUNT_DAYS = 3660;

/** A one-off DATEX period names the same first and last local start date. */
function singleStartDate(rule: RoadConditionSchedule) {
  const first = rule.startDate?.slice(0, 10);
  return first && first === rule.endDate?.slice(0, 10) && parseIsoCalendarDay(first) !== null
    ? first
    : undefined;
}

/** Reject unsupported planning windows before relying on any of their exclusions. */
export function canEvaluateSchedule(rule: RoadConditionSchedule, through: Date): boolean {
  if (
    !wallTime(rule.startTime ?? "00:00") ||
    (rule.duration === undefined &&
      rule.endTime !== undefined &&
      !wallTime(rule.endTime) &&
      !/^24:00(?::00)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(rule.endTime)) ||
    (rule.duration !== undefined && durationToMs(rule.duration) === null) ||
    !recurrenceDays(rule)
  )
    return false;
  try {
    const day = parseIsoCalendarDay(localDateInZone(through, rule.scheduleTimezone));
    if (singleStartDate(rule)) return true;
    // Leave room for an offset change in the bounded recurrence search.
    if (occurrenceDurationMs(rule) > 365 * MS_PER_DAY) return false;
    const first = rule.startDate && parseIsoCalendarDay(rule.startDate);
    return (
      rule.repeatCount === undefined ||
      (day !== null && typeof first === "number" && day - first <= MAX_COUNT_DAYS)
    );
  } catch {
    return false;
  }
}

/**
 * Whether the instant `at` falls inside an occurrence of a schema.org-shaped
 * `Schedule`, evaluated in the schedule's OWN `scheduleTimezone` (DST-correct).
 * Each occurrence starts at `startTime` (local) on a qualifying date and lasts
 * `occurrenceDurationMs`. Check a single known start directly. The search
 * for recurring starts looks back at most one year.
 */
export function scheduleOccursAt(schedule: RoadConditionSchedule, at: Date): boolean {
  const tz = schedule.scheduleTimezone;
  const startTime = wallTime(schedule.startTime ?? "00:00");
  const inCycle = recurrenceDays(schedule);
  if (!startTime || !inCycle) return false;
  const durMs = occurrenceDurationMs(schedule);
  const atLocalDate = localDateInZone(at, tz);
  const single = singleStartDate(schedule);
  if (single) {
    if (!occurrenceStartsOn(schedule, single) || !inCycle(Date.parse(single) / MS_PER_DAY))
      return false;
    const start = roadOccurrenceInstant(tz, `${single}T${startTime}`);
    if (!start) return false;
    const elapsed = at.getTime() - start.getTime();
    return elapsed >= 0 && elapsed < durMs;
  }
  const lookbackDays = Math.min(366, Math.ceil(durMs / MS_PER_DAY) + 1);
  const atMs = at.getTime();
  const atDay = parseIsoCalendarDay(atLocalDate);
  if (
    schedule.repeatCount !== undefined &&
    atDay !== null &&
    atDay - (parseIsoCalendarDay(schedule.startDate ?? "") ?? atDay) > MAX_COUNT_DAYS
  )
    return false;
  if (atDay === null || atDay - lookbackDays < MIN_ISO_YEAR_DAY) {
    for (let back = 0; back <= lookbackDays; back++) {
      const startDate = addDaysLocal(atLocalDate, -back);
      if (!occurrenceStartsOn(schedule, startDate) || !inCycle(Date.parse(startDate) / MS_PER_DAY))
        continue;
      const start = roadOccurrenceInstant(tz, `${startDate}T${startTime}`);
      if (!start) continue;
      const startMs = start.getTime();
      if (atMs >= startMs && atMs < startMs + durMs) return true;
    }
    return false;
  }

  let minDay = atDay - lookbackDays;
  let maxDay = atDay;

  let startFallbackPrefix: string | null = null;
  if (schedule.startDate) {
    const startDay = parseIsoCalendarDay(schedule.startDate);
    if (startDay !== null) {
      if (startDay > minDay) minDay = startDay;
    } else {
      startFallbackPrefix = schedule.startDate.slice(0, 10);
    }
  }

  let endFallbackPrefix: string | null = null;
  if (schedule.endDate) {
    const endDay = parseIsoCalendarDay(schedule.endDate);
    if (endDay !== null) {
      if (endDay < maxDay) maxDay = endDay;
    } else {
      endFallbackPrefix = schedule.endDate.slice(0, 10);
    }
  }

  if (minDay > maxDay) return false;

  let byDayMask = 0x7f;
  if (schedule.byDay && schedule.byDay.length > 0) {
    byDayMask = 0;
    for (let i = 0; i < schedule.byDay.length; i++) {
      byDayMask |= iCalDayBit(schedule.byDay[i] ?? "");
    }
    if (byDayMask === 0) return false;
  }

  let singleExceptDay: number | null = null;
  let exceptDaySet: Set<number> | null = null;
  if (schedule.exceptDate && schedule.exceptDate.length > 0) {
    if (schedule.exceptDate.length === 1) {
      singleExceptDay = parseIsoCalendarDay(schedule.exceptDate[0] ?? "");
    } else {
      exceptDaySet = new Set<number>();
      for (let i = 0; i < schedule.exceptDate.length; i++) {
        const exDay = parseIsoCalendarDay(schedule.exceptDate[i] ?? "");
        if (exDay !== null) exceptDaySet.add(exDay);
      }
    }
  }

  for (let day = maxDay; day >= minDay; day--) {
    if (byDayMask !== 0x7f) {
      const dow = (((day + 4) % 7) + 7) % 7;
      if ((byDayMask & (1 << dow)) === 0) continue;
    }
    if (singleExceptDay !== null && day === singleExceptDay) continue;
    if (exceptDaySet?.has(day)) continue;

    const startDate = formatUtcDay(day);
    if (!inCycle(day)) continue;
    if (schedule.byMonth?.length && !schedule.byMonth.includes(Number(startDate.slice(5, 7))))
      continue;
    if (
      schedule.byMonthDay?.length &&
      !schedule.byMonthDay.includes(Number(startDate.slice(8, 10)))
    )
      continue;
    if (startFallbackPrefix !== null && startDate < startFallbackPrefix) continue;
    if (endFallbackPrefix !== null && startDate > endFallbackPrefix) continue;

    const start = roadOccurrenceInstant(tz, `${startDate}T${startTime}`);
    if (!start) continue;
    const startMs = start.getTime();
    if (atMs >= startMs && atMs < startMs + durMs) return true;
  }
  return false;
}

/**
 * Whether a validity's window holds at `at`, whatever its lifecycle: inside
 * its declared bounds `[start, end)` (unbounded when absent; the end itself
 * is past, as OpenConditions decides), inside one of
 * its periods when it has any, and inside none of its exceptions.
 */
export function validityWindowHoldsAt(validity: Partial<RoadConditionValidity>, at: Date): boolean {
  const t = at.getTime();
  if (validity.start && t < Date.parse(validity.start)) return false;
  if (validity.end && t >= Date.parse(validity.end)) return false;
  const periods = validity.periods;
  if (periods) {
    let matched = false;
    for (let i = 0; i < periods.length; i++) {
      const period = periods[i];
      if (period && scheduleOccursAt(period, at)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  const exceptions = validity.exceptions;
  if (exceptions) {
    for (let i = 0; i < exceptions.length; i++) {
      const exception = exceptions[i];
      if (exception && scheduleOccursAt(exception, at)) return false;
    }
  }
  return true;
}

/**
 * Whether a validity declares a start still ahead of the wall clock `now`:
 * a record announced for later, which its publisher has rightly not
 * activated yet.
 */
function startsAfter(
  validity: Pick<RoadConditionValidity, "start">,
  now: Date | undefined,
): boolean {
  if (now === undefined || validity.start === undefined) return false;
  const start = Date.parse(validity.start);
  return Number.isFinite(start) && start > now.getTime();
}

/**
 * Whether a declared lifecycle leaves the window to decide when a record is
 * in force. `active` does; so does `planned` when the window declares a start
 * still ahead of the wall clock `now`: a trip at a later instant inside that
 * window meets the record its publisher will activate by then. A planned
 * record whose start has passed, or that declares none, is not in force; nor
 * is a suspended one, an ended or cancelled one, or one of unknown status.
 * Without `now`, only `active` does, as OpenConditions decides for the
 * current state.
 */
export function lifecycleInForce(
  validity: Pick<RoadConditionValidity, "status" | "start">,
  now?: Date,
): boolean {
  if (validity.status === "active") return true;
  return validity.status === "planned" && startsAfter(validity, now);
}

/** Whether a validity holds at `at`: a lifecycle in force (see `lifecycleInForce`), inside its window. */
export function validityHoldsAt(validity: RoadConditionValidity, at: Date, now?: Date): boolean {
  return lifecycleInForce(validity, now) && validityWindowHoldsAt(validity, at);
}

/**
 * Operator action statuses under which the action is not in place, by DATEX
 * `OperatorActionStatusEnum`: requested but neither approved nor acted on,
 * approved but not yet implemented, or rejected. An action whose termination
 * is requested or under way is still in place.
 */
const ACTIONS_NOT_IN_PLACE = new Set(["requested", "approved", "rejected"]);

/** Whether the operator action an effect states, if it states one, is in place. */
export function actionInPlace(effect: Pick<RoadConditionEffect, "actionStatus">): boolean {
  return effect.actionStatus === undefined || !ACTIONS_NOT_IN_PLACE.has(effect.actionStatus);
}

/**
 * Whether the operator action an effect states counts for an instant inside
 * its window: in place, or `approved` with a declared start still ahead of
 * the wall clock `now`, which its operator will implement by then. A
 * requested or rejected action never counts, nor an approved one whose start
 * has passed or that declares none.
 */
export function actionInForce(
  effect: Pick<RoadConditionEffect, "actionStatus">,
  validity: Pick<RoadConditionValidity, "start">,
  now?: Date,
): boolean {
  return (
    actionInPlace(effect) || (effect.actionStatus === "approved" && startsAfter(validity, now))
  );
}

/** Issue codes that leave an effect's time window unknown, so it is never in force. */
const TEMPORAL_ISSUES = new Set(["invalid_window", "unsupported_schedule", "unsupported_status"]);

/** The validity an effect is evaluated against: its own, else its situation's. */
export function effectValidity(
  event: Pick<RoadConditionEvent, "validity">,
  effect: RoadConditionEffect,
): RoadConditionValidity {
  return effect.validity ?? event.validity;
}

/**
 * Whether an effect of `event` may be in force at all, whatever the instant:
 * its lifecycle is in force (`lifecycleInForce`), the operator action it
 * states counts (`actionInForce`), and its window could be read. `now` is
 * the wall clock a planned or approved start is weighed against; without
 * it, only an active lifecycle and an action in place count.
 */
export function effectStatusInForce(
  event: Pick<RoadConditionEvent, "validity">,
  effect: RoadConditionEffect,
  now?: Date,
): boolean {
  const validity = effectValidity(event, effect);
  return (
    lifecycleInForce(validity, now) &&
    actionInForce(effect, validity, now) &&
    !effect.issues?.some((issue) => TEMPORAL_ISSUES.has(issue.code))
  );
}

/**
 * Whether an effect of `event` is in force at `at`, judged at the wall clock
 * `now`: in force by its status (`effectStatusInForce`) and inside its
 * window. Only such an effect closes a road, caps its speed or delays
 * traffic. A trip planned for later passes the travel instant as `at` and
 * the present as `now`.
 */
export function effectInForceAt(
  event: Pick<RoadConditionEvent, "validity">,
  effect: RoadConditionEffect,
  at: Date,
  now?: Date,
): boolean {
  return (
    effectStatusInForce(event, effect, now) &&
    validityWindowHoldsAt(effectValidity(event, effect), at)
  );
}

/**
 * The text to show for `locale`: the entry in that language, else in its
 * base language, else the publisher's own (the first).
 */
export function localizedTextFor(
  text: LocalizedText | undefined,
  locale: string,
): string | undefined {
  const [first] = text ?? [];
  if (!text || !first) return undefined;
  const lang = locale.toLowerCase();
  const base = lang.split("-")[0];
  return (
    text.find((t) => t.lang.toLowerCase() === lang)?.text ??
    text.find((t) => t.lang.toLowerCase().split("-")[0] === base)?.text ??
    first.text
  );
}
