import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as containedProbeDelay } from "node:timers/promises";
import type {
  HealthResponse,
  InitialResponse,
  PlanResponse,
  RentalsResponse,
  StopsResponse,
  StopTime,
  StoptimesResponse,
} from "@motis-project/motis-client";
import { haversineMeters } from "@openmapx/core/utils/geo-server";
import type { TransitousLock } from "@openmapx/transitous-core";
import { MOTIS_VERSION } from "@openmapx/transitous-core";
import { atomicWriteJsonSync } from "../../utils/atomic-write.js";
import { dataWorkerDeadline, dataWorkerSignal } from "../execution/worker-scope.js";
import { CAPABILITY_SNAPSHOT_FILENAME, type MotisCandidateManifest } from "./candidate.js";
import {
  type BboxQuery,
  departuresUrl,
  elevationPlanUrl,
  healthUrl,
  type JourneyQuery,
  mapInitialUrl,
  mapStopsUrl,
  oneToManyIntermodalUrl,
  planUrl,
  rentalPlanUrl,
  rentalsUrl,
  routedTransferPlanUrl,
  scheduledPlanUrl,
} from "./motis-endpoints.js";
import { DEFAULT_PROBE_TIMEOUT_MS, fetchWithTimeout, parseIntEnv } from "./motis-probe.js";

type JsonRecord = Record<string, unknown>;

export interface ProbeOutcome {
  name: string;
  durationMs: number;
  url: string;
  ok: boolean;
  evidence?: string;
}

export interface ObservedRentalCapabilities {
  providerIds: string[];
  providerGroupIds: string[];
  formFactors: string[];
  returnConstraints: string[];
  providerBboxes: Record<string, [number, number, number, number]>;
}

export interface ObservedReachabilityCapabilities {
  motisVersion: string | null;
  hasStreetRouting: boolean;
  maxOneToManySize: number;
  maxOneToAllTravelTimeMinutes: number;
  maxPrePostTransitSeconds: number;
  maxDirectSeconds: number;
  oneToManyIntermodalVerified: boolean;
  canaryDurationMs: number | null;
}

