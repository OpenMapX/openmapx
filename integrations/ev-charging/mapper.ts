import { resolveBrandByName } from "@openmapx/brands";
import {
  type DataSourceBranding,
  type DataSourceDetail,
  type DataSourceDetailSection,
  type DataSourceResult,
  gapFillBranding,
  isoWithOffsetInZone,
  isSafeHttpUrl,
  itemAt,
  type OsmIdentity,
  tzOffsetMinutes,
  validObservedAt,
  withBrandingContributors,
} from "@openmapx/core";
import { siteAttributions } from "@openmapx/integration-framework";
import {
  type I18nToken,
  money,
  sharedT,
  type Translatable,
  token,
  vocabularyLabels,
  wallClock,
} from "@openmapx/integration-framework/strings";
import {
  availabilityOf,
  type ChargingConnector,
  type ChargingSite,
  type EnergyMix,
  type EnergyTariff,
  type EnergyTariffRestrictions,
  type EvseStatus,
  freshEvseStatus,
} from "@openmapx/mobility-core/ev-charging";
import strings from "./strings/en.json" with { type: "json" };

type Row = [I18nToken, Translatable | Translatable[]];
type TariffElement = EnergyTariff["elements"][number];
type Component = TariffElement["components"][number];
type Day = NonNullable<EnergyTariffRestrictions["days"]>[number];

/** Every connector standard the strings label; any other is shown as it is written. */
const LABELLED_STANDARDS = new Set(Object.keys(strings.connector));

/** The codes of these vocabularies the strings label; any other is shown in words. */
const PARKING_RESTRICTIONS = new Set(Object.keys(strings.parkingRestriction));
const PARKING_TYPES = new Set(Object.keys(strings.parkingType));
const ENERGY_SOURCES = new Set(Object.keys(strings.energySource));
const ENERGY_IMPACTS = new Set(Object.keys(strings.energyImpact));
const BOOKINGS = new Set(Object.keys(strings.qualifier.booking));

const WEEK: readonly Day[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

/** A charge point that is there and works, whether or not a vehicle is at it. */
const USABLE: ReadonlySet<EvseStatus> = new Set([
  "available",
  "charging",
  "occupied",
  "reserved",
  "blocked",
]);
const OUT_OF_SERVICE: ReadonlySet<EvseStatus> = new Set(["out_of_order", "inoperative"]);

/** The order connector rows of one standard and power are listed in; a row without a status comes last. */
const STATUS_ORDER: readonly EvseStatus[] = [
  "available",
  "charging",
  "occupied",
  "reserved",
  "blocked",
  "out_of_order",
  "inoperative",
  "planned",
  "removed",
  "unknown",
];

/** How the place panel colours a connector row's status. */
type StatusKind = "available" | "busy" | "out" | "planned" | "unknown";

const STATUS_KIND: Readonly<Record<EvseStatus, StatusKind>> = {
  available: "available",
  charging: "busy",
  occupied: "busy",
  reserved: "busy",
  blocked: "busy",
  out_of_order: "out",
  inoperative: "out",
  removed: "out",
  planned: "planned",
  unknown: "unknown",
};

const AUDIENCE_TOKEN: Partial<Record<NonNullable<ChargingSite["audience"]>, I18nToken>> = {
  public: sharedT.value.public,
  customers: sharedT.value.customers,
  permit: sharedT.value.permit,
  private: sharedT.value.private,
  restricted: token("value.restricted"),
};

/** The marker colour, by the fastest connector. */
function variantFromPower(max: number): string {
  if (max === 0) return "unknown";
  if (max <= 22) return "slow";
  if (max <= 100) return "fast";
  return "ultra-rapid";
}

/**
 * Whether a site is out of service: closed, or every charge point a fresh
 * reading speaks for is out of order or inoperative. A stale reading says
 * nothing either way.
 */
export function outOfService(site: ChargingSite): boolean {
  if (site.closed) return true;
  let known = 0;
  for (const evse of site.evses) {
    const status = freshEvseStatus(evse)?.status;
    if (status === undefined) continue;
    if (!OUT_OF_SERVICE.has(status)) return false;
    known++;
  }
  return known > 0;
}

function standardToken(standard: string): I18nToken {
  return LABELLED_STANDARDS.has(standard)
    ? token(`connector.${standard}`)
    : token("literal", { value: standard.replaceAll("_", " ") });
}

/** The parts as one token, each after the last, so any count reads as a list. */
function joinParts(parts: Translatable[], key = "join"): Translatable | undefined {
  let joined: Translatable | undefined;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part === undefined) continue;
    joined = joined === undefined ? part : token(key, { head: part, tail: joined });
  }
  return joined;
}

