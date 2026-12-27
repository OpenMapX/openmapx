import type { TransitMobileSession } from "@openmapx/core/navigation";
import {
  type ApiClient,
  type ApiRequestOptions,
  isApiClientError,
  refreshTransitItinerary,
} from "@openmapx/core/navigation/api";
import { isUpdateRequired } from "../apiErrors";
import { fetchJourneyCaptures, type JourneyCaptures } from "./journeyCaptures";
import { REQUEST_TIMEOUT_MS, type RefreshFailure } from "./refreshState";

/** How many rides one refresh asks for the stops of. */
const MAX_JOURNEYS = 4;

/** Asks for live times with the rotating handle and classifies failures for bounded replay. */

export type RefreshOutcome =
  | {
      ok: true;
      requestId: string;
      generation: number;
      itinerary: unknown;
      journeys: Record<string, readonly unknown[] | undefined>;
      capturesOnly?: boolean;
      /** The server says itself that these times are old. */
      isStale?: boolean;
    }
  | {
      ok: false;
      requestId: string;
      generation: number;
      failure: RefreshFailure;
    };

export interface RefreshRequest {
  requestId: string;
  generation: number;
  session: TransitMobileSession;
}

interface LegLike {
  mode?: string;
  route?: unknown;
  tripId?: string;
}

/**
 * Which rides still matter now.
 *
 * The current leg first, then the next ones ahead. Refetching a ride already
 * completed spends a request on a stop list nobody will read again.
 */
export function journeysToRefetch(session: TransitMobileSession): string[] {
  const legs = ((session.payload.startPackage.itinerary as { legs?: LegLike[] }).legs ??
    []) as LegLike[];
  const from = session.payload.tickState.currentLegIndex;

  const tripIds: string[] = [];
  for (let index = from; index < legs.length; index += 1) {
    const leg = legs[index];
    if (!leg || leg.mode === "walking" || !leg.route || !leg.tripId) continue;
    if (!tripIds.includes(leg.tripId)) tripIds.push(leg.tripId);
  }
  return tripIds.slice(0, MAX_JOURNEYS);
}

export class TransitRefreshService {
  /**
   * The token in the body is the only credential this call carries. A cookie
   * riding along would be an identity the rider never agreed to attach to a
   * timetable lookup.
   */
  constructor(private readonly deps: { client: ApiClient }) {}

  async request(request: RefreshRequest): Promise<RefreshOutcome> {
    const { client } = this.deps;
    const { requestId, generation, session } = request;
    const base = { requestId, generation };

    const token = session.payload.refreshToken;

    // Never abandoned: the server may spend the one-time token on receipt,
    // and only the answer carries its replacement. The timeout bounds it.
    const options: ApiRequestOptions = { timeoutMs: REQUEST_TIMEOUT_MS };

    try {
      const [envelope, journeys] = await Promise.all([
        token ? refreshTransitItinerary(token, client, options) : Promise.resolve(null),
        fetchJourneyCaptures(journeysToRefetch(session), client, options).catch(
          (error): JourneyCaptures => {
            if (!token) throw error;
            // The answer to the spent token carries its replacement and must not be lost.
            return {};
          },
        ),
      ]);
      if (!token) {
        if (!Object.values(journeys).some((stops) => stops?.length))
          return { ...base, ok: false, failure: "retryable" };
        return {
          ...base,
          ok: true,
          itinerary: session.payload.startPackage.itinerary,
          journeys,
          capturesOnly: true,
        };
      }
      const itinerary = (envelope as { data?: { itinerary?: unknown } })?.data?.itinerary;
      if (!itinerary || envelope?.data?.fallbackOccurred) {
        // The server answered and did not give us a replacement token. The old
        // one is spent either way.
        return { ...base, ok: false, failure: "rejected" };
      }

      const freshness = envelope?.freshness;
      return {
        ...base,
        ok: true,
        itinerary,
        journeys,
        isStale: freshness?.isStale || freshness?.isPartial,
      };
    } catch (error) {
      if (isUpdateRequired(error)) return { ...base, ok: false, failure: "update-required" };
      if (isApiClientError(error)) {
        if (error.status === 400 || error.status === 409)
          return { ...base, ok: false, failure: "rejected" };
        if (error.status === 503) return { ...base, ok: false, failure: "retryable" };
      }
      // A lost response is ambiguous; the server replay window bounds retries.
      return { ...base, ok: false, failure: "ambiguous" };
    }
  }
}
