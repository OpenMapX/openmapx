"use client";

import Box from "@mui/material/Box";
import CssBaseline from "@mui/material/CssBaseline";
import { ThemeProvider } from "@mui/material/styles";
import {
  configureStorage,
  useDirectionsStore,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { registerBuiltinIdSchemeViews } from "@openmapx/place-ids";
import { QueryClientProvider } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { AdminDraftRoot } from "@/components/admin/AdminDraftProvider";
import { ImpersonationBanner } from "../components/admin/ImpersonationBanner";
import { AccountCleanupNotice } from "../components/auth/AccountCleanupNotice";
import { AuthNotice } from "../components/auth/AuthNotice";
import { AuthPromptHost } from "../components/auth/AuthPromptHost";
import { FileSaveNotice } from "../components/FileSaveNotice";
import { MutationErrorNotice } from "../components/MutationErrorNotice";
import { SavedPlacesMirror } from "../components/pwa/SavedPlacesMirror";
import { ThemeColorSync } from "../components/pwa/ThemeColorSync";
import { UpdateMaintenanceGate } from "../components/UpdateMaintenancePage";
import { createAppQueryClient } from "../lib/appQueryClient";
import { localizedAppTheme } from "../lib/appTheme";
import { CarDestinationsPublisher } from "../lib/mobile/CarDestinationsPublisher";
import { MobileRuntimeProvider } from "../lib/mobile/MobileRuntimeProvider";
import { ArrivalShareGuard } from "../lib/navigation/trip/ArrivalShareGuard";
import { TripSettingsSync } from "../lib/navigation/trip/TripSettingsSync";
import { installHighCardinalityQueryCacheBudget } from "../lib/queryCacheBudget";
import { createIdbPersister } from "../lib/queryPersister";
import { RecentMapDataQueryProvider } from "../lib/RecentMapDataQueryProvider";
import {
  enforceRecentMapDataCachePreference,
  isRecentMapDataQueryKey,
  QUERY_CACHE_BUSTER,
  QUERY_CACHE_KEY,
} from "../lib/recentMapDataCache";
import { localStorageAdapter } from "../lib/storage";
import { IntegrationProvider } from "../providers/IntegrationProvider";
import { KeypairSessionGuard } from "../providers/KeypairSessionGuard";
import { MangroveSignerSessionGuard } from "../providers/MangroveSignerSessionGuard";
import { MangroveTransportProvider } from "../providers/MangroveTransportProvider";
import { PersonalTimelineSessionGuard } from "../providers/PersonalTimelineSessionGuard";
import { SessionAuthorityBoundary } from "../providers/SessionAuthorityBoundary";
import { subscribeRecentSearchStorage, useRecentSearchStore } from "../stores/recentSearchStore";
import { CarProviders } from "./car/CarProviders";

/**
 * Identifies this deployment to the installed shell during the handshake, so a
 * shell can report which page build it is talking to without the page having to
 * guess. A missing value is reported as such rather than faked.
 */
const WEB_BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID ?? "dev";

configureStorage(localStorageAdapter);
registerBuiltinIdSchemeViews();

export function Providers({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  // Outermost, so the maintenance page replaces the whole app while an
  // update keeps the API down, on the phone and the car display alike.
  return (
    <UpdateMaintenanceGate>
      {pathname === "/car" ? (
        <CarProviders>{children}</CarProviders>
      ) : (
        <PhoneProviders>{children}</PhoneProviders>
      )}
    </UpdateMaintenanceGate>
  );
}

function PhoneProviders({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => createAppQueryClient());
  const t = useTranslations("common");
  const theme = useMemo(() => localizedAppTheme(t), [t]);

  // Persister is created lazily client-side so SSR doesn't touch storage. Backed
  // by IndexedDB (not localStorage) so the persisted cache has real headroom.
  const [persister] = useState(() =>
    typeof window === "undefined" ? null : createIdbPersister(QUERY_CACHE_KEY),
  );

  useEffect(() => {
    void enforceRecentMapDataCachePreference();
    // Storage is configured at module scope above, but the settings store may
    // have initialized before that ran; re-read the persisted units preference.
    useSettingsStore.getState().hydrate();
    useRecentSearchStore.getState().hydrate();
    // Same for the navigation voice / keep-screen-on toggle preferences.
    useNavigationStore.getState().hydrate();
    // And the persisted route-avoidance defaults.
    useDirectionsStore.getState().hydrateRoutePrefs();
  }, []);

  useEffect(() => subscribeRecentSearchStorage(), []);

  useEffect(() => installHighCardinalityQueryCacheBudget(queryClient), [queryClient]);

  const inner = (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <ThemeColorSync />
      {/*
        These teardown-only guards must observe the raw session transition even
        while the private tree is gated, so old in-memory keys and timeline
        queries are cleared before the replacement authority is released.
      */}
      <MangroveSignerSessionGuard />
      <PersonalTimelineSessionGuard />
      {/* Outside the session boundary: a refused session refreshes the session,
          which remounts the private tree, and the notice must outlive that. */}
      <Box
        id="bottom-notices"
        sx={{
          position: "fixed",
          zIndex: "snackbar",
          bottom: "calc(var(--omx-safe-bottom) + 12px)",
          // Room for a failed change's notice, which sits in the same place.
          "body:has([data-mutation-notice]) &": { bottom: "calc(var(--omx-safe-bottom) + 92px)" },
          left: "calc(var(--omx-safe-left) + 8px)",
          right: "calc(var(--omx-safe-right) + 8px)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 1,
          pointerEvents: "none",
          "& > .MuiSnackbar-root": {
            position: "static",
            transform: "none",
            maxWidth: "100%",
            pointerEvents: "auto",
          },
        }}
      />
      <MutationErrorNotice />
      <AccountCleanupNotice />
      <AuthNotice />
      <AdminDraftRoot>
        <SessionAuthorityBoundary>
          <KeypairSessionGuard />
          <ImpersonationBanner />
          <SavedPlacesMirror />
          <FileSaveNotice />
          <MangroveTransportProvider>
            <MobileRuntimeProvider webBuildId={WEB_BUILD_ID}>
              <CarDestinationsPublisher />
              <TripSettingsSync />
              <ArrivalShareGuard />
              <AuthPromptHost />
              <IntegrationProvider>{children}</IntegrationProvider>
            </MobileRuntimeProvider>
          </MangroveTransportProvider>
        </SessionAuthorityBoundary>
      </AdminDraftRoot>
    </ThemeProvider>
  );

  if (persister) {
    return (
      <RecentMapDataQueryProvider
        client={queryClient}
        persistOptions={{
          persister,
          maxAge: 24 * 60 * 60 * 1000,
          buster: QUERY_CACHE_BUSTER,
          dehydrateOptions: {
            shouldDehydrateQuery: (q) =>
              q.state.status === "success" && isRecentMapDataQueryKey(q.queryKey),
          },
        }}
      >
        {inner}
      </RecentMapDataQueryProvider>
    );
  }

  return <QueryClientProvider client={queryClient}>{inner}</QueryClientProvider>;
}
