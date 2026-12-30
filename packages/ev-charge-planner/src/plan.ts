import type {
  BoundingBox,
  ConnectorStandard,
  CurrentStandard,
  EvVehicleSpec,
  LngLat,
  TariffPrice,
} from "@openmapx/core";
import {
  bboxAroundPoint,
  connectorStandardOf,
  haversineDistance,
  itemAt,
  matchesAnyOperator,
  normalizeOperator,
  placeTimeZone,
  positionAt,
  tzOffsetMinutes,
} from "@openmapx/core";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import {
  availabilityOf,
  type ChargingConnector,
  type ChargingSite,
  type EnergyTariff,
  type EnergyTariffRestrictions,
  type Evse,
  type EvseStatus,
  freshEvseStatus,
} from "@openmapx/mobility-core/ev-charging";
import { chargeSecondsFor, unitFullChargeSeconds } from "./charging";
import { energyAlongWithDistances, tempDerate } from "./consumption";
import {
  type ChargePlan,
  ChargerSourcesUnavailableError,
  type MatrixCell,
  type PlanCallbacks,
  type PlanInput,
  type PlannedStop,
  type PlanWarning,
  type SessionCost,
} from "./types";

const MAX_STOPS = 18; // with both ends the 20 places Valhalla accepts for one route
const MAX_SEARCHES = 24; // per plan: each is one request to every charger source and up to two matrices
const DETOUR_UPLIFT = 1.15; // off-route energy penalty (matrix gives no elevation)
const DETOUR_RESERVE_KWH_FRAC = 0.05; // keep this much battery spare to divert
const REACH_EPS_KWH = 1e-6; // rounding slack so an "exactly enough" charge counts as enough
const MIN_PROGRESS_KWH = 0.05; // the same stop differs by less than this between two searches
const TIGHT_MARGIN_FRAC = 0.05; // less than this above empty or the reserve is tight; of the battery, so that a high reserve is not riskier
const RESERVE_SLACK_FRAC = 0.005; // less than half a percent below the reserve does not show
const MAX_WINDOW_KM = 30;
const AVAILABILITY_HORIZON_SEC = 45 * 60; // beyond this ETA, current occupancy says nothing about arrival
const OCCUPANCY_PENALTY_SEC = 12 * 60; // max ranking penalty for a full, imminent charger
const NETWORK_PREFERENCE_BONUS_SEC = 10 * 60; // worth ~10 min detour to use my network
const NETWORK_AVOID_PENALTY_SEC = 10 * 60; // symmetric de-prioritisation
const NOT_PUBLIC_PENALTY_SEC = 20 * 60; // worth a ~20 min longer stop to charge where anyone may
const VALUE_OF_TIME_PER_HOUR = 20; // currency units/hour (money↔time conversion)
const MAX_COST_PENALTY_SEC = 6 * 60; // cap: price is a tiebreaker, below the occupancy and network caps
const TIGHT_MARGIN_PENALTY_SEC = 20 * 60; // prefer a detour margin, but not hours of extra charging
const MAX_ROUTED_SITES = 100; // sites per stop whose road distances are requested
const MAX_ALTERNATIVES = 8; // preceding stops to compare per routed site across a gap
const STRAIGHT_LINE_KMH = 80; // speed assumed when choosing those sites
const ROUTE_STEP_M = 100; // how exactly the place where the route comes closest to a site is found
const APPROACH_LEAD_M = 5_000; // road distances start this far before the first site, to include its junction
const MAX_FULL_CHARGE_SEC = 7 * 24 * 3600; // a site slower than this is no charging stop

type Day = NonNullable<EnergyTariffRestrictions["days"]>[number];
type TariffElement = EnergyTariff["elements"][number];
type Component = TariffElement["components"][number];