export interface FunctionalProbeReport {
  ok: boolean;
  outcomes: ProbeOutcome[];
  health?: HealthResponse;
  rentals?: ObservedRentalCapabilities;
  planningFeatures: { hasRoutedTransfers: boolean; hasElevation: boolean };
  reachability: ObservedReachabilityCapabilities;
  failure?: ProbeOutcome;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeHealth(value: unknown, expectsGbfs: boolean): HealthResponse {
  if (!isRecord(value)) throw new Error("health response is not an object");
  if (value.rt !== undefined && typeof value.rt !== "boolean")
    throw new Error("health.rt is not boolean");
  if (value.gbfs !== undefined && typeof value.gbfs !== "boolean")
    throw new Error("health.gbfs is not boolean");
  if (expectsGbfs && value.gbfs !== true)
    throw new Error("candidate expects GBFS but health.gbfs is not true");
  return value as HealthResponse;
}

function decodeInitial(value: unknown): InitialResponse {
  if (!isRecord(value) || typeof value.lat !== "number" || typeof value.lon !== "number") {
    throw new Error("initial response lacks numeric lat/lon");
  }
  if (!isRecord(value.serverConfig)) throw new Error("initial response lacks serverConfig");
  return value as InitialResponse;
}

function finiteLimit(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function observedReachability(initial: InitialResponse): ObservedReachabilityCapabilities {
  const config = initial.serverConfig as unknown as JsonRecord;
  return {
    motisVersion: typeof config.motisVersion === "string" ? config.motisVersion : null,
    hasStreetRouting: config.hasStreetRouting === true,
    maxOneToManySize: finiteLimit(config.maxOneToManySize),
    maxOneToAllTravelTimeMinutes: finiteLimit(config.maxOneToAllTravelTimeLimit),
    maxPrePostTransitSeconds: finiteLimit(config.maxPrePostTransitTimeLimit),
    maxDirectSeconds: finiteLimit(config.maxDirectTimeLimit),
    oneToManyIntermodalVerified: false,
    canaryDurationMs: null,
  };
}

function decodeOneToManyIntermodal(value: unknown): void {
  if (!isRecord(value)) throw new Error("one-to-many response is not an object");
  if (!Array.isArray(value.street_durations) || value.street_durations.length !== 1) {
    throw new Error("one-to-many street durations do not align with destinations");
  }
  if (!Array.isArray(value.transit_durations) || value.transit_durations.length !== 1) {
    throw new Error("one-to-many transit durations do not align with destinations");
  }
}

function decodeStops(value: unknown): StopsResponse {
  if (!Array.isArray(value)) throw new Error("stops response is not an array");
  return value as StopsResponse;
}

function decodeDepartures(value: unknown): StopTime[] {
  if (!isRecord(value) || !Array.isArray(value.stopTimes))
    throw new Error("departures response lacks a stopTimes array");
  return (value as StoptimesResponse).stopTimes;
}

function decodePlan(value: unknown, requireItinerary: boolean): PlanResponse {
  if (!isRecord(value) || !Array.isArray(value.itineraries) || !Array.isArray(value.direct)) {
    throw new Error("plan response lacks itineraries/direct arrays");
  }
  if (requireItinerary && value.itineraries.length + value.direct.length === 0) {
    throw new Error("plan response contains no itinerary");
  }
  return value as PlanResponse;
}

function decodeRentals(
  value: unknown,
  expectedIds: string[],
): {
  response: RentalsResponse;
  observed: ObservedRentalCapabilities;
} {
  if (!isRecord(value)) throw new Error("rentals response is not an object");
  for (const key of ["providerGroups", "providers", "stations", "vehicles", "zones"]) {
    if (!Array.isArray(value[key])) throw new Error(`rentals.${key} is not an array`);
  }
  const response = value as RentalsResponse;
  const providerIds = response.providers
    .map((provider) => provider.id)
    .filter(Boolean)
    .sort();
  const groupIds = response.providerGroups
    .map((group) => group.id)
    .filter(Boolean)
    .sort();
  if (providerIds.length === 0 && groupIds.length === 0) {
    throw new Error("rentals provider enumeration is empty");
  }
  for (const id of expectedIds) {
    if (!providerIds.includes(id) && !groupIds.includes(id)) {
      throw new Error(`expected rental provider/group ${id} is absent`);
    }
  }
  const formFactors = new Set<string>();
  const returnConstraints = new Set<string>();
  const providerBboxes: Record<string, [number, number, number, number]> = {};
  for (const provider of response.providers) {
    if (
      !provider.id ||
      !Array.isArray(provider.formFactors) ||
      !Array.isArray(provider.vehicleTypes)
    ) {
      throw new Error("rentals provider has an invalid shape");
    }
    for (const factor of provider.formFactors) formFactors.add(factor);
    for (const vehicleType of provider.vehicleTypes) {
      formFactors.add(vehicleType.formFactor);
      returnConstraints.add(vehicleType.returnConstraint);
    }
    if (
      Array.isArray(provider.bbox) &&
      provider.bbox.length === 4 &&
      provider.bbox.every(Number.isFinite)
    ) {
      providerBboxes[provider.id] = provider.bbox;
    }
  }
  return {
    response,
    observed: {
      providerIds,
      providerGroupIds: groupIds,
      formFactors: [...formFactors].sort(),
      returnConstraints: [...returnConstraints].sort(),
      providerBboxes,
    },
  };
}

async function execute<T>(
  name: string,
  url: string,
  deadline: number,
  decode: (value: unknown) => T,
): Promise<{ outcome: ProbeOutcome; value?: T; status?: number }> {
  const start = Date.now();
  let status: number | undefined;
  try {
    const remaining = deadline - start;
    if (remaining <= 0) throw new Error("functional probe deadline exceeded");
    const response = await fetchWithTimeout(url, Math.min(DEFAULT_PROBE_TIMEOUT_MS, remaining));
    status = response.status;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("json"))
      throw new Error(`unexpected content-type ${contentType || "(none)"}`);
    const value = decode(await response.json());
    return { outcome: { name, url, durationMs: Date.now() - start, ok: true }, value };
  } catch (error) {
    return {
      outcome: {
        name,
        url,
        durationMs: Date.now() - start,
        ok: false,
        evidence: (error as Error).message,
      },
      status,
    };
  }
}

interface Point {
  lat: number;
  lng: number;
}

/** A journey the candidate has to plan, with the coordinates of both ends. */
interface CanaryJourney extends JourneyQuery {
  origin: Point;
  destination: Point;
}

const formatPoint = ({ lat, lng }: Point) => `${lat},${lng}`;

function around({ lat, lng }: Point): BboxQuery {
  const degrees = 0.01;
  return {
    minLat: lat - degrees,
    minLng: lng - degrees,
    maxLat: lat + degrees,
    maxLng: lng + degrees,
  };
}

function operatorJourney(
  plan: NonNullable<MotisCandidateManifest["canary"]["plan"]>,
): CanaryJourney {
  const origin = { lat: plan.fromLat, lng: plan.fromLng };
  const destination = { lat: plan.toLat, lng: plan.toLng };
  return { from: formatPoint(origin), to: formatPoint(destination), origin, destination };
}

/**
 * The ride to the farthest stop a departure still serves. The last stop of a ring line is near its first.
 * It is planned between the stops themselves: from coordinates, MOTIS finds no way to a stop outside
 * the street data, and the timetable can cover more than that.
 */
function departureJourney({ place, pickupDropoffType, nextStops = [] }: StopTime): CanaryJourney[] {
  const distance = (stop: StopTime["place"]) =>
    haversineMeters(place.lat, place.lon, stop.lat, stop.lon);
  const [farthest] = nextStops
    .filter(({ dropoffType }) => dropoffType !== "NOT_ALLOWED")
    .sort((a, b) => distance(b) - distance(a));
  if (!place.stopId || pickupDropoffType === "NOT_ALLOWED" || !farthest?.stopId) return [];
  return [
    {
      from: place.stopId,
      to: farthest.stopId,
      time: place.departure,
      origin: { lat: place.lat, lng: place.lon },
      destination: { lat: farthest.lat, lng: farthest.lon },
    },
  ];
}

/** A single departure can be impossible to plan, such as a ride that takes more than a day. */
const DEPARTURES_TRIED = 5;
const HALF_EARTH_METERS = 20_040_000;
/** From one kilometre to half the Earth takes nine circles; the others narrow one that is too wide. */
const CIRCLES_TRIED = 16;
/** How MOTIS answers when more departures than it may return leave a circle in one minute. */
const TOO_MANY_DEPARTURES = 422;

/** Journeys of the next departures around a point, from a circle just wide enough to hold some. */
async function timetableJourneys(
  baseUrl: string,
  center: Point,
  deadline: number,
): Promise<{ outcome: ProbeOutcome; journeys: CanaryJourney[] }> {
  let radiusMeters = 1_000;
  let empty = 0;
  let refused = Number.POSITIVE_INFINITY;
  for (let circle = 1; ; circle++) {
    const {
      outcome,
      value: journeys = [],
      status,
    } = await execute(
      "departures",
      departuresUrl(baseUrl, { ...center, radiusMeters, count: DEPARTURES_TRIED }),
      deadline,
      (value) => decodeDepartures(value).flatMap(departureJourney).slice(0, DEPARTURES_TRIED),
    );
    const failed = !outcome.ok && status !== TOO_MANY_DEPARTURES;
    if (journeys.length > 0 || failed) return { outcome, journeys };
    if (outcome.ok && (radiusMeters === HALF_EARTH_METERS || circle === CIRCLES_TRIED)) {
      const evidence = "found no departures ahead in the timetable";
      return { outcome: { ...outcome, ok: false, evidence }, journeys };
    }
    if (circle === CIRCLES_TRIED) return { outcome, journeys };
    if (outcome.ok) empty = radiusMeters;
    else refused = radiusMeters;
    radiusMeters = Math.min(
      Number.isFinite(refused) ? Math.round((empty + refused) / 2) : radiusMeters * 4,
      HALF_EARTH_METERS,
    );
  }
}

/**
 * Plans the operator's journey, or else one from the candidate's own timetable.
 * When it returns no journey, the last outcome says why.
 */
async function planCanary(
  baseUrl: string,
  plan: MotisCandidateManifest["canary"]["plan"],
  center: Point,
  deadline: number,
): Promise<{ outcomes: ProbeOutcome[]; journey?: CanaryJourney }> {
  if (plan) {
    const journey = operatorJourney(plan);
    const { outcome } = await execute("plan", planUrl(baseUrl, journey), deadline, (value) =>
      decodePlan(value, true),
    );
    return { outcomes: [outcome], ...(outcome.ok && { journey }) };
  }
  const { outcome: departures, journeys } = await timetableJourneys(baseUrl, center, deadline);
  const outcomes = [departures];
  for (const journey of journeys) {
    const url = scheduledPlanUrl(baseUrl, journey);
    const { outcome } = await execute("plan", url, deadline, (value) => {
      const { itineraries } = decodePlan(value, false);
      if (!itineraries.some(({ legs }) => legs?.some(({ tripId }) => tripId)))
        throw new Error("plan response contains no journey by public transport");
    });
    outcomes.push(outcome);
    if (outcome.ok) return { outcomes, journey };
  }
  return { outcomes };
}

async function executeOneToManyCanary(
  baseUrl: string,
  { origin, destination }: CanaryJourney,
  deadline: number,
): Promise<ProbeOutcome> {
  const url = oneToManyIntermodalUrl(baseUrl);
  const start = Date.now();
  try {
    const remaining = deadline - start;
    if (remaining <= 0) throw new Error("functional probe deadline exceeded");
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("request timed out")),
      Math.min(DEFAULT_PROBE_TIMEOUT_MS, remaining),
    );
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          one: formatPoint(origin),
          many: [formatPoint(destination)],
          maxTravelTime: 15,
          arriveBy: false,
          pedestrianProfile: "FOOT",
          pedestrianSpeed: 1.2,
          preTransitModes: ["WALK"],
          postTransitModes: ["WALK"],
          directMode: "WALK",
          maxPreTransitTime: 900,
          maxPostTransitTime: 900,
          maxDirectTime: 900,
        }),
        signal: dataWorkerSignal(controller.signal),
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("json")) {
      throw new Error(`unexpected content-type ${contentType || "(none)"}`);
    }
    decodeOneToManyIntermodal(await response.json());
    return { name: "one-to-many-intermodal", url, durationMs: Date.now() - start, ok: true };
  } catch (error) {
    return {
      name: "one-to-many-intermodal",
      url,
      durationMs: Date.now() - start,
      ok: false,
      evidence: (error as Error).message.slice(0, 240),
    };
  }
}

