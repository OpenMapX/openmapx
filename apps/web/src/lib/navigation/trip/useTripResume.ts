"use client";

import { STORAGE_KEYS, useNavigationStore, useSession } from "@openmapx/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { idbGet } from "../../idbStore";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { shellFeatureBoundary } from "../../mobile/mobileShellEnvironment";
import { primeSpeechSynthesis } from "../useNavigationVoice";
import type { TripOffer } from "./tripCheckpoint";
import { settledOwner } from "./tripOwner";

/** The trip this browser kept. Most visits have none, and need not fetch what checks one. */
async function savedTrip(ownerId: string | null, signal: AbortSignal): Promise<TripOffer | null> {
  if ((await idbGet(STORAGE_KEYS.navigationSession.key)) === undefined) return null;
  const { savedTripOf } = await import("./tripCheckpoint");
  return savedTripOf(ownerId, signal);
}

export interface TripResume {
  /** A trip from before the page was loaded, waiting for the user's answer. */
  pending: TripOffer | null;
  accept: () => void;
  discard: () => void;
}

/**
 * Offers to go on with the trip that this browser kept, to the account that
 * started it. Nothing starts by itself. In the installed app the trip goes on
 * without the page, and nothing is kept here.
 */
export function useTripResume(): TripResume {
  const { pageTrip } = useMobileRuntimeContext();
  const owner = settledOwner(useSession());
  const tripShown = useNavigationStore((s) => s.tripSessionId !== null);
  const [saved, setSaved] = useState<TripOffer | null>(null);
  const pending = !tripShown && saved?.ownerId === owner ? saved : null;
  /** What the user is asked about now; an answer given before counts for nothing else. */
  const offered = useRef<TripOffer | null>(null);

  useEffect(() => {
    if (!shellFeatureBoundary().browserSessionPersistence) return;
    if (owner === undefined || tripShown) return;
    const search = new AbortController();
    savedTrip(owner, search.signal).then(
      (trip) => {
        if (!search.signal.aborted) setSaved(trip);
      },
      () => undefined,
    );
    return () => search.abort();
  }, [owner, tripShown]);

  useEffect(() => {
    offered.current = pending;
    return () => {
      offered.current = null;
    };
  }, [pending]);

  const accept = useCallback(() => {
    if (!pending) return;
    // A change in another tab can reach the auth client before React redraws the prompt.
    const wanted = () => offered.current === pending && settledOwner() === pending.ownerId;
    if (!wanted()) return;
    // The trip is read and its code loaded after this tap, too late for iOS Safari to allow speech.
    primeSpeechSynthesis();
    // Without the code that guides, the prompt stays and can be answered again.
    pageTrip?.resume(pending, wanted).then(
      () => setSaved((now) => (now === pending ? null : now)),
      () => undefined,
    );
  }, [pending, pageTrip]);

  const discard = useCallback(() => {
    offered.current = null;
    setSaved(null);
    if (!pending) return;
    void import("./tripCheckpoint").then(
      ({ forgetSavedTrip }) => forgetSavedTrip(pending),
      () => undefined,
    );
  }, [pending]);

  return { pending, accept, discard };
}