/** Weekdays in `Date.getUTCDay()` order; an invalid date has none. */
const WEEK: readonly Day[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/**
 * Standards that carry direct current when the source does not say. NACS and
 * the Tesla plug are taken as Superchargers, the case a route planner meets.
 */
const DC_STANDARDS: ReadonlySet<ConnectorStandard> = new Set([
  "ccs1",
  "ccs2",
  "chademo",
  "gbt_dc",
  "nacs",
  "tesla_ccs",
]);

/** Statuses of a charge point or connector that cannot be charged at. */
const UNUSABLE: ReadonlySet<EvseStatus> = new Set([
  "out_of_order",
  "inoperative",
  "planned",
  "removed",
]);

/** Audiences a driver passing by does not belong to; a shop's or hotel's customer they can become. */
const NOT_FOR_VISITORS: ReadonlySet<ChargingSite["audience"]> = new Set([
  "permit",
  "private",
  "restricted",
]);

/** Parking restrictions a driver passing by does not meet, as OpenConditions codes. */
const NO_VISITOR_PARKING: ReadonlySet<string> = new Set([
  "disabled",
  "employees",
  "motorcycles",
  "taxis",
  "tenants",
]);

/** Charge point lifecycles that are not in service. */
const NOT_IN_SERVICE: ReadonlySet<string> = new Set([
  "planned",
  "temporarily_closed",
  "decommissioned",
]);

/**
 * The component types a charging stop pays for, in the order the summary
 * prefers them. Idle, reservation and distance components are not part of a
 * planned stop, and neither is parking time: it is the time plugged in but
 * not charging, and a planned stop leaves when the charge ends. Congestion
 * time cannot be costed, as nobody knows ahead how busy the site will be; a
 * stop that could pay it says so (see `mayPayCongestionFee`).
 */
const COSTED: readonly Component["type"][] = ["energy", "time", "flat", "session"];

/** The unit a costed component's price is quoted per. */
const UNIT: Partial<Record<Component["type"], TariffPrice["unit"]>> = {
  energy: "kWh",
  time: "h",
  flat: "session",
  session: "session",
};

/** The charge point and connector a vehicle would charge on at a site. */
export interface EvsePick {
  evse: Evse;
  connector: ChargingConnector;
  standard: ConnectorStandard;
  powerKw: number;
}

/** A station's wall clock at the moment the vehicle arrives. */
export interface LocalArrival {
  /** `YYYY-MM-DD`. */
  date: string;
  /** `HH:MM`, 24-hour. */
  time: string;
  day: Day;
  /** Seconds into the arrival minute. Tariff windows start on the minute. */
  second?: number;
  /** When the station clock changes during the charge, and by how many minutes. */
  change?: { afterSeconds: number; minutes: number };
}

/** A planned charging session, as tariff restrictions read it. */
export interface SessionFacts {
  /** The power the session charges at: the slower of the connector and the vehicle. */
  powerKw: number;
  arrivalLocal: LocalArrival;
  addedKwh: number;
  chargeSeconds: number;
  /** The battery level the session starts and ends at, in percent. */
  arriveSocPct: number;
  departSocPct: number;
}

/**
 * Whether the vehicle plugs into a connector of this standard. The vehicle
 * presets fan a NACS inlet out to `tesla_ccs` plus CCS, and a garage car may
 * list only `tesla_ccs`: a Tesla inlet takes a NACS plug.
 */
function accepts(vehicle: EvVehicleSpec, standard: ConnectorStandard): boolean {
  if (vehicle.connectors.includes(standard)) return true;
  return standard === "nacs" && vehicle.connectors.includes("tesla_ccs");
}

function currentOf(connector: ChargingConnector, standard: ConnectorStandard): CurrentStandard {
  return connector.current ?? (DC_STANDARDS.has(standard) ? "dc" : "ac");
}

/** A status the source still stands by: present and not past its validity. */
function liveStatus(status: EvseStatus | undefined, stale: boolean): EvseStatus | undefined {
  return status !== undefined && !stale ? status : undefined;
}

function outOfService(evse: Evse): boolean {
  if (evse.lifecycle && NOT_IN_SERVICE.has(evse.lifecycle)) return true;
  const own = liveStatus(evse.status, evse.stale);
  return own !== undefined && UNUSABLE.has(own);
}

/** Whether only customers of the place may charge there, as its site or its parking space says. */
function forCustomers(site: ChargingSite, evse: Evse): boolean {
  return site.audience === "customers" || evse.parkingRestrictions.includes("customers");
}

/** Whether a driver passing by may park at a charge point. */
function forVisitors(evse: Evse): boolean {
  return !evse.parkingRestrictions.some((code) => NO_VISITOR_PARKING.has(code));
}

/** The connectors of a charge point that a vehicle plugs into and charges at. */
function connectorsFor(evse: Evse, vehicle: EvVehicleSpec): EvsePick[] {
  const picks: EvsePick[] = [];
  for (const connector of evse.connectors) {
    const status = liveStatus(connector.status, connector.stale);
    if (status && UNUSABLE.has(status)) continue;
    const standard = connectorStandardOf(connector.standard);
    if (!standard || !accepts(vehicle, standard)) continue;
    const pick: EvsePick = { evse, connector, standard, powerKw: connector.maxPowerKw ?? 0 };
    if (chargesInTime(pick, vehicle)) picks.push(pick);
  }
  return picks;
}

/** A charge point with only the connectors the vehicle would use: the state of another says nothing about them. */
function evseWithConnectors(evse: Evse, picks: readonly EvsePick[]): Evse {
  const connectors: ChargingConnector[] = [];
  for (const pick of picks) connectors.push(pick.connector);
  return { ...evse, connectors };
}

/**
 * The charge points of a site the vehicle could use like the one picked there,
 * each with only the connectors for it: in service and for the same drivers. A
 * free one that is kept for customers says nothing about the one picked.
 */
export function evsesLike(site: ChargingSite, picked: Evse, vehicle: EvVehicleSpec): Evse[] {
  const customers = forCustomers(site, picked);
  const matching: Evse[] = [];
  for (const evse of site.evses) {
    if (outOfService(evse) || !forVisitors(evse) || forCustomers(site, evse) !== customers) {
      continue;
    }
    const picks = connectorsFor(evse, vehicle);
    if (picks.length > 0) matching.push(evseWithConnectors(evse, picks));
  }
  return matching;
}

interface BestPickSlot {
  pick: EvsePick;
  chargesAtKw: number;
  evsePicks: EvsePick[];
  free: boolean | undefined;
}

function slotFree(slot: BestPickSlot): boolean {
  if (slot.free === undefined) {
    slot.free =
      freshEvseStatus(evseWithConnectors(slot.pick.evse, slot.evsePicks))?.status === "available";
  }
  return slot.free;
}

/**
 * The charge points and connectors a vehicle would use at a site, on charge
 * points in service that a driver passing by may use: the best one for
 * everybody, then the best one for customers. The best is the one the vehicle
 * charges at fastest, then one a fresh status says is free. Closed and planned
 * sites have none, nor do those not open to a driver passing by.
 */
export function pickEvses(site: ChargingSite, vehicle: EvVehicleSpec): EvsePick[] {
  if (site.closed || site.planned || NOT_FOR_VISITORS.has(site.audience)) return [];
  let bestPublic: BestPickSlot | undefined;
  let bestCustomer: BestPickSlot | undefined;
  for (const evse of site.evses) {
    if (outOfService(evse) || !forVisitors(evse)) continue;
    const picks = connectorsFor(evse, vehicle);
    if (picks.length === 0) continue;
    const customers = forCustomers(site, evse);
    let current = customers ? bestCustomer : bestPublic;
    let evseFree: boolean | undefined;
    for (const pick of picks) {
      const chargesAtKw = chargingKw(pick, vehicle);
      if (current === undefined || chargesAtKw > current.chargesAtKw) {
        current = { pick, chargesAtKw, evsePicks: picks, free: evseFree };
        if (customers) bestCustomer = current;
        else bestPublic = current;
      } else if (chargesAtKw === current.chargesAtKw) {
        if (!slotFree(current)) {
          if (evseFree === undefined) {
            evseFree = freshEvseStatus(evseWithConnectors(evse, picks))?.status === "available";
          }
          if (evseFree) {
            current = { pick, chargesAtKw, evsePicks: picks, free: true };
            if (customers) bestCustomer = current;
            else bestPublic = current;
          }
        }
      }
    }
  }
  if (bestPublic && bestCustomer) return [bestPublic.pick, bestCustomer.pick];
  if (bestPublic) return [bestPublic.pick];
  if (bestCustomer) return [bestCustomer.pick];
  return [];
}

/** Effective charge power + which onboard limit applies, from the connector's current. */
function powerCaps(pick: EvsePick, vehicle: PlanInput["vehicle"]) {
  const vehicleMaxKw =
    currentOf(pick.connector, pick.standard) === "dc" ? vehicle.maxDcKw : vehicle.maxAcKw;
  return { chargerPowerKw: pick.powerKw, vehicleMaxKw };
}

/** The power the vehicle charges at: the slower of the connector and the vehicle. */
function chargingKw(pick: EvsePick, vehicle: PlanInput["vehicle"]): number {
  const { chargerPowerKw, vehicleMaxKw } = powerCaps(pick, vehicle);
  return Math.min(chargerPowerKw, vehicleMaxKw);
}

/**
 * The charge a session ends with. The last one before the destination covers
 * what the rest of the trip needs, above the taper if it must, with the user's
 * target as a lower buffer. Others charge to the taper for speed, bounded by
 * the target, unless what comes next is known to need more.
 */
function departureKwh(
  { vehicle, socTargetKwh }: PlanInput,
  arriveKwh: number,
  needKwh: number,
  isLast: boolean,
): number {
  const { batteryKwh, vehicleTaperSocPct } = vehicle;
  const wantedKwh = isLast
    ? socTargetKwh
    : Math.min((vehicleTaperSocPct / 100) * batteryKwh, socTargetKwh);
  return Math.min(batteryKwh, Math.max(arriveKwh, needKwh, wantedKwh));
}

interface ClockCache {
  siteZones: WeakMap<ChargingSite, string>;
  statedValid: Map<string, boolean>;
  tzOffsets: Map<string, Map<number, number>>;
}

function createClockCache(): ClockCache {
  return {
    siteZones: new WeakMap(),
    statedValid: new Map(),
    tzOffsets: new Map(),
  };
}

/** How long a session at a charge point takes, and what it costs. */
function sessionAt(
  site: ChargingSite,
  pick: EvsePick,
  vehicle: EvVehicleSpec,
  { arriveKwh, departKwh, arrivalMs }: { arriveKwh: number; departKwh: number; arrivalMs: number },
  clockCache?: ClockCache,
): { chargeSeconds: number; cost: SessionCost | null } {
  const chargeSeconds = chargeSecondsFor({
    fromSocKwh: arriveKwh,
    toSocKwh: departKwh,
    batteryKwh: vehicle.batteryKwh,
    ...powerCaps(pick, vehicle),
    taperSocPct: vehicle.vehicleTaperSocPct,
  });
  if (!site.tariffs.length) return { chargeSeconds, cost: null };
  const cost = estimateSessionCost(site, pick, {
    powerKw: chargingKw(pick, vehicle),
    arrivalLocal: localArrival(site, arrivalMs, chargeSeconds, clockCache),
    addedKwh: departKwh - arriveKwh,
    chargeSeconds,
    arriveSocPct: (arriveKwh / vehicle.batteryKwh) * 100,
    departSocPct: (departKwh / vehicle.batteryKwh) * 100,
  });
  return { chargeSeconds, cost };
}

/**
 * Whether the vehicle charges there, a full charge within
 * `MAX_FULL_CHARGE_SEC`. A vehicle or a source can state a power so low that a
 * charge lasts years, and its price is worked out for every day it lasts.
 */
function chargesInTime(pick: EvsePick, vehicle: PlanInput["vehicle"]): boolean {
  const { chargerPowerKw, vehicleMaxKw } = powerCaps(pick, vehicle);
  const peakKw = Math.min(chargerPowerKw, vehicleMaxKw);
  if (!(peakKw > 0)) return false;
  const { batteryKwh, vehicleTaperSocPct: taperSocPct } = vehicle;
  const approxSec = unitFullChargeSeconds(batteryKwh, taperSocPct) / peakKw;
  if (approxSec < MAX_FULL_CHARGE_SEC * 0.999999) return true;
  if (approxSec > MAX_FULL_CHARGE_SEC * 1.000001) return false;
  const fullSec = chargeSecondsFor({
    fromSocKwh: 0,
    toSocKwh: batteryKwh,
    batteryKwh,
    chargerPowerKw,
    vehicleMaxKw,
    taperSocPct,
  });
  return fullSec <= MAX_FULL_CHARGE_SEC;
}

/** Read the station's clock from a timestamp already shifted by its UTC offset. */
function clockAt(localMs: number): LocalArrival {
  const local = new Date(localMs);
  const iso = local.toISOString();
  return {
    date: iso.slice(0, 10),
    time: iso.slice(11, 16),
    day: itemAt(WEEK, local.getUTCDay(), "weekday"),
    second: local.getUTCSeconds() + local.getUTCMilliseconds() / 1000,
  };
}

function resolveSiteZone(site: ChargingSite, clockCache?: ClockCache): string {
  if (!clockCache) {
    const [lng, lat] = site.coordinates;
    return placeTimeZone(lat, lng, site.timeZone) ?? "UTC";
  }
  const cached = clockCache.siteZones.get(site);
  if (cached !== undefined) return cached;
  const stated = site.timeZone;
  let zone: string;
  if (stated) {
    let valid = clockCache.statedValid.get(stated);
    if (valid === undefined) {
      valid = tzOffsetMinutes(new Date(), stated) !== null;
      clockCache.statedValid.set(stated, valid);
    }
    if (valid) {
      zone = stated;
    } else {
      const [lng, lat] = site.coordinates;
      zone = placeTimeZone(lat, lng) ?? "UTC";
    }
  } else {
    const [lng, lat] = site.coordinates;
    zone = placeTimeZone(lat, lng) ?? "UTC";
  }
  clockCache.siteZones.set(site, zone);
  return zone;
}

/** The station's local clock for this charge, using the site's zone or its location. */
function localArrival(
  site: ChargingSite,
  atMs: number,
  chargeSeconds: number,
  clockCache?: ClockCache,
): LocalArrival {
  const zone = resolveSiteZone(site, clockCache);
  let zoneOffsets = clockCache?.tzOffsets.get(zone);
  if (clockCache && !zoneOffsets) {
    zoneOffsets = new Map<number, number>();
    clockCache.tzOffsets.set(zone, zoneOffsets);
  }
  const offset = (ms: number): number => {
    if (!zoneOffsets || !Number.isFinite(ms)) return tzOffsetMinutes(new Date(ms), zone) ?? 0;
    const minute = Math.floor(ms / 60_000);
    let value = zoneOffsets.get(minute);
    if (value === undefined) {
      value = tzOffsetMinutes(new Date(minute * 60_000), zone) ?? 0;
      zoneOffsets.set(minute, value);
    }
    return value;
  };
  const start = offset(atMs);
  const arrival = clockAt(atMs + start * 60_000);
  const endMs = atMs + chargeSeconds * 1000;
  const end = offset(endMs);
  if (start === end) return arrival;

  // Sessions are capped at a week. Find the first minute on the new offset
  // once per visit, even when several tariffs and daily windows apply.
  let low = Math.floor(atMs / 60_000);
  let high = Math.floor(endMs / 60_000);
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (offset(mid * 60_000) === start) low = mid;
    else high = mid;
  }
  arrival.change = { afterSeconds: (high * 60_000 - atMs) / 1000, minutes: end - start };
  return arrival;
}

/** `min` inclusive, `max` exclusive, as tariff restrictions bound a value. */
function within(value: number, min: number | undefined, max: number | undefined): boolean {
  return (min === undefined || value >= min) && (max === undefined || value < max);
}

/** Whether a `HH:MM` time falls in a daily window; a window ending before it starts crosses midnight. */
function withinWindow(time: string, start: string | undefined, end: string | undefined): boolean {
  if (start && end && start > end) return time >= start || time < end;
  return (!start || time >= start) && (!end || time < end);
}

function dayBefore(day: Day): Day {
  return itemAt(WEEK, (WEEK.indexOf(day) + 6) % 7, "weekday");
}

/**
 * Whether a tariff element's conditions on the session as a whole hold for a
 * session arriving at `arrivalLocal`: weekday, daily window, validity dates,
 * power, and current (only when the connector states its amperage). The
 * after-midnight part of a window that crosses midnight belongs to the day
 * it started. Energy, duration and battery level bounds say where within a
 * session an element applies, not whether it does (see `shareSpan`), and how
 * busy the site will be is unknown (see `dependsOnCongestion`). Planned stops
 * have neither a reservation nor a booking.
 */
export function tariffMatches(
  element: TariffElement,
  session: SessionFacts & { connector: ChargingConnector },
): boolean {
  const r = element.restrictions;
  if (!r) return true;
  const at = session.arrivalLocal;
  const afterMidnight =
    r.startTime !== undefined &&
    r.endTime !== undefined &&
    r.startTime > r.endTime &&
    at.time < r.endTime;
  const day = afterMidnight ? dayBefore(at.day) : at.day;
  if (r.days?.length && !r.days.includes(day)) return false;
  if (!withinWindow(at.time, r.startTime, r.endTime)) return false;
  if (r.startDate && at.date < r.startDate) return false;
  if (r.endDate && at.date >= r.endDate) return false;
  return eligibleFor(element, session);
}

