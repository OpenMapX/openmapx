"use client";

import {
  getStorage,
  type Session,
  STORAGE_KEYS,
  sessionOwner,
  useCategorySearchStore,
  useDataSourceStore,
  useDirectionsStore,
  useMapStore,
  usePlaceStore,
  useSavedPlacesStore,
  useSearchStore,
  useSession,
  useSidebarStore,
} from "@openmapx/core";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
} from "react";
import { paramsWithoutDeepLink } from "@/lib/deepLink";
import { useAccountSettingsStore } from "@/stores/accountSettingsStore";
import { useAuthNoticeStore } from "@/stores/authNoticeStore";
import { scopeRecentHistory } from "@/stores/recentSearchStore";
import { useSharedTripStore } from "@/stores/sharedTripStore";
import { useStopSearchStore } from "@/stores/stopSearchStore";

type SettledSessionAuthority = {
  authorityKey: string | null;
  data: Session | null;
  isPending: boolean;
  markMirrorAvailable?: (userId: string) => void;
};

const SessionAuthorityContext = createContext<SettledSessionAuthority | null>(null);

export function useMarkMirrorAvailable() {
  return useContext(SessionAuthorityContext)?.markMirrorAvailable;
}

const initialLookup = Symbol("initial lookup");

/** A collision-free identity for one exact authenticated session. */
function sessionAuthorityKey(session: Session | null | undefined): string | null {
  const userId = session?.user?.id;
  const sessionId = session?.session?.id;
  if (!userId || !sessionId) return null;
  return JSON.stringify([userId, sessionId]);
}

/**
 * Remounts private consumers whenever the exact user/session authority changes.
 * This clears component-local state across sign-in, sign-out, and account
 * replacement without depending on a service-worker cache transition.
 */
export function SessionAuthorityBoundary({ children }: { children: ReactNode }) {
  const state = useSession();
  const { data: session, isPending } = state;
  const closeSettings = useAccountSettingsStore((state) => state.close);

  const signedIn = Boolean(session?.user);
  const authorityKey = signedIn ? sessionAuthorityKey(session) : null;

  const owner = sessionOwner(state);
  useLayoutEffect(() => scopeRecentHistory(owner), [owner]);
  const authority = owner === undefined ? undefined : authorityKey;
  const [previousAuthority, setPreviousAuthority] = useState<
    typeof authority | typeof initialLookup | { mirrorOwner: string }
  >(isPending && !signedIn ? initialLookup : authority);
  // The offline mirror can be the first authority to expose private data.
  // Keep its owner until the server confirms or replaces it.
  const markMirrorAvailable = useCallback((mirrorOwner: string) => {
    setPreviousAuthority({ mirrorOwner });
  }, []);
  const mirrored = previousAuthority !== null && typeof previousAuthority === "object";
  const changing =
    !isPending && previousAuthority !== authority && !(mirrored && owner === undefined);
  useLayoutEffect(() => {
    if (!changing) return;
    setPreviousAuthority(authority);
    if (
      previousAuthority === initialLookup ||
      (mirrored && previousAuthority.mirrorOwner === owner)
    )
      return;
    closeSettings();
    // Only this notice is about the session that just ended.
    useAuthNoticeStore.getState().clearSignOutFailed();
    useSidebarStore.getState().closeAll();
    usePlaceStore.getState().setSelectedPlace(null);
    useSearchStore.getState().reset();
    useCategorySearchStore.getState().clearCategory();
    useStopSearchStore.getState().close();
    useSharedTripStore.getState().close();
    useDirectionsStore.getState().close();
    useSavedPlacesStore.getState().clearSelectedList();
    useDataSourceStore.getState().setActiveSource(null);
    useMapStore.setState(useMapStore.getInitialState());
    try {
      getStorage().remove(STORAGE_KEYS.lastMapView.key);
    } catch {
      // Restricted storage must not prevent the session transition.
    }
    const url = new URL(window.location.href);
    url.search = paramsWithoutDeepLink(url.search).toString();
    window.history.replaceState(window.history.state, "", url);
  }, [authority, changing, closeSettings, mirrored, owner, previousAuthority]);

  // A signed-in response without both exact identifiers is not a safe
  // authority, and a pending refresh must not expose a half-resolved session.
  const refreshing = isPending && (signedIn || typeof previousAuthority === "string");
  if (changing || refreshing || (signedIn && authorityKey === null)) return null;

  const value: SettledSessionAuthority = signedIn
    ? { authorityKey, data: session ?? null, isPending: false }
    : { authorityKey: null, data: null, isPending, markMirrorAvailable };

  return (
    <SessionAuthorityContext.Provider key={authorityKey ?? "anonymous"} value={value}>
      {children}
    </SessionAuthorityContext.Provider>
  );
}

/** Read only the session authority released by SessionAuthorityBoundary. */
export function useSettledSessionAuthority(): SettledSessionAuthority {
  const value = useContext(SessionAuthorityContext);
  if (!value) {
    throw new Error("useSettledSessionAuthority must be used within SessionAuthorityBoundary");
  }
  return value;
}
