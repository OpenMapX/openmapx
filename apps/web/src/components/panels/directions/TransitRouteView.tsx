"use client";

import DirectionsRunIcon from "@mui/icons-material/DirectionsRun";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { TransitReplanOptions } from "@openmapx/core";
import {
  CALLER_SHOWS_ERRORS,
  formatDuration,
  formatOverviewDistance,
  timeZoneAt,
  tzDiffMinutes,
  tzOffsetLabel,
  useRefreshTransitItinerary,
  useSettingsStore,
  useVehicleJourney,
  viewerTimeZone,
} from "@openmapx/core";
import { changedFromPlatform, itineraryTransferRisk } from "@openmapx/core/navigation";
import { apiClient } from "@openmapx/core/navigation/api";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import type { OccupancyLevel, TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { type ComponentProps, useState } from "react";
import { DepartureTime } from "@/components/panels/transit/DepartureTime";
import { OccupancyIndicator } from "@/components/panels/transit/OccupancyIndicator";
import { PlatformBadge } from "@/components/panels/transit/PlatformBadge";
import { RemarkChip } from "@/components/panels/transit/RemarkChip";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { TimelineRow } from "@/components/ui/TimelineRail";
import { BRAND, BRAND_HEX, RADIUS } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { extractFareSummary, formatFare } from "@/lib/fareUtils";
import { ensureNotificationPermission } from "@/lib/navigation/navNotify";
import { hasRide } from "@/lib/navigation/trip/transitCapture";
import { type StartFailure, useStartNavigation } from "@/lib/navigation/trip/useStartNavigation";
import { useStartSignal } from "@/lib/navigation/trip/useStartSignal";
import { primeSpeechSynthesis } from "@/lib/navigation/useNavigationVoice";
import {
  otherDayText,
  stopTransitTime,
  type TransitClockLocation,
  type TransitTime,
  type TransitTimeEvent,
  transitDelayMinutes,
} from "@/lib/transitTime";
import { formatCo2Emission } from "../../../lib/formatCo2";
import {
  onRouteCardClick,
  RouteCardActions,
  RouteCardRadio,
  RouteStartError,
  routeCardFrameSx,
} from "./routeCardChrome";
import { TimetableAge } from "./TimetableAge";
import { TransitAccessibilityIndicator } from "./TransitAccessibilityIndicator";
import { TransitLegChain } from "./TransitLegChain";
import { unconfirmedBikeRides } from "./transitAccessibility";
import { arrivalClock } from "./useTripTimeZones";

const OCCUPANCY_RANK: Record<OccupancyLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  overcrowded: 3,
};

function worstOccupancy(itinerary: TripItinerary): OccupancyLevel | null {
  let worst: OccupancyLevel | null = null;
  for (const leg of itinerary.legs) {
    if (leg.occupancy && (!worst || OCCUPANCY_RANK[leg.occupancy] > OCCUPANCY_RANK[worst])) {
      worst = leg.occupancy;
    }
  }
  return worst;
}

function BoardingSummary({ leg }: { leg: TripLeg }) {
  const tNav = useTranslations("navigation");
  const fmt = useDateTimeFormat();
  if (leg.mode === "walking" || leg.mode === "cycling" || leg.mode === "driving") return null;

  const platform = leg.from.platformCode?.trim();
  const headsign = leg.headsign?.trim();
  if (!platform && !headsign) return null;

  const zone = timeZoneAt(leg.from.lat, leg.from.lng);
  const validZone = zone && tzOffsetLabel(new Date(leg.startTime), zone) ? zone : undefined;
  const departure = fmt.time(leg.startTime, validZone ? { timeZone: validZone } : undefined);
  const offset =
    validZone && tzDiffMinutes(new Date(leg.startTime), viewerTimeZone(), validZone)
      ? tzOffsetLabel(new Date(leg.startTime), validZone)
      : null;

  return (
    <Box
      data-testid="boarding-summary"
      sx={{ display: "flex", alignItems: "center", gap: 0.5, flexWrap: "wrap", mt: 0.5 }}
    >
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {[
          offset ? `${departure} ${offset}` : departure,
          headsign ? tNav("towards", { headsign }) : null,
        ]
          .filter(Boolean)
          .join(" ")}
      </Typography>
      {platform && (
        <PlatformBadge
          code={platform}
          scheduledCode={leg.from.scheduledPlatformCode}
          changed={!!changedFromPlatform(leg.from)}
        />
      )}
    </Box>
  );
}

function LegRemarks({ tripId }: { tripId: string }) {
  const { data: journey } = useVehicleJourney(tripId);
  if (!journey?.remarks?.length) return null;
  return (
    <Box sx={{ mt: 0.5, display: "flex", flexDirection: "column", gap: 0.25 }}>
      <AttributionStrip attributions={contributorsForRecords(journey.remarks)} variant="inline" />
      {journey.remarks.map((remark, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static ordered remark list
        <RemarkChip key={i} remark={remark} inline />
      ))}
    </Box>
  );
}

