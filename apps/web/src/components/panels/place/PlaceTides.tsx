"use client";

import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import KeyboardArrowUpIcon from "@mui/icons-material/KeyboardArrowUp";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import {
  formatDecimal,
  formatOverviewDistance,
  localDateInZone,
  type MetObservation,
  type TideCurvePoint,
  type TideDatum,
  type TideEvent,
  type TidesResponse,
  timeZoneAt,
  tzOffsetLabel,
  useSettingsStore,
  viewerTimeZone,
  type WaterLevelObservation,
} from "@openmapx/core";
import { contributorsForRecordFields } from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { useWindDirection } from "@/components/weather/useWindDirection";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useWeatherFormat } from "@/integration-api/runtime/useWeatherFormat";
import { useNow } from "@/lib/useNow";
import { SectionLabel } from "../shared/SectionLabel";

const DATUM_NOTE: Record<TideDatum, string> = {
  MLLW: "datumNoteMllw",
  chart_datum: "datumNoteChartDatum",
  gauge_zero: "datumNoteGaugeZero",
  sensor_reference: "datumNoteSensorReference",
};

const HOUR_MS = 3_600_000;
const METRES_PER_FOOT = 0.3048;

/** Writes heights, which the API reports in feet, in the reader's language and units. */
function useTideHeight() {
  const locale = useLocale();
  const imperial = useSettingsStore((s) => s.units === "imperial");
  return (feet: number) => {
    const decimals = imperial ? 1 : 2;
    // Adding zero turns the "-0" of a rounded -0.001 into "0".
    const height = Number((imperial ? feet : feet * METRES_PER_FOOT).toFixed(decimals)) + 0;
    return `${formatDecimal(height, decimals, locale)} ${imperial ? "ft" : "m"}`;
  };
}

interface Props {
  lat: number;
  lng: number;
  data: TidesResponse;
}

/**
 * Presentation-only tide content, in the local time of the place. Mounted inside an `ExpandableSection`
 * in `PlaceOverviewTab` (mirroring the weather + sunrise rows). The hook
 * call and "no nearby station" gating happen in the parent so the whole
 * row can be hidden for inland users instead of just collapsing empty.
 */
