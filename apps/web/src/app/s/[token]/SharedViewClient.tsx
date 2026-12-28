"use client";

import PlaceIcon from "@mui/icons-material/Place";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import type {
  LngLat,
  PublicListShare,
  PublicRouteShare,
  PublicSharePlace,
  Route,
} from "@openmapx/core";
import {
  coordinateId,
  decodeJourneyIntent,
  formatDuration,
  formatOverviewDistance,
  makeId,
  PANEL,
  useDirections,
  useDirectionsStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { savedPlaceContributors } from "@openmapx/core/saved-place-contributors";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useRef, useState } from "react";
import { drivingWallClocks } from "@/components/panels/directions/directionsRequests";
import { useSavedListName } from "@/components/panels/saved/useSavedListName";
import {
  type SharedMapPoint,
  SharedMapView,
  type SharedPointSelection,
} from "@/components/share/SharedMapView";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { RADIUS } from "@/integration-api/runtime/theme";
import { buildLocationShareUrl } from "@/lib/deepLink";
import { resolveListIcon } from "@/lib/listIcon";
import { routeAttributions } from "@/lib/routeAttributions";
import { SaveListCopyButton } from "./SaveListCopyButton";

/**
 * The deep-link builders return absolute URLs, but this component also renders
 * during SSR where `window` is undefined — so links are emitted relative and
 * resolve against whatever host serves the share page.
 */
function toRelative(absolute: string): string {
  const url = new URL(absolute);
  return `${url.pathname}${url.search}`;
}

function placeAppUrl(place: PublicSharePlace, token: string): string {
  const id =
    place.placeId ?? makeId("coordinate", { coordinate: coordinateId([place.lng, place.lat]) });
  return (
    toRelative(
      buildLocationShareUrl("http://share.invalid/", {
        id,
        savedReference: true,
        coordinates: [place.lng, place.lat],
        name: place.name || coordinateId([place.lng, place.lat]),
      }),
    ) +
    "#sharedPlace=" +
    encodeURIComponent(token)
  );
}

