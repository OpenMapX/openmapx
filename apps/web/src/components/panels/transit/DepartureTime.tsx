"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { useLocale, useTranslations } from "next-intl";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import {
  otherDayText,
  type TransitClockLocation,
  type TransitClockZone,
  type TransitTime,
  transitClockZone,
  transitDelayMinutes,
} from "@/lib/transitTime";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";

function clockOptions(clock: TransitClockZone): { timeZone: string } | undefined {
  return clock.timeZone ? { timeZone: clock.timeZone } : undefined;
}

/** The same timetable, prediction and delay treatment on boards and journey timelines. */
export function DepartureTime({
  scheduledAt,
  expectedAt,
  canceled = false,
  variant = "body2",
  fontWeight = 500,
  muted = false,
  location,
  now,
}: TransitTime & {
  canceled?: boolean;
  variant?: "caption" | "body2" | "subtitle1";
  fontWeight?: number;
  muted?: boolean;
  /** The stop the times belong to: they read in its local clock. */
  location?: TransitClockLocation | null;
  /** The current time, for a time that stands on its own: it then says its day unless that is today. */
  now?: number;
}) {
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  const t = useTranslations("transit");
  const tn = useTranslations("navigation");
  const showsScheduled = !!scheduledAt && Number.isFinite(Date.parse(scheduledAt));
  const showsExpected = !!expectedAt && Number.isFinite(Date.parse(expectedAt)) && !canceled;
  const scheduledClock = showsScheduled ? transitClockZone(location, scheduledAt) : {};
  const expectedClock = showsExpected ? transitClockZone(location, expectedAt) : {};
  const scheduledTime = showsScheduled
    ? fmt.time(scheduledAt, clockOptions(scheduledClock))
    : undefined;
  const expectedTime = showsExpected
    ? fmt.time(expectedAt, clockOptions(expectedClock))
    : undefined;
  const minutes = transitDelayMinutes({ scheduledAt, expectedAt });
  // A change is a different minute, not different text: in the hour a
  // daylight-saving change repeats, instants an hour apart read the same.
  const changed = !!scheduledTime && !!expectedTime && !!minutes;
  const delayed = !canceled && changed && (minutes ?? 0) > 0;
  // Across a daylight-saving change each time carries its own offset;
  // otherwise one label covers both, and only when the viewer's clock differs.
  const offsetPerTime = changed && scheduledClock.offsetLabel !== expectedClock.offsetLabel;
  const showsPrediction = !!expectedTime && (changed || !scheduledTime);
  const shownClock = showsPrediction ? expectedClock : scheduledClock;
  const offsetLabel = !offsetPerTime && shownClock.foreign ? shownClock.offsetLabel : undefined;
  const withOffset = (time: string | undefined, clock: TransitClockZone) =>
    time && offsetPerTime && clock.offsetLabel ? `${time} ${clock.offsetLabel}` : time;
  const scheduled = withOffset(scheduledTime, scheduledClock);
  const expected = withOffset(expectedTime, expectedClock);
  const shownAt = showsPrediction ? expectedAt : scheduledAt;
  const day =
    now !== undefined && shownAt
      ? otherDayText(shownAt, { locale, now, timeZone: shownClock.timeZone })
      : undefined;
  if (!scheduled && !expected) return null;
  return (
    <Box
      component="span"
      sx={{
        display: "inline-flex",
        flexDirection: "column",
        alignItems: "flex-end",
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        verticalAlign: "top",
        color: muted ? "text.secondary" : "text.primary",
      }}
    >
      <Box component="span" sx={VISUALLY_HIDDEN}>
        {[
          scheduled ? `${t("scheduledTimeLabel", { time: scheduled })}.` : undefined,
          expected ? `${t("expectedTimeLabel", { time: expected })}.` : undefined,
        ]
          .filter(Boolean)
          .join(" ")}
        {offsetLabel ? ` ${offsetLabel}.` : ""}
      </Box>
      {scheduled && (
        <Typography
          component="span"
          aria-hidden
          variant={changed ? "caption" : variant}
          sx={{
            lineHeight: 1.4,
            fontWeight: changed ? 400 : fontWeight,
            textDecoration: canceled || changed ? "line-through" : "none",
            color: canceled ? "text.disabled" : changed ? "text.secondary" : "inherit",
          }}
        >
          {scheduled}
        </Typography>
      )}
      {expected && (changed || !scheduled) && (
        <Typography
          component="span"
          aria-hidden
          variant={variant}
          sx={{ lineHeight: 1.4, fontWeight, color: delayed ? "error.main" : "inherit" }}
        >
          {expected}
        </Typography>
      )}
      {delayed && (
        <Typography
          component="span"
          variant="caption"
          sx={{ lineHeight: 1.4, color: "error.main", fontWeight: 600 }}
        >
          {tn("delayMinutes", { minutes })}
        </Typography>
      )}
      {day && (
        <Typography
          component="span"
          variant="caption"
          sx={{ lineHeight: 1.4, color: "text.secondary" }}
        >
          {day}
        </Typography>
      )}
      {offsetLabel && (
        <Typography
          component="span"
          aria-hidden
          variant="caption"
          sx={{ lineHeight: 1.4, color: "text.secondary" }}
        >
          {offsetLabel}
        </Typography>
      )}
    </Box>
  );
}
