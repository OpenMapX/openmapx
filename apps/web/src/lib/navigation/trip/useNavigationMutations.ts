"use client";

import { useNavigationStore } from "@openmapx/core";
import { useCallback } from "react";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { CommandError } from "./tripCommands";
import { type TripEndFailureKind, useTripEndFailure } from "./tripEndFailure";
import { endTrip } from "./tripSnapshots";
import { useWalkOffer, walkLeft } from "./walkOffer";

/**
 * Ending a trip.
 *
 * The one rule that shapes this: never claim an end that did not happen.
 * Clearing the store first would hide the navigation screen while the installed
 * app is still holding a location subscription, a foreground service, and a
 * notification — leaving the user with no way back to a trip that is very much
 * still running. So the store is only cleared once the session has acknowledged,
 * and if the acknowledgement never comes the page reconciles from a full
 * snapshot instead of guessing. A refused or unanswered End is reported to the
 * user, because the trip they asked to end is still running.
 */

/**
 * A refusal means the trip is still running. No answer (a timeout, or a lost
 * channel) means it may or may not have ended, and the user is told so.
 */
function endFailureKind(error: unknown): TripEndFailureKind {
  return error instanceof CommandError && (error.code === "timeout" || error.code === "unavailable")
    ? "unconfirmed"
    : "refused";
}

export function useNavigationMutations() {
  const { commands } = useMobileRuntimeContext();

  const end = useCallback(
    async (arrived: boolean): Promise<boolean> => {
      if (!commands) return false;
      const { tripSessionId } = useNavigationStore.getState();
      const offer = arrived ? null : walkLeft();
      const offered = useWalkOffer.getState();
      try {
        await commands.stop(arrived);
        if (tripSessionId !== null) endTrip(tripSessionId);
        // Another trip may be shown by now, or a change of the account have cleared the offers.
        const { tripSessionId: shown } = useNavigationStore.getState();
        if (shown === null && useWalkOffer.getState() === offered) useWalkOffer.setState({ offer });
        return true;
      } catch (error) {
        // The session may well still be guiding. Ask what is actually true
        // rather than pretend the trip ended.
        useTripEndFailure.getState().report(endFailureKind(error));
        void commands.requestSnapshot();
        return false;
      }
    },
    [commands],
  );

  const endNavigation = useCallback(() => end(false), [end]);
  /** Ends a trip that has arrived, and says whether it did. */
  const completeArrival = useCallback(() => end(true), [end]);

  return { endNavigation, completeArrival } as const;
}