const DEFAULT_RENTALS_WARMUP_MS = 180_000;
const DEFAULT_RENTALS_POLL_INTERVAL_MS = 5_000;

export interface RunFunctionalProbesOptions {
  /** Injected in tests so warm-up polling doesn't sleep in real time. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * How long to keep re-polling the `rentals` probe while it enumerates zero
   * providers. MOTIS answers `/health` as soon as the timetable loads, but
   * fetches GBFS rentals asynchronously afterward — so a freshly (re)started
   * instance reports empty rentals for the first few seconds. Default 180s;
   * override with `MOTIS_RENTALS_WARMUP_MS`.
   */
  rentalsWarmupMs?: number;
  /** Interval between rentals warm-up polls. Override with `MOTIS_RENTALS_POLL_INTERVAL_MS`. */
  rentalsPollIntervalMs?: number;
}

/**
 * Run one probe, retrying while it fails for up to `warmupMs` (bounded by attempt
 * count so it terminates deterministically even under an instant/no-op sleep).
 * Used for the `rentals` probe, whose failure right after (re)start is expected
 * GBFS warm-up rather than a real capability regression.
 */
async function executeWithWarmup<T>(
  name: string,
  url: string,
  decode: (value: unknown) => T,
  warmupMs: number,
  intervalMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<{ outcome: ProbeOutcome; value?: T }> {
  const interval = Math.max(1, intervalMs);
  const maxAttempts = Math.max(1, Math.ceil(warmupMs / interval));
  const warmupDeadline = Date.now() + warmupMs;
  let result = await execute(name, url, warmupDeadline, decode);
  let attempts = 1;
  while (!result.outcome.ok && attempts < maxAttempts && Date.now() < warmupDeadline) {
    await sleep(interval);
    result = await execute(name, url, warmupDeadline, decode);
    attempts++;
  }
  return result;
}

interface ProbeSpec {
  name: string;
  url: string;
  decode: (value: unknown) => unknown;
  accept: (value: unknown) => void;
  required?: boolean;
  /** When set, re-poll on failure for this long to absorb GBFS warm-up. */
  warmupMs?: number;
}

/** Identical, bounded capability gate used before and after dataset activation. */
export async function runFunctionalProbes(
  baseUrl: string,
  manifest: MotisCandidateManifest,
  deadline: number,
  options: RunFunctionalProbesOptions = {},
): Promise<FunctionalProbeReport> {
  deadline = Math.min(deadline, dataWorkerDeadline() ?? Infinity);
  const sleep =
    options.sleep ??
    (async (ms: number) => {
      dataWorkerSignal()?.throwIfAborted();
      await containedProbeDelay(ms, undefined, { signal: dataWorkerSignal() });
    });
  const rentalsWarmupMs =
    options.rentalsWarmupMs ?? parseIntEnv("MOTIS_RENTALS_WARMUP_MS", DEFAULT_RENTALS_WARMUP_MS);
  const rentalsPollIntervalMs =
    options.rentalsPollIntervalMs ??
    parseIntEnv("MOTIS_RENTALS_POLL_INTERVAL_MS", DEFAULT_RENTALS_POLL_INTERVAL_MS);
  const outcomes: ProbeOutcome[] = [];
  let health: HealthResponse | undefined;
  let rentals: ObservedRentalCapabilities | undefined;
  let reachability: ObservedReachabilityCapabilities = {
    motisVersion: null,
    hasStreetRouting: false,
    maxOneToManySize: 0,
    maxOneToAllTravelTimeMinutes: 0,
    maxPrePostTransitSeconds: 0,
    maxDirectSeconds: 0,
    oneToManyIntermodalVerified: false,
    canaryDurationMs: null,
  };
  const planningFeatures = { hasRoutedTransfers: false, hasElevation: false };
  let center: Point = { lat: 0, lng: 0 };
  const failed = (failure: ProbeOutcome | undefined): FunctionalProbeReport => ({
    ok: false,
    outcomes,
    failure,
    health,
    rentals,
    planningFeatures,
    reachability,
  });
  /** Runs the probes in order and returns the first required one that fails. */
  const run = async (specs: ProbeSpec[]): Promise<ProbeOutcome | undefined> => {
    for (const spec of specs) {
      const result =
        spec.warmupMs && spec.warmupMs > 0
          ? await executeWithWarmup(
              spec.name,
              spec.url,
              spec.decode,
              spec.warmupMs,
              rentalsPollIntervalMs,
              sleep,
            )
          : await execute(spec.name, spec.url, deadline, spec.decode);
      outcomes.push(result.outcome);
      if (result.outcome.ok) spec.accept(result.value);
      else if (spec.required !== false) return result.outcome;
    }
    return undefined;
  };

  const startFailure = await run([
    {
      name: "health",
      url: healthUrl(baseUrl),
      decode: (v) => decodeHealth(v, manifest.expectations.expectsGbfs),
      accept: (v) => {
        health = v as HealthResponse;
      },
    },
    {
      name: "initial",
      url: mapInitialUrl(baseUrl),
      decode: decodeInitial,
      accept: (value) => {
        const initial = value as InitialResponse;
        center = { lat: initial.lat, lng: initial.lon };
        reachability = observedReachability(initial);
      },
    },
  ]);
  if (startFailure) return failed(startFailure);

  const planned = await planCanary(baseUrl, manifest.canary.plan, center, deadline);
  outcomes.push(...planned.outcomes);
  const { journey } = planned;
  if (!journey) return failed(outcomes.at(-1));

  const specs: ProbeSpec[] = [
    {
      name: "stops",
      url: mapStopsUrl(baseUrl, manifest.canary.bbox ?? around(journey.origin)),
      decode: decodeStops,
      accept: () => undefined,
    },
    {
      name: "plan-routed-transfers",
      url: routedTransferPlanUrl(baseUrl, journey),
      decode: (v) => decodePlan(v, false),
      accept: () => {
        planningFeatures.hasRoutedTransfers = true;
      },
      required: false,
    },
    {
      name: "plan-elevation",
      url: elevationPlanUrl(baseUrl, journey),
      decode: (v) => decodePlan(v, false),
      accept: () => {
        planningFeatures.hasElevation = true;
      },
      required: false,
    },
  ];
  if (manifest.expectations.expectsGbfs) {
    specs.push({
      name: "rentals",
      url: rentalsUrl(baseUrl, manifest.canary.bbox),
      decode: (v) => decodeRentals(v, manifest.canary.expectedRentalProviderIds),
      accept: (v) => {
        rentals = (v as ReturnType<typeof decodeRentals>).observed;
      },
      warmupMs: rentalsWarmupMs,
    });
  }
  if (manifest.canary.rentalPlan) {
    specs.push({
      name: "rental-plan",
      url: rentalPlanUrl(baseUrl, manifest.canary.rentalPlan),
      decode: (v) => decodePlan(v, true),
      accept: () => undefined,
    });
  }
  const failure = await run(specs);
  if (failure) return failed(failure);

  if (reachability.hasStreetRouting && reachability.maxOneToManySize > 0) {
    const canary = await executeOneToManyCanary(baseUrl, journey, deadline);
    outcomes.push(canary);
    reachability = {
      ...reachability,
      oneToManyIntermodalVerified: canary.ok,
      canaryDurationMs: canary.durationMs,
    };
  }
  return { ok: true, outcomes, health, rentals, planningFeatures, reachability };
}

export interface CapabilitySnapshot {
  schemaVersion: 1;
  testedAt: string;
  epoch: string;
  pins: {
    motis: string;
    transitous: string;
    atlas?: string;
    gbfsRegistry?: { commit: string; sha256: string };
  };
  artifacts: MotisCandidateManifest["artifacts"];
  expectations: MotisCandidateManifest["expectations"];
  health: HealthResponse;
  rentals?: ObservedRentalCapabilities;
  planningFeatures: { hasRoutedTransfers: boolean; hasElevation: boolean };
  reachability?: ObservedReachabilityCapabilities;
  probes: ProbeOutcome[];
}

export function writeCapabilitySnapshot(
  stagingDir: string,
  lock: TransitousLock | null,
  manifest: MotisCandidateManifest,
  report: FunctionalProbeReport,
  testedAt: string,
): CapabilitySnapshot {
  if (!report.ok || !report.health)
    throw new Error("cannot persist an unsuccessful capability report");
  let gbfsRegistry: { commit: string; sha256: string } | undefined;
  if (manifest.artifacts.sourceIndex) {
    try {
      const index = JSON.parse(
        readFileSync(join(stagingDir, manifest.artifacts.sourceIndex.path), "utf-8"),
      ) as {
        lock?: { commit?: unknown; sha256?: unknown };
      };
      if (typeof index.lock?.commit === "string" && typeof index.lock.sha256 === "string") {
        gbfsRegistry = { commit: index.lock.commit, sha256: index.lock.sha256 };
      }
    } catch {
      // The source-index hash remains promotion-gated; malformed optional pin
      // metadata is surfaced by admin rather than exposing secrets here.
    }
  }
  const snapshot: CapabilitySnapshot = {
    schemaVersion: 1,
    testedAt,
    epoch: manifest.epoch,
    pins: {
      motis: MOTIS_VERSION,
      transitous: lock?.ref ?? "unlocked",
      atlas: lock?.submodules["transitland-atlas"],
      gbfsRegistry,
    },
    artifacts: manifest.artifacts,
    expectations: manifest.expectations,
    health: report.health,
    rentals: report.rentals,
    planningFeatures: report.planningFeatures,
    reachability: report.reachability,
    probes: report.outcomes,
  };
  const output = join(stagingDir, CAPABILITY_SNAPSHOT_FILENAME);
  atomicWriteJsonSync(output, snapshot, { durability: "full" });
  return snapshot;
}

export function readCapabilitySnapshot(dir: string): CapabilitySnapshot {
  const parsed: unknown = JSON.parse(
    readFileSync(join(dir, CAPABILITY_SNAPSHOT_FILENAME), "utf-8"),
  );
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || typeof parsed.epoch !== "string") {
    throw new Error("unsupported or malformed capability snapshot");
  }
  return parsed as unknown as CapabilitySnapshot;
}

export function verifyCapabilitySnapshot(
  dir: string,
  manifest: MotisCandidateManifest,
): CapabilitySnapshot {
  const snapshot = readCapabilitySnapshot(dir);
  if (snapshot.epoch !== manifest.epoch)
    throw new Error("capability snapshot epoch does not match candidate");
  if (
    snapshot.artifacts.config.sha256 !== manifest.artifacts.config.sha256 ||
    snapshot.artifacts.license.sha256 !== manifest.artifacts.license.sha256
  ) {
    throw new Error("capability snapshot artifact hashes do not match candidate");
  }
  return snapshot;
}
