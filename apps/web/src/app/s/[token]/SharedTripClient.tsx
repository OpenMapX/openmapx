"use client";

import DirectionsBikeIcon from "@mui/icons-material/DirectionsBike";
import DirectionsCarIcon from "@mui/icons-material/DirectionsCar";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import TwoWheelerIcon from "@mui/icons-material/TwoWheeler";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { formatDuration } from "@openmapx/core";
import { TRANSIT_UNDO_WINDOW_MS } from "@openmapx/core/navigation";
import {
  type PublicTrip,
  resolvePublicShare,
  unwrapSharingResponse,
} from "@openmapx/core/sharing-sdk";
import { type QueryState as TripQueryState, useQuery } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef } from "react";
import { SharedMapView } from "@/components/share/SharedMapView";
import { QueryState } from "@/components/ui/QueryState";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useNow } from "@/lib/useNow";
import { SharedPageFrame } from "./SharedPageFrame";

/** As often as the travelling device tells the server something new. */
const POLL_MS = 20_000;
/** A position older than this is no longer where the traveller is. */
const STALE_MS = 120_000;
/** The colour in which the map shows the own position elsewhere in the app. */
const TRAVELLER_COLOR = "#4285F4";

const MODE_ICONS = {
  driving: DirectionsCarIcon,
  motorcycle: TwoWheelerIcon,
  cycling: DirectionsBikeIcon,
  walking: DirectionsWalkIcon,
  transit: DirectionsTransitIcon,
};

/** The trip under the link; null once the link leads nowhere. */
async function loadTrip(token: string, signal: AbortSignal): Promise<PublicTrip | null> {
  const response = await resolvePublicShare(token, {
    cache: "no-store",
    // Whoever follows a trip does so without their own account.
    credentials: "omit",
    signal,
  });
  if (response.status === 404) return null;
  const share = unwrapSharingResponse(response);
  return share.type === "trip" ? share : null;
}

/** What people with the link see of a trip while it is shared. The page itself carries none of it. */
export function SharedTripClient({ token }: { token: string }) {
  const tShare = useTranslations("share");
  /**
   * The last arrival, and when this page first heard of it: its clock may differ from
   * the traveller's. Until it has asked itself, an arrival it finds is no final one.
   */
  const arrival = useRef({ at: "", heardAt: Number.POSITIVE_INFINITY });
  /**
   * Whether there can be news. An arrival by public transport can be undone for a
   * moment, so it counts only once an answer from after that moment still says so.
   */
  const mayChange = ({ data: trip, dataUpdatedAt }: TripQueryState<PublicTrip | null>) =>
    trip?.status === "arrived"
      ? dataUpdatedAt <= arrival.current.heardAt + TRANSIT_UNDO_WINDOW_MS
      : trip !== null && trip?.status !== "ended";
  const query = useQuery({
    queryKey: ["shared-trip", token],
    queryFn: async ({ signal }) => {
      const trip = await loadTrip(token, signal);
      if (trip?.status === "arrived" && trip.arrivedAt !== arrival.current.at)
        arrival.current = { at: trip.arrivedAt, heardAt: Date.now() };
      return trip;
    },
    staleTime: Number.POSITIVE_INFINITY,
    // Nothing of the trip is kept once the page is left.
    gcTime: 0,
    // Without a connection the page says so instead of waiting for one.
    networkMode: "always",
    retry: false,
    refetchInterval: ({ state }) => mayChange(state) && POLL_MS,
    refetchOnWindowFocus: ({ state }) => mayChange(state) && "always",
    refetchOnReconnect: ({ state }) => mayChange(state) && "always",
  });
  if (query.data === null) notFound();

  return (
    <SharedPageFrame
      title={tShare("sharedTrip")}
      action={
        <Button variant="contained" size="small" href="/" sx={{ flexShrink: 0 }}>
          {tShare("openInApp")}
        </Button>
      }
    >
      <QueryState query={query} errorMessage={tShare("unavailable")}>
        {(trip) =>
          trip && (
            <>
              {trip.status === "active" && (
                <Box sx={{ height: "60dvh", flexShrink: 0 }}>
                  <SharedMapView
                    points={[{ ...trip.position, color: TRAVELLER_COLOR }]}
                    destination={trip.destination}
                  />
                </Box>
              )}
              <TripDetails trip={trip} />
            </>
          )
        }
      </QueryState>
    </SharedPageFrame>
  );
}

function TripDetails({ trip }: { trip: PublicTrip }) {
  const t = useTranslations("share.trip");
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  const now = useNow(10_000);
  const active = trip.status === "active" ? trip : null;
  const ModeIcon = active && MODE_ICONS[active.mode];
  const stale = active !== null && now - Date.parse(active.positionAt) > STALE_MS;
  const arrivalAt = active?.arrivalAt ?? null;
  const secondsLeft = arrivalAt === null ? 0 : (Date.parse(arrivalAt) - now) / 1000;
  // Without news nobody knows whether the arrival time still holds.
  const arrivalHolds = !stale && secondsLeft >= 0;
  return (
    <Box component="main" sx={{ flex: 1, minHeight: 0, overflowY: "auto", px: 2, py: 2 }}>
      {/* A screen reader announces this part, so it changes only with the state of the trip. */}
      <Box role="status">
        <Typography
          component="h1"
          variant="h5"
          sx={{ display: "flex", alignItems: "center", gap: 1 }}
        >
          {ModeIcon && <ModeIcon color="action" aria-hidden />}
          {trip.status === "ended" ? t("ended") : t(trip.status, { name: trip.ownerName })}
        </Typography>
        {trip.status === "waiting" && <Typography>{t("noPosition")}</Typography>}
        {trip.status === "arrived" && (
          <Typography>{t("arrivedAt", { time: fmt.time(trip.arrivedAt) })}</Typography>
        )}
        {stale && (
          <Typography sx={{ color: "warning.main" }}>
            {t("lastSeen", { time: fmt.time(active.positionAt) })}
          </Typography>
        )}
      </Box>
      {active && (
        <Typography>
          {arrivalAt === null
            ? t("arrivalUnknown")
            : t(arrivalHolds ? "arrival" : "arrivalExpected", { time: fmt.time(arrivalAt) })}
          {arrivalHolds && secondsLeft >= 60 && ` (${formatDuration(secondsLeft, locale)})`}
        </Typography>
      )}
    </Box>
  );
}