function summaryFrom(
  count: number,
  standards: readonly string[] | undefined,
  power: number,
): I18nToken | undefined {
  let types: Translatable | undefined;
  if (standards !== undefined) {
    types =
      standards.length === 1 && standards[0] !== undefined
        ? standardToken(standards[0])
        : joinParts(standards.map(standardToken));
  }
  if (count > 0 && types !== undefined) {
    return power > 0
      ? token("summary.connectorsTypedPower", { count, types, power })
      : token("summary.connectorsTyped", { count, types });
  }
  if (count > 0) {
    return power > 0
      ? token("summary.connectorsCountPower", { count, power })
      : token("summary.connectorsCount", { count });
  }
  return power > 0 ? token("summary.powerKw", { power }) : undefined;
}

/**
 * The brand's or operator's catalogued logo, gap-filled from a plain-name
 * match. Feeds publish a name and no Wikidata identity, so the match is exact
 * and scoped to charging stations in the site's country; an ambiguous name
 * gives no logo rather than a wrong one.
 */
function siteBranding(site: ChargingSite): DataSourceBranding | undefined {
  const name = site.brand ?? site.operator?.name;
  if (!name) return undefined;
  const entry = resolveBrandByName(name, {
    tagSet: "amenity=charging_station",
    country: site.country,
  });
  return gapFillBranding(undefined, undefined, () => entry);
}

/** A site's title when its sources name it nothing. */
function fallbackNameOf(site: ChargingSite): { fallbackName?: I18nToken } {
  return site.name ? {} : { fallbackName: token("siteFallbackName") };
}

function siteIdentity(site: ChargingSite): OsmIdentity | undefined {
  const operator = site.operator?.name;
  const brand = site.brand ?? operator;
  if (!operator && !brand) return undefined;
  return { ...(operator ? { operator } : {}), ...(brand ? { brand } : {}) };
}

export function mapChargingSiteToResult(site: ChargingSite): DataSourceResult {
  let maxPowerKw = 0;
  let connectorCount = 0;
  let standards: string[] | undefined;
  let seenStandards: Set<string> | undefined;
  let knownStatusCount = 0;
  let allKnownOutOfService = true;
  let hasUsable = false;
  let available = 0;
  let totalLive = 0;

  for (const evse of site.evses) {
    const fresh = freshEvseStatus(evse);
    if (fresh !== undefined) {
      const status = fresh.status;
      knownStatusCount++;
      if (!OUT_OF_SERVICE.has(status)) allKnownOutOfService = false;
      if (USABLE.has(status)) hasUsable = true;
      totalLive += evse.quantity;
      if (status === "available") available += evse.quantity;
    }
    for (const connector of evse.connectors) {
      connectorCount += evse.quantity;
      if (connector.maxPowerKw && connector.maxPowerKw > maxPowerKw) {
        maxPowerKw = connector.maxPowerKw;
      }
      const std = connector.standard;
      if (std !== "UNKNOWN") {
        if (standards === undefined) {
          standards = [std];
        } else if (standards.length === 1) {
          if (standards[0] !== std) standards.push(std);
        } else if (standards.length <= 4) {
          if (!standards.includes(std)) standards.push(std);
        } else {
          if (seenStandards === undefined) seenStandards = new Set(standards);
          if (!seenStandards.has(std)) {
            seenStandards.add(std);
            standards.push(std);
          }
        }
      }
    }
  }

  const hasAvailability = totalLive > 0;
  const sortValues: Record<string, number> | undefined =
    maxPowerKw > 0 && hasAvailability
      ? { powerKw: maxPowerKw, available }
      : maxPowerKw > 0
        ? { powerKw: maxPowerKw }
        : hasAvailability
          ? { available }
          : undefined;
  const isOutOfService = site.closed || (knownStatusCount > 0 && allKnownOutOfService);
  const status = isOutOfService
    ? "non-operational"
    : site.planned
      ? "planned"
      : hasUsable
        ? "operational"
        : "unknown";

  const result: DataSourceResult = {
    id: site.id,
    name: site.name,
    ...fallbackNameOf(site),
    coordinates: site.coordinates,
    source: site.sources[0] ?? "unknown",
    sources: [...site.sources],
    contributors: siteAttributions([site]),
    variant: variantFromPower(maxPowerKw),
    status,
    ...(hasAvailability ? { availability: { available, total: totalLive } } : {}),
    summary: summaryFrom(connectorCount, standards, maxPowerKw),
    operator: site.operator?.name,
    sortValues,
  };
  const branding = siteBranding(site);
  if (branding) result.branding = branding;
  return withBrandingContributors(result);
}