export function PlaceTidesContent({ lat, lng, data }: Props) {
  const t = useTranslations("tides");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const now = useNow(60_000);

  const placeZone = useMemo(() => timeZoneAt(lat, lng), [lat, lng]);
  // An older browser may not know a new zone.
  const timeZone =
    placeZone && tzOffsetLabel(new Date(now), placeZone) !== null ? placeZone : viewerTimeZone();

  const enriched = data.events.map((e) => ({ ...e, at: Date.parse(e.time) }));
  const upcoming = enriched.filter((e) => e.at > now);
  const nextHigh = upcoming.find((e) => e.type === "H") ?? null;
  const nextLow = upcoming.find((e) => e.type === "L") ?? null;

  const today = localDateInZone(new Date(now), timeZone);
  const tomorrow = new Date(Date.parse(today) + 24 * HOUR_MS).toISOString().slice(0, 10);
  const eventsOn = (date: string) =>
    enriched.filter((e) => localDateInZone(new Date(e.at), timeZone) === date);
  const eventsToday = eventsOn(today);
  const eventsTomorrow = eventsOn(tomorrow);
  const displayedFields = ["station"];
  if (data.currentLevel) displayedFields.push("currentLevel");
  if (data.curve.length > 1) displayedFields.push("curve");
  if (
    nextHigh ||
    nextLow ||
    eventsToday.length ||
    eventsTomorrow.length ||
    (data.curve.length > 1 && data.events.length)
  )
    displayedFields.push("events");
  for (const field of ["waterTempF", "airTempF", "pressureMb"] as const) {
    if (data.met?.[field] !== undefined) displayedFields.push(`met.${field}`);
  }
  if (data.met?.windKnots !== undefined) {
    displayedFields.push("met.windKnots");
    for (const field of ["windDirDeg", "windGustKnots"] as const) {
      if (data.met[field] !== undefined) displayedFields.push(`met.${field}`);
    }
  }

  return (
    <Box sx={{ py: 1 }}>
      {/* Headline: current observed level (if available) + next high/low */}
      <Box sx={{ display: "flex", gap: 3, flexWrap: "wrap", alignItems: "flex-start" }}>
        {data.currentLevel && (
          <CurrentLevelBlock
            level={data.currentLevel}
            nextHigh={nextHigh}
            nextLow={nextLow}
            t={t}
          />
        )}
        {nextHigh && <NextEventBlock label={t("nextHigh")} event={nextHigh} timeZone={timeZone} />}
        {nextLow && <NextEventBlock label={t("nextLow")} event={nextLow} timeZone={timeZone} />}
      </Box>
      {/* Met readings — wind / temp / pressure */}
      {data.met && <MetBlock met={data.met} t={t} />}
      {/* Inline 24h SVG chart */}
      {data.curve && data.curve.length > 1 && (
        <TideChart
          curve={data.curve}
          events={enriched}
          currentLevel={data.currentLevel}
          measured={data.heightSource === "observation"}
          now={now}
          t={t}
        />
      )}
      {/* Today + tomorrow schedule */}
      {eventsToday.length > 0 && (
        <DaySection
          title={t("todayTitle")}
          events={eventsToday}
          now={now}
          timeZone={timeZone}
          t={t}
        />
      )}
      {eventsTomorrow.length > 0 && (
        <DaySection
          title={t("tomorrowTitle")}
          events={eventsTomorrow}
          now={now}
          timeZone={timeZone}
          t={t}
        />
      )}
      {/* Station label — hide the "(0.0 km)" suffix when the place IS the
          station (e.g. clicking a station marker directly), since the distance
          would round to zero and just adds noise. 50 m feels like a sensible
          threshold for "you're standing on the station". */}
      <Typography
        variant="caption"
        sx={{
          color: "text.secondary",
          mt: 0.75,
          display: "block",
        }}
      >
        {data.station.distanceKm < 0.05
          ? t("stationLabelHere", { name: data.station.name })
          : t("stationLabel", {
              name: data.station.name,
              distance: formatOverviewDistance(data.station.distanceKm * 1000, units, locale),
            })}
      </Typography>
      {/* Measured levels already include wind and surge, so only predictions carry this note. */}
      {data.heightSource === "prediction" && (
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.75,
            mt: 0.25,
            color: "text.secondary",
          }}
        >
          <InfoOutlinedIcon fontSize="inline" />
          <Typography variant="caption">{t("predictionDisclaimer")}</Typography>
        </Box>
      )}
      {/* Attribution — rendered via the shared builder (SectionAttribution). */}
      <SectionAttribution attributions={contributorsForRecordFields(data, displayedFields)} />
      <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
        {t(DATUM_NOTE[data.datum])}
      </Typography>
    </Box>
  );
}

type TimedEvent = TideEvent & { at: number };

function NextEventBlock({
  label,
  event,
  timeZone,
}: {
  label: string;
  event: TimedEvent;
  timeZone: string;
}) {
  const isHigh = event.type === "H";
  const Icon = isHigh ? KeyboardArrowUpIcon : KeyboardArrowDownIcon;
  const fmt = useDateTimeFormat();
  const height = useTideHeight();
  return (
    <Box>
      <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
        {label}
      </Typography>
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.25 }}>
        <Icon fontSize="small" sx={{ color: isHigh ? "success.main" : "text.secondary" }} />
        <Typography component="p" variant="subtitle1">
          {fmt.time(event.at, { timeZone })}
        </Typography>
      </Box>
      <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
        {height(event.valueFt)}
      </Typography>
    </Box>
  );
}

function DaySection({
  title,
  events,
  now,
  timeZone,
  t,
}: {
  title: string;
  events: TimedEvent[];
  now: number;
  timeZone: string;
  t: ReturnType<typeof useTranslations>;
}) {
  return (
    <Box sx={{ mt: 0.75 }}>
      <SectionLabel>{title}</SectionLabel>
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "max-content minmax(0, 1fr) max-content",
          columnGap: 1.25,
          rowGap: 0.25,
          alignItems: "center",
          mt: 0.25,
        }}
      >
        {events.map((e) => (
          <EventRow
            key={`${e.time}-${e.type}`}
            event={e}
            isPast={e.at < now}
            timeZone={timeZone}
            t={t}
          />
        ))}
      </Box>
    </Box>
  );
}