export function SharedViewClient({
  share,
  token,
}: {
  share: PublicListShare | PublicRouteShare | null;
  token: string;
}) {
  const t = useTranslations("share");
  const resolveListName = useSavedListName();
  const locale = useLocale();

  const routeShare = share?.type === "route" ? share : null;
  const directions = useDirections({
    ...routeShare?.route,
    waypoints:
      routeShare && routeShare.route.mode !== "transit"
        ? routeShare.route.waypoints.map((w) => [w.lng, w.lat] as LngLat)
        : [],
    ...(routeShare?.route.tripTime &&
      drivingWallClocks(
        routeShare.route.mode,
        routeShare.route.timeMode ?? "now",
        new Date(routeShare.route.tripTime),
      )),
    lang: locale,
  });
  const [selection, setSelection] = useState<SharedPointSelection | null>(null);
  // The same points while the page lives, or every render would reset the map's view.
  const points = useMemo<readonly SharedMapPoint[]>(() => {
    if (share?.type === "list") return share.places;
    return share?.route.waypoints.map(({ lat, lng }) => ({ lat, lng })) ?? [];
  }, [share]);
  const rows = useRef<HTMLDivElement>(null);
  const selectOnMap = (index: number) => {
    setSelection({ index, from: "map" });
    rows.current?.children[index]?.scrollIntoView?.({ block: "nearest" });
  };
  const activeRoute = directions.data?.routes[directions.data.activeRouteIndex ?? 0] ?? null;
  const router = useRouter();
  const openRoute = ({ route }: PublicRouteShare) => {
    // The full snapshot can carry more appointments than fit in a map URL.
    useDirectionsStore.getState().openJourney(decodeJourneyIntent(route));
    useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
    router.push("/");
  };

  // The root <body> is h-dvh overflow-hidden; the details own their scroll, so the map stays in view.
  return (
    <Box
      sx={{
        height: "100dvh",
        bgcolor: "background.default",
        pt: "var(--omx-safe-top)",
        pb: "var(--omx-safe-bottom)",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <Box
        component="header"
        sx={{ display: "flex", alignItems: "center", gap: 1.5, px: 2, py: 1.25 }}
      >
        <Typography
          component="a"
          href="/"
          variant="h6"
          sx={{ fontWeight: 700, color: "inherit", textDecoration: "none" }}
        >
          OpenMapX
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary", flex: 1 }} noWrap>
          {share ? (share.type === "list" ? t("sharedList") : t("sharedRoute")) : ""}
        </Typography>
        {share?.type === "list" && share.places.length > 0 && (
          <SaveListCopyButton share={share} token={token} />
        )}
        {routeShare && (
          <Button variant="contained" size="small" onClick={() => openRoute(routeShare)}>
            {t("openInApp")}
          </Button>
        )}
      </Box>
      <Divider />
      {share === null ? (
        <Box sx={{ p: 4, textAlign: "center" }}>
          <Typography>{t("unavailable")}</Typography>
        </Box>
      ) : (
        <Box
          sx={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: { xs: "column", sm: "row-reverse" },
          }}
        >
          <Box sx={{ height: { xs: "45%", sm: "auto" }, flex: { xs: "none", sm: 1 }, minWidth: 0 }}>
            <SharedMapView
              points={points}
              route={routeShare ? activeRoute : null}
              selection={selection}
              onSelectPoint={share.type === "list" ? selectOnMap : undefined}
            />
          </Box>
          <Box
            sx={{
              flex: { xs: 1, sm: "0 0 min(400px, 45%)" },
              minHeight: 0,
              overflowY: "auto",
              px: 2,
              py: 1.5,
            }}
          >
            {share.type === "list" ? (
              <AttributionDetailsGroup placement="footer" footerSx={{ px: 0 }}>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                  {resolveListIcon(share.icon, 24)}
                  <Typography component="h1" variant="h5">
                    {resolveListName(share.name)}
                  </Typography>
                </Box>
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {share.placesTruncated
                    ? t("placesTruncated", { count: share.places.length })
                    : t("places", { count: share.places.length })}
                </Typography>
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("viewerNotice")}
                </Typography>
                <Box ref={rows} sx={{ mx: -1, mt: 1 }}>
                  {share.places.map((place, index) => {
                    const selected = selection?.index === index;
                    return (
                      <Box
                        key={`${place.lat},${place.lng},${place.name}`}
                        sx={{
                          borderRadius: RADIUS.field,
                          bgcolor: selected ? "action.selected" : undefined,
                        }}
                      >
                        <Box sx={{ display: "flex", alignItems: "center", gap: 1, pr: 1 }}>
                          <ClickableRow
                            aria-current={selected || undefined}
                            onClick={() => setSelection({ index, from: "list" })}
                            sx={{ flex: 1, alignItems: "flex-start", gap: 1.5, p: 1 }}
                          >
                            <PlaceIcon
                              sx={{ color: selected ? "error.main" : "text.secondary", mt: 0.25 }}
                              fontSize="small"
                            />
                            <Box sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
                              <Typography sx={{ fontWeight: selected ? 700 : 500 }}>
                                {place.name || coordinateId([place.lng, place.lat])}
                              </Typography>
                              {place.address && (
                                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                                  {place.address}
                                </Typography>
                              )}
                            </Box>
                          </ClickableRow>
                          <Button size="small" href={placeAppUrl(place, token)}>
                            {t("openPlace")}
                          </Button>
                        </Box>
                        <Box sx={{ pl: 5.5, pr: 1 }}>
                          <AttributionStrip
                            placeList
                            attributions={savedPlaceContributors(place.fieldContributors, [
                              "name",
                              ...(place.address ? ["address" as const] : []),
                            ])}
                            variant="inline"
                          />
                        </Box>
                      </Box>
                    );
                  })}
                </Box>
              </AttributionDetailsGroup>
            ) : (
              routeShare && (
                <SharedRouteContent
                  share={routeShare}
                  activeRoute={activeRoute}
                  provider={directions.data?.provider}
                  isError={directions.isError}
                />
              )
            )}
          </Box>
        </Box>
      )}
    </Box>
  );
}

function SharedRouteContent({
  share,
  activeRoute,
  provider,
  isError,
}: {
  share: PublicRouteShare;
  activeRoute: Route | null;
  provider: string | undefined;
  isError: boolean;
}) {
  const t = useTranslations("share");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const registry = useIntegrationRegistry();
  const routingAttributions = useMemo(
    () => routeAttributions(registry, provider, activeRoute),
    [registry, provider, activeRoute],
  );
  return (
    <Box>
      {share.route.waypoints.map((waypoint) => (
        <Typography
          key={`${waypoint.lat},${waypoint.lng},${waypoint.label ?? ""}`}
          sx={{ py: 0.5 }}
        >
          {waypoint.label?.trim() || `${waypoint.lat.toFixed(4)}, ${waypoint.lng.toFixed(4)}`}
        </Typography>
      ))}
      {activeRoute && (
        <Typography variant="body2" sx={{ color: "text.secondary", py: 0.5 }}>
          {formatDuration(activeRoute.duration, locale)} (
          {formatOverviewDistance(activeRoute.distance, units, locale)})
        </Typography>
      )}
      {isError && (
        <Typography variant="body2" sx={{ color: "text.secondary", py: 0.5 }}>
          {t("routeUnavailable")}
        </Typography>
      )}
      {routingAttributions.length > 0 && (
        <Box sx={{ mt: 1 }}>
          <AttributionStrip attributions={routingAttributions} variant="inline" />
        </Box>
      )}
    </Box>
  );
}