function TransitLiveBadge({ tripId }: { tripId: string }) {
  const tc = useTranslations("common");
  const { data: journey } = useVehicleJourney(tripId);
  const realtime = journey?.stops.filter((stop) => stop.delaySeconds !== undefined);
  if (!realtime?.length) return null;
  return (
    <>
      <Box
        sx={{
          display: "inline-flex",
          alignItems: "center",
          gap: 0.4,
          px: 0.75,
          py: 0.25,
          borderRadius: RADIUS.full,
          bgcolor: `${BRAND_HEX}1a`,
        }}
      >
        <Box
          sx={{
            width: 5,
            height: 5,
            borderRadius: RADIUS.full,
            bgcolor: "success.main",
            flexShrink: 0,
          }}
        />
        <Typography
          variant="caption"
          sx={{
            fontWeight: 600,
            color: BRAND,
          }}
        >
          {tc("live")}
        </Typography>
      </Box>
      <AttributionStrip attributions={contributorsForRecords(realtime)} />
    </>
  );
}

function LiveStopRow({
  time,
  skipped,
  event = "departure",
  tripId,
  stopId,
  location,
  ...row
}: Omit<ComponentProps<typeof TimelineRow>, "time" | "footer"> & {
  time: TransitTime;
  /** Navigation already has a current report that the vehicle skips this stop. */
  skipped?: boolean;
  event?: TransitTimeEvent;
  tripId?: string;
  stopId?: string;
  /** Where the event happens: the time reads in that place's local clock. */
  location?: TransitClockLocation | null;
}) {
  const tNav = useTranslations("navigation");
  const { data: journey } = useVehicleJourney(skipped ? null : (tripId ?? null));
  if (skipped) {
    return (
      <TimelineRow
        {...row}
        time={
          <Typography variant="caption" sx={{ color: "error.main", fontWeight: 600 }}>
            {tNav("stopSkipped")}
          </Typography>
        }
      />
    );
  }
  const stop = stopId ? journey?.stops.find((s) => s.stopId === stopId) : undefined;
  const stopPair = stop ? stopTransitTime(stop, event) : undefined;
  // A timetable-only lookup must not erase the itinerary's retained prediction.
  const prediction = stopPair?.expectedAt ? stopPair : undefined;
  const pair = prediction ?? time;
  const changed = (transitDelayMinutes(pair) ?? 0) !== 0;
  return (
    <TimelineRow
      {...row}
      time={
        <DepartureTime {...pair} variant="body2" canceled={stop?.canceled} location={location} />
      }
      footer={
        changed &&
        prediction &&
        stop && <AttributionStrip attributions={contributorsForRecords([stop])} />
      }
    />
  );
}

function TransitEmissionsBadge({
  co2Grams,
  isLowest,
}: {
  co2Grams: number | null | undefined;
  isLowest?: boolean;
}) {
  const t = useTranslations("directions");
  const locale = useLocale();
  const emission = formatCo2Emission(co2Grams, locale);
  if (!emission) return null;

  return (
    <Box
      sx={{
        display: "inline-flex",
        alignItems: "center",
        gap: 0.5,
        px: 0.75,
        py: 0.35,
        borderRadius: RADIUS.full,
        bgcolor: isLowest ? "success.soft" : "action.hover",
        border: "1px solid",
        borderColor: isLowest ? "success.main" : "divider",
      }}
    >
      <Box
        sx={{
          width: 8,
          height: 8,
          borderRadius: RADIUS.full,
          bgcolor: isLowest ? BRAND : "text.secondary",
          flexShrink: 0,
        }}
      />
      <Typography
        variant="caption"
        sx={{
          fontWeight: 600,
          color: isLowest ? BRAND : "text.secondary",
        }}
      >
        {isLowest ? t("lowestCo2") : t("co2Emissions")}
      </Typography>
      <Typography
        variant="caption"
        sx={{
          fontWeight: 600,
        }}
      >
        {emission}
      </Typography>
    </Box>
  );
}