function EventRow({
  event,
  isPast,
  timeZone,
  t,
}: {
  event: TimedEvent;
  isPast: boolean;
  timeZone: string;
  t: ReturnType<typeof useTranslations>;
}) {
  const isHigh = event.type === "H";
  const fmt = useDateTimeFormat();
  const height = useTideHeight();
  return (
    <>
      <Box
        component="span"
        sx={{
          display: "inline-flex",
          alignItems: "center",
          gap: 0.25,
          color: isPast ? "text.disabled" : isHigh ? "success.main" : "text.secondary",
          typography: "caption",
          fontWeight: 600,
        }}
      >
        {isHigh ? (
          <KeyboardArrowUpIcon fontSize="inline" />
        ) : (
          <KeyboardArrowDownIcon fontSize="inline" />
        )}
        {isHigh ? t("high") : t("low")}
      </Box>
      <Box
        component="span"
        sx={{
          fontFamily:
            "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
          fontVariantNumeric: "tabular-nums",
          typography: "caption",
          color: isPast ? "text.disabled" : "text.primary",
        }}
      >
        {fmt.time(event.at, { timeZone })}
      </Box>
      <Box
        component="span"
        sx={{
          fontFamily:
            "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
          fontVariantNumeric: "tabular-nums",
          typography: "caption",
          color: isPast ? "text.disabled" : "text.secondary",
          justifySelf: "end",
        }}
      >
        {height(event.valueFt)}
      </Box>
    </>
  );
}

function CurrentLevelBlock({
  level,
  nextHigh,
  nextLow,
  t,
}: {
  level: WaterLevelObservation;
  nextHigh: TimedEvent | null;
  nextLow: TimedEvent | null;
  t: ReturnType<typeof useTranslations>;
}) {
  const height = useTideHeight();
  // Rising vs. falling — compare the current value against the next event:
  // if the next event is a High and is later than the next Low (or no Low),
  // the water is rising; otherwise falling. Heuristic only — accurate enough
  // for a single arrow indicator without re-deriving from the curve.
  let trend: "rising" | "falling" | null = null;
  if (nextHigh && nextLow) {
    trend = nextHigh.at < nextLow.at ? "rising" : "falling";
  } else if (nextHigh) {
    trend = "rising";
  } else if (nextLow) {
    trend = "falling";
  }
  const Icon = trend === "rising" ? KeyboardArrowUpIcon : KeyboardArrowDownIcon;
  const preliminary = level.quality === "p";
  return (
    <Box>
      <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
        {t("currentLevel")}
      </Typography>
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.25 }}>
        {trend && (
          <Icon
            fontSize="small"
            sx={{
              color: trend === "rising" ? "success.main" : "text.secondary",
            }}
          />
        )}
        <Typography component="p" variant="subtitle1">
          {height(level.valueFt)}
        </Typography>
      </Box>
      {trend && (
        <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
          {t(trend)}
          {preliminary ? ` · ${t("preliminary")}` : ""}
        </Typography>
      )}
    </Box>
  );
}

function MetBlock({ met, t }: { met: MetObservation; t: ReturnType<typeof useTranslations> }) {
  const windDirection = useWindDirection();
  const reading = useWeatherFormat();
  const temperature = (fahrenheit: number) => reading.temperature((fahrenheit - 32) / 1.8);
  const parts: string[] = [];
  if (met.windKnots !== undefined) {
    // The message reads without a direction when there is none to name.
    const dir = windDirection(met.windDirDeg) ?? "";
    parts.push(
      met.windGustKnots !== undefined
        ? t("windWithGust", { speed: met.windKnots, gust: met.windGustKnots, dir })
        : t("windKnots", { speed: met.windKnots, dir }),
    );
  }
  if (met.waterTempF !== undefined)
    parts.push(t("waterTemp", { temp: temperature(met.waterTempF) }));
  if (met.airTempF !== undefined) parts.push(t("airTemp", { temp: temperature(met.airTempF) }));
  if (met.pressureMb !== undefined) parts.push(reading.pressure(met.pressureMb));
  if (parts.length === 0) return null;
  return (
    <Box sx={{ mt: 1 }}>
      <Typography variant="caption" sx={{ color: "text.secondary", fontWeight: 600 }}>
        {t("metTitle")}
      </Typography>
      <Typography variant="caption" component="p" sx={{ color: "text.primary" }}>
        {parts.join(" · ")}
      </Typography>
    </Box>
  );
}