interface ConnectorGroup {
  standard: string;
  current?: "ac" | "dc";
  powerKw?: number;
  status?: EvseStatus;
  quantity: number;
}

/** A connector's own fresh status, else its charge point's; a stale one is none. */
function connectorStatus(
  connector: ChargingConnector,
  evseStatus: EvseStatus | undefined,
): EvseStatus | undefined {
  if (connector.status !== undefined && !connector.stale) return connector.status;
  return evseStatus;
}

/** One group per standard, current, power and status, fastest first. */
function connectorGroups(site: ChargingSite): ConnectorGroup[] {
  const groups = new Map<string, ConnectorGroup>();
  for (const evse of site.evses) {
    const own = evse.quantity > 1 || evse.stale ? undefined : evse.status;
    const evseStatus = own ?? (evse.lifecycle === "planned" ? "planned" : undefined);
    for (const connector of evse.connectors) {
      const status = connectorStatus(connector, evseStatus);
      const key = [connector.standard, connector.current, connector.maxPowerKw, status].join("|");
      const group = groups.get(key);
      if (group) {
        group.quantity += evse.quantity;
        continue;
      }
      groups.set(key, {
        standard: connector.standard,
        ...(connector.current ? { current: connector.current } : {}),
        ...(connector.maxPowerKw ? { powerKw: connector.maxPowerKw } : {}),
        ...(status ? { status } : {}),
        quantity: evse.quantity,
      });
    }
  }
  const rank = (status: EvseStatus | undefined) =>
    status === undefined ? STATUS_ORDER.length : STATUS_ORDER.indexOf(status);
  return [...groups.values()]
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const power = (b.group.powerKw ?? 0) - (a.group.powerKw ?? 0);
      if (power !== 0) return power;
      if (a.group.standard !== b.group.standard) return a.index - b.index;
      return rank(a.group.status) - rank(b.group.status) || a.index - b.index;
    })
    .map(({ group }) => group);
}

function connectorsSection(site: ChargingSite): DataSourceDetailSection | null {
  const groups = connectorGroups(site);
  if (groups.length === 0) return null;
  const availability = availabilityOf(site);
  return {
    title: token("section.connectors"),
    ...(availability
      ? {
          caption: token("availability", {
            available: availability.available,
            total: availability.total,
          }),
          captionTimestamp: validObservedAt(availability.updatedAt),
        }
      : {}),
    type: "table",
    rowLayout: "connector",
    columns: [
      sharedT.row.type,
      token("column.power"),
      token("column.current"),
      token("column.qty"),
      sharedT.row.status,
    ],
    rows: groups.map((group): [Translatable, Translatable, Translatable, ...Translatable[]] => [
      standardToken(group.standard),
      group.powerKw ? token("summary.powerKw", { power: group.powerKw }) : "-",
      group.current ? token(`current.${group.current}`) : "-",
      group.quantity,
      group.status ? token(`status.${group.status}`) : "",
      group.status ? STATUS_KIND[group.status] : "unknown",
    ]),
    sectionIcon: "bolt",
  };
}

/** A code no catalog names, in words: "drive_through" as "drive through". */
function literal(code: string): I18nToken {
  return token("literal", { value: code.replaceAll("_", " ") });
}

/**
 * Who may park at the charge points, each restriction once: a restriction
 * only some charge points have says so.
 */
function parkingRestrictions(site: ChargingSite): Translatable[] {
  const restrictions = [...new Set(site.evses.flatMap((evse) => evse.parkingRestrictions))];
  return restrictions.map((restriction) => {
    const label = PARKING_RESTRICTIONS.has(restriction)
      ? token(`parkingRestriction.${restriction}`)
      : literal(restriction);
    return site.evses.every((evse) => evse.parkingRestrictions.includes(restriction))
      ? label
      : token("parkingRestrictionSome", { restriction: label });
  });
}

