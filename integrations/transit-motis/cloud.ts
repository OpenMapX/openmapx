import { applyDeutschlandticketFilter } from "@openmapx/core";
import type { IntegrationContext, TransitProvider } from "@openmapx/integration-framework";
import { captureTransitContributors } from "@openmapx/integration-framework";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import type { MotisInstance } from "@openmapx/mobility-core/motis-client";
import { getMotisVehicleRadar } from "@openmapx/mobility-core/motis-radar";
import { withAttribution } from "@openmapx/mobility-core/result";
import * as motis from "./adapter.js";
import { attributionTransitous } from "./attributions.js";
import {
  captureDurationOnlyReachabilitySeeds,
  getMotisReachabilitySeeds,
  resolveMotisReachabilityCapabilities,
} from "./reachability.js";
import { getRentalFormFactors, refreshRentalFormFactors } from "./rentals-capability.js";
import { resolveMotisTrip, supportsStructuredTripResolution } from "./resolve-trip.js";

function wrapTransitous<T>(data: T, receipts = attributionTransitous()) {
  return withAttribution(captureTransitContributors(data, receipts), receipts, freshnessNow());
}
function wrapTransitousRT<T>(data: T) {
  return withAttribution(
    captureTransitContributors(data, attributionTransitous()),
    attributionTransitous(),
    freshnessNow({ hasRealtimeData: true }),
  );
}

function withPrefix(id: string, prefix: "mo:"): string {
  return `${prefix}${id.replace(/^(ms:|mo:)/, "")}`;
}

/**
 * Operations Transitous serves only when it is the transit engine. Alongside a
 * self-hosted MOTIS they stay with the local provider, which falls back to
 * Transitous on its own; exposing them here too would fan out to both.
 * Route patterns, the stop timetable and trip refresh are bound to a local
 * dataset epoch and have no Transitous equivalent.
 */
function primaryOperations(
  ctx: IntegrationContext,
  transitousInstance: MotisInstance,
): Partial<TransitProvider> {
  const hostedReachability = () =>
    resolveMotisReachabilityCapabilities({
      source: "transitous",
      runtimeHealthy: true,
      operatorEnabled: false,
    });
  return {
    async resolveTrip(params) {
      return wrapTransitousRT(
        await resolveMotisTrip(transitousInstance, params, {
          useRoutedTransfers: true,
          http: ctx.http,
        }),
      );
    },
    async getStopsNearby(lat, lng, radiusMeters) {
      return wrapTransitous(await motis.getStopsNearby(transitousInstance, lat, lng, radiusMeters));
    },
    async searchStopsByName(q, limit, context) {
      context?.signal.throwIfAborted();
      const hosted = await motis.searchByName(transitousInstance, q, limit ?? 10);
      context?.signal.throwIfAborted();
      return wrapTransitous(hosted);
    },
    async getStopPlatforms(id) {
      return wrapTransitous(
        await motis.getStopPlatforms(transitousInstance, withPrefix(id, "mo:")),
      );
    },
    async getLegGeometry(tripId, fromStopId, toStopId) {
      return wrapTransitous(
        await motis.getLegGeometry(
          transitousInstance,
          withPrefix(tripId, "mo:"),
          fromStopId ? withPrefix(fromStopId, "mo:") : undefined,
          toStopId ? withPrefix(toStopId, "mo:") : undefined,
        ),
      );
    },
    async getStopTransfers(stopId) {
      return wrapTransitous(
        await motis.getStopTransfers(transitousInstance, withPrefix(stopId, "mo:")),
      );
    },
    async getReachabilityCapabilities() {
      return hostedReachability();
    },
    async getReachabilitySurface(request, signal) {
      const receipts = snapshotContributors(attributionTransitous());
      const seeds = captureDurationOnlyReachabilitySeeds(
        await getMotisReachabilitySeeds(transitousInstance, request, signal),
        receipts,
      );
      return wrapTransitous(
        {
          queryTime: request.queryTime,
          source: "transitous" as const,
          lineageComplete: false,
          capabilities: hostedReachability(),
          seeds,
          thinning: { originalSeedCount: seeds.length, seedCount: seeds.length, gridMetres: 0 },
        },
        receipts,
      );
    },
  };
}

/**
 * Register Transitous as a transit provider. As `primary` it is the transit
 * engine of a deployment without a self-hosted MOTIS; as `fallback` it is the
 * soft resilience layer for a local MOTIS that restarts or is still cold.
 */
