"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { timeZoneAt, tzOffsetMinutes, useSunTimes } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";

interface Props {
  lat: number;
  lng: number;
}

/**
 * The zone to show the place's sun times in. The server's zone comes first;
 * a browser whose Intl data predates it (a newly introduced or renamed IANA
 * id) would throw formatting with it, so the offline lookup for the
 * coordinate stands in, and UTC, labelled as such, when neither is known.
 */
export function sunTimesZone(
  serverZone: string | undefined,
  lat: number,
  lng: number,
  at: Date = new Date(),
): { timeZone: string; labelled: boolean } {
  for (const zone of [serverZone, timeZoneAt(lat, lng)]) {
    if (zone && tzOffsetMinutes(at, zone) !== null) return { timeZone: zone, labelled: false };
  }
  return { timeZone: "UTC", labelled: true };
}

function formatDayLength(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

export function PlaceSunTimes({ lat, lng }: Props) {
  const t = useTranslations("sunTimes");
  const dtf = useDateTimeFormat();
  const { data, isLoading } = useSunTimes(lat, lng);
  const zone = useMemo(() => sunTimesZone(data?.timezone, lat, lng), [data?.timezone, lat, lng]);

  if (isLoading)
    return (
      <Box sx={{ py: 1 }}>
        <Skeleton variant="text" width="70%" />
        <Skeleton variant="text" width="50%" />
      </Box>
    );

  if (!data) return null;

  const fmt = (iso: string) => dtf.time(iso, { timeZone: zone.timeZone });

  return (
    <Box sx={{ py: 1 }}>
      <Box sx={{ display: "flex", gap: 3 }}>
        <Box>
          <Typography sx={{ fontSize: 12, color: "text.secondary" }}>{t("sunrise")}</Typography>
          <Typography sx={{ fontWeight: 600, fontSize: 16 }}>{fmt(data.sunrise)}</Typography>
        </Box>
        <Box>
          <Typography sx={{ fontSize: 12, color: "text.secondary" }}>{t("sunset")}</Typography>
          <Typography sx={{ fontWeight: 600, fontSize: 16 }}>{fmt(data.sunset)}</Typography>
        </Box>
        <Box>
          <Typography sx={{ fontSize: 12, color: "text.secondary" }}>{t("dayLength")}</Typography>
          <Typography sx={{ fontWeight: 600, fontSize: 16 }}>
            {formatDayLength(data.dayLength)}
          </Typography>
        </Box>
      </Box>

      <Box sx={{ display: "flex", gap: 2, mt: 0.75 }}>
        <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
          {t("solarNoon")}: {fmt(data.solarNoon)}
        </Typography>
      </Box>

      <Box sx={{ mt: 0.5 }}>
        <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
          {t("civilTwilight")}: {fmt(data.civilTwilightBegin)} – {fmt(data.civilTwilightEnd)}
        </Typography>
        <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
          {t("nauticalTwilight")}: {fmt(data.nauticalTwilightBegin)} –{" "}
          {fmt(data.nauticalTwilightEnd)}
        </Typography>
        <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
          {t("astronomicalTwilight")}: {fmt(data.astronomicalTwilightBegin)} –{" "}
          {fmt(data.astronomicalTwilightEnd)}
        </Typography>
      </Box>

      {zone.labelled && (
        <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 0.5 }}>
          {t("timesInUtc")}
        </Typography>
      )}

      <SectionAttribution attributions={data.contributors ?? []} />
    </Box>
  );
}