export function TransitItineraryCard({
  itinerary,
  freshness,
  active,
  isLowestCo2 = false,
  replanOptions,
  originTimeZone = null,
  destinationTimeZone = null,
  onSelect,
  onDetails,
  onRefreshed,
}: {
  itinerary: TripItinerary;
  freshness?: Freshness;
  active: boolean;
  isLowestCo2?: boolean;
  replanOptions?: TransitReplanOptions;
  originTimeZone?: string | null;
  /** Render the arrival locally. Only a change of UTC offset needs a chip. */
  destinationTimeZone?: string | null;
  /** Omitted where the card is not one of several to choose from. */
  onSelect?: () => void;
  onDetails: () => void;
  onRefreshed?: (itinerary: TripItinerary, changed: boolean, fallbackOccurred: boolean) => void;
}) {
  const t = useTranslations("directions");
  const tNav = useTranslations("navigation");
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  const { startTransit } = useStartNavigation();
  const units = useSettingsStore((s) => s.units);
  // Start captures each ridden leg's stops before the trip begins.
  const [starting, setStarting] = useState(false);
  // Choosing another connection or leaving the list gives the start up.
  const newStart = useStartSignal(active);
  const [startError, setStartError] = useState<StartFailure | null>(null);
  const refreshMutation = useRefreshTransitItinerary(CALLER_SHOWS_ERRORS);
  const fareSummary = extractFareSummary(itinerary);
  const occupancy = worstOccupancy(itinerary);
  const firstBoardingLeg = itinerary.legs.find(
    (leg) => leg.mode !== "walking" && leg.mode !== "cycling" && leg.mode !== "driving",
  );
  const cancelledLegs = itinerary.legs.filter((leg) => leg.cancelled === true).length;
  // Plan-time robustness cue: a very short scheduled transfer buffer.
  const tightTransfer = itineraryTransferRisk(itinerary.legs) !== null;
  // Validate the zone before passing it to Intl.
  const startClock =
    originTimeZone && tzOffsetLabel(new Date(itinerary.startTime), originTimeZone)
      ? { timeZone: originTimeZone }
      : undefined;
  const startTime = fmt.time(itinerary.startTime, startClock);
  const startDay = otherDayText(itinerary.startTime, { locale, ...startClock });
  const { options, label: destinationOffsetLabel } = arrivalClock(itinerary.endTime, {
    originTimeZone,
    destinationTimeZone,
  });
  const endTime = fmt.time(itinerary.endTime, options);
  const metaBits: string[] = [];
  if (itinerary.transfers > 0) metaBits.push(t("transfers", { count: itinerary.transfers }));
  if (itinerary.walkDistance > 0) {
    metaBits.push(
      t("walkDistance", {
        distance: formatOverviewDistance(itinerary.walkDistance, units, locale),
      }),
    );
  }

  const unconfirmedBikes = unconfirmedBikeRides(itinerary);
  if (unconfirmedBikes > 0) metaBits.push(t("bikesUnconfirmedLegs", { count: unconfirmedBikes }));

  const duration = formatDuration(itinerary.duration, locale);
  const selectionLabel = [`${startTime} – ${endTime}`, startDay, duration, ...metaBits]
    .filter(Boolean)
    .join(", ");

  /** The connection as it runs now, or as it was planned when that cannot be found out. */
  const refreshed = async (): Promise<TripItinerary> => {
    const plannedAt = itinerary.refreshedAt ?? itinerary.plannedAt;
    const oldEnough = !plannedAt || Date.now() - new Date(plannedAt).getTime() >= 60_000;
    if (!itinerary.refreshToken || !oldEnough) return itinerary;
    try {
      const response = await refreshMutation.mutateAsync(itinerary.refreshToken);
      const next = response.data.itinerary;
      const changed =
        next.startTime !== itinerary.startTime ||
        next.endTime !== itinerary.endTime ||
        next.legs.length !== itinerary.legs.length ||
        next.legs.some(
          (leg, index) =>
            leg.startTime !== itinerary.legs[index]?.startTime ||
            leg.endTime !== itinerary.legs[index]?.endTime ||
            leg.from.platformCode !== itinerary.legs[index]?.from.platformCode ||
            leg.to.platformCode !== itinerary.legs[index]?.to.platformCode,
        );
      onRefreshed?.(next, changed, response.data.fallbackOccurred);
      return next;
    } catch {
      // A failed optional refresh must not block navigation; the
      // existing missed-connection path still performs a full replan.
      return itinerary;
    }
  };

  const startNavigation = async () => {
    // Unlock TTS from this gesture so board/alight cues can speak on iOS.
    // A no-op inside the shell, where native owns the voice.
    primeSpeechSynthesis();
    // Ask for notification permission so the background get-off alarm
    // can fire when the screen is locked. Also a no-op in the shell,
    // which already holds the OS permission.
    void ensureNotificationPermission();
    if (starting) return;
    setStarting(true);
    const signal = newStart();
    try {
      const planned = await refreshed();
      if (signal.aborted) return;
      const result = await startTransit({
        signal,
        itinerary: planned,
        client: apiClient,
        replanOptions,
        locale: locale === "de" ? "de" : "en",
        units,
      });
      setStartError(result.ok || signal.aborted ? null : result.code);
    } finally {
      // An exception must not leave Start disabled with no way back.
      setStarting(false);
    }
  };

  return (
    // The whole card is a pointer target for its radio, which is the keyboard path.
    // biome-ignore lint/plugin/noClickableLayoutElement: pointer shortcut for the selection control
    <Box
      onClick={onSelect && onRouteCardClick(onSelect)}
      sx={{
        ...routeCardFrameSx(active),
        ...(!onSelect && { cursor: "default" }),
        position: "relative",
        "&:has(> input:focus-visible)": {
          outline: "2px solid",
          outlineColor: "primary.main",
          outlineOffset: -2,
        },
      }}
    >
      {onSelect && (
        <RouteCardRadio
          name="transit-connection"
          label={selectionLabel}
          checked={active}
          onSelect={onSelect}
        />
      )}
      <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
          <DirectionsTransitIcon
            fontSize="small"
            sx={{ color: active ? BRAND : "text.disabled" }}
          />
          <Typography
            variant="body2"
            sx={{
              fontWeight: 600,
            }}
          >
            {startTime} – {endTime}
          </Typography>
          {startDay && (
            <Typography
              component="span"
              variant="caption"
              sx={{ color: "text.secondary", ml: 0.5 }}
            >
              {startDay}
            </Typography>
          )}
          {destinationOffsetLabel && (
            <Typography
              component="span"
              variant="caption"
              sx={{ color: "text.secondary", ml: 0.5 }}
            >
              {destinationOffsetLabel}
            </Typography>
          )}
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
          {occupancy && <OccupancyIndicator level={occupancy} size={16} />}
          <Typography
            variant="body2"
            sx={{
              color: active ? BRAND : "text.primary",
              fontWeight: 600,
            }}
          >
            {duration}
          </Typography>
        </Box>
      </Box>
      {/* Leg summary + fare */}
      <Box
        sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", mt: 0.75 }}
      >
        <TransitLegChain legs={itinerary.legs} />
        {fareSummary && (
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              bgcolor: "action.hover",
              px: 0.75,
              py: 0.125,
              borderRadius: RADIUS.field,
              flexShrink: 0,
              ml: 1,
            }}
          >
            {t("fareApprox", {
              amount: formatFare(fareSummary.amount, fareSummary.currency, locale),
            })}
          </Typography>
        )}
      </Box>
      {itinerary.regionalOnly && (
        <Typography variant="caption" sx={{ display: "block", mt: 0.5, color: "text.secondary" }}>
          {t("regionalLocal")}
        </Typography>
      )}
      {firstBoardingLeg && <BoardingSummary leg={firstBoardingLeg} />}
      <Box
        sx={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", columnGap: 1 }}
      >
        {(metaBits.length > 0 ||
          itinerary.legs.some((leg) => leg.wheelchairAccessible === false)) && (
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, mt: 0.5 }}>
            {metaBits.length > 0 && (
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {metaBits.join(", ")}
              </Typography>
            )}
            <TransitAccessibilityIndicator itinerary={itinerary} />
          </Box>
        )}
        {freshness && <TimetableAge freshness={freshness} />}
      </Box>
      {cancelledLegs > 0 && (
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, mt: 0.75 }}>
          <Typography
            variant="caption"
            data-testid="transit-cancelled-summary"
            sx={{
              px: 0.75,
              py: 0.25,
              borderRadius: RADIUS.full,
              bgcolor: "error.main",
              color: "error.contrastText",
              fontWeight: 600,
            }}
          >
            {t("cancelledServices", { count: cancelledLegs })}
          </Typography>
        </Box>
      )}
      {tightTransfer && (
        <Box
          sx={{
            display: "inline-flex",
            alignItems: "center",
            gap: 0.5,
            mt: 0.75,
            px: 0.75,
            py: 0.25,
            borderRadius: RADIUS.full,
            bgcolor: "warning.main",
            color: "warning.contrastText",
          }}
        >
          <DirectionsRunIcon fontSize="inline" />
          <Typography variant="caption" sx={{ fontWeight: 600 }}>
            {tNav("tightTransfer")}
          </Typography>
        </Box>
      )}
      {itinerary.co2Grams !== undefined && (
        <Box sx={{ mt: metaBits.length > 0 ? 0.75 : 0.5 }}>
          <TransitEmissionsBadge co2Grams={itinerary.co2Grams} isLowest={isLowestCo2} />
        </Box>
      )}
      {active && (
        <RouteCardActions
          onDetails={onDetails}
          onStart={hasRide(itinerary) ? () => void startNavigation() : undefined}
          startDisabled={refreshMutation.isPending || starting}
        >
          <RouteStartError error={startError} />
        </RouteCardActions>
      )}
    </Box>
  );
}

// Re-export internal helpers needed by TransitDetailsView
export { LegRemarks, LiveStopRow, TransitEmissionsBadge, TransitLiveBadge };