export function setupCloud(
  ctx: IntegrationContext,
  transitousInstance: MotisInstance,
  role: "primary" | "fallback",
): void {
  const primary = role === "primary";

  ctx.registerTransitProvider({
    id: "transit-motis-transitous",
    prefix: "mo:",
    coverage: { all: true },
    priority: primary ? 1 : 7,
    role: primary ? "baseline" : "fallback",
    attribution: attributionTransitous(),
    capabilities: {
      stops: {
        lookup: true,
        nearby: primary,
        bbox: true,
        search: primary,
        infrastructure: false,
        platforms: primary,
        timetable: false,
      },
      departures: true,
      arrivals: true,
      stationBoards: true,
      routes: { lookup: false, forStop: false, stops: false, geometry: false },
      planning: true,
      planningFeatures: {
        chaining: true,
        temporal: {
          tripDepartAt: "native",
          tripArriveBy: "native",
          dwell: "emulated",
          waypointDepartAfter: "emulated",
          waypointArriveBy: "emulated",
          timeDependentTravel: "native",
        },
        maxTransfers: true,
        transferBuffer: true,
        wheelchairRequired: true,
        bikeTransport: true,
        elevation: true,
        get rentalFilters() {
          return getRentalFormFactors(transitousInstance).length > 0;
        },
        detailedTransfers: true,
        paging: true,
        refresh: false,
        get resolveTrip() {
          return primary && supportsStructuredTripResolution(transitousInstance);
        },
      },
      vehiclePositions: false,
      vehicleJourney: true,
      alerts: { byStop: true, byRoute: false, byBbox: false },
      facilities: false,
      ...(primary ? { reachability: { estimatedSurface: true, exactPointChecks: false } } : {}),
    },
    // Live rental form factors from the Transitous MOTIS `/rentals` (this
    // provider previously exposed none, so its rentals never reached the UI).
    refreshRentalFormFactors: () => refreshRentalFormFactors(transitousInstance),
    planningMetadata: {
      source: "transit-motis-transitous",
      instance: "mo",
      datasetEpoch: "",
      get rentalFormFactors() {
        return getRentalFormFactors(transitousInstance);
      },
    },
    async getStopsInBbox(bbox) {
      return wrapTransitous(await motis.getStops(transitousInstance, bbox));
    },
    async getVehicleRadar(bbox) {
      return wrapTransitousRT(
        await getMotisVehicleRadar(transitousInstance, bbox, 13, { throwOnError: true }),
      );
    },
    async planTrip(params) {
      const arriveBy = params.arrivalTime != null;
      const dateTime = params.arrivalTime ?? params.departureTime ?? new Date().toISOString();
      const planned = await motis.planTrip(
        transitousInstance,
        params.from.lat,
        params.from.lng,
        params.to.lat,
        params.to.lng,
        dateTime.slice(0, 10),
        dateTime.slice(11, 19),
        arriveBy,
        params.numItineraries,
        {
          modes: params.deutschlandticketOnly
            ? applyDeutschlandticketFilter(params.modes)
            : params.modes,
          wheelchair: params.wheelchairRequired,
          preTransitModes: params.preTransitModes,
          postTransitModes: params.postTransitModes,
          directModes: params.directModes,
          maxTransfers: params.maxTransfers,
          transferBuffer: params.transferBuffer,
          requireBikeTransport: params.requireBikeTransport,
          bikeHillPreference: params.bikeHillPreference,
          rentalFilters: params.rentalFilters,
          pageCursor: params.pageCursor,
          regionalAlternatives: params.regionalAlternatives,
          detailedLegs: true,
          detailedTransfers: true,
          useRoutedTransfers: true,
          datasetEpoch: params.capabilityEpoch,
          throwOnError: true,
        },
      );
      if (!planned) return wrapTransitousRT([]);
      // The service agreement and the original operators are independent.
      // Only include feeds supplied by this response. Hosted identifiers are
      // not evidence that a locally installed feed served this request.
      const service = attributionTransitous();
      const itineraries = planned.itineraries.map((itinerary) => {
        const legs = itinerary.legs.map((leg) => ({
          ...leg,
          contributors: snapshotContributors(service, leg.contributors ?? leg.attributions ?? []),
        }));
        return {
          ...itinerary,
          legs,
          contributors: snapshotContributors(
            service,
            itinerary.contributors ?? [],
            ...legs.map((leg) => leg.contributors),
            itinerary.fare?.contributors ?? [],
          ),
        };
      });
      return wrapTransitousRT([{ ...planned, itineraries }]);
    },
    async getStop(id) {
      return wrapTransitous(await motis.getStopById(transitousInstance, withPrefix(id, "mo:")));
    },
    async getDepartures(id, min) {
      return wrapTransitousRT(
        await motis.getDepartures(transitousInstance, withPrefix(id, "mo:"), min, {
          realtimeEnabled: true,
        }),
      );
    },
    async getDeparturesAt(id, min, time) {
      return wrapTransitousRT(
        await motis.getDepartures(
          transitousInstance,
          withPrefix(id, "mo:"),
          min,
          {
            realtimeEnabled: true,
          },
          time,
        ),
      );
    },
    async getArrivals(id, min) {
      return wrapTransitousRT(
        await motis.getArrivals(transitousInstance, withPrefix(id, "mo:"), min, {
          realtimeEnabled: true,
        }),
      );
    },
    async getAlertsForStop(id) {
      return wrapTransitousRT(await motis.getStopAlerts(transitousInstance, withPrefix(id, "mo:")));
    },
    async getVehicleJourney(tripId) {
      return wrapTransitousRT(await motis.getTrip(transitousInstance, withPrefix(tripId, "mo:")));
    },
    ...(primary ? primaryOperations(ctx, transitousInstance) : {}),
  });
}
