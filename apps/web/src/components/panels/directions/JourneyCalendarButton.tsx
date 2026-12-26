"use client";

import EventIcon from "@mui/icons-material/Event";
import Button from "@mui/material/Button";
import { formatDuration } from "@openmapx/core";
import { attributionNotices, attributionNoticesText } from "@openmapx/core/attribution";
import { calendarFile } from "@openmapx/core/calendar-event";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { requestDeepLinkUpdate } from "@/lib/deepLink";
import { downloadFile } from "@/lib/downloadFile";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { trainLabel } from "@/lib/trainLabel";
import { transitClockZone } from "@/lib/transitTime";
import { STREET_LEG } from "./TransitLegTimeline";
import { tripPlaceName } from "./transitSummary";

/** Saves a connection as a calendar event that lists its rides, stops and platforms. */
export function JourneyCalendarButton({
  itinerary,
  originLabel,
  destinationLabel,
  attributions,
}: {
  itinerary: TripItinerary;
  originLabel: string;
  destinationLabel: string;
  attributions: Attribution[];
}) {
  const t = useTranslations("directions");
  const tNav = useTranslations("navigation");
  const tTransit = useTranslations("transit");
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  // The phone app's web view has no downloads.
  const { isInstalledShell } = useMobileRuntime();
  const { legs } = itinerary;
  const first = legs[0];
  if (isInstalledShell || !first || legs.some((leg) => leg.cancelled)) return null;

  const zoneAt = (place: TripLeg["from"], at: string) => ({
    timeZone: transitClockZone(place, at).timeZone,
  });
  const startDay = fmt.date(first.startTime, zoneAt(first.from, first.startTime));
  // The stop's own clock, with the date once the journey runs into another day.
  const stopLine = (place: TripLeg["from"], at: string, chosen = "") => {
    const zone = zoneAt(place, at);
    const time = fmt.date(at, zone) === startDay ? fmt.time(at, zone) : fmt.dateTime(at, zone);
    return [
      `${time} ${tripPlaceName(place, chosen)}`,
      ...(place.platformCode ? [`${tTransit("platform")} ${place.platformCode}`] : []),
    ].join(", ");
  };

  const legText = (leg: TripLeg, index: number) => {
    const last = index === legs.length - 1;
    const street = STREET_LEG[leg.mode];
    const seconds = (Date.parse(leg.endTime) - Date.parse(leg.startTime)) / 1000;
    const { rental } = leg;
    const line = leg.route?.shortName || trainLabel(leg);
    const sign = leg.headsign || leg.route?.longName || leg.to.name;
    return [
      stopLine(leg.from, leg.startTime, index === 0 ? originLabel : ""),
      street
        ? [
            t(street.durationKey, { duration: formatDuration(seconds, locale) }),
            rental && (rental.providerName ?? rental.systemName ?? t("rentalVehicle")),
          ]
            .filter(Boolean)
            .join(", ")
        : [line, tNav("towards", { headsign: sign })].filter(Boolean).join(" "),
      ...(leg.flex ? [t("onDemandBookAhead")] : []),
      // The next leg names where a walk leads.
      ...(!street || last ? [stopLine(leg.to, leg.endTime, last ? destinationLabel : "")] : []),
    ].join("\n");
  };

  const addToCalendar = () => {
    const summary = `${originLabel} – ${destinationLabel}`;
    const url = requestDeepLinkUpdate();
    const file = calendarFile({
      uid: crypto.randomUUID(),
      start: new Date(itinerary.startTime),
      end: new Date(itinerary.endTime),
      summary,
      location: tripPlaceName(first.from, originLabel),
      // Some calendar apps leave out an event's link, so the text has it too.
      description: [
        ...legs.map(legText),
        url,
        attributionNoticesText(attributionNotices(attributions)),
      ]
        .filter(Boolean)
        .join("\n\n"),
      url,
    });
    downloadFile(new Blob([file], { type: "text/calendar;charset=utf-8" }), `${summary}.ics`);
  };

  return (
    <Button
      size="small"
      startIcon={<EventIcon />}
      onClick={addToCalendar}
      sx={{ mt: 1, ml: -1, px: 1 }}
    >
      {t("addToCalendar")}
    </Button>
  );
}