function usageSection(site: ChargingSite): DataSourceDetailSection | null {
  const rows: Row[] = [];
  const audience = site.audience && AUDIENCE_TOKEN[site.audience];
  if (audience) rows.push([sharedT.row.access, audience]);
  const payment = vocabularyLabels("payment", site.payment);
  if (payment.length > 0) rows.push([token("row.payment"), payment]);
  const authentication = vocabularyLabels("authentication", site.authentication);
  if (authentication.length > 0) rows.push([token("row.authentication"), authentication]);
  const restrictions = parkingRestrictions(site);
  if (restrictions.length > 0) rows.push([token("row.parkingRestrictions"), restrictions]);
  // Whether one may charge while the site is closed matters only where it closes.
  if (site.chargingWhenClosed !== undefined && site.openingHours && site.openingHours !== "24/7") {
    rows.push([
      token("row.whenClosed"),
      token(site.chargingWhenClosed ? "value.chargingWhenClosed" : "value.noChargingWhenClosed"),
    ]);
  }
  if (rows.length === 0) return null;
  return { title: token("section.usage"), type: "table", rows, sectionIcon: "payments" };
}

/** Where vehicles stand while they charge, and what is at or near the site. */
function siteSection(site: ChargingSite): DataSourceDetailSection | null {
  const rows: Row[] = [];
  if (site.parkingType) {
    rows.push([
      token("row.parkingType"),
      PARKING_TYPES.has(site.parkingType)
        ? token(`parkingType.${site.parkingType}`)
        : literal(site.parkingType),
    ]);
  }
  const amenities = vocabularyLabels("amenity", site.amenities ?? []);
  if (amenities.length > 0) rows.push([sharedT.row.amenities, amenities]);
  if (rows.length === 0) return null;
  return { title: sharedT.section.facility, type: "table", rows, sectionIcon: "info" };
}

/** The most exceptions to the opening hours the details list, the soonest first. */
const MAX_HOURS_EXCEPTIONS = 10;

const ISO_WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/;

/**
 * An instant as the clock at the site reads it, `YYYY-MM-DDTHH:mm`: in the
 * site's time zone, else in the offset the instant was written with.
 */
function siteWallClock(instant: string, timeZone: string | undefined): string | undefined {
  const at = new Date(instant);
  if (!Number.isFinite(at.getTime())) return undefined;
  const written =
    timeZone !== undefined && tzOffsetMinutes(at, timeZone) !== null
      ? isoWithOffsetInZone(at, timeZone)
      : instant;
  const match = ISO_WALL_CLOCK.exec(written);
  return match ? `${match[1]}T${match[2]}` : undefined;
}

