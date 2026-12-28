import type { TransitStopArea, TripItinerary } from "@openmapx/mobility-core/transit";
import type { JourneyIntent } from "../routing/journeyIntent";
import { type TransitNavigationStartPackage, transitStartPackageSchema } from "./mobileProtocol";
import {
  captureTransitLegStops,
  type JourneyOccupancy,
  type JourneyStopLike,
} from "./transitStops";

/**
 * Turning a planned itinerary into something the shell can follow with no
 * network at all.
 *
 * A planned trip alone is not enough: it says which train, not which stops that
 * train makes. Counting stops is how a rider knows when to get off, so the
 * package carries a *capture* — the board-to-alight slice of each ride — taken
 * while the connection still worked.
 *
 * Two rules keep it honest:
 *
 *  - **Nothing is invented.** A journey the server could not supply becomes an
 *    explicit `missing` capture, and the shell falls back to the itinerary's own
 *    times. It never guesses intermediate stops.
 *  - **Identity excludes what changes.** The fingerprint covers the structural
 *    shape of the trip — legs, trips, endpoints, scheduled times — and excludes
 *    the rotating refresh token and live timestamps, so a refresh that updates a
 *    delay does not read as a different journey.
 */

export type TransitPackageError = "invalid-package" | "no-destination";

export interface BuildTransitPackageInput {
  itinerary: TripItinerary;
  /** Ridden stop lists by trip id, as fetched while the connection worked. */
  journeys: Readonly<Record<string, readonly JourneyStopLike[] | undefined>>;
  occupancyByTrip?: ReadonlyMap<string, JourneyOccupancy>;
  /** Stop shapes by stop id, as fetched alongside the journeys; any may be missing. */
  stopAreas?: Readonly<Record<string, TransitStopArea>>;
  journey?: JourneyIntent;
  replanOptions?: Record<string, unknown>;
  locale: "en" | "de";
  units: "metric" | "imperial";
  settings: { voiceEnabled: boolean; keepScreenOn: boolean };
  capturedAtMs: number;
}

export type BuildTransitPackageResult =
  | { ok: true; startPackage: TransitNavigationStartPackage }
  | { ok: false; code: TransitPackageError };

/**
 * A structural identity for the trip.
 *
 * Built from a canonical string rather than a hash of the whole object: a hash
 * over everything would change whenever a delay did, and the point of this value
 * is to stay the same across a refresh so progress survives it.
 */
export function transitItineraryFingerprint(itinerary: TripItinerary): string {
  const parts: string[] = [];
  for (const [index, leg] of (itinerary.legs ?? []).entries()) {
    parts.push(
      [
        index,
        leg.mode ?? "",
        leg.tripId ?? "",
        leg.from?.stopId ?? `${leg.from?.lng},${leg.from?.lat}`,
        leg.to?.stopId ?? `${leg.to?.lng},${leg.to?.lat}`,
        // Scheduled times are part of the plan; live ones are what refresh moves.
        leg.scheduledStartTime ?? "",
        leg.scheduledEndTime ?? "",
      ].join("|"),
    );
  }
  let hash = 0x811c9dc5 >>> 0;
  const canonical = parts.join("\n");
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `it-${hash.toString(36)}-${parts.length}`;
}

/**
 * Builds the captured package, or explains why it cannot.
 *
 * The per-leg slicing — including the explicit `missing` capture when a journey
 * could not be fetched — belongs to `captureTransitLegStops`, which the browser
 * already uses. Reimplementing it here would be a second answer to "which stops
 * does this train make between boarding and alighting", and the two would drift.
 */
export function buildTransitNavigationPackage(
  input: BuildTransitPackageInput,
): BuildTransitPackageResult {
  const legs = input.itinerary.legs ?? [];
  const destination = legs[legs.length - 1]?.to;
  if (!destination) return { ok: false, code: "no-destination" };

  const captures = captureTransitLegStops(
    legs,
    input.journeys,
    input.capturedAtMs,
    input.occupancyByTrip,
  );

  const candidate = {
    kind: "transit" as const,
    itinerary: {
      ...input.itinerary,
      legs: legs.map((leg) => ({
        ...leg,
        alternatives: leg.alternatives?.map((alt) => {
          const { legs: _legs, replaces: _replaces, ...compact } = alt;
          return compact;
        }),
      })),
    } as unknown as Record<string, unknown>,
    captures,
    ...(input.stopAreas && Object.keys(input.stopAreas).length > 0
      ? { stopAreas: input.stopAreas }
      : {}),
    journey: input.journey,
    ...(input.replanOptions ? { replanOptions: input.replanOptions } : {}),
    locale: input.locale,
    units: input.units,
    settings: input.settings,
    itineraryFingerprint: transitItineraryFingerprint(input.itinerary),
  };

  const parsed = transitStartPackageSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, code: "invalid-package" };
  return { ok: true, startPackage: parsed.data };
}

const SECRET_KEYS = new Set(["refreshToken", "refresh_token", "token"]);

/** The server can nest a refresh token anywhere in the itinerary sent to native. */
export function stripTransitSecretsForSnapshot<T>(value: T): T {
  const copies = new Map<object, object>();
  function copy(item: unknown): unknown {
    if (item === null || typeof item !== "object") return item;
    if (!copies.has(item)) copies.set(item, Array.isArray(item) ? new Array(item.length) : {});
    return copies.get(item);
  }

  const snapshot = copy(value);
  // Map iteration visits new entries too, so each container is filtered once at any depth.
  for (const [source, target] of copies) {
    for (const [key, child] of Object.entries(source)) {
      if (SECRET_KEYS.has(key)) continue;
      Object.defineProperty(target, key, {
        value: copy(child),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return snapshot as T;
}