/**
 * Whether an element can apply to a session at all, whenever it runs: not a
 * reservation or booking, for some share of the site in use, and within its power and current (the current only
 * when the connector states its amperage).
 */
function eligibleFor(
  element: TariffElement,
  session: SessionFacts & { connector: ChargingConnector },
): boolean {
  const r = element.restrictions;
  if (!r) return true;
  if (r.reservation || r.booking) return false;
  if ((r.minCongestionPct ?? 0) >= (r.maxCongestionPct ?? Number.POSITIVE_INFINITY)) return false;
  if (!within(session.powerKw, r.minPowerKw, r.maxPowerKw)) return false;
  const amps = session.connector.maxAmperage;
  return amps === undefined || within(amps, r.minCurrentA, r.maxCurrentA);
}

/** Whether it takes knowing how much of the site is in use to say if an element applies. */
function dependsOnCongestion(r: EnergyTariffRestrictions | undefined): boolean {
  return (r?.minCongestionPct ?? 0) > 0 || r?.maxCongestionPct !== undefined;
}

/** A tariff element that can apply to the session, the part it covers and its component of each type. */
interface TariffEntry {
  element: TariffElement;
  from: number;
  until: number;
  clockRestricted: boolean;
  energy: Component | undefined;
  time: Component | undefined;
  flat: Component | undefined;
  session: Component | undefined;
  congestion: Component | undefined;
}

/**
 * Whether the session could pay a congestion fee of the tariff if the site is
 * busy enough: in some stretch between `cuts`, a fee is the first congestion
 * price that applies. An earlier free one rules it out where it applies to
 * every share of the site in use the fee does.
 */
function mayPayCongestionFee(
  entries: readonly TariffEntry[],
  cuts: readonly number[],
  appliesAt: (entry: TariffEntry, share: number) => boolean,
): boolean {
  return cuts.some((cut, i) => {
    const from = cuts[i - 1];
    // A charge of just the free minutes can last a rounding error longer.
    if (from === undefined || cut - from < 1e-9) return false;
    const free: EnergyTariffRestrictions[] = [];
    for (const entry of entries) {
      if (!entry.congestion || !appliesAt(entry, (from + cut) / 2)) continue;
      const r = entry.element.restrictions ?? {};
      if (entry.congestion.price <= 0) free.push(r);
      else if (!free.some((f) => coversCongestion(f, r))) return true;
    }
    return false;
  });
}

/** Whether every share of the site in use that `inner` applies at is one `outer` applies at. */
function coversCongestion(
  outer: EnergyTariffRestrictions,
  inner: EnergyTariffRestrictions,
): boolean {
  return (
    (outer.minCongestionPct ?? 0) <= (inner.minCongestionPct ?? 0) &&
    (outer.maxCongestionPct ?? Number.POSITIVE_INFINITY) >=
      (inner.maxCongestionPct ?? Number.POSITIVE_INFINITY)
  );
}

/** Whether two battery levels differ by no more than float noise: a charge to 80% ends at 80%. */
const sameSoc = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

/**
 * The part of a session an element's energy, duration and battery level
 * bounds cover, as shares of the session from 0 at plug-in to 1 at the end:
 * they say from and until when within a session an element applies. The plan
 * knows only the session's totals, so it assumes energy is delivered evenly
 * over the charge time; that puts all three bounds on one axis.
 */
function shareSpan(
  r: EnergyTariffRestrictions | undefined,
  session: SessionFacts,
): [number, number] {
  const share = (value: number, total: number) =>
    total > 0 ? value / total : value > 0 ? Number.POSITIVE_INFINITY : 0;
  const socShare = (pct: number) => {
    const { arriveSocPct: arrive, departSocPct: depart } = session;
    if (sameSoc(pct, arrive)) return 0;
    return sameSoc(pct, depart) ? 1 : share(pct - arrive, depart - arrive);
  };
  const from = Math.max(
    r?.minKwh !== undefined ? share(r.minKwh, session.addedKwh) : 0,
    r?.minDurationSec !== undefined ? share(r.minDurationSec, session.chargeSeconds) : 0,
    r?.minVehicleSocPct !== undefined ? socShare(r.minVehicleSocPct) : 0,
  );
  const until = Math.min(
    r?.maxKwh !== undefined ? share(r.maxKwh, session.addedKwh) : 1,
    r?.maxDurationSec !== undefined ? share(r.maxDurationSec, session.chargeSeconds) : 1,
    r?.maxVehicleSocPct !== undefined ? socShare(r.maxVehicleSocPct) : 1,
    1,
  );
  return [from, until];
}

/** A billed quantity, rounded up to whole steps; the epsilon keeps float noise from adding a step. */
function billed(quantity: number, stepSize: number | undefined): number {
  if (!stepSize || stepSize <= 0) return quantity;
  return Math.ceil(quantity / stepSize - 1e-9) * stepSize;
}

/**
 * How much of a component a share of the session pays for: kWh for energy
 * (steps in Wh), hours of charge time (steps in seconds), one for a flat or
 * session fee.
 */
function quantityOf(component: Component, share: number, session: SessionFacts): number {
  switch (component.type) {
    case "energy":
      return billed(share * session.addedKwh * 1000, component.stepSize) / 1000;
    case "time":
      return billed(share * session.chargeSeconds, component.stepSize) / 3600;
    default:
      return 1;
  }
}

const MINUTES_PER_DAY = 24 * 60;