const CHART_W = 280;
const CHART_H = 90;
const CHART_PAD_X = 6;
const CHART_PAD_Y = 14;

function TideChart({
  curve,
  events,
  currentLevel,
  measured,
  now,
  t,
}: {
  curve: TideCurvePoint[];
  events: TimedEvent[];
  currentLevel?: WaterLevelObservation;
  measured: boolean;
  now: number;
  t: ReturnType<typeof useTranslations>;
}) {
  if (curve.length < 2) return null;
  // A 24 h slice keeps the chart legible however long the curve is: around "now"
  // for a prediction, up to "now" for measured levels, which know no future.
  const windowEnd = measured ? now : now + 12 * HOUR_MS;
  const windowStart = windowEnd - 24 * HOUR_MS;
  const points = curve
    .map((p) => ({ t: Date.parse(p.time), v: p.valueFt }))
    .filter((p) => p.t >= windowStart && p.t <= windowEnd);
  const first = points[0];
  const last = points.at(-1);
  if (points.length < 2 || !first || !last) return null;

  // Wind can push the measured level beyond the predicted range.
  const values = points.map((p) => p.v).concat(currentLevel ? currentLevel.valueFt : []);
  const minV = Math.min(...values);
  const maxV = Math.max(...values);
  const vRange = Math.max(0.5, maxV - minV);
  const innerW = CHART_W - CHART_PAD_X * 2;
  const innerH = CHART_H - CHART_PAD_Y * 2;
  const xFor = (t: number) =>
    CHART_PAD_X + ((t - windowStart) / (windowEnd - windowStart)) * innerW;
  const yFor = (v: number) => CHART_PAD_Y + ((maxV - v) / vRange) * innerH;

  const path = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xFor(p.t).toFixed(1)} ${yFor(p.v).toFixed(1)}`)
    .join(" ");
  // Closed area path for the soft fill underneath.
  const area = `${path} L${xFor(last.t).toFixed(1)} ${(CHART_PAD_Y + innerH).toFixed(
    1,
  )} L${xFor(first.t).toFixed(1)} ${(CHART_PAD_Y + innerH).toFixed(1)} Z`;

  const visibleEvents = events.filter((e) => e.at >= windowStart && e.at <= windowEnd);

  return (
    <Box sx={{ mt: 1 }}>
      <Typography variant="caption" sx={{ color: "text.secondary", fontWeight: 600 }}>
        {t("chartTitle")}
      </Typography>
      <Box sx={{ mt: 0.25 }}>
        <svg
          width={CHART_W}
          height={CHART_H}
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          role="img"
          aria-label={t("chartTitle")}
        >
          <path d={area} fill="rgba(14, 165, 233, 0.15)" />
          <path d={path} fill="none" stroke="#0284c7" strokeWidth={1.5} />
          {/* H/L event markers */}
          {visibleEvents.map((e) => (
            <circle
              key={`${e.time}-${e.type}`}
              cx={xFor(e.at)}
              cy={yFor(e.valueFt)}
              r={2.2}
              fill={`var(--mui-palette-${e.type === "H" ? "success-main" : "text-secondary"})`}
              stroke="var(--mui-palette-background-paper)"
              strokeWidth={1}
            />
          ))}
          {/* "Now" vertical line */}
          <line
            x1={xFor(now)}
            x2={xFor(now)}
            y1={CHART_PAD_Y}
            y2={CHART_PAD_Y + innerH}
            stroke="var(--mui-palette-text-primary)"
            strokeWidth={0.75}
            strokeDasharray="2 2"
          />
          {/* Current observed level dot */}
          {currentLevel && (
            <circle
              cx={xFor(now)}
              cy={yFor(currentLevel.valueFt)}
              r={3}
              fill="var(--mui-palette-text-primary)"
              stroke="var(--mui-palette-background-paper)"
              strokeWidth={1}
            />
          )}
        </svg>
      </Box>
    </Box>
  );
}
