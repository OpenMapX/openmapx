"use client";

import ConfirmationNumberOutlinedIcon from "@mui/icons-material/ConfirmationNumberOutlined";
import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import {
  formatDuration,
  formatOverviewDistance,
  geocodeStopAsPlace,
  makeSyntheticStopPlace,
  PANEL,
  parseId,
  resolveStopAsPlace,
  tzOffsetLabel,
  usePlaceStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import type {
  MergedDeparture,
  TransitStop,
  TripItinerary,
  TripLeg,
} from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { DirectionsDetailHeader } from "@/components/panels/directions/DirectionsDetailHeader";
import { TransitLegChain } from "@/components/panels/directions/TransitLegChain";
import {
  itineraryContributors,
  TransitLegTimeline,
} from "@/components/panels/directions/TransitLegTimeline";
import { TransitEmissionsBadge } from "@/components/panels/directions/TransitRouteView";
import { TripDetailView } from "@/components/panels/transit/TripDetailView";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { usePlaceEnrichment } from "@/hooks/usePlaceEnrichment";
import { useMap } from "@/integration-api/map/MapContext";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { extractFareSummary, formatFare } from "@/lib/fareUtils";
import { otherDayText } from "@/lib/transitTime";
import { JourneyCalendarButton } from "./JourneyCalendarButton";
import { legToMergedDeparture } from "./legDeparture";
import { TimetableAge } from "./TimetableAge";
import { brokenRequirements } from "./transitAccessibility";
import { arrivalClock } from "./useTripTimeZones";

/** The route option behind each requirement a planner reports. */
const REQUIREMENT_LABELS: Record<string, string | undefined> = {
  wheelchairRequired: "wheelchairRequired",
  bikeTransport: "takeBikeAboard",
  maxTransfers: "maximumTransfers",
};

export function TransitDetailsView({
  itinerary,
  freshness,
  isLowestCo2 = false,
  originLabel,
  destinationLabel,
  provider,
  attributions,
  originTimeZone = null,
  destinationTimeZone = null,
  onBack,
  onSelectItinerary,
}: {
  itinerary: TripItinerary;
  freshness?: Freshness;
  isLowestCo2?: boolean;
  originLabel: string;
  destinationLabel: string;
  /** Provider id (e.g. "motis", "otp") — kept for legToMergedDeparture context. */
  provider?: string;
  /** Trip-plan envelope attributions, rendered at the bottom of the details. */
  attributions?: Attribution[];
  originTimeZone?: string | null;
  /** Render the arrival locally. Only a change of UTC offset needs a chip. */
  destinationTimeZone?: string | null;
  onBack: () => void;
  onSelectItinerary?: (parent: TripItinerary, candidate: TripItinerary) => void;
}) {
  const selectedAttributions = itineraryContributors(itinerary, attributions);
  const t = useTranslations("directions");
  const tc = useTranslations("common");
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  const units = useSettingsStore((s) => s.units);
  const [activeLeg, setActiveLeg] = useState<{
    departure: MergedDeparture;
    from: TripLeg["from"];
  } | null>(null);
  const { setSelectedPlace } = usePlaceStore();
  const { selectWithEnrichment } = usePlaceEnrichment();
  const { flyTo } = useMap();

  /**
   * Open the stop a leg uses. With its source id it opens as that transit stop,
   * like a stop chosen in search, so its board treats it as the main stop.
   */
  function handleStopClick(name: string, lat: number, lng: number, stopId?: string) {
    flyTo([lng, lat], 16);
    if (stopId) {
      const stop: TransitStop = {
        id: stopId,
        name,
        lat,
        lng,
        modes: [],
        provider: parseId(stopId)?.scheme ?? "",
      };
      // Opening the place card replaces this view, so let the enrichment finish.
      selectWithEnrichment(makeSyntheticStopPlace(stop), () => resolveStopAsPlace(stop), {
        continueOnUnmount: true,
      });
      useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
      return;
    }
    // Without a source id the stop can only be found by name.
    void geocodeStopAsPlace({ id: "", name, lat, lng, modes: [], provider: "" }).then((place) => {
      setSelectedPlace(
        place ??
          ({
            id: `place:${name}`,
            name,
            address: name,
            coordinates: [lng, lat],
          } as Place),
      );
      useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
    });
  }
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
  const broken = brokenRequirements(itinerary);
  const summaryBits: string[] = [];
  if (itinerary.transfers > 0) summaryBits.push(t("transfers", { count: itinerary.transfers }));
  if (itinerary.walkDistance > 0) {
    summaryBits.push(
      t("walkDistance", {
        distance: formatOverviewDistance(itinerary.walkDistance, units, locale),
      }),
    );
  }

  if (activeLeg) {
    return (
      <TripDetailView
        departure={activeLeg.departure}
        onBack={() => setActiveLeg(null)}
        location={activeLeg.from}
      />
    );
  }

  return (
    <Box>
      <DirectionsDetailHeader
        originLabel={originLabel}
        destinationLabel={destinationLabel}
        onBack={onBack}
      />
      <Divider />
      {/* Summary */}
      <Box sx={{ px: 2, py: 1.5 }}>
        <Typography
          variant="h6"
          component="span"
          sx={{
            fontWeight: 600,
          }}
        >
          {startTime} – {endTime}{" "}
        </Typography>
        {startDay && (
          <Typography component="span" variant="caption" sx={{ color: "text.secondary", mx: 0.5 }}>
            {startDay}
          </Typography>
        )}
        {destinationOffsetLabel && (
          <Typography component="span" variant="caption" sx={{ color: "text.secondary", ml: 0.5 }}>
            {destinationOffsetLabel}
          </Typography>
        )}
        <Typography
          variant="body1"
          component="span"
          sx={{
            color: "text.secondary",
          }}
        >
          ({formatDuration(itinerary.duration, locale)})
        </Typography>
        {destinationOffsetLabel && (
          <Typography
            component="p"
            variant="caption"
            sx={{ color: "text.secondary", mt: 0.5, display: "block" }}
          >
            {t("arrivalInDestinationTime")}
          </Typography>
        )}
        {freshness && <TimetableAge freshness={freshness} />}
        {/* Leg badges summary */}
        <TransitLegChain legs={itinerary.legs} sx={{ mt: 0.75 }} />
        {summaryBits.length > 0 && (
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              mt: 0.75,
              display: "block",
            }}
          >
            {summaryBits.join(", ")}
          </Typography>
        )}
        {broken.length > 0 && (
          <Typography role="alert" variant="body2" sx={{ color: "error.main", mt: 1 }}>
            {t("requirementsContradicted", {
              requirements: broken
                .map((requirement) => {
                  const label = REQUIREMENT_LABELS[requirement];
                  return label ? t(label) : requirement;
                })
                .join(", "),
            })}
          </Typography>
        )}
        {itinerary.co2Grams !== undefined && (
          <Box sx={{ mt: summaryBits.length > 0 ? 0.75 : 1 }}>
            <TransitEmissionsBadge co2Grams={itinerary.co2Grams} isLowest={isLowestCo2} />
          </Box>
        )}
        <JourneyCalendarButton
          itinerary={itinerary}
          originLabel={originLabel}
          destinationLabel={destinationLabel}
          attributions={selectedAttributions}
        />
      </Box>
      <Divider />
      <TransitLegTimeline
        itinerary={itinerary}
        originLabel={originLabel}
        destinationLabel={destinationLabel}
        selectedAttributions={selectedAttributions}
        originTimeZone={originTimeZone}
        destinationTimeZone={destinationTimeZone}
        onStopClick={(place) => handleStopClick(place.name, place.lat, place.lng, place.stopId)}
        onOpenLeg={(leg) =>
          setActiveLeg({ departure: legToMergedDeparture(leg, provider), from: leg.from })
        }
        onSelectItinerary={onSelectItinerary}
      />
      {/* Fare */}
      {(() => {
        const fareSummary = extractFareSummary(itinerary);
        if (!fareSummary) return null;
        return (
          <>
            <Divider />
            <Box sx={{ px: 2, py: 1.5 }}>
              <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                <ConfirmationNumberOutlinedIcon fontSize="small" sx={{ color: "text.secondary" }} />
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 600,
                    flex: 1,
                  }}
                >
                  {t("fare")}
                </Typography>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 600,
                  }}
                >
                  {t("fareApprox", {
                    amount: formatFare(fareSummary.amount, fareSummary.currency, locale),
                  })}
                </Typography>
              </Box>
              {fareSummary.reduced.length > 0 && (
                <Box sx={{ mt: 0.75, display: "flex", flexDirection: "column", gap: 0.25 }}>
                  {fareSummary.reduced.map((cat) => (
                    <Box key={cat.name} sx={{ display: "flex", justifyContent: "space-between" }}>
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.secondary",
                        }}
                      >
                        {cat.name}
                      </Typography>
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.secondary",
                        }}
                      >
                        {formatFare(cat.amount, fareSummary.currency, locale)}
                      </Typography>
                    </Box>
                  ))}
                </Box>
              )}
              {fareSummary.media.length > 0 && (
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    mt: 0.5,
                    display: "block",
                  }}
                >
                  {fareSummary.media.join(", ")}
                </Typography>
              )}
            </Box>
          </>
        );
      })()}
      {/* Data source attribution */}
      <AttributionStrip
        attributions={selectedAttributions}
        variant="panel-header"
        label={tc("dataSources")}
      />
    </Box>
  );
}
