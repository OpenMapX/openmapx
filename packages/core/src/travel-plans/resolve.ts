import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type {
  Departure,
  TransitStop,
  TransitTripReference,
  TripItinerary,
  TripPlan,
  VehicleJourney,
  VehicleJourneyStop,
} from "@openmapx/mobility-core/transit";
import type { TransitPlanParams, TransitPlanQuery, TransitReferenceParams } from "../api/transit";
import { preferredModesToMotis } from "../constants/transit";
import { haversineDistance, latLngOrNull } from "../utils/coordinates";
import { createBoundedIntlCache } from "../utils/intlCache";
import { timeZoneAt, tzOffsetMinutes, zonedWallClockToInstant } from "../utils/timezone";
import { transitItineraryKey } from "../utils/transitItineraryKey";
import { itineraryMatchesTransitReference } from "../utils/transitTripReference";
import { type SharedTravelPlan, travelStationKey } from "./types";
export class TravelPlanResolutionError extends Error {
  constructor(readonly code: "invalid" | "unavailable" | "not-found" | "ambiguous") {
    super(code);
  }
}
export interface TravelPlanPort {
  searchStops(name: string, signal: AbortSignal): Promise<TransitStop[]>;
  /** null means this source explicitly lacks anchored boards, not an empty result. */
  departures(stopId: string, time: string, signal: AbortSignal): Promise<Departure[] | null>;
  journey(tripId: string, signal: AbortSignal): Promise<VehicleJourney>;
  plan(params: TransitPlanParams, signal: AbortSignal): Promise<MobilityEnvelope<TripPlan> | null>;
  resolveTrip(
    params: TransitReferenceParams,
    signal: AbortSignal,
  ): Promise<MobilityEnvelope<TripPlan>>;
}
export interface ResolvedTravelPlan {
  plan: MobilityEnvelope<TripPlan>;
  query: TransitPlanQuery;
  selectedItineraryKey: string;
}
export interface TravelPlanResolutionOptions {
  wheelchairRequired?: boolean;
  requireBikeTransport?: boolean;
  bikeHillPreference?: "default" | "avoid" | "strongly-avoid";
  capabilityEpoch?: string;
}
const fail = (code: TravelPlanResolutionError["code"]): never => {
  throw new TravelPlanResolutionError(code);
};
const coords = (p: { lat: number; lng: number }): [number, number] => [p.lng, p.lat];
const validPoint = (p: { lat: number; lng: number }) => latLngOrNull(p.lat, p.lng) !== null;
/** Never confuse the public line number (RE9) with the operational number (10935). */
function trainNumber(value: string | undefined): string | undefined {
  const digits = /^(?:[A-Za-z]+\s+)?(\d{1,8})$/.exec(value?.trim() ?? "")?.[1];
  return digits?.replace(/^0+(?=\d)/, "");
}
function departureNumber(d: Departure): string | undefined {
  if (d.serviceInfo?.trainNumber !== undefined) return trainNumber(d.serviceInfo.trainNumber);
  return /^(?:ICE|IC|EC|NJ|EN|RJ|RJX|TGV|THA|ECE)\s+\d+$/i.test(d.route.shortName)
    ? trainNumber(d.route.shortName)
    : undefined;
}
const wallClockFormatters = createBoundedIntlCache<
  Intl.DateTimeFormat,
  typeof Intl.DateTimeFormat
>();

function getWallClockFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = wallClockFormatters.get(Intl.DateTimeFormat, zone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    wallClockFormatters.set(Intl.DateTimeFormat, zone, formatter);
  }
  return formatter;
}