/** Minutes past midnight of a `HH:MM` time. */
function minutesOf(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

/** The station's wall clock after this much elapsed charging time, given its parsed start minute. */
function localAfterWithBase(
  start: LocalArrival,
  startMinuteMs: number,
  seconds: number,
): LocalArrival {
  const change = start.change;
  const shift = change && seconds >= change.afterSeconds ? change.minutes : 0;
  return clockAt(startMinuteMs + ((start.second ?? 0) + seconds + shift * 60) * 1000);
}

/**
 * The shares of a session at which the station's clock passes midnight or
 * the edge of an element's daily window: where an element starts or stops
 * applying while the vehicle charges.
 */
function clockCuts(
  elements: readonly { element: TariffElement }[],
  session: SessionFacts,
): number[] {
  const span = session.chargeSeconds;
  if (!(span > 0)) return [];
  const edges = new Set([0]);
  for (const { element } of elements) {
    const r = element.restrictions;
    if (r?.startTime) edges.add(minutesOf(r.startTime));
    if (r?.endTime) edges.add(minutesOf(r.endTime));
  }
  const { time, second = 0, change } = session.arrivalLocal;
  const day = MINUTES_PER_DAY * 60;
  const cuts: number[] = [];
  // On each side of a clock change, a wall-clock edge can be reached once
  // per day. A skipped hour has no edges and a repeated hour can have two.
  const addEdges = (from: number, until: number, shift: number) => {
    const start = (minutesOf(time) + shift) * 60 + second;
    for (const edge of edges) {
      const first = edge * 60 - start;
      const next = first + Math.ceil((from - first) / day) * day;
      for (let at = next; at < until; at += day) if (at > from) cuts.push(at / span);
    }
  };
  addEdges(0, change?.afterSeconds ?? span, 0);
  if (change && change.afterSeconds < span) {
    cuts.push(change.afterSeconds / span);
    addEdges(change.afterSeconds, span, change.minutes);
  }
  return cuts;
}

function findComponent(
  components: readonly Component[],
  type: Component["type"],
): Component | undefined {
  for (const component of components) {
    if (component.type === type) return component;
  }
  return undefined;
}

function finalizeCost(
  tariff: EnergyTariff,
  charged: readonly { component: Component; amount: number }[],
  mayAddCongestionFee: boolean,
): SessionCost | null {
  const firstCharged = charged[0];
  if (!firstCharged) return null;
  const gross = (c: Component) => (tariff.priceIncludesVat ? 1 : 1 + (c.vatPct ?? 0) / 100);

  // Price bounds are quoted without VAT unless the tariff says otherwise; the
  // VAT that grosses them up is that of the component the session pays most for.
  let largest = firstCharged;
  let amount = 0;
  for (const entry of charged) {
    amount += entry.amount;
    if (entry.amount > largest.amount) largest = entry;
  }
  const largestGross = gross(largest.component);
  if (tariff.minPrice !== undefined) amount = Math.max(amount, tariff.minPrice * largestGross);
  if (tariff.maxPrice !== undefined) amount = Math.min(amount, tariff.maxPrice * largestGross);

  const main = firstCharged.component;
  // Compare only rates paid for the same unit, including VAT as displayed.
  const rate = (c: Component) => Math.round(c.price * gross(c) * 10_000) / 10_000;
  const price: TariffPrice = {
    amount: rate(main),
    currency: tariff.currency,
    unit: UNIT[main.type] ?? "session",
  };
  let low = price.amount;
  let high = price.amount;
  for (const { component } of charged) {
    if (component.type !== main.type) continue;
    const value = rate(component);
    if (value < low) low = value;
    if (value > high) high = value;
  }
  if (low !== high) price.range = [low, high];
  return {
    amount,
    currency: tariff.currency,
    tariffId: tariff.id,
    ...(tariff.type !== undefined ? { tariffType: tariff.type } : {}),
    price,
    ...(mayAddCongestionFee ? { mayAddCongestionFee } : {}),
  };
}

function parseLocalMinuteMs(date: string, time: string): number {
  if (
    date.length === 10 &&
    time.length === 5 &&
    date.charCodeAt(4) === 45 &&
    date.charCodeAt(7) === 45 &&
    time.charCodeAt(2) === 58
  ) {
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    const day = Number(date.slice(8, 10));
    const hour = Number(time.slice(0, 2));
    const minute = Number(time.slice(3, 5));
    if (
      Number.isInteger(year) &&
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59
    ) {
      return Date.UTC(year, month - 1, day, hour, minute);
    }
  }
  return Date.parse(`${date}T${time}:00Z`);
}

function hasClockRestriction(r: EnergyTariffRestrictions | undefined): boolean {
  if (!r) return false;
  return (
    (r.days !== undefined && r.days.length > 0) ||
    r.startTime !== undefined ||
    r.endTime !== undefined ||
    r.startDate !== undefined ||
    r.endDate !== undefined
  );
}

/**
 * One tariff's price for a session. For each component type, every stretch
 * of the session is priced by the first element that applies at that time
 * of the session, covers it and has that type, so tiers ("the first 20 kWh
 * at …, then …") add up and a session running into a night rate pays it
 * from the window's edge on; a flat or session fee is paid once, from the
 * first element applying at arrival that has one. A tariff whose base price
 * (energy, else time for a time-only tariff) covers only part of the session
 * prices none of it (null); other types are paid where their elements apply.
 * So does one whose price for some of the session depends on how busy the
 * site is. A congestion fee on top is left out and noted. The total is held within the tariff's min and max price.
 */
function costOn(
  tariff: EnergyTariff,
  session: SessionFacts & { connector: ChargingConnector },
): SessionCost | null {
  const gross = (c: Component) => (tariff.priceIncludesVat ? 1 : 1 + (c.vatPct ?? 0) / 100);
  const tariffElements = tariff.elements;

  // Fast path: single unrestricted element with no midnight or clock-change cut.
  const single = tariffElements.length === 1 ? tariffElements[0] : undefined;
  if (single && !single.restrictions) {
    const { arrivalLocal, chargeSeconds } = session;
    const startSec = minutesOf(arrivalLocal.time) * 60 + (arrivalLocal.second ?? 0);
    const noClockCuts =
      !(chargeSeconds > 0) ||
      (!arrivalLocal.change && startSec + chargeSeconds < MINUTES_PER_DAY * 60);
    if (noClockCuts) {
      const charged: { component: Component; amount: number }[] = [];
      for (const type of COSTED) {
        const component = findComponent(single.components, type);
        if (!component) continue;
        const amount =
          type === "flat" || type === "session"
            ? component.price * gross(component)
            : component.price * quantityOf(component, 1, session) * gross(component);
        charged.push({ component, amount });
      }
      const fee = findComponent(single.components, "congestion_time");
      return finalizeCost(tariff, charged, chargeSeconds > 0 && (fee?.price ?? 0) > 0);
    }
  }

  let hasBaseEnergy = false;
  let hasBaseTime = false;
  let anyEnergy = false;
  let anyTime = false;
  let anyFlat = false;
  let anySession = false;
  let anyCongestion = false;
  let anyClockEdge = false;

  const cutElements: { element: TariffElement; from: number; until: number }[] = [];
  const elements: TariffEntry[] = [];

  for (const element of tariffElements) {
    const eligible = eligibleFor(element, session);
    const energy = findComponent(element.components, "energy");
    const time = findComponent(element.components, "time");
    if (eligible) {
      if (energy) hasBaseEnergy = true;
      if (time) hasBaseTime = true;
    }
    const [from, until] = shareSpan(element.restrictions, session);
    if (from < until) {
      cutElements.push({ element, from, until });
      if (element.restrictions?.startTime || element.restrictions?.endTime) {
        anyClockEdge = true;
      }
      if (!eligible) continue;
      const flat = findComponent(element.components, "flat");
      const sess = findComponent(element.components, "session");
      const congestion = findComponent(element.components, "congestion_time");
      const clockRestricted = hasClockRestriction(element.restrictions);
      if (energy) anyEnergy = true;
      if (time) anyTime = true;
      if (flat) anyFlat = true;
      if (sess) anySession = true;
      if (congestion) anyCongestion = true;
      elements.push({
        element,
        from,
        until,
        clockRestricted,
        energy,
        time,
        flat,
        session: sess,
        congestion,
      });
    }
  }

  // The type that makes up the base price: energy where an element this
  // session's power and current can use prices energy, else time; a flat or
  // session fee needs no coverage. When and how much do not decide it.
  const base: "energy" | "time" | undefined = hasBaseEnergy
    ? "energy"
    : hasBaseTime
      ? "time"
      : undefined;
  if (base === "energy" && !anyEnergy) return null;
  if (base === "time" && !anyTime) return null;
  if (!anyEnergy && !anyTime && !anyFlat && !anySession) return null;

  let startMinuteMs: number | undefined;
  const localAtSeconds = (seconds: number): LocalArrival => {
    if (startMinuteMs === undefined) {
      startMinuteMs = parseLocalMinuteMs(session.arrivalLocal.date, session.arrivalLocal.time);
    }
    return localAfterWithBase(session.arrivalLocal, startMinuteMs, seconds);
  };

  const cutSet = new Set<number>([0, 1]);
  for (const e of cutElements) {
    if (e.from >= 0 && e.from <= 1) cutSet.add(e.from);
    if (e.until >= 0 && e.until <= 1) cutSet.add(e.until);
  }
  const { arrivalLocal, chargeSeconds } = session;
  const startSec = minutesOf(arrivalLocal.time) * 60 + (arrivalLocal.second ?? 0);
  const mayCrossClockEdge =
    chargeSeconds > 0 &&
    (anyClockEdge ||
      arrivalLocal.change !== undefined ||
      startSec + chargeSeconds >= MINUTES_PER_DAY * 60);
  if (mayCrossClockEdge) {
    for (const cut of clockCuts(cutElements, session)) {
      if (cut >= 0 && cut <= 1) cutSet.add(cut);
    }
  }
  const cuts = [...cutSet].sort((a, b) => a - b);

  const charged: { component: Component; amount: number }[] = [];

  if (anyEnergy || anyTime) {
    const energyShares = anyEnergy ? new Map<Component, number>() : undefined;
    const timeShares = anyTime ? new Map<Component, number>() : undefined;
    let energyUncovered = false;
    let timeUncovered = false;

    for (let c = 1; c < cuts.length; c += 1) {
      const from = cuts[c - 1];
      const cut = cuts[c];
      if (from === undefined || cut === undefined) continue;
      const middle = (from + cut) / 2;
      let midSession: (SessionFacts & { connector: ChargingConnector }) | undefined;
      let matchedEnergy: Component | undefined;
      let matchedTime: Component | undefined;

      for (const entry of elements) {
        const wantEnergy = anyEnergy && matchedEnergy === undefined && entry.energy !== undefined;
        const wantTime = anyTime && matchedTime === undefined && entry.time !== undefined;
        if (!wantEnergy && !wantTime) continue;
        if (middle < entry.from || middle >= entry.until) continue;
        if (entry.clockRestricted) {
          midSession ??= {
            ...session,
            arrivalLocal: localAtSeconds(middle * session.chargeSeconds),
          };
          if (!tariffMatches(entry.element, midSession)) continue;
        }
        // Whether this element or a later one prices the stretch is not known.
        if (dependsOnCongestion(entry.element.restrictions)) return null;
        if (wantEnergy) matchedEnergy = entry.energy;
        if (wantTime) matchedTime = entry.time;
        if (
          (!anyEnergy || matchedEnergy !== undefined) &&
          (!anyTime || matchedTime !== undefined)
        ) {
          break;
        }
      }

      if (energyShares) {
        if (matchedEnergy) {
          energyShares.set(matchedEnergy, (energyShares.get(matchedEnergy) ?? 0) + cut - from);
        } else {
          energyUncovered = true;
          if (base === "energy") return null;
        }
      }
      if (timeShares) {
        if (matchedTime) {
          timeShares.set(matchedTime, (timeShares.get(matchedTime) ?? 0) + cut - from);
        } else {
          timeUncovered = true;
          if (base === "time") return null;
        }
      }
    }

    // A tariff whose base price covers only part of the session (a night
    // rate the charge runs into, a validity ending at midnight) says nothing
    // about the rest of it, so it cannot price the session. Other types are
    // paid only where their elements apply.
    if ((energyUncovered && base === "energy") || (timeUncovered && base === "time")) return null;

    if (energyShares) {
      for (const [component, share] of energyShares) {
        charged.push({
          component,
          amount: component.price * quantityOf(component, share, session) * gross(component),
        });
      }
    }
    if (timeShares) {
      for (const [component, share] of timeShares) {
        charged.push({
          component,
          amount: component.price * quantityOf(component, share, session) * gross(component),
        });
      }
    }
  }

  if (anyFlat || anySession) {
    let startSession: (SessionFacts & { connector: ChargingConnector }) | undefined;
    let matchedFlat: Component | undefined;
    let matchedSession: Component | undefined;
    for (const entry of elements) {
      const wantFlat = anyFlat && matchedFlat === undefined && entry.flat !== undefined;
      const wantSession = anySession && matchedSession === undefined && entry.session !== undefined;
      if (!wantFlat && !wantSession) continue;
      const r = entry.element.restrictions;
      const { minVehicleSocPct: minSoc, maxVehicleSocPct: maxSoc } = r ?? {};
      const bound = [minSoc, maxSoc].find(
        (b) => b !== undefined && sameSoc(b, session.arriveSocPct),
      );
      if (!within(bound ?? session.arriveSocPct, minSoc, maxSoc)) continue;
      if (entry.clockRestricted) {
        startSession ??= { ...session, arrivalLocal: localAtSeconds(0) };
        if (!tariffMatches(entry.element, startSession)) continue;
      }
      if (dependsOnCongestion(r)) return null;
      if (wantFlat) matchedFlat = entry.flat;
      if (wantSession) matchedSession = entry.session;
      if (
        (!anyFlat || matchedFlat !== undefined) &&
        (!anySession || matchedSession !== undefined)
      ) {
        break;
      }
    }
    if (matchedFlat) {
      charged.push({ component: matchedFlat, amount: matchedFlat.price * gross(matchedFlat) });
    }
    if (matchedSession) {
      charged.push({
        component: matchedSession,
        amount: matchedSession.price * gross(matchedSession),
      });
    }
  }

  const appliesAt = (entry: TariffEntry, share: number): boolean =>
    share >= entry.from &&
    share < entry.until &&
    (!entry.clockRestricted ||
      tariffMatches(entry.element, {
        ...session,
        arrivalLocal: localAtSeconds(share * chargeSeconds),
      }));
  return finalizeCost(
    tariff,
    charged,
    anyCongestion && chargeSeconds > 0 && mayPayCongestionFee(elements, cuts, appliesAt),
  );
}

/** The tariff type anyone can pay without a contract. */
const AD_HOC = "ad_hoc";

/**
 * Modelled cost of a planned session, on the cheapest tariff that prices it.
 * The candidates are the tariffs the chosen connector names, else the
 * site-wide ones no connector names. VAT is added unless the tariff's prices
 * include it. When an ad-hoc tariff prices the session, tariffs of another
 * known type (profile, regular, member, roaming) are left out, and an ad-hoc
 * tariff wins a tie. Without an exchange rate there is no cheapest tariff
 * across currencies. As with missing prices, return null for an unknown cost.
 */
export function estimateSessionCost(
  site: ChargingSite,
  pick: EvsePick,
  session: SessionFacts,
): SessionCost | null {
  if (site.tariffs.length === 0) return null;
  const connectorTariffIds = pick.connector.tariffIds;
  const candidates: EnergyTariff[] = [];
  if (connectorTariffIds.length > 0) {
    for (const t of site.tariffs) {
      if (connectorTariffIds.includes(t.id)) candidates.push(t);
    }
  }
  if (candidates.length === 0) {
    const referenced = new Set<string>();
    for (const e of site.evses) {
      for (const c of e.connectors) {
        for (const id of c.tariffIds) referenced.add(id);
      }
    }
    for (const t of site.tariffs) {
      if (!referenced.has(t.id)) candidates.push(t);
    }
  }
  const firstCandidate = candidates[0];
  if (!firstCandidate) return null;
  const withConnector = { ...session, connector: pick.connector };
  if (candidates.length === 1) {
    return costOn(firstCandidate, withConnector);
  }
  const costed: { adHoc: boolean; typed: boolean; cost: SessionCost }[] = [];
  let hasAdHoc = false;
  for (const tariff of candidates) {
    const cost = costOn(tariff, withConnector);
    if (!cost) continue;
    const adHoc = tariff.type === AD_HOC;
    if (adHoc) hasAdHoc = true;
    costed.push({ adHoc, typed: tariff.type !== undefined, cost });
  }
  const eligible = hasAdHoc ? costed.filter((c) => c.adHoc || !c.typed) : costed;
  const currency = eligible[0]?.cost.currency;
  if (eligible.some(({ cost }) => cost.currency !== currency)) return null;
  eligible.sort((a, b) => a.cost.amount - b.cost.amount || Number(b.adHoc) - Number(a.adHoc));
  return eligible[0]?.cost ?? null;
}

type OccupancyCache = WeakMap<ChargingSite, { pub?: number; cust?: number }>;

/**
 * Ranking penalty (seconds) for a site's CURRENT live occupancy, gated by how
 * soon after now we'd arrive. Soft nudge only, never a hard filter, so a busy
 * charger that is the only reachable option is still chosen. Zero when no
 * charge point has a fresh status or the arrival is beyond the horizon
 * (occupancy that far out says nothing about the state on arrival). We do NOT
 * predict future occupancy, only weigh the present state for imminent stops.
 */
function availabilityPenaltySec(
  { site, pick }: Candidate,
  vehicle: EvVehicleSpec,
  secondsFromNow: number,
  occupancyCache?: OccupancyCache,
): number {
  if (secondsFromNow > AVAILABILITY_HORIZON_SEC) return 0;
  let occupancy: number | undefined;
  const customers = forCustomers(site, pick.evse);
  let cachedEntry = occupancyCache?.get(site);
  if (cachedEntry) {
    occupancy = customers ? cachedEntry.cust : cachedEntry.pub;
  }
  if (occupancy === undefined) {
    const a = availabilityOf({ ...site, evses: evsesLike(site, pick.evse, vehicle) });
    occupancy = !a || a.total <= 0 ? 0 : 1 - Math.max(0, Math.min(1, a.available / a.total));
    if (occupancyCache) {
      cachedEntry ??= {};
      if (customers) cachedEntry.cust = occupancy;
      else cachedEntry.pub = occupancy;
      occupancyCache.set(site, cachedEntry);
    }
  }
  if (occupancy === 0) return 0;
  const proximity = 1 - Math.max(0, secondsFromNow) / AVAILABILITY_HORIZON_SEC; // 1 now … 0 at horizon
  return OCCUPANCY_PENALTY_SEC * occupancy * proximity;
}

/** A charging site, the charge point the vehicle would use, and where on the route it leaves for it. */
interface Candidate {
  site: ChargingSite;
  pick: EvsePick;
  /** Metres along the route to the point closest to the site. */
  alongM: number;
  /** Metres from that point straight to the site. */
  offRouteM: number;
}

/** A point of the route and its distance from the start. */
interface RoutePoint {
  alongM: number;
  point: LngLat;
}

/** Providers accept ordered bounds within one copy of the world. */
function chargerBoxes(centre: LngLat, radiusM: number): BoundingBox[] {
  const { west, east, south, north } = bboxAroundPoint(centre, radiusM);
  const box = (left: number, right: number) => ({
    west: left,
    east: right,
    south: Math.max(-90, south),
    north: Math.min(90, north),
  });
  if (east - west >= 360) return [box(-180, 180)];
  if (west < -180) return [box(-180, east), box(west + 360, 180)];
  if (east > 180) return [box(west, 180), box(-180, east - 360)];
  return [box(west, east)];
}

const STRETCH_CHUNK_SIZE = 32;

interface StretchChunk {
  start: number;
  end: number;
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
  canCull: boolean;
}

interface StretchIndex {
  points: readonly RoutePoint[];
  chunks: readonly StretchChunk[];
  bounds: Float64Array;
}

function createStretchIndex(points: readonly RoutePoint[]): StretchIndex {
  const chunks: StretchChunk[] = [];
  for (let start = 0; start < points.length; start += STRETCH_CHUNK_SIZE) {
    const end = Math.min(points.length, start + STRETCH_CHUNK_SIZE);
    let minLng = Number.POSITIVE_INFINITY;
    let maxLng = Number.NEGATIVE_INFINITY;
    let minLat = Number.POSITIVE_INFINITY;
    let maxLat = Number.NEGATIVE_INFINITY;
    let finite = true;
    for (let i = start; i < end; i += 1) {
      const entry = points[i];
      if (!entry) continue;
      const [pLng, pLat] = entry.point;
      if (!Number.isFinite(pLng) || !Number.isFinite(pLat)) {
        finite = false;
        break;
      }
      if (pLng < minLng) minLng = pLng;
      if (pLng > maxLng) maxLng = pLng;
      if (pLat < minLat) minLat = pLat;
      if (pLat > maxLat) maxLat = pLat;
    }
    const canCull = finite && minLng >= -180 && maxLng <= 180 && maxLng - minLng < 180;
    chunks.push({ start, end, minLng, maxLng, minLat, maxLat, canCull });
  }
  return { points, chunks, bounds: new Float64Array(chunks.length) };
}

/** The point closest to a site, compared on a flat map with exact chunk branch-and-bound. */
function closestInIndex([lng, lat]: LngLat, index: StretchIndex): RoutePoint | undefined {
  const { points, chunks, bounds } = index;
  if (points.length === 0) return undefined;
  const lngScale = Math.cos((lat * Math.PI) / 180);
  const queryCullable = Number.isFinite(lng) && Number.isFinite(lat) && lng >= -180 && lng <= 180;

  let seedChunk = 0;
  let seedBound = Number.POSITIVE_INFINITY;
  for (let c = 0; c < chunks.length; c += 1) {
    const chunk = chunks[c];
    if (!chunk) continue;
    let minApart = 0;
    if (queryCullable && chunk.canCull) {
      let dLng = 0;
      if (lng < chunk.minLng || lng > chunk.maxLng) {
        const dMin = Math.abs(chunk.minLng - lng);
        const dMax = Math.abs(chunk.maxLng - lng);
        const wMin = Math.min(dMin, 360 - dMin);
        const wMax = Math.min(dMax, 360 - dMax);
        dLng = Math.min(wMin, wMax);
      }
      const dLat =
        lat < chunk.minLat ? chunk.minLat - lat : lat > chunk.maxLat ? lat - chunk.maxLat : 0;
      minApart = (dLng * lngScale) ** 2 + dLat * dLat;
    }
    bounds[c] = minApart;
    if (minApart < seedBound) {
      seedBound = minApart;
      seedChunk = c;
    }
  }

  let closest: RoutePoint | undefined;
  let closestIndex = Number.POSITIVE_INFINITY;
  let least = Number.POSITIVE_INFINITY;

  const scanChunk = (chunk: StretchChunk) => {
    for (let i = chunk.start; i < chunk.end; i += 1) {
      const candidate = points[i];
      if (!candidate) continue;
      const [pointLng, pointLat] = candidate.point;
      const delta = Math.abs(pointLng - lng);
      const apart = (Math.min(delta, 360 - delta) * lngScale) ** 2 + (pointLat - lat) ** 2;
      if (apart < least || (apart === least && i < closestIndex)) {
        closest = candidate;
        closestIndex = i;
        least = apart;
      }
    }
  };

  const firstChunk = chunks[seedChunk];
  if (firstChunk) scanChunk(firstChunk);
  for (let c = 0; c < chunks.length; c += 1) {
    if (c === seedChunk) continue;
    const chunk = chunks[c];
    const minApart = bounds[c];
    if (!chunk || minApart === undefined) continue;
    if (chunk.start > closestIndex ? minApart >= least : minApart > least) continue;
    scanChunk(chunk);
  }
  return closest;
}

/** The car on the route, at the start or back from a stop. */
interface RouteCar {
  alongM: number;
  /** Seconds from the start of the trip. */
  seconds: number;
  /**
   * How far its charge goes, as the kWh the route takes from its start to
   * there. It is the same wherever the car is, so more of it is progress.
   */
  reachKwh: number;
}

/** A stop at a candidate as it would go: when, for how long, from and to which charge. */
interface Visit {
  candidate: Candidate;
  approach: MatrixCell;
  /** Charging to the target adds no range. Stop here only if the next charger needs a top-up. */
  topUpOnly: boolean;
  /** Reachable without the extra margin if the longer session runs past closing. */
  fallbackFor?: Visit;
  /** A revised session at the preceding stop, needed only if this visit is chosen. */
  extended?: Visit;
  /** How many of the stops planned so far come before it; the others are not needed with it. */
  stopsBefore: number;
  /** Seconds from the start of the trip. */
  arrivalSec: number;
  arriveKwh: number;
  departKwh: number;
  chargeSeconds: number;
  cost: SessionCost | null;
  /** The time of the whole trip with this stop and all charging still to do. */
  tripSeconds: number;
  /** The car back on the route, after a detour taken to be as long as the way there. */
  leaves: RouteCar;
}

/**
 * The price penalty is what the energy costs above the cheapest rate among
 * the alternatives for this stop in the same currency.
 */
function visitPenalty(
  visits: readonly (Visit | undefined)[],
  input: PlanInput,
  occupancyCache?: OccupancyCache,
  networkBiasCache?: Map<string, number>,
) {
  const costWeight = input.costWeight ?? 1;
  const startsInSec = (input.tripStartMs - input.nowMs) / 1000; // positive for a later departure
  const addedKwh = (visit: Visit) => visit.departKwh - visit.arriveKwh;
  const cheapest = new Map<string, number>();
  for (const visit of visits) {
    if (!visit?.cost) continue;
    const { amount, currency } = visit.cost;
    const rate = amount / addedKwh(visit);
    cheapest.set(currency, Math.min(rate, cheapest.get(currency) ?? Number.POSITIVE_INFINITY));
  }
  const costPenaltySec = (visit: Visit) => {
    if (!visit.cost) return 0;
    const { amount, currency } = visit.cost;
    const above = amount - (cheapest.get(currency) ?? 0) * addedKwh(visit);
    return Math.min(above * (3600 / VALUE_OF_TIME_PER_HOUR) * costWeight, MAX_COST_PENALTY_SEC);
  };
  const hasNetworkBias =
    (input.preferredNetworkKeys?.size ?? 0) > 0 || (input.avoidedNetworkKeys?.size ?? 0) > 0;
  const networkBiasSec = (site: ChargingSite) => {
    if (!hasNetworkBias) return 0;
    const rawName = site.operator?.name;
    if (!rawName) return 0;
    if (networkBiasCache) {
      const cached = networkBiasCache.get(rawName);
      if (cached !== undefined) return cached;
    }
    const operator = normalizeOperator(rawName);
    const bias = matchesAnyOperator(operator, input.preferredNetworkKeys)
      ? -NETWORK_PREFERENCE_BONUS_SEC
      : matchesAnyOperator(operator, input.avoidedNetworkKeys)
        ? NETWORK_AVOID_PENALTY_SEC
        : 0;
    networkBiasCache?.set(rawName, bias);
    return bias;
  };
  const accessPenaltySec = ({ site, pick }: Candidate) =>
    site.audience === "unknown" || forCustomers(site, pick.evse) ? NOT_PUBLIC_PENALTY_SEC : 0;
  return (visit: Visit) =>
    availabilityPenaltySec(
      visit.candidate,
      input.vehicle,
      startsInSec + visit.arrivalSec,
      occupancyCache,
    ) +
    accessPenaltySec(visit.candidate) +
    networkBiasSec(visit.candidate.site) +
    costPenaltySec(visit);
}

/** When the preceding stop can change, compare the preferences at both stops. */
function rankVisits(
  visits: readonly Visit[],
  input: PlanInput,
  chosen: readonly Visit[] = [],
  occupancyCache?: OccupancyCache,
  networkBiasCache?: Map<string, number>,
): Visit[] {
  const lastChosen = chosen.at(-1);
  const previous = (visit: Visit) =>
    visit.extended ?? (visit.stopsBefore === chosen.length ? lastChosen : undefined);
  const penalty = visitPenalty(visits, input, occupancyCache, networkBiasCache);
  let hasAnyPrevious = false;
  const previousList: (Visit | undefined)[] = [];
  for (const visit of visits) {
    const before = previous(visit);
    previousList.push(before);
    if (before !== undefined) hasAnyPrevious = true;
  }
  const previousPenalty = hasAnyPrevious
    ? visitPenalty(previousList, input, occupancyCache, networkBiasCache)
    : undefined;
  let lastChosenPenalty: number | undefined;
  const spareKwh = input.vehicle.batteryKwh * DETOUR_RESERVE_KWH_FRAC;
  return visits
    .map((visit, i) => {
      const before = previousList[i];
      const tight = before && visit.arriveKwh + REACH_EPS_KWH < spareKwh;
      let beforePenalty = 0;
      if (before && previousPenalty) {
        if (before === lastChosen) {
          lastChosenPenalty ??= previousPenalty(before);
          beforePenalty = lastChosenPenalty;
        } else {
          beforePenalty = previousPenalty(before);
        }
      }
      const score =
        visit.tripSeconds + penalty(visit) + beforePenalty + (tight ? TIGHT_MARGIN_PENALTY_SEC : 0);
      return { visit, score };
    })
    .sort(
      (a, b) =>
        a.score - b.score || a.visit.candidate.site.id.localeCompare(b.visit.candidate.site.id),
    )
    .map(({ visit }) => visit);
}

/**
 * Whether a vehicle may charge at a site all the time between two instants, as
 * far as its hours say: those without a definite answer do not rule it out. A
 * stated exception replaces the hours for as long as it lasts.
 */
async function mayChargeThroughout(
  site: ChargingSite,
  fromMs: number,
  untilMs: number,
  isOpenThroughout: PlanCallbacks["isOpenThroughout"],
): Promise<boolean> {
  if (site.chargingWhenClosed) return true;
  const exceptions = (site.openingHoursExceptions ?? [])
    .map(({ start, end, open }) => ({ from: Date.parse(start), until: Date.parse(end), open }))
    .filter(({ from, until }) => from < untilMs && until > fromMs)
    .sort((a, b) => a.from - b.from);
  if (exceptions.some(({ open }) => !open)) return false;
  let restMs = fromMs;
  for (const { from, until } of [...exceptions, { from: untilMs, until: untilMs }]) {
    if (from > restMs && site.openingHours) {
      const open = await isOpenThroughout?.(site, new Date(restMs), new Date(from));
      if (open === false) return false;
    }
    restMs = Math.max(restMs, until);
  }
  return true;
}

/**
 * Plans the charging stops of a route. Each stop is looked for around the
 * farthest point the car reaches with its reserve, then back to where the car
 * is, then on to where its battery is empty. If none works, it looks as
 * far as a full charge at the preceding stop would take it. A stop has to
 * take the car farther than it gets without it, and replaces earlier stops the
 * car does not need to get there: none is charged at twice, and one that
 * leads nowhere makes way for one that does. When no stop keeps the reserve,
 * the car arrives with less. Both the stops and the searches of a plan are
 * limited.
 */
export async function planCharges(input: PlanInput, cb: PlanCallbacks): Promise<ChargePlan> {
  const { route, vehicle } = input;
  const { geometry } = route;
  const destination = geometry.at(-1);
  const chosen: Visit[] = [];
  const warnings: PlanWarning[] = [];
  const { energy, vertexM } = energyAlongWithDistances(route, vehicle, {
    ambientTempC: input.ambientTempC,
  });
  const clockCache = createClockCache();
  const occupancyCache: OccupancyCache = new WeakMap();
  const networkBiasCache = new Map<string, number>();
  const isOpenCache = new WeakMap<Visit, Promise<boolean>>();
  const tripKwh = energy.usedAt(energy.lengthM);
  const detourKwhPerKm =
    (vehicle.baseWhPerKm * DETOUR_UPLIFT * tempDerate(input.ambientTempC)) / 1000;
  const spareKwh = vehicle.batteryKwh * DETOUR_RESERVE_KWH_FRAC;
  const windowKm = Math.min(
    MAX_WINDOW_KM,
    Math.max(15, (vehicle.batteryKwh / vehicle.baseWhPerKm) * 1000 * 0.15),
  );
  const windowM = windowKm * 1000;
  const stepM = 2 * windowM * 0.95;

  // The car at the start and after each stop.
  let car: RouteCar = { alongM: 0, seconds: 0, reachKwh: input.socStartKwh };
  const cars = [car];
  let misses: PlanWarning["kind"][] = []; // why each search since the last stop found none

  const routePoint = (alongM: number): RoutePoint => ({
    alongM,
    point: positionAt(geometry, vertexM, alongM).point,
  });
  const driveSeconds = (fromM: number, toM: number) =>
    (route.duration * (toM - fromM)) / (energy.lengthM || 1);
  const arrivesWith = (leftKwh: number) => car.reachKwh >= tripKwh + leftKwh - REACH_EPS_KWH;

  const fullReach = (visit: Visit) =>
    visit.leaves.reachKwh + (vehicle.batteryKwh - visit.departKwh);

  // The next gap is not known yet. Keep both quick stops and ones from
  // which a full battery takes the car farthest, even in a crowded window.
  const alternatives = (visits: Visit[]) => {
    const quick = rankVisits(visits, input, [], occupancyCache, networkBiasCache);
    // Give each increase in range a chance before a slower stop that
    // reaches no farther. Keep the others as backups in case of closing.
    let reach = 0;
    const farther = quick.filter((v) => {
      if (fullReach(v) <= reach) return false;
      reach = fullReach(v);
      return true;
    });
    const far = farther.toReversed();
    return [...new Set([...far.flatMap((v, i) => [v, itemAt(farther, i, "visit")]), ...quick])];
  };

  /** Where to look for the next stop, in this order. Neighbouring search boxes overlap a little. */
  const searchPoints = () => {
    const emptyM = energy.distanceFor(car.reachKwh);
    const safeKwh = car.reachKwh - input.socArrivalMinKwh - spareKwh;
    const firstM = Math.max(car.alongM, energy.distanceFor(safeKwh));
    const points = [firstM];
    for (let m = firstM; m - windowM > car.alongM; points.push(m))
      m = Math.max(car.alongM, m - stepM);
    for (let m = firstM; m + windowM < emptyM; points.push(m)) m = Math.min(emptyM, m + stepM);
    const last = chosen.at(-1);
    const fullKwh = last ? fullReach(last) : car.reachKwh;
    return { points, ordinaryCount: points.length, fullKwh, previous: last ? [last] : [] };
  };
  let search = searchPoints();

  // Only after the ordinary search do we know the range of all the top-ups.
  const searchBeyond = () => {
    const emptyM = energy.distanceFor(car.reachKwh);
    const fullM = energy.distanceFor(search.fullKwh);
    // Overlap the edge of the ordinary range without repeating its search.
    // A charger just inside it can take a little more to reach by road.
    if (fullM > emptyM) {
      const beyondM = Math.min(emptyM + windowM / 2, fullM);
      search.points.push(beyondM);
      for (let m = beyondM; m + windowM < fullM; search.points.push(m))
        m = Math.min(fullM, m + stepM);
    }
  };

  /** Charge for the gap and the same detour margin used on the final route. */
  const chargeForGap = (last: Visit, requiredReachKwh: number): Visit => {
    const { candidate, arriveKwh, arrivalSec } = last;
    // A provisional final stop may now need less than a full charge.
    const needKwh = last.departKwh + (requiredReachKwh + spareKwh - last.leaves.reachKwh);
    const departKwh = departureKwh(input, arriveKwh, needKwh, false);
    if (departKwh === last.departKwh) return last;
    const session = sessionAt(
      candidate.site,
      candidate.pick,
      vehicle,
      {
        arrivalMs: input.tripStartMs + arrivalSec * 1000,
        arriveKwh,
        departKwh,
      },
      clockCache,
    );
    const extraSeconds = session.chargeSeconds - last.chargeSeconds;
    return {
      ...last,
      ...session,
      topUpOnly: false,
      departKwh,
      leaves: {
        alongM: last.leaves.alongM,
        seconds: last.leaves.seconds + extraSeconds,
        reachKwh: last.leaves.reachKwh + (departKwh - last.departKwh),
      },
    };
  };

  /**
   * Ways to reach a candidate by road. Compare alternative charging sessions
   * only after the matrix has bounded the number of sites.
   */
  const visitTo = (
    candidate: Candidate,
    fromM: number,
    approach: MatrixCell,
    onwardSeconds: number,
    estimate = false,
  ): Visit[] | null => {
    const { site, pick, alongM, offRouteM } = candidate;
    // The detour is what the road to the site takes beyond the route itself.
    const detourKm = Math.max(offRouteM, approach.km * 1000 - (alongM - fromM)) / 1000;
    const detour = {
      kwh: detourKm * detourKwhPerKm,
      seconds: Math.max(0, approach.seconds - driveSeconds(fromM, alongM)),
    };
    const thereKwh = energy.usedAt(alongM) + detour.kwh;
    // Never the car that has just charged here: this stop would take the place of that one.
    const passing = cars.filter(
      (earlier, i) => earlier.alongM <= alongM && chosen[i - 1]?.candidate.site.id !== site.id,
    );
    const from = passing.find(({ reachKwh }) => reachKwh >= thereKwh + spareKwh) ?? passing.at(-1);
    if (!from) return null;
    const needsCharge = from.reachKwh < thereKwh;
    if (needsCharge && (from !== car || misses.length < search.ordinaryCount)) return null;

    const after = (extended?: Visit): Visit | null => {
      const departure = extended?.leaves ?? from;
      const arriveKwh = Math.max(0, departure.reachKwh - thereKwh);
      // The last stop when the rest of the trip fits on one charge. If that leaves less
      // than the reserve, the search goes on for a stop that keeps it.
      const finishKwh = detour.kwh + tripKwh - energy.usedAt(alongM);
      const needKwh = finishKwh + input.socArrivalMinKwh;
      const isLast = finishKwh <= vehicle.batteryKwh;
      const target = departureKwh(input, arriveKwh, isLast ? needKwh : 0, isLast);
      // At an early stop even the shortest useful top-up must cover going
      // there and back plus the margin. Check its hours for at least that long.
      const breakEven = arriveKwh + 2 * detour.kwh;
      const topUpOnly =
        !chosen.length &&
        !isLast &&
        misses.length < search.ordinaryCount &&
        target < breakEven + MIN_PROGRESS_KWH;
      const departKwh = topUpOnly ? Math.min(vehicle.batteryKwh, breakEven + spareKwh) : target;
      const reachKwh = energy.usedAt(alongM) + departKwh - detour.kwh;
      if (reachKwh < Math.max(car.reachKwh, departure.reachKwh) + MIN_PROGRESS_KWH) return null;

      const arrivalSec =
        departure.seconds + driveSeconds(departure.alongM, alongM) + detour.seconds;
      const arrivalMs = input.tripStartMs + arrivalSec * 1000;
      const session = sessionAt(
        site,
        pick,
        vehicle,
        { arriveKwh, departKwh, arrivalMs },
        clockCache,
      );
      const { chargeSeconds, cost } = session;
      // What this stop leaves to charge later is taken to go at the car's own speed.
      const laterKwh = Math.max(0, needKwh - departKwh);
      const laterSeconds = (laterKwh / Math.max(vehicle.maxDcKw, vehicle.maxAcKw)) * 3600;
      return {
        candidate,
        approach,
        topUpOnly,
        extended,
        stopsBefore: extended ? extended.stopsBefore + 1 : cars.indexOf(from),
        arrivalSec,
        arriveKwh,
        departKwh,
        chargeSeconds,
        cost,
        tripSeconds: arrivalSec + chargeSeconds + laterSeconds + onwardSeconds,
        leaves: { alongM, seconds: arrivalSec + chargeSeconds + detour.seconds, reachKwh },
      };
    };
    const last = chosen.at(-1);
    const direct = needsCharge ? null : after();
    if (!needsCharge && (from !== car || !last || estimate)) return direct && [direct];
    const possible = search.previous.filter(
      (v) =>
        v.candidate.site.id !== site.id &&
        v.leaves.alongM <= alongM &&
        fullReach(v) + REACH_EPS_KWH >= thereKwh,
    );
    return (estimate ? possible.slice(0, 1) : possible).flatMap((v) => {
      const revised = chargeForGap(v, thereKwh);
      if (revised === last) return direct ?? [];
      const next = after(revised);
      if (!next) return [];
      if (v === last && direct && revised.departKwh > last.departKwh)
        return [next, { ...direct, fallbackFor: next }];
      return next;
    });
  };

  // A replacement may reach farther but take hours longer. Compare it with
  // charging longer at the chosen stop once the next charger is known.
  const forGap = (v: Visit) =>
    v.topUpOnly || (v.stopsBefore === chosen.length - 1 && v.leaves.reachKwh < tripKwh);

  const rememberAlternatives = async (
    visits: Visit[],
    visitsBySite: Map<ChargingSite, Visit[]>,
  ) => {
    const last = chosen.at(-1);
    const previous = new Map(search.previous.map((v) => [v.candidate.site.id, v]));
    if (last) previous.delete(last.candidate.site.id);
    for (const visit of visits) {
      const { id } = visit.candidate.site;
      if (
        !visit.extended &&
        forGap(visit) &&
        id !== last?.candidate.site.id &&
        fullReach(visit) >= car.reachKwh + MIN_PROGRESS_KWH &&
        (await isChoice(visit, visitsBySite.get(visit.candidate.site) ?? []))
      )
        previous.set(id, visit);
    }
    search.previous = alternatives([...previous.values()]).slice(0, MAX_ALTERNATIVES);
    if (last) search.previous.push(last);
    search.fullKwh = Math.max(car.reachKwh, ...search.previous.map(fullReach));
  };

  const bestFirst = (visits: readonly Visit[]): Visit[] => {
    const next = visits.filter((v) => !forGap(v));
    return [
      ...rankVisits(next, input, chosen, occupancyCache, networkBiasCache),
      ...alternatives(visits.filter(forGap)),
    ];
  };

  const isOpenFor = (visit: Visit): Promise<boolean> => {
    let cached = isOpenCache.get(visit);
    if (cached === undefined) {
      const { candidate, arrivalSec, chargeSeconds } = visit;
      const fromMs = input.tripStartMs + arrivalSec * 1000;
      const untilMs = fromMs + chargeSeconds * 1000;
      cached = mayChargeThroughout(candidate.site, fromMs, untilMs, cb.isOpenThroughout);
      isOpenCache.set(visit, cached);
    }
    return cached;
  };

  /**
   * Whether a visit is open and the one its site stands for among `visits`: its
   * charge point for customers stands back for its public one, which comes first,
   * unless that one is closed.
   */
  const isChoice = async (visit: Visit, visits: readonly Visit[]): Promise<boolean> => {
    // The final route will charge for the margin wherever possible, even
    // when the shorter session scores better at a slow charger.
    if (visit.fallbackFor && (await isChoice(visit.fallbackFor, visits))) return false;
    if (visit.extended && !(await isOpenFor(visit.extended))) return false;
    for (const other of visits) {
      if (
        other.candidate.site === visit.candidate.site &&
        other.extended?.candidate === visit.extended?.candidate &&
        (await isOpenFor(other))
      )
        return other === visit;
    }
    return false;
  };

  let searches = 0;
  while (destination && searches < MAX_SEARCHES) {
    if (arrivesWith(input.socArrivalMinKwh) || chosen.length === MAX_STOPS) break;
    if (misses.length === search.ordinaryCount) searchBeyond();
    const centreM = search.points[misses.length];
    if (centreM === undefined) break;

    const boxes = chargerBoxes(routePoint(centreM).point, windowM);
    if (searches + boxes.length > MAX_SEARCHES) break;
    searches += boxes.length;
    let sites: ChargingSite[];
    try {
      sites = await cb.requestCorridorChargers(boxes);
    } catch (err) {
      if (!(err instanceof ChargerSourcesUnavailableError)) throw err;
      misses.push("charger-sources-unavailable");
      break;
    }
    if (sites.length === 0) {
      misses.push("no-charger-data");
      continue;
    }

    const connCompatible = sites.flatMap((site) =>
      pickEvses(site, vehicle).map((pick) => ({ site, pick })),
    );
    if (connCompatible.length === 0) {
      misses.push("unreachable");
      continue;
    }
    // Exclusive mode: hard whitelist by operator. The soft network bias still applies
    // among survivors. Empty whitelist ⇒ no filter. If it removes everything, this
    // is a distinct, user-actionable warning (not a generic "unreachable").
    const allowed = input.exclusiveNetworkKeys;
    const compatible = allowed?.size
      ? connCompatible.filter(({ site }) =>
          matchesAnyOperator(normalizeOperator(site.operator?.name), allowed),
        )
      : connCompatible;
    if (compatible.length === 0) {
      misses.push("no-allowed-network");
      continue;
    }

    // Only the part of the route the car can reach: a road it takes again later is out of reach.
    const stretchM = Math.max(0, centreM - 2 * windowM);
    const rangeKwh = misses.length < search.ordinaryCount ? car.reachKwh : search.fullKwh;
    const stretchEndM = Math.min(energy.distanceFor(rangeKwh), centreM + 2 * windowM);
    const stretch = Array.from(
      { length: Math.ceil((stretchEndM - stretchM) / ROUTE_STEP_M) + 1 },
      (_, i) => routePoint(Math.min(stretchEndM, stretchM + i * ROUTE_STEP_M)),
    );
    const stretchIndex = createStretchIndex(stretch);
    const candidates: Candidate[] = [];
    let lastSite: ChargingSite | undefined;
    let lastAlongM = 0;
    let lastOffRouteM = 0;
    let lastMatched = false;
    for (const { site, pick } of compatible) {
      if (site !== lastSite) {
        lastSite = site;
        const closest = closestInIndex(site.coordinates, stretchIndex);
        if (closest) {
          lastMatched = true;
          lastAlongM = closest.alongM;
          lastOffRouteM = haversineDistance(closest.point, site.coordinates);
        } else {
          lastMatched = false;
        }
      }
      if (lastMatched) {
        candidates.push({ site, pick, alongM: lastAlongM, offRouteM: lastOffRouteM });
      }
    }
    // One point of the route before all of them, for one row of road distances.
    const firstM = candidates.reduce((min, { alongM }) => Math.min(min, alongM), centreM);
    const fromM = Math.max(0, firstM - APPROACH_LEAD_M);
    const fromPoint = routePoint(fromM).point;
    // The public and customer-only options share the same road distance.
    // Keep both, public first, to check their hours at the actual arrival time.
    const bySite = Map.groupBy(candidates, ({ site }) => site);
    let routedSites = [...bySite.keys()];
    if (routedSites.length > MAX_ROUTED_SITES) {
      const straightLine = (from: LngLat, to: LngLat): MatrixCell => {
        const km = haversineDistance(from, to) / 1000;
        return { km, seconds: (km / STRAIGHT_LINE_KMH) * 3600 };
      };
      const visits = candidates.flatMap((candidate) => {
        const { coordinates } = candidate.site;
        const approach = straightLine(fromPoint, coordinates);
        const onward = straightLine(coordinates, destination);
        return visitTo(candidate, fromM, approach, onward.seconds, true) ?? [];
      });
      // The others come last: by road the car may get there at another time.
      const options = Map.groupBy(visits, ({ candidate }) => candidate.site);
      const choices: ChargingSite[] = [];
      const others: ChargingSite[] = [];
      for (const visit of bestFirst(visits)) {
        if (choices.length === MAX_ROUTED_SITES) break;
        const { site } = visit.candidate;
        const open = await isChoice(visit, options.get(site) ?? []);
        (open ? choices : others).push(site);
      }
      routedSites = [...new Set([...choices, ...others])].slice(0, MAX_ROUTED_SITES);
    }
    if (routedSites.length === 0) {
      misses.push("unreachable");
      continue;
    }
    // Only the ways to and from each site matter, never those between sites.
    const siteCoordinates = routedSites.map((site) => site.coordinates);
    let approach: (MatrixCell | null)[][];
    let onward: (MatrixCell | null)[][];
    try {
      [approach, onward] = await Promise.all([
        cb.requestMatrix([fromPoint], siteCoordinates),
        cb.requestMatrix(siteCoordinates, [destination]),
      ]);
    } catch {
      misses.push("unreachable");
      break;
    }

    const visits = routedSites.flatMap((site, i) => {
      const toSite = approach[0]?.[i];
      const fromSite = onward[i]?.[0];
      if (!toSite || !fromSite) return [];
      return (bySite.get(site) ?? []).flatMap(
        (candidate) => visitTo(candidate, fromM, toSite, fromSite.seconds) ?? [],
      );
    });
    const visitsBySite = Map.groupBy(visits, ({ candidate }) => candidate.site);
    let best: Visit | undefined;
    for (const visit of bestFirst(visits)) {
      if (forGap(visit)) break;
      if (!(await isChoice(visit, visitsBySite.get(visit.candidate.site) ?? []))) continue;
      best = visit;
      break;
    }
    if (!best) {
      await rememberAlternatives(visits, visitsBySite);
      misses.push("unreachable");
      continue;
    }

    const { stopsBefore, extended } = best;
    if (extended) {
      chosen[stopsBefore - 1] = extended;
      cars[stopsBefore] = extended.leaves;
    }
    chosen.length = stopsBefore;
    chosen.push(best);
    car = best.leaves;
    cars.length = stopsBefore + 1;
    cars.push(car);
    search = searchPoints();
    if (!extended && !arrivesWith(0)) await rememberAlternatives(visits, visitsBySite);
    misses = [];
  }

  const stops: PlannedStop[] = [];
  for (const [i, visit] of chosen.entries()) {
    const { candidate, arriveKwh, departKwh, chargeSeconds } = visit;
    const { site, pick } = candidate;
    const next = chosen[i + 1];
    stops.push({
      // Earlier approaches affect arrival time and tariffs. A longer charge
      // also uses the approach to the next site to set the departure charge.
      matrixContributors: snapshotContributors(
        stops.at(-1)?.matrixContributors ?? [],
        visit.approach.contributors ?? [],
        next?.extended ? (next.approach.contributors ?? []) : [],
      ),
      site,
      evse: pick.evse,
      connector: pick.standard,
      connectorKey: pick.connector.key,
      customersOnly: forCustomers(site, pick.evse),
      powerKw: pick.powerKw,
      coordinates: site.coordinates,
      arriveSocKwh: arriveKwh,
      departSocKwh: departKwh,
      chargeSeconds,
      addedKwh: departKwh - arriveKwh,
      estimatedCost: visit.cost ?? undefined,
    });
  }

  if (misses.length > 0 && misses.every((kind) => kind === "no-charger-data"))
    warnings.push({ kind: "no-charger-data" });
  if (misses.includes("charger-sources-unavailable"))
    warnings.push({ kind: "charger-sources-unavailable" });
  if (!arrivesWith(0)) {
    const afterStopIndex = stops.length - 1;
    const kind = misses.includes("no-allowed-network") ? "no-allowed-network" : "unreachable";
    warnings.push({ kind, afterStopIndex });
  }

  return {
    stops,
    warnings,
    totalChargeSeconds: stops.reduce((a, s) => a + s.chargeSeconds, 0),
    totalEnergyKwh: tripKwh,
  };
}

/**
 * A plan as it goes on `input.route`, the route through its stops, whose legs
 * can take more or less charge and time than the plan's estimate. The stops
 * stay the same. Their sessions follow each other from leg to leg, and each
 * charges at least what the next leg needs. When the route does not have a leg
 * to every stop and to the destination, the sessions stay as they are, and
 * only the charge of the trip as a whole is checked.
 */
export async function planOnRoute(
  plan: ChargePlan,
  input: PlanInput,
  isOpenThroughout: PlanCallbacks["isOpenThroughout"],
): Promise<ChargePlan> {
  const { route, vehicle, socStartKwh, socArrivalMinKwh } = input;
  const { batteryKwh } = vehicle;
  const { energy } = energyAlongWithDistances(route, vehicle, { ambientTempC: input.ambientTempC });
  const clockCache = createClockCache();
  const totalEnergyKwh = energy.usedAt(energy.lengthM);
  let warnings = [...plan.warnings];
  const blocksTrip = (w: PlanWarning) =>
    w.kind === "unreachable" || w.kind === "no-allowed-network";
  const toDestination = plan.stops.length;
  let runsEmpty = false;
  /** Warns of what a leg leaves in the battery. The car does not get farther than one it runs empty on. */
  const check = (legIndex: number, leftKwh: number) => {
    if (runsEmpty) return;
    const reserveKwh = legIndex === toDestination ? socArrivalMinKwh : 0;
    if (leftKwh < -REACH_EPS_KWH) {
      runsEmpty = true;
      warnings.push({ kind: "unreachable", afterStopIndex: legIndex - 1 });
    } else if (leftKwh < reserveKwh - batteryKwh * RESERVE_SLACK_FRAC) {
      warnings.push({ kind: "below-reserve" });
    } else if (leftKwh < reserveKwh + batteryKwh * TIGHT_MARGIN_FRAC - REACH_EPS_KWH) {
      warnings.push({ kind: "tight-margin", legIndex });
    }
  };

  const legs = toDestination > 0 ? route.legs : [route];
  if (legs.length !== toDestination + 1) {
    const addedKwh = plan.stops.reduce((sum, stop) => sum + stop.addedKwh, 0);
    if (!warnings.some(blocksTrip)) check(toDestination, socStartKwh + addedKwh - totalEnergyKwh);
    return { ...plan, warnings, totalEnergyKwh };
  }

  // What each leg takes: its share of the route by distance.
  const legsM = legs.reduce((sum, { distance }) => sum + distance, 0) || 1;
  let alongM = 0;
  const legKwh = legs.map(({ distance }) => {
    const beforeKwh = energy.usedAt((alongM / legsM) * energy.lengthM);
    alongM += distance;
    return energy.usedAt((alongM / legsM) * energy.lengthM) - beforeKwh;
  });
  // The estimate allowed the same detour out of the charger as into it.
  // The routed last leg can fit on a full charge even when that estimate did not.
  if (
    toDestination > 0 &&
    energy.lengthM > 0 &&
    itemAt(legs, toDestination, "leg").distance > 0 &&
    itemAt(legKwh, toDestination, "leg") <= batteryKwh + REACH_EPS_KWH
  ) {
    warnings = warnings.filter((w) => !blocksTrip(w) || w.afterStopIndex !== toDestination - 1);
  }
  const goesOn = !warnings.some(blocksTrip);
  let departKwh = socStartKwh;
  let seconds = 0;
  const stops: PlannedStop[] = [];
  for (const [i, stop] of plan.stops.entries()) {
    const { site, evse, connector: standard, powerKw } = stop;
    const connectorIndex = evse.connectors.findIndex(({ key }) => key === stop.connectorKey);
    const connector = itemAt(evse.connectors, connectorIndex, "connector");
    const leftKwh = departKwh - itemAt(legKwh, i, "leg");
    check(i, leftKwh);
    const arriveKwh = Math.max(0, leftKwh);
    const isLast = i === toDestination - 1;
    const spareKwh = isLast ? socArrivalMinKwh : batteryKwh * DETOUR_RESERVE_KWH_FRAC;
    // After the last stop of a plan that ends there, no leg is known to be within reach.
    const needKwh = isLast && !goesOn ? 0 : itemAt(legKwh, i + 1, "leg") + spareKwh;
    departKwh = departureKwh(input, arriveKwh, needKwh, isLast && goesOn);
    seconds += itemAt(legs, i, "leg").duration;
    const arrivalMs = input.tripStartMs + seconds * 1000;
    const pick = { evse, connector, standard, powerKw };
    const session = sessionAt(site, pick, vehicle, { arriveKwh, departKwh, arrivalMs }, clockCache);
    const { chargeSeconds, cost } = session;
    const untilMs = arrivalMs + chargeSeconds * 1000;
    seconds += chargeSeconds;
    stops.push({
      ...stop,
      matrixContributors: undefined, // the legs say when and with what charge it arrives
      arriveSocKwh: arriveKwh,
      departSocKwh: departKwh,
      chargeSeconds,
      addedKwh: departKwh - arriveKwh,
      estimatedCost: cost ?? undefined,
      mayBeClosed: !(await mayChargeThroughout(site, arrivalMs, untilMs, isOpenThroughout)),
    });
  }
  const arrivalSocKwh = departKwh - itemAt(legKwh, toDestination, "leg");
  if (goesOn) check(toDestination, arrivalSocKwh);
  return {
    stops,
    warnings,
    totalChargeSeconds: stops.reduce((sum, stop) => sum + stop.chargeSeconds, 0),
    totalEnergyKwh,
    ...(goesOn && !runsEmpty ? { arrivalSocKwh } : {}),
  };
}