/** The calendar day before a `YYYY-MM-DD` date. */
function dayBefore(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * A period as the site's clock reads it. One from midnight to midnight is
 * whole days, named by its first and last day; one within a day names the
 * day once ("Oct 25, 2026, 5:00 PM – 11:00 PM"); any other its start and
 * end times.
 */
function periodToken(
  exception: NonNullable<ChargingSite["openingHoursExceptions"]>[number],
  timeZone: string | undefined,
): I18nToken | undefined {
  const start = siteWallClock(exception.start, timeZone);
  const end = siteWallClock(exception.end, timeZone);
  if (!start || !end) return undefined;
  if (start.endsWith("T00:00") && end.endsWith("T00:00")) {
    const first = start.slice(0, 10);
    const last = dayBefore(end.slice(0, 10));
    return last <= first
      ? token("hours.day", { date: wallClock(first) })
      : token("hours.days", { start: wallClock(first), end: wallClock(last) });
  }
  const sameDay = start.slice(0, 10) === end.slice(0, 10);
  return token("hours.period", {
    start: wallClock(start),
    end: wallClock(sameDay ? end.slice(11) : end),
  });
}

/**
 * The periods, current or to come, the opening hours do not describe, and
 * whether the site is open then: the soonest ones, in the site's own time.
 * The rows use the pricing layout, which wraps a long period beside its
 * open or closed state rather than pushing the state out of the panel.
 */
function hoursExceptionsSection(site: ChargingSite): DataSourceDetailSection | null {
  const rows = (site.openingHoursExceptions ?? []).flatMap(
    (exception): [Translatable, Translatable, Translatable][] => {
      const period = periodToken(exception, site.timeZone);
      const state = exception.open ? sharedT.value.open : sharedT.value.closed;
      return period ? [[period, state, ""]] : [];
    },
  );
  if (rows.length === 0) return null;
  return {
    title: token("section.hoursExceptions"),
    type: "table",
    rowLayout: "pricing",
    rows: rows.slice(0, MAX_HOURS_EXCEPTIONS),
    sectionIcon: "access_time",
  };
}

/**
 * The energy mix the place details show: the site's own, else the tariffs'
 * when every tariff states the same one. Where some tariff states another
 * mix or none, no tariff's mix speaks for the site: a green tariff beside a
 * regular one does not make the site's energy green.
 */
function energyMixOf(site: ChargingSite): EnergyMix | undefined {
  if (site.energyMix) return site.energyMix;
  const [first, ...rest] = site.tariffs;
  if (!first?.energyMix) return undefined;
  const mix = JSON.stringify(first.energyMix);
  return rest.every((tariff) => tariff.energyMix && JSON.stringify(tariff.energyMix) === mix)
    ? first.energyMix
    : undefined;
}

/** Whether the energy is renewable, who supplies it, its sources, largest first, and its impact. */
function energyMixSection(site: ChargingSite): DataSourceDetailSection | null {
  const mix = energyMixOf(site);
  if (!mix) return null;
  const rows: Row[] = [];
  if (mix.isGreen !== undefined) {
    rows.push([token("energyMix.green"), mix.isGreen ? sharedT.value.yes : sharedT.value.no]);
  }
  if (mix.supplierName) rows.push([token("energyMix.supplier"), mix.supplierName]);
  if (mix.productName) rows.push([token("energyMix.product"), mix.productName]);
  for (const { source, pct } of mix.sources.toSorted((a, b) => b.pct - a.pct)) {
    rows.push([
      ENERGY_SOURCES.has(source) ? token(`energySource.${source}`) : literal(source),
      token("energyMix.share", { pct }),
    ]);
  }
  for (const { category, gPerKwh } of mix.impacts) {
    rows.push([
      ENERGY_IMPACTS.has(category) ? token(`energyImpact.${category}`) : literal(category),
      token("energyMix.gPerKwh", { value: gPerKwh }),
    ]);
  }
  if (rows.length === 0) return null;
  return { title: token("section.energyMix"), type: "table", rows, sectionIcon: "eco" };
}

/**
 * A component's price with its unit; the client formats the amount in the
 * reader's locale. Operators quote a congestion fee per minute; the price
 * names the fee unless the row's label does.
 */
function priceToken(component: Component, currency: string, inLabel: boolean): I18nToken {
  if (component.type === "congestion_time") {
    const perMinute = Math.round((component.price / 60) * 10_000) / 10_000;
    const amount = money(perMinute, currency);
    return token(inLabel ? "price.congestion_time" : "price.congestion_time_named", { amount });
  }
  return token(`price.${component.type}`, { amount: money(component.price, currency) });
}

/** Days in week order, three or more in a row as a range: "Mon–Fri", "Sat, Sun". */
function daysToken(days: readonly Day[]): Translatable | undefined {
  const runs: [Day, ...Day[]][] = [];
  for (const day of WEEK.filter((d) => days.includes(d))) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (run && previous !== undefined && WEEK.indexOf(day) === WEEK.indexOf(previous) + 1)
      run.push(day);
    else runs.push([day]);
  }
  const parts: Translatable[] = runs.flatMap((run) => {
    const [from] = run;
    const to = run.at(-1);
    return run.length >= 3 && to !== undefined
      ? [token("qualifier.dayRange", { from: token(`day.${from}`), to: token(`day.${to}`) })]
      : run.map((day) => token(`day.${day}`));
  });
  return joinParts(parts, "qualifier.list");
}

function durationToken(seconds: number): I18nToken {
  const minutes = Math.round(seconds / 60);
  return minutes % 60 === 0 && minutes > 0
    ? token("qualifier.hours", { count: minutes / 60 })
    : token("qualifier.minutes", { count: minutes });
}

/** A bounded quantity as a range, a lower or an upper bound. */
function bounds(
  min: Translatable | undefined,
  max: Translatable | undefined,
  key: string,
): I18nToken | undefined {
  if (min !== undefined && max !== undefined) return token(`qualifier.${key}Range`, { min, max });
  if (min !== undefined) return token(`qualifier.${key}Min`, { min });
  if (max !== undefined) return token(`qualifier.${key}Max`, { max });
  return undefined;
}