function wallAt(ms: number, zone: string): string {
  const parts = getWallClockFormatter(zone).formatToParts(ms);
  let year: string | undefined;
  let month: string | undefined;
  let day: string | undefined;
  let hour: string | undefined;
  let minute: string | undefined;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = part.value;
        break;
      case "month":
        month = part.value;
        break;
      case "day":
        day = part.value;
        break;
      case "hour":
        hour = part.value;
        break;
      case "minute":
        minute = part.value;
        break;
    }
  }
  return `${year}-${month}-${day}T${hour}:${minute}`;
}
function strictInstant(wall: string, zone: string): number {
  const at = zonedWallClockToInstant(zone, wall)?.getTime();
  if (at === undefined || wallAt(at, zone) !== wall) return fail("invalid");
  // A repeated wall minute has two instants. Never arbitrarily pick one.
  if ([-7200000, -3600000, 3600000, 7200000].some((delta) => wallAt(at + delta, zone) === wall))
    return fail("invalid");
  return at;
}
function sameTime(value: string | undefined, expected: number): boolean {
  return value !== undefined && Date.parse(value) === expected;
}
type PlacedJourneyStop = VehicleJourneyStop & { lat: number; lng: number };
/** A journey stop at the named station; one without coordinates cannot be matched. */
function atStation(
  p: VehicleJourneyStop,
  name: string,
  stops: TransitStop[],
): p is PlacedJourneyStop {
  const at = latLngOrNull(p.lat, p.lng);
  return (
    at !== null &&
    stops.some((s) => {
      const distance = haversineDistance([at.lng, at.lat], coords(s));
      return (
        distance <= 1500 && (travelStationKey(p.name) === travelStationKey(name) || distance <= 300)
      );
    })
  );
}
/** Bounded acquisition and exact verification, independent of the sharing app and host. */
export async function resolveSharedTravelPlan(
  plan: SharedTravelPlan,
  port: TravelPlanPort,
  callerSignal: AbortSignal,
  options: TravelPlanResolutionOptions = {},
): Promise<ResolvedTravelPlan> {
  const deadline = new AbortController();
  const cancel = () => deadline.abort();
  callerSignal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 60000);
  const signal = deadline.signal;
  const check = () => {
    if (callerSignal.aborted || signal.aborted) fail("unavailable");
  };
  async function acquire<T>(call: () => Promise<T>): Promise<T> {
    check();
    let aborted: (() => void) | undefined;
    try {
      return await Promise.race([
        call(),
        new Promise<never>((_resolve, reject) => {
          aborted = () => reject(new TravelPlanResolutionError("unavailable"));
          signal.addEventListener("abort", aborted, { once: true });
          if (signal.aborted) aborted();
        }),
      ]);
    } finally {
      if (aborted) signal.removeEventListener("abort", aborted);
    }
  }
  try {
    check();
    if (!plan.legs.length || plan.legs.length > 8) fail("invalid");
    const instants = plan.legs.map((l) => ({
      departure: strictInstant(l.departure, plan.timeZone),
      arrival: strictInstant(l.arrival, plan.timeZone),
    }));
    const firstInstant = instants[0] ?? fail("invalid");
    for (const [i, instant] of instants.entries()) {
      const previous = instants[i - 1];
      if (
        instant.arrival <= instant.departure ||
        (previous && instant.departure < previous.arrival)
      )
        fail("invalid");
    }
    const stationCache = new Map<string, TransitStop[]>();
    const stationNames = [...new Set(plan.legs.flatMap((l) => [l.from, l.to]))];
    let nextStation = 0;
    // Independent discovery must not spend the whole deadline waiting serially
    // on unrelated providers. Keep acquisition bounded to three stations at once.
    await Promise.all(
      Array.from({ length: Math.min(3, stationNames.length) }, async () => {
        while (nextStation < stationNames.length) {
          const name = stationNames[nextStation++];
          if (name === undefined) break;
          check();
          const raw = await acquire(() => port.searchStops(name, signal));
          check();
          const stops = raw.filter(
            (s) => s.id && validPoint(s) && travelStationKey(s.name) === travelStationKey(name),
          );
          const anchor = stops[0] ?? fail("not-found");
          if (stops.some((s) => haversineDistance(coords(s), coords(anchor)) > 1500))
            fail("ambiguous");
          // Parent boards include their platforms; platform aliases must not spend
          // the station/call budget or make an ordinary large station ambiguous.
          const unique = [
            ...new Map(
              stops.map((s) => {
                const id = s.parentStationId ?? s.id;
                return [id, { ...s, id, parentStationId: undefined }] as const;
              }),
            ).values(),
          ];
          // Multi-feed baselines can omit platform parents (Köln has 16+ aliases).
          // Keep the geographic check and an explicit record/call ceiling.
          if (unique.length > 32) fail("ambiguous");
          stationCache.set(name, unique);
        }
      }),
    );
    const verified: Array<{
      reference: TransitTripReference["legs"][number];
      from: PlacedJourneyStop;
      to: PlacedJourneyStop;
    }> = [];
    for (const [index, shared] of plan.legs.entries()) {
      check();
      const { departure, arrival } = instants[index] ?? fail("invalid");
      const fromStops = stationCache.get(shared.from) ?? fail("invalid"),
        toStops = stationCache.get(shared.to) ?? fail("invalid");
      for (const [stops, time] of [
        [fromStops, departure],
        [toStops, arrival],
      ] as const) {
        for (const stop of stops) {
          const zone = timeZoneAt(stop.lat, stop.lng);
          if (
            !zone ||
            tzOffsetMinutes(new Date(time), zone) !== tzOffsetMinutes(new Date(time), plan.timeZone)
          )
            fail("invalid");
        }
      }
      const candidates = new Map<string, Departure>();
      let supported = false;
      for (const stop of fromStops) {
        const rows = await acquire(() =>
          port.departures(stop.id, new Date(departure - 60000).toISOString(), signal),
        );
        check();
        if (rows === null) continue;
        supported = true;
        for (const d of rows) {
          if (
            d.tripId &&
            d.route.mode === "rail" &&
            (!/^[a-z]/i.test(d.route.shortName) ||
              d.route.shortName
                .replace(/\s/g, "")
                .toUpperCase()
                .startsWith(shared.service.replace(/\s/g, "").toUpperCase())) &&
            sameTime(d.scheduledAt, departure) &&
            departureNumber(d) === trainNumber(shared.trainNumber)
          )
            candidates.set(d.tripId, d);
        }
      }
      if (!supported) fail("unavailable");
      if (candidates.size > 4) fail("ambiguous");
      const matches: {
        departure: Departure;
        from: PlacedJourneyStop;
        to: PlacedJourneyStop;
      }[] = [];
      for (const d of candidates.values()) {
        const journey = await acquire(() => port.journey(d.tripId, signal));
        check();
        if (
          journey.id !== d.tripId ||
          (journey.serviceInfo?.trainNumber &&
            trainNumber(journey.serviceInfo.trainNumber) !== trainNumber(shared.trainNumber))
        )
          continue;
        for (const [a, from] of journey.stops.entries()) {
          if (
            !from.stopId ||
            !sameTime(from.scheduledDeparture, departure) ||
            !atStation(from, shared.from, fromStops) ||
            (d.stop?.id && d.stop.id !== from.stopId)
          )
            continue;
          for (const to of journey.stops.slice(a + 1)) {
            if (
              to.stopId &&
              sameTime(to.scheduledArrival, arrival) &&
              atStation(to, shared.to, toStops)
            )
              matches.push({ departure: d, from, to });
          }
        }
      }
      if (matches.length > 1) fail("ambiguous");
      const match = matches[0] ?? fail("not-found"),
        d = match.departure;
      const first = match.from,
        last = match.to;
      verified.push({
        reference: {
          tripId: d.tripId,
          fromStopId: first.stopId,
          toStopId: last.stopId,
          scheduledDeparture: new Date(departure).toISOString(),
          scheduledArrival: new Date(arrival).toISOString(),
        },
        from: first,
        to: last,
      });
    }
    const from = verified[0]?.from ?? fail("invalid"),
      to = verified.at(-1)?.to ?? fail("invalid");
    const prefixes = new Set(
      verified.flatMap(({ reference: r }) =>
        [r.tripId, r.fromStopId, r.toStopId].map((id) => /^([^:]+):/.exec(id)?.[1]),
      ),
    );
    if (prefixes.size !== 1 || prefixes.has(undefined)) fail("ambiguous");
    const requirements = {
      wheelchairRequired: Boolean(options.wheelchairRequired),
      requireBikeTransport: Boolean(options.requireBikeTransport),
      bikeHillPreference: options.bikeHillPreference ?? ("default" as const),
    };
    const request: TransitPlanParams = {
      origin: coords(from),
      destination: coords(to),
      time: new Date(firstInstant.departure - 120000).toISOString(),
      numItineraries: 3,
      transferBuffer: "standard",
      capabilityEpoch: options.capabilityEpoch,
      ...requirements,
    };
    const references = verified.map((v) => v.reference);
    const matching = (itinerary: TripItinerary) => {
      if (itinerary.invalidRequirements?.length) return false;
      return (
        itineraryMatchesTransitReference(itinerary, { legs: references }) &&
        itinerary.legs.every(
          (leg) =>
            (!requirements.wheelchairRequired || leg.wheelchairAccessible !== false) &&
            (!requirements.requireBikeTransport || !leg.route || leg.bikesAllowed !== false),
        )
      );
    };
    function result(
      plan: MobilityEnvelope<TripPlan>,
      query: TransitPlanQuery,
    ): ResolvedTravelPlan | null {
      if (plan.freshness.isPartial || plan.freshness.isStale) fail("unavailable");
      const itinerary = plan.data.itineraries.find(matching);
      return itinerary
        ? { plan, query, selectedItineraryKey: transitItineraryKey(itinerary, plan.data.provider) }
        : null;
    }
    let observedEpoch = options.capabilityEpoch;
    for (const modes of [undefined, preferredModesToMotis(["train"])]) {
      const params = { ...request, modes };
      const normal = await acquire(() => port.plan(params, signal));
      check();
      if (!normal) continue;
      observedEpoch ??= normal.data.datasetEpoch;
      const found = result(normal, { kind: "search", params });
      if (found) return found;
      // A paged discovery result is never placed in the unpaged search cache.
      if (normal.data.nextPageToken) {
        const page = await acquire(() =>
          port.plan({ ...params, pageToken: normal.data.nextPageToken }, signal),
        );
        check();
        if (page) {
          if (page.freshness.isPartial || page.freshness.isStale) fail("unavailable");
          const candidate = page.data.itineraries.find(matching);
          if (candidate) {
            const at = new Date(candidate.startTime);
            at.setUTCSeconds(0, 0);
            const anchored = { ...params, time: at.toISOString() };
            const unpaged = await acquire(() => port.plan(anchored, signal));
            check();
            if (unpaged) {
              const exact = result(unpaged, { kind: "search", params: anchored });
              if (exact) return exact;
            }
          }
        }
      }
    }
    const params: TransitReferenceParams = {
      reference: { datasetEpoch: observedEpoch, legs: references },
      ...requirements,
    };
    const reconstructed = await acquire(() => port.resolveTrip(params, signal));
    check();
    return result(reconstructed, { kind: "reference", params }) ?? fail("not-found");
  } catch (error) {
    cancel();
    if (error instanceof TravelPlanResolutionError) throw error;
    throw new TravelPlanResolutionError("unavailable");
  } finally {
    clearTimeout(timer);
    callerSignal.removeEventListener("abort", cancel);
  }
}
