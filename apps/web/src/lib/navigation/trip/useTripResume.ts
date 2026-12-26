"use client";

import {
  authClient,
  STORAGE_KEYS,
  sessionOwner,
  useNavigationStore,
  useSession,
} from "@openmapx/core";
import { useCallback, useEffect, useState } from "react";
import { idbDelete, idbGet } from "../../idbStore";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { shellFeatureBoundary } from "../../mobile/mobileShellEnvironment";
import type { SavedTrip } from "./tripCheckpoint";

// Better Auth retains the previous account while refreshing and after a failed lookup.
function resumeOwner(session: ReturnType<typeof useSession> | undefined) {
  if (!session || session.isPending || session.isRefetching || session.error) return undefined;
  return sessionOwner(session);
}

/** The trip this browser kept. Most visits have none, and need not fetch what checks one. */
async function savedTrip(): Promise<SavedTrip | null> {
  if ((await idbGet(STORAGE_KEYS.navigationSession.key)) === undefined) return null;
  const { readSavedTrip } = await import("./tripCheckpoint");
  return readSavedTrip();
}

export interface TripResume {
  /** A trip from before the page was loaded, waiting for the user's answer. */
  pending: SavedTrip | null;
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
  const owner = resumeOwner(useSession());
  const tripShown = useNavigationStore((s) => s.tripSessionId !== null);
  const [saved, setSaved] = useState<SavedTrip | null>(null);
  const pending = !tripShown && saved?.ownerId === owner ? saved : null;

  useEffect(() => {
    if (!shellFeatureBoundary().browserSessionPersistence) return;
    if (owner === undefined || tripShown) return;
    let cancelled = false;
    void savedTrip().then((trip) => {
      if (cancelled) return;
      const own = trip?.ownerId === owner;
      setSaved(own ? trip : null);
      if (trip && !own) void idbDelete(STORAGE_KEYS.navigationSession.key);
    });
    return () => {
      cancelled = true;
    };
  }, [owner, tripShown]);

  const accept = useCallback(() => {
    if (!pending) return;
    // A cross-tab change can reach the session atom before React redraws the prompt.
    if (resumeOwner(authClient.$store.atoms.session?.get()) !== pending.ownerId) return;
    // Without the code that guides, the prompt stays and can be answered again.
    pageTrip?.resume(pending.ownerId, pending.session).then(
      () => setSaved(null),
      () => undefined,
    );
  }, [pending, pageTrip]);

  const discard = useCallback(() => {
    void idbDelete(STORAGE_KEYS.navigationSession.key);
    setSaved(null);
  }, []);

  return { pending, accept, discard };
}