/** Whether an element prices only congestion, which is paid on top of the charge. */
const isSurcharge = ({ components }: TariffElement): boolean =>
  components.length > 0 && components.every((c) => c.type === "congestion_time");

/** When and for what a tariff element's prices apply, e.g. "Mon–Fri, 18:00–08:00, ≥50 kW". */
function qualifierOf(element: TariffElement, exclVat: boolean): Translatable | undefined {
  const r = element.restrictions;
  const parts: Translatable[] = [];
  if (r?.days?.length) {
    const days = daysToken(r.days);
    if (days !== undefined) parts.push(days);
  }
  if (r?.startTime && r.endTime) {
    parts.push(token("qualifier.timeRange", { from: r.startTime, to: r.endTime }));
  } else if (r?.startTime) {
    parts.push(token("qualifier.timeFrom", { from: r.startTime }));
  } else if (r?.endTime) {
    parts.push(token("qualifier.timeUntil", { to: r.endTime }));
  }
  if (r?.startDate && r.endDate) {
    parts.push(token("qualifier.dateRange", { from: r.startDate, to: r.endDate }));
  } else if (r?.startDate) {
    parts.push(token("qualifier.dateFrom", { from: r.startDate }));
  } else if (r?.endDate) {
    parts.push(token("qualifier.dateUntil", { to: r.endDate }));
  }
  const power = bounds(r?.minPowerKw, r?.maxPowerKw, "power");
  if (power) parts.push(power);
  const kwh = bounds(r?.minKwh, r?.maxKwh, "kwh");
  if (kwh) parts.push(kwh);
  const current = bounds(r?.minCurrentA, r?.maxCurrentA, "current");
  if (current) parts.push(current);
  const minDuration = r?.minDurationSec ? durationToken(r.minDurationSec) : undefined;
  const maxDuration = r?.maxDurationSec ? durationToken(r.maxDurationSec) : undefined;
  const duration = bounds(minDuration, maxDuration, "duration");
  if (duration) parts.push(duration);
  const battery = bounds(r?.minVehicleSocPct, r?.maxVehicleSocPct, "battery");
  if (battery) parts.push(battery);
  const congestion = bounds(r?.minCongestionPct, r?.maxCongestionPct, "congestion");
  if (congestion) parts.push(congestion);
  // The operator applies the fee at busy times, whether or not it says how busy.
  else if (isSurcharge(element)) parts.push(token("qualifier.busy"));
  if (r?.reservation === "reservation") parts.push(token("qualifier.reservation"));
  if (r?.reservation === "reservation_expires") parts.push(token("qualifier.reservationExpires"));
  if (r?.booking) {
    parts.push(
      BOOKINGS.has(r.booking) ? token(`qualifier.booking.${r.booking}`) : literal(r.booking),
    );
  }
  if (exclVat) parts.push(token("qualifier.exclVat"));
  return joinParts(parts, "qualifier.and");
}

/** The connectors a tariff names, as the Connectors table groups them, without status. */
function applicabilityOf(site: ChargingSite, tariff: EnergyTariff): ConnectorGroup[] {
  const groups = new Map<string, ConnectorGroup>();
  for (const evse of site.evses) {
    for (const connector of evse.connectors) {
      if (!connector.tariffIds.includes(tariff.id)) continue;
      const key = [connector.standard, connector.current, connector.maxPowerKw].join("|");
      if (groups.has(key)) continue;
      groups.set(key, {
        standard: connector.standard,
        ...(connector.current ? { current: connector.current } : {}),
        ...(connector.maxPowerKw ? { powerKw: connector.maxPowerKw } : {}),
        quantity: 1,
      });
    }
  }
  return [...groups.values()];
}

/**
 * Names the connector groups a tariff applies to, e.g. "CCS (Type 2), DC,
 * 150 kW": the parts the Connectors table shows, so the label reads as a
 * pointer into it. Power and current are stated only when every group agrees.
 * A tariff no connector names applies to the whole site.
 */
