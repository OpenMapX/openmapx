import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { TripPlan } from "@openmapx/mobility-core/transit";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  fetchReferencedTransitPlan,
  fetchTransitPlan,
  type TransitPlanParams,
  type TransitReferenceParams,
  transitPlanQueryKey,
} from "../../api/transit";
import type { LngLat } from "../../types/geometry";
import { type MobilityEnvelopeQueryResult, wrapMobilityEnvelope } from "./useMobilityEnvelope";

interface UseTransitPlanParams {
  origin: LngLat | null;
  enabled?: boolean;
  reference?: TransitReferenceParams | null;
  destination: LngLat | null;
  /** ISO 8601 timestamp: desired departure time. Mutually exclusive with arriveBy. */
  departAt?: string;
  /** ISO 8601 timestamp: desired arrival time. When set, sends arrive_by=true to the API. */
  arriveBy?: string;
  /** Number of itineraries to fetch (1–10, default 3). */
  numItineraries?: number;
  /** Language for localized responses (e.g. "en", "de"). */
  lang?: string;
  /** MOTIS `transitModes` allow-list (e.g. ["BUS", "TRAM"]). Omit for all modes. */
  modes?: string[];
  /** When true, requests wheelchair-accessible routing (MOTIS pedestrianProfile=WHEELCHAIR). */
  wheelchairRequired?: boolean;
  maxTransfers?: number;
  transferBuffer?: "standard" | "relaxed" | "extra";
  requireBikeTransport?: boolean;
  bikeHillPreference?: "default" | "avoid" | "strongly-avoid";
  rentalFormFactors?: string[];
  /** MOTIS first-mile access modes (e.g. ["BIKE"], ["CAR_PARKING"]). */
  preTransitModes?: string[];
  /** MOTIS last-mile egress modes. */
  postTransitModes?: string[];
  /** MOTIS direct (door-to-door) modes; adds non-transit options to the result. */
  directModes?: string[];
  /** Restrict results to Deutschlandticket-valid (regional/local) connections. */
  deutschlandticketOnly?: boolean;
  /** Signed OpenMapX paging token; never an upstream cursor. */
  pageToken?: string;
  capabilityEpoch?: string;
  rentalSource?: string;
  rentalInstance?: string;
}

/** The time of a search that leaves now, which reads the clock when it runs. */
const NOW = "now";

/** How long an answer is good for. */
const PLAN_STALE_MS = 120_000;

const MAX_TIMER_MS = 2 ** 31 - 1;

/** A plan with the minute it was searched for, when that was the current one. */
type SearchedPlan = MobilityEnvelope<TripPlan> & { searchedFor?: string };

function currentMinute(): string {
  return `${new Date().toISOString().slice(0, 16)}:00Z`;
}

/** Search again once the first connection has left, and no sooner than the answer is old. */
function nextSearchDelay(state: {
  data?: SearchedPlan;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
}): number | false {
  const departures = (state.data?.data.itineraries ?? [])
    .map((itinerary) => Date.parse(itinerary.startTime))
    .filter(Number.isFinite);
  if (!departures.length) return false;
  const old = Math.max(state.dataUpdatedAt, state.errorUpdatedAt) + PLAN_STALE_MS;
  const wait = Math.max(old, Math.min(...departures)) - Date.now();
  return Math.min(Math.max(wait, 1_000), MAX_TIMER_MS);
}

/**
 * Transit connections between two points. Without a time they leave now: that
 * is one search, which keeps its answer until a newer one arrives and runs
 * again when its connections start to leave.
 */
export function useTransitPlan({
  origin,
  destination,
  enabled = true,
  reference,
  departAt,
  arriveBy,
  numItineraries,
  lang,
  modes,
  wheelchairRequired,
  maxTransfers,
  transferBuffer,
  requireBikeTransport,
  bikeHillPreference,
  rentalFormFactors,
  preTransitModes,
  postTransitModes,
  directModes,
  deutschlandticketOnly,
  pageToken,
  capabilityEpoch,
  rentalSource,
  rentalInstance,
}: UseTransitPlanParams): MobilityEnvelopeQueryResult<TripPlan> {
  // A page token is signed against the request that issued it, time included.
  // Earlier and later connections are therefore asked for with the minute the
  // list they continue was searched for.
  const [listedFor, setListedFor] = useState<string>();
  const time = arriveBy ?? departAt ?? (pageToken ? listedFor : undefined) ?? NOW;
  const leavesNow = !reference && time === NOW;

  const search: TransitPlanParams | undefined =
    origin && destination
      ? {
          origin,
          destination,
          time,
          arriveBy: Boolean(arriveBy),
          numItineraries,
          lang,
          modes,
          wheelchairRequired,
          maxTransfers,
          transferBuffer,
          requireBikeTransport,
          bikeHillPreference,
          rentalFormFactors,
          preTransitModes,
          postTransitModes,
          directModes,
          deutschlandticketOnly,
          pageToken,
          capabilityEpoch,
          rentalSource,
          rentalInstance,
        }
      : undefined;
  const query = useQuery<SearchedPlan>({
    queryKey: reference
      ? transitPlanQueryKey({ kind: "reference", params: reference })
      : search
        ? transitPlanQueryKey({ kind: "search", params: search })
        : ["transit-plan", "incomplete", origin, destination, time],
    queryFn: async ({ signal }) => {
      if (reference) return fetchReferencedTransitPlan(reference, undefined, { signal });
      if (!search) throw new Error("Origin and destination required");
      if (!leavesNow) return fetchTransitPlan(search, undefined, { signal });
      const searchedFor = currentMinute();
      const plan = await fetchTransitPlan({ ...search, time: searchedFor }, undefined, { signal });
      return { ...plan, searchedFor };
    },
    enabled: enabled && origin !== null && destination !== null,
    staleTime: PLAN_STALE_MS,
    // An old answer to "now" is no start for a search somebody comes back to.
    gcTime: leavesNow ? PLAN_STALE_MS : 600_000,
    refetchInterval: (plan) => leavesNow && nextSearchDelay(plan.state),
  });
  const searchedFor = query.data?.searchedFor;
  if (!pageToken && listedFor !== searchedFor) setListedFor(searchedFor);
  return wrapMobilityEnvelope(query);
}
