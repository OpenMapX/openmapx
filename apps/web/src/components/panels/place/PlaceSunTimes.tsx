"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import {
  formatDuration,
  localDateInZone,
  solarAltitudeDeg,
  solarNoon,
  sunAbove,
  timeZoneAt,
  tzOffsetMinutes,
  zonedWallClockToInstant,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useNow } from "@/lib/useNow";

/** The sun's altitude when its upper edge touches the horizon, bent up by the air. */
const HORIZON_DEG = -0.833;

const TWILIGHTS = [
  { key: "civilTwilight", altitudeDeg: -6 },
  { key: "nauticalTwilight", altitudeDeg: -12 },
  { key: "astronomicalTwilight", altitudeDeg: -18 },
] as const;

interface Props {
  lat: number;
  lng: number;
}

/** Today's sunrise, sunset and twilight in the place's own time, worked out on the device. */
export function PlaceSunTimes({ lat, lng }: Props) {
  const t = useTranslations("sunTimes");
  const locale = useLocale();
  const dtf = useDateTimeFormat();
  const now = new Date(useNow(60_000));
  const placeZone = useMemo(() => timeZoneAt(lat, lng), [lat, lng]);
  // An older browser may not know a new zone.
  const known = placeZone !== null && tzOffsetMinutes(now, placeZone) !== null;
  const timeZone = known ? placeZone : "UTC";

  const midday = zonedWallClockToInstant(timeZone, `${localDateInZone(now, timeZone)}T12:00`);
  const noon = solarNoon(midday ?? now, lng);
  const { from: sunrise, to: sunset } = sunAbove(noon, HORIZON_DEG, lat);
  const time = (at: Date) => dtf.time(at, { timeZone });

  return (
    <Box sx={{ py: 1 }}>
      {sunrise || sunset ? (
        <Box sx={{ display: "flex", gap: 3 }}>
          {sunrise && <Reading label={t("sunrise")} value={time(sunrise)} />}
          {sunset && <Reading label={t("sunset")} value={time(sunset)} />}
          {sunrise && sunset && (
            <Reading
              label={t("dayLength")}
              value={formatDuration((sunset.getTime() - sunrise.getTime()) / 1000, locale)}
            />
          )}
        </Box>
      ) : (
        <Typography variant="body2">
          {t(solarAltitudeDeg(noon, lat, lng) > HORIZON_DEG ? "sunStaysUp" : "sunStaysDown")}
        </Typography>
      )}

      <Typography component="p" variant="caption" sx={{ color: "text.secondary", mt: 0.75 }}>
        {t("solarNoon")}: {time(noon)}
      </Typography>

      <Box sx={{ mt: 0.5 }}>
        {TWILIGHTS.map(({ key, altitudeDeg }) => {
          const { from, to } = sunAbove(noon, altitudeDeg, lat);
          return (
            from &&
            to && (
              <Typography
                key={key}
                component="p"
                variant="caption"
                sx={{ color: "text.secondary" }}
              >
                {t(key)}: {time(from)} – {time(to)}
              </Typography>
            )
          );
        })}
      </Box>

      {!known && (
        <Typography component="p" variant="caption" sx={{ color: "text.secondary", mt: 0.5 }}>
          {t("timesInUtc")}
        </Typography>
      )}
    </Box>
  );
}

function Reading({ label, value }: { label: string; value: string }) {
  return (
    <Box>
      <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
        {label}
      </Typography>
      <Typography component="p" variant="subtitle1">
        {value}
      </Typography>
    </Box>
  );
}