function applicabilityLabel(groups: ConnectorGroup[]): Translatable {
  if (groups.length === 0) return token("pricing.allConnectors");
  const distinct = <T>(values: (T | undefined)[]): T[] =>
    [...new Set(values)].filter((v): v is T => v !== undefined);
  const standards = distinct(groups.map((g) => g.standard));
  const currents = distinct(groups.map((g) => g.current));
  const powers = distinct(groups.map((g) => g.powerKw));
  const parts: Translatable[] = [];
  const types = joinParts(standards.map(standardToken));
  if (types !== undefined) parts.push(types);
  if (currents.length === 1 && groups.every((g) => g.current)) {
    parts.push(token(`current.${currents[0]}`));
  }
  const [power] = powers;
  if (power && powers.length === 1 && groups.every((g) => g.powerKw)) {
    parts.push(token("summary.powerKw", { power }));
  }
  return joinParts(parts, "qualifier.and") ?? token("pricing.allConnectors");
}

type PricingRow = [Translatable, Translatable, Translatable];

const TARIFF_TYPES = new Set(Object.keys(strings.tariffType));

/**
 * Names for several tariffs of the same connectors that tell them apart:
 * their types, else their descriptions, else their positions.
 */
function tariffNames(tariffs: EnergyTariff[]): Translatable[] {
  const distinct = (values: (string | undefined)[]): values is string[] =>
    values.every((v) => v !== undefined) && new Set(values).size === values.length;
  const types = tariffs.map((t) => (t.type && TARIFF_TYPES.has(t.type) ? t.type : undefined));
  if (distinct(types)) return types.map((type) => token(`tariffType.${type}`));
  const texts = tariffs.map((t) => t.altText);
  if (distinct(texts)) return texts;
  return tariffs.map((_, i) => token("pricing.tariffN", { n: i + 1 }));
}

/**
 * Each tariff's row label, or undefined where its rows name their kind of
 * price. When the tariffs price different connectors differently (two DC
 * bays at €0.69/kWh, one AC unit at €0.49/kWh) every label names the
 * connectors, the kind being readable from the price's unit. Several tariffs
 * for the same connectors are named apart as well; a tariff whose content
 * repeats an earlier one's for the same connectors is in `repeats` and shown
 * only once.
 */
function groupLabels(site: ChargingSite): {
  labels: (Translatable | undefined)[];
  repeats: Set<number>;
} {
  const tariffs = site.tariffs.map((tariff) => {
    const connectors = applicabilityLabel(applicabilityOf(site, tariff));
    return { tariff, connectors, key: JSON.stringify(connectors) };
  });
  const keys = tariffs.map(({ key }) => key);
  const byConnector = new Set(keys).size > 1;
  const labels: (Translatable | undefined)[] = site.tariffs.map(() => undefined);
  const repeats = new Set<number>();
  for (const key of new Set(keys)) {
    // A feed that repeats a tariff under another id prices the same connectors the same way.
    const contents = new Set<string>();
    const members = tariffs.flatMap(({ tariff, connectors, key: tariffKey }, index) => {
      if (tariffKey !== key) return [];
      const { currency, elements, priceIncludesVat } = tariff;
      const content = JSON.stringify({ currency, elements, priceIncludesVat });
      if (contents.has(content)) {
        repeats.add(index);
        return [];
      }
      contents.add(content);
      return [{ index, tariff, connectors }];
    });
    const [only] = members;
    if (members.length === 1 && only) {
      if (byConnector) labels[only.index] = only.connectors;
      continue;
    }
    const names = tariffNames(members.map((member) => member.tariff));
    for (const [n, { index, connectors }] of members.entries()) {
      // tariffNames returns one name per tariff.
      const name = itemAt(names, n, "tariff name");
      labels[index] = byConnector ? token("pricing.tariffFor", { connectors, tariff: name }) : name;
    }
  }
  return { labels, repeats };
}

/**
 * One row per tariff element: its prices, and when they apply beneath, under
 * its tariff's label, else the kind of its prices. Congestion fees follow the
 * tariff's other prices. Identical rows (feeds that
 * repeat a tariff) show once; a run of rows under the same label names it once.
 */
