"use client";

import ScheduleIcon from "@mui/icons-material/Schedule";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { tzDiffMinutes, tzOffsetLabel, viewerTimeZone } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useNow } from "@/lib/useNow";
import { type RouteArrivalContext, resolveRouteArrival } from "./routeArrival";

/** When a route arrives or, for a deadline, when to leave to keep it. */
export function RouteArrivalCaption({
  context,
  durationSeconds,
  id,
}: {
  context: RouteArrivalContext;
  durationSeconds: number;
  id?: string;
}) {
  const t = useTranslations("directions");
  const fmt = useDateTimeFormat();
  const nowMs = useNow(60_000);
  const arrival = resolveRouteArrival(context, durationSeconds, nowMs);
  if (!arrival) return null;

  const viewerZone = viewerTimeZone();
  /** The day and time an instant falls on where it happens; `today` is the day it is there now. */
  const clock = (at: Date, placeZone: string | null | undefined) => {
    const offset = placeZone ? tzOffsetLabel(at, placeZone) : null;
    const zone = { timeZone: offset ? (placeZone as string) : viewerZone };
    const differs = offset && tzDiffMinutes(at, viewerZone, zone.timeZone) !== 0;
    return {
      day: fmt.date(at, zone),
      today: fmt.date(nowMs, zone),
      /** Without the date when it falls on the day the reader already knows. */
      text: (knownDay: string) => {
        const time = fmt.date(at, zone) === knownDay ? fmt.time(at, zone) : fmt.dateTime(at, zone);
        return differs ? `${time} (${offset})` : time;
      },
    };
  };

  const text = () => {
    const end = clock(arrival, context.destinationTimeZone);
    if (context.kind !== "arriveBy") return t("estimatedArrival", { time: end.text(end.today) });
    const start = clock(
      new Date(arrival.getTime() - durationSeconds * 1000),
      context.originTimeZone,
    );
    return t("leaveBy", { departure: start.text(start.today), arrival: end.text(start.day) });
  };

  return (
    <Box
      id={id}
      data-testid="route-arrival"
      sx={{ display: "flex", alignItems: "center", gap: 0.5, mt: 0.25, color: "text.secondary" }}
    >
      <ScheduleIcon aria-hidden fontSize="inline" />
      <Typography variant="caption" sx={{ fontVariantNumeric: "tabular-nums" }}>
        {text()}
      </Typography>
    </Box>
  );
}
