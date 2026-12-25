import type { FareProduct, TripFare } from "@openmapx/mobility-core/transit";
import {
  buildOjpFareRequestXml,
  type OjpFareProduct,
  type OjpFareResult,
  type OjpTripResponse,
  type OjpTripResult,
  parseOjpFareResponse,
  type XmlObject,
} from "@openmapx/mobility-formats";
import { type SwissProviderRuntime, swissContributors } from "./common.js";

export interface SwissFareAssignment {
  effectiveFareLegIndex: number;
  fareTransferIndex: number;
}

interface SwissMappedFareBundle {
  fare: TripFare;
  legAssignments: Map<string, SwissFareAssignment>;
}

function mapOjpFareProduct(
  runtime: SwissProviderRuntime,
  product: OjpFareProduct,
): FareProduct | null {
  if (product.amount == null || !product.currency) return null;
  return {
    contributors: swissContributors(runtime, "ojp-fare"),
    amount: product.amount,
    authorityName: product.authorityName,
    authorityRef: product.authorityRef,
    currency: product.currency,
    id: product.id,
    infoUrls: product.infoUrls,
    name: product.name,
    netAmount: product.netAmount,
    saleUrls: product.saleUrls,
    travelClass: product.travelClass,
    vatRate: product.vatRate,
  };
}

export function mapOjpFareBundle(
  runtime: SwissProviderRuntime,
  fareResult: OjpFareResult | undefined,
  trip: OjpTripResult,
): SwissMappedFareBundle | undefined {
  if (!fareResult?.trips.length) return undefined;

  // The service lists the tickets for one section separately, such as first and second class.
  const sections = new Map<string, NonNullable<TripFare["results"]>[number]>();
  for (const { fromLegId, toLegId, products } of fareResult.trips) {
    const key = JSON.stringify([fromLegId, toLegId]);
    const section = sections.get(key) ?? { fromLegId, products: [], toLegId };
    section.products.push(
      ...products
        .map(mapOjpFareProduct.bind(null, runtime))
        .filter((value): value is FareProduct => Boolean(value)),
    );
    if (section.products.length) sections.set(key, section);
  }
  const results = [...sections.values()];
  if (!results.length) return undefined;

  const tripLegIds = trip.legs.map((leg) => leg.id);
  const legAssignments = new Map<string, SwissFareAssignment>();
  for (const [effectiveFareLegIndex, section] of results.entries()) {
    const startIndex = section.fromLegId ? tripLegIds.indexOf(section.fromLegId) : -1;
    const endIndex = section.toLegId ? tripLegIds.indexOf(section.toLegId) : startIndex;
    if (startIndex >= 0) {
      const finalIndex = endIndex >= startIndex ? endIndex : startIndex;
      for (let legIndex = startIndex; legIndex <= finalIndex; legIndex += 1) {
        const legId = tripLegIds[legIndex];
        if (!legId) continue;
        // Overlapping sections do not tell which of the tickets a rider needs.
        if (legAssignments.has(legId)) return undefined;
        legAssignments.set(legId, {
          effectiveFareLegIndex,
          fareTransferIndex: 0,
        });
      }
    }
  }

  return {
    fare: {
      contributors: swissContributors(runtime, "ojp-fare"),
      results,
      source: "ojpfare",
      transfers: [{ legProducts: results.map((section) => [section.products]) }],
    },
    legAssignments,
  };
}

export async function requestTripFares(
  runtime: SwissProviderRuntime,
  response: OjpTripResponse,
  rawTrips: XmlObject[],
): Promise<Array<OjpFareResult | undefined>> {
  const config = runtime.client.config;
  return Promise.all(
    response.trips.map(async (trip, index) => {
      const rawTrip = rawTrips[index];
      if (!rawTrip || !trip.legs.some((leg) => leg.kind === "timed")) return undefined;

      try {
        const xml = buildOjpFareRequestXml({
          fareAuthorityFilter: "ch:1:NOVA",
          language: config.requestLanguage,
          requestorRef: config.requestorRef,
          trips: [rawTrip],
        });
        return parseOjpFareResponse(
          await runtime.client.requestSwissOjpFare(xml, {
            cacheNamespace: "trip-fare",
            cacheTtlSeconds: 300,
          }),
        ).fares[0];
      } catch (error) {
        config.log?.warn?.("Swiss OJP fare request failed", trip.id ?? index, error);
        return undefined;
      }
    }),
  );
}