function pricingRows(site: ChargingSite): PricingRow[] {
  const { labels, repeats } = groupLabels(site);
  const rows: PricingRow[] = [];
  const seen = new Set<string>();
  for (const [index, tariff] of site.tariffs.entries()) {
    if (repeats.has(index)) continue;
    const elements = tariff.elements.toSorted(
      (a, b) => Number(isSurcharge(a)) - Number(isSurcharge(b)),
    );
    for (const element of elements) {
      const kinds = [...new Set(element.components.map((c) => c.type))];
      const label = labels[index] ?? joinParts(kinds.map((kind) => token(`pricing.${kind}`))) ?? "";
      const price =
        joinParts(
          element.components.map((c) =>
            priceToken(c, tariff.currency, !labels[index] && kinds.length === 1),
          ),
          "pricing.plus",
        ) ?? "";
      const conditions = qualifierOf(element, tariff.priceIncludesVat === false);
      const row: PricingRow = [label, price, conditions ?? ""];
      const key = JSON.stringify(row);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  const grouped = labels.some((label) => label !== undefined);
  return rows.map((row, index) => {
    const previous = rows[index - 1];
    return previous && grouped && JSON.stringify(row[0]) === JSON.stringify(previous[0])
      ? ["", row[1], row[2]]
      : row;
  });
}

/** Each tariff's own page, or its description where there is no page; each once. */
function tariffLinks(site: ChargingSite): { label: Translatable; url?: string }[] {
  const seen = new Set<string>();
  const links: { label: Translatable; url?: string }[] = [];
  for (const tariff of site.tariffs) {
    const url = isSafeHttpUrl(tariff.url) ? tariff.url : undefined;
    if (!url && !tariff.altText) continue;
    const key = `${tariff.altText ?? ""}|${url ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({
      label: tariff.altText ?? token("pricing.tariffDetails"),
      ...(url ? { url } : {}),
    });
  }
  return links;
}

/**
 * The caption promises a walk-up price only when every tariff is the ad-hoc
 * one; otherwise the prices are what the operator published, which may be a
 * roaming rate.
 */
function pricingSection(site: ChargingSite): DataSourceDetailSection | null {
  const base = { title: sharedT.section.pricing, sectionIcon: "payments" } as const;
  const rows = pricingRows(site);
  if (rows.length > 0) {
    const links = tariffLinks(site);
    return {
      ...base,
      caption: site.tariffs.every((t) => t.type === "ad_hoc")
        ? token("pricing.note")
        : token("pricing.noteOperator"),
      type: "table",
      // The pricing layout stacks the conditions under the label, so the cell stays when empty.
      rowLayout: "pricing",
      rows,
      ...(links.length > 0 ? { links } : {}),
    };
  }
  if (site.tariffText) return { ...base, type: "text", content: site.tariffText };
  return null;
}

export function mapChargingSiteToDetail(site: ChargingSite): DataSourceDetail {
  const sections: DataSourceDetailSection[] = [];
  const connectorTable = connectorsSection(site);
  if (connectorTable) sections.push(connectorTable);
  const pricing = pricingSection(site);
  if (pricing) sections.push(pricing);
  const usage = usageSection(site);
  if (usage) sections.push(usage);
  if (!site.openingHours && site.openingHoursText) {
    sections.push({
      title: token("section.openingHours"),
      type: "text",
      content: site.openingHoursText,
      sectionIcon: "access_time",
    });
  }
  const hoursExceptions = hoursExceptionsSection(site);
  if (hoursExceptions) sections.push(hoursExceptions);
  const energyMix = energyMixSection(site);
  if (energyMix) sections.push(energyMix);
  const facility = siteSection(site);
  if (facility) sections.push(facility);
  if (site.notes) {
    sections.push({
      title: sharedT.section.notes,
      type: "text",
      content: site.notes,
      sectionIcon: "info",
      collapsed: true,
    });
  }

  const audience = site.audience && AUDIENCE_TOKEN[site.audience];
  const operatorWebsite = isSafeHttpUrl(site.operator?.website) ? site.operator.website : undefined;
  // The site's own website stands on its own unless the operator's is the link already.
  const website = !operatorWebsite && isSafeHttpUrl(site.website) ? site.website : undefined;
  const detail: DataSourceDetail = {
    id: site.id,
    sources: [...site.sources],
    contributors: siteAttributions([site]),
    name: site.name,
    ...fallbackNameOf(site),
    coordinates: site.coordinates,
    identity: siteIdentity(site),
    address: site.address ? { line1: site.address } : undefined,
    operator: site.operator
      ? { name: site.operator.name, ...(operatorWebsite ? { url: operatorWebsite } : {}) }
      : undefined,
    ...(website ? { website } : {}),
    usageInfo: audience ? { type: audience } : undefined,
    openingHours: site.openingHours,
    sections,
  };
  const branding = siteBranding(site);
  if (branding) detail.branding = branding;
  return withBrandingContributors(detail);
}
