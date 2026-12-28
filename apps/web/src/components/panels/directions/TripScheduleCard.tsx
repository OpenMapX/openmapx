"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type {
  ScheduleFidelity,
  SchedulePlanWarning,
  ScheduleViolation,
  TripSchedule,
} from "@openmapx/core";
import { formatDuration, viewerTimeZone } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { Fragment } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";

function dateOf(iso: string): string {
  return iso.slice(0, 10);
}

function offsetLabel(minutes: number): string {
  if (minutes === 0) return "UTC";
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  const hours = Math.floor(absolute / 60);
  const rest = absolute % 60;
  return rest === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${String(rest).padStart(2, "0")}`;
}

export interface TripScheduleCardProps {
  schedule: TripSchedule;
  fidelity: ScheduleFidelity;
  warnings: SchedulePlanWarning[];
  /** Display labels indexed by waypoint index. */
  waypointLabels: string[];
}

export function TripScheduleCard({
  schedule,
  fidelity,
  warnings,
  waypointLabels,
}: TripScheduleCardProps) {
  const t = useTranslations("directions");
  const locale = useLocale();
  const { time, dateTime } = useDateTimeFormat();
  // Format the stop's clock without shifting it into the viewer's time zone.
  const wallClock = (iso: string) => `${iso.slice(0, 16)}:00Z`;
  const clockOf = (iso: string) => time(wallClock(iso), { timeZone: "UTC" });
  // Times that contradict each other across days need their dates to make sense.
  const momentOf = (iso: string, other: string) =>
    dateOf(iso) === dateOf(other) ? clockOf(iso) : dateTime(wallClock(iso), { timeZone: "UTC" });
  const localZone = viewerTimeZone();
  const labelFor = (index: number) => waypointLabels[index] ?? String(index + 1);

  const describeViolation = (violation: ScheduleViolation): string => {
    switch (violation.kind) {
      case "late-arrival":
        return t("scheduleLateArrival", {
          required: clockOf(violation.requiredBy),
          stop: labelFor(violation.waypointIndex),
          shortfall: formatDuration(violation.shortfallSeconds, locale),
        });
      case "early-departure":
        return t("scheduleEarlyDeparture", {
          stop: labelFor(violation.waypointIndex),
          allowed: clockOf(violation.allowedFrom),
        });
      case "inverted-order":
        return t("scheduleInvertedOrder", {
          from: labelFor(violation.fromIndex),
          departure: momentOf(violation.earliestDeparture, violation.latestArrival),
          to: labelFor(violation.toIndex),
          arrival: momentOf(violation.latestArrival, violation.earliestDeparture),
        });
      case "anchor-conflict":
        return t("scheduleAnchorConflict", {
          anchor: momentOf(violation.anchor, violation.latestArrival),
          stop: labelFor(violation.waypointIndex),
          arrival: momentOf(violation.latestArrival, violation.anchor),
        });
      case "unreachable":
        return t("scheduleUnreachable", {
          from: labelFor(violation.fromIndex),
          to: labelFor(violation.toIndex),
        });
      default:
        return t("scheduleInvalidConstraint");
    }
  };

  const stopSeconds = schedule.totalDwellSeconds + schedule.totalWaitSeconds;

  return (
    <Box sx={{ px: 2, py: 1.5 }}>
      <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
        {t("scheduleTimeline")}
      </Typography>
      <Typography variant="body2" sx={{ fontVariantNumeric: "tabular-nums" }}>
        {clockOf(schedule.departure)} – {clockOf(schedule.arrival)}
      </Typography>
      <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1 }}>
        {t("scheduleTotals", {
          travel: formatDuration(schedule.totalTravelSeconds, locale),
          stops: formatDuration(stopSeconds, locale),
        })}
      </Typography>

      {schedule.stops.map((stop, position) => {
        const previous = schedule.stops[position - 1];
        const previousDate = previous
          ? dateOf(previous.departure ?? previous.arrival ?? schedule.departure)
          : null;
        const thisDate = dateOf(stop.arrival ?? stop.departure ?? schedule.departure);
        const showDivider = previousDate !== null && previousDate !== thisDate;

        return (
          <Fragment key={stop.waypointIndex}>
            {showDivider && (
              <Box
                data-testid="schedule-day-divider"
                sx={{
                  my: 0.75,
                  borderTop: "1px dashed",
                  borderColor: "divider",
                }}
              />
            )}
            <Box sx={{ display: "flex", alignItems: "baseline", gap: 1, py: 0.25 }}>
              <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }} noWrap>
                {labelFor(stop.waypointIndex)}
              </Typography>
              {stop.timeZone !== localZone && (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {offsetLabel(stop.utcOffsetMinutes)}
                </Typography>
              )}
              <Typography variant="body2" sx={{ fontVariantNumeric: "tabular-nums" }}>
                {stop.arrival ? clockOf(stop.arrival) : ""}
                {stop.arrival && stop.departure ? " – " : ""}
                {stop.departure ? clockOf(stop.departure) : ""}
              </Typography>
            </Box>
            {(stop.dwellSeconds > 0 || stop.waitSeconds > 0) && (
              <Typography
                variant="caption"
                sx={{ color: "text.secondary", display: "block", pl: 1 }}
              >
                {stop.dwellSeconds > 0 &&
                  t("scheduleStay", { duration: formatDuration(stop.dwellSeconds, locale) })}
                {stop.dwellSeconds > 0 && stop.waitSeconds > 0 ? ", " : ""}
                {stop.waitSeconds > 0 &&
                  t("scheduleWait", { duration: formatDuration(stop.waitSeconds, locale) })}
              </Typography>
            )}
          </Fragment>
        );
      })}

      {schedule.violations.length > 0 && (
        <Box role="alert" sx={{ mt: 1 }}>
          {schedule.violations.map((violation) => (
            <Typography
              key={`${violation.kind}-${JSON.stringify(violation)}`}
              variant="caption"
              color="error"
              sx={{ display: "block" }}
            >
              {describeViolation(violation)}
            </Typography>
          ))}
        </Box>
      )}

      {warnings.map(
        (warning) =>
          warning.kind === "dwell-ignored-at-endpoint" && (
            <Typography
              key={warning.waypointIndex}
              variant="caption"
              sx={{ color: "text.secondary", display: "block", mt: 1 }}
            >
              {t("scheduleDwellIgnored", { stop: labelFor(warning.waypointIndex) })}
            </Typography>
          ),
      )}

      {(fidelity === "approximate" ||
        warnings.some((warning) => warning.kind === "approximate-travel-times")) && (
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: 1 }}>
          {t("scheduleApproximate")}
        </Typography>
      )}
    </Box>
  );
}
