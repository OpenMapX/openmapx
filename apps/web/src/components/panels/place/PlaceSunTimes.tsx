"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { timeZoneAt, tzOffsetMinutes, useSunTimes } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { QueryState } from "@/components/ui/QueryState";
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
  const query = useSunTimes(lat, lng);
  const zone = useMemo(
    () => sunTimesZone(query.data?.timezone, lat, lng),
    [query.data?.timezone, lat, lng],
  );

  return (
    <QueryState
      query={query}
      errorMessage={t("noData")}
      loading={
        <Box sx={{ py: 1 }}>
          <Skeleton variant="text" width="70%" />
          <Skeleton variant="text" width="50%" />
        </Box>
      }
    >
      {(data) => {
        if (!data) return <Typography variant="body2">{t("noData")}</Typography>;

        const fmt = (iso: string) => dtf.time(iso, { timeZone: zone.timeZone });

        return (
          <Box sx={{ py: 1 }}>
            <Box sx={{ display: "flex", gap: 3 }}>
              <Box>
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("sunrise")}
                </Typography>
                <Typography component="p" variant="subtitle1">
                  {fmt(data.sunrise)}
                </Typography>
              </Box>
              <Box>
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("sunset")}
                </Typography>
                <Typography component="p" variant="subtitle1">
                  {fmt(data.sunset)}
                </Typography>
              </Box>
              <Box>
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("dayLength")}
                </Typography>
                <Typography component="p" variant="subtitle1">
                  {formatDayLength(data.dayLength)}
                </Typography>
              </Box>
            </Box>

            <Box sx={{ display: "flex", gap: 2, mt: 0.75 }}>
              <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                {t("solarNoon")}: {fmt(data.solarNoon)}
              </Typography>
            </Box>

            <Box sx={{ mt: 0.5 }}>
              <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                {t("civilTwilight")}: {fmt(data.civilTwilightBegin)} – {fmt(data.civilTwilightEnd)}
              </Typography>
              <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                {t("nauticalTwilight")}: {fmt(data.nauticalTwilightBegin)} –{" "}
                {fmt(data.nauticalTwilightEnd)}
              </Typography>
              <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                {t("astronomicalTwilight")}: {fmt(data.astronomicalTwilightBegin)} –{" "}
                {fmt(data.astronomicalTwilightEnd)}
              </Typography>
            </Box>

            {zone.labelled && (
              <Typography component="p" variant="caption" sx={{ color: "text.secondary", mt: 0.5 }}>
                {t("timesInUtc")}
              </Typography>
            )}

            <SectionAttribution attributions={data.contributors ?? []} />
          </Box>
        );
      }}
    </QueryState>
  );
}
