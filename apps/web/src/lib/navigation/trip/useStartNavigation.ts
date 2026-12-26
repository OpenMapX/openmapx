"use client";

import {
  encodeJourneyIntent,
  journeyDraft,
  type LngLat,
  sessionOwner,
  type TransitReplanOptions,
  useDirectionsStore,
  useSession,
} from "@openmapx/core";
import type { NavigationStartPackage } from "@openmapx/core/navigation";
import type { ApiClient } from "@openmapx/core/navigation/api";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { useCallback, useEffect } from "react";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { type NavigationViewLoaders, useNavigationViewReady } from "../navigationViewLoaders";
import { type GroundTripInput, groundPackage } from "./groundPackage";
import { prepareTransitStart } from "./transitCapture";
import { CommandError } from "./tripCommands";
import { currentAccount } from "./tripOwner";

/**
 * Starting a trip.
 *
 * Nothing is written to the store here: the snapshot that the session publishes
 * when it starts is what makes the trip visible, so there is no half-started
 * state to undo if any of this fails.
 */

export type StartFailure =
  | "aborted"
  | "invalid-route"
  | "route-too-large"
  | "permission-denied"
  | "unavailable"
  | "incompatible"
  | "timeout"
  | "rejected";

export interface StartGroundInput extends GroundTripInput {
  /** The next leg of the trip that just arrived, which stays with whoever started that. */
  continuesTrip?: true;
}

export interface StartTransitInput {
  itinerary: TripItinerary;
  /** Used to capture each ridden leg's stops before the session starts. */
  client: ApiClient;
  replanOptions?: TransitReplanOptions;
  locale: "en" | "de";
  units: "metric" | "imperial";
  /** Gives the start up, until the session has accepted the trip. */
  signal?: AbortSignal;
}

export type StartResult = { ok: true } | { ok: false; code: StartFailure };

type Prepared =
  { ok: true; startPackage: NavigationStartPackage } | { ok: false; code: StartFailure };

/** The journey of the itinerary being started, as far as it was planned here. */
function transitJourney(itinerary: TripItinerary) {
  const directions = useDirectionsStore.getState();
  const draft = journeyDraft(directions);
  if (directions.transitSelection) {
    // Imported stations complete missing ends only for this navigation session.
    // Empty intermediate slots have no stop to visit.
    const first = itinerary.legs[0]?.from;
    const last = itinerary.legs.at(-1)?.to;
    draft.waypoints = draft.waypoints
      .map((stop, i) => {
        if (stop.coords) return stop;
        const endpoint = i === 0 ? first : i === draft.waypoints.length - 1 ? last : undefined;
        return endpoint
          ? { ...stop, coords: [endpoint.lng, endpoint.lat] as LngLat, label: endpoint.name }
          : stop;
      })
      .filter((stop) => stop.coords);
  }
  return draft.mode === "transit" ? (encodeJourneyIntent(draft) ?? undefined) : undefined;
}

export function useStartNavigation() {
  const { commands, pageTrip, state } = useMobileRuntimeContext();
  const ownerId = sessionOwner(useSession());
  const viewReady = useNavigationViewReady();
  // Like the screens, the session is fetched as soon as there is a Start button,
  // so that a planned trip starts without a connection too.
  useEffect(() => {
    pageTrip?.load().catch(() => {});
  }, [pageTrip]);

  const start = useCallback(
    async (
      kind: keyof NavigationViewLoaders,
      prepare: () => Prepared | Promise<Prepared>,
      { continuesTrip, signal }: { continuesTrip?: boolean; signal?: AbortSignal },
    ): Promise<StartResult> => {
      if (!commands || (state !== "browser" && state !== "native-compatible")) {
        return {
          ok: false,
          code: state === "native-incompatible" ? "incompatible" : "unavailable",
        };
      }
      const sessionReady = pageTrip?.load().then(
        () => true,
        () => false,
      );
      // Without its screen a started trip would leave a bare map.
      if (!(await viewReady(kind)) || (await sessionReady) === false) {
        return { ok: false, code: "unavailable" };
      }
      const prepared = await prepare();
      if (!prepared.ok) return prepared;
      try {
        await commands.start(prepared.startPackage, {
          wanted() {
            // Another account may have signed in while the start was prepared.
            const owner = sessionOwner(currentAccount() ?? { isPending: true });
            const sameOwner = owner === undefined || ownerId === undefined || owner === ownerId;
            return sameOwner && !signal?.aborted;
          },
          prepared: continuesTrip ? undefined : async () => pageTrip?.belongsTo(ownerId),
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, code: error instanceof CommandError ? error.code : "unavailable" };
      }
    },
    [commands, pageTrip, state, ownerId, viewReady],
  );

  const startGround = useCallback(
    ({ continuesTrip, ...input }: StartGroundInput): Promise<StartResult> =>
      start(
        "ground",
        () => {
          const built = groundPackage(input);
          if (built.ok) return built;
          const tooLarge = built.code === "route-too-large";
          return { ok: false, code: tooLarge ? "route-too-large" : "invalid-route" };
        },
        { continuesTrip },
      ),
    [start],
  );

  const startTransit = useCallback(
    (input: StartTransitInput): Promise<StartResult> =>
      start(
        "transit",
        async () => {
          // Captured while the connection still works. Underground, the stop count
          // this produces is the only thing the rider has.
          const prepared = await prepareTransitStart({
            journey: transitJourney(input.itinerary),
            itinerary: input.itinerary,
            client: input.client,
            locale: input.locale,
            units: input.units,
            replanOptions: input.replanOptions as unknown as Record<string, unknown> | undefined,
            capturedAtMs: Date.now(),
            signal: input.signal,
          });
          if (prepared.ok) return prepared;
          return { ok: false, code: prepared.code === "aborted" ? "aborted" : "invalid-route" };
        },
        { signal: input.signal },
      ),
    [start],
  );

  return { startGround, startTransit } as const;
}
