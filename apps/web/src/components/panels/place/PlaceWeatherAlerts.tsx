"use client";

import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import {
  ALERT_DISPLAY_MAX_AGE_MS,
  type PlaceWeatherAlert,
  safeHref,
  serverNow,
  timeZoneAt,
  tzOffsetLabel,
  useCapabilities,
  useWeatherAlertsAt,
} from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { AlertSeverity } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useDeadlineRefresh } from "../shared/useDeadlineRefresh";
import { SEVERITY_CONFIG } from "../transit/AlertCard";

const SHOWN_FIRST = 2;
const TICK_MS = 30_000;

/** The look of each CAP severity, strongest first. */
const SEVERITIES: Record<PlaceWeatherAlert["severity"], AlertSeverity> = {
  Extreme: "critical",
  Severe: "severe",
  Moderate: "warning",
  Minor: "info",
  Unknown: "info",
};
const SEVERITY_ORDER = Object.keys(SEVERITIES);

const startOf = (alert: PlaceWeatherAlert) => alert.onset ?? alert.effective ?? alert.sent;

/** When an alert leaves: it is over, or may not be shown any longer without a newer answer. */
const endOf = ({ expires, expiresAt }: PlaceWeatherAlert) =>
  Math.min(...[expires, expiresAt].map((end) => (end && Date.parse(end)) || Infinity));

/** The alerts in force or ahead at `now`: the strongest first, then the earliest. */
function alertsToShow(alerts: readonly PlaceWeatherAlert[], now: number): PlaceWeatherAlert[] {
  return alerts
    .filter((alert) => endOf(alert) > now)
    .sort(
      (a, b) =>
        SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
        Date.parse(startOf(a)) - Date.parse(startOf(b)),
    );
}

/** Refresh local date labels periodically, but never wait past a change to an alert. */
function nextRefresh(alerts: readonly PlaceWeatherAlert[], now: number, staleAt: number) {
  if (!alerts.length) return null;
  let next = Math.min(now + TICK_MS, staleAt);
  for (const alert of alerts) {
    const start = Date.parse(startOf(alert));
    if (start > now && start < next) next = start;
    next = Math.min(next, endOf(alert));
  }
  return next;
}

/**
 * The official weather and civil-protection alerts for a place. Without one
 * it shows nothing: no source, a failed read and no alert look the same, so
 * nothing here ever says that a place is safe.
 */
export function PlaceWeatherAlerts({ lat, lng }: { lat: number; lng: number }) {
  const t = useTranslations("weatherAlerts");
  const tc = useTranslations("common");
  const locale = useLocale();
  const { data: capabilities } = useCapabilities();
  // Unavailable on a server without a source of alerts; asking it would only fail.
  const available = capabilities?.services["overlay-weather-alerts"]?.available ?? false;
  const { data, dataUpdatedAt } = useWeatherAlertsAt(lat, lng, locale, available);
  const [showAll, setShowAll] = useState(false);
  // The alerts go by the server's clock, the time of the last load by this device's.
  const now = serverNow();
  const ahead = now - Date.now();
  const staleAt = dataUpdatedAt + ahead + ALERT_DISPLAY_MAX_AGE_MS;
  const alerts = data && now < staleAt ? alertsToShow(data, now) : [];
  const next = nextRefresh(alerts, now, staleAt);
  useDeadlineRefresh(next && next - ahead);
  if (alerts.length === 0) return null;
  const shown = showAll ? alerts : alerts.slice(0, SHOWN_FIRST);
  const notices = [...new Set(shown.flatMap((alert) => alert.notices))];

  return (
    <Box component="section" aria-label={t("weatherAlerts")} sx={{ py: 1 }}>
      <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
        {shown.map((alert) => (
          <WeatherAlertCard key={alert.id} alert={alert} lat={lat} lng={lng} now={now} />
        ))}
      </Box>
      {alerts.length > SHOWN_FIRST && (
        <Button
          size="small"
          aria-expanded={showAll}
          onClick={() => setShowAll((value) => !value)}
          sx={{ mt: 0.5 }}
        >
          {showAll ? tc("showLess") : tc("showMore", { count: alerts.length - SHOWN_FIRST })}
        </Button>
      )}
      {notices.map((notice) => (
        <Typography
          key={notice}
          variant="caption"
          sx={{ display: "block", mt: 0.5, color: "text.secondary" }}
        >
          {notice}
        </Typography>
      ))}
      <SectionAttribution attributions={contributorsForRecords(shown)} keepVisibleWithContent />
    </Box>
  );
}

function WeatherAlertCard({
  alert,
  lat,
  lng,
  now,
}: {
  alert: PlaceWeatherAlert;
  lat: number;
  lng: number;
  now: number;
}) {
  const t = useTranslations("weatherAlerts");
  const format = useDateTimeFormat();
  const [expanded, setExpanded] = useState(false);
  // The place's own clock, unless this browser does not know its zone.
  const timeZone = useMemo(() => {
    const zone = timeZoneAt(lat, lng);
    return zone && tzOffsetLabel(new Date(), zone) !== null ? zone : undefined;
  }, [lat, lng]);

  const { bg, border, color, icon: Icon } = SEVERITY_CONFIG[SEVERITIES[alert.severity]];
  const time = (value: string) => {
    const today = format.date(value, { timeZone }) === format.date(now, { timeZone });
    return today ? format.time(value, { timeZone }) : format.dateTime(value, { timeZone });
  };
  const start = startOf(alert);
  const ahead = Date.parse(start) > now;
  const validity = alert.expires
    ? ahead
      ? t("fromUntil", { start: time(start), end: time(alert.expires) })
      : t("until", { end: time(alert.expires) })
    : t(ahead ? "from" : "since", { start: time(start) });
  const issued = format.dateTime(alert.sent, { timeZone });
  const web = safeHref(alert.web);
  const Chevron = expanded ? ExpandLessIcon : ExpandMoreIcon;

  return (
    <Box
      sx={{
        bgcolor: bg,
        borderLeft: "3px solid",
        borderColor: border,
        borderRadius: `0 ${RADIUS.field} ${RADIUS.field} 0`,
      }}
    >
      <ClickableRow
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        sx={{ alignItems: "flex-start", gap: 1, p: 1.25 }}
      >
        <Icon fontSize="small" sx={{ color, flexShrink: 0 }} />
        <Box component="span" sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            component="span"
            variant="body2"
            sx={{ display: "block", fontWeight: 600, color, overflowWrap: "anywhere" }}
          >
            {alert.headline ?? alert.event}
          </Typography>
          <Typography
            component="span"
            variant="caption"
            sx={{ display: "flex", flexWrap: "wrap", columnGap: 1, color: "text.primary" }}
          >
            {alert.severity !== "Unknown" && (
              <Box component="span" sx={{ fontWeight: 600 }}>
                {t(alert.severity)}
              </Box>
            )}
            <span>{validity}</span>
          </Typography>
        </Box>
        <Chevron fontSize="small" sx={{ flexShrink: 0 }} />
      </ClickableRow>
      {expanded && (
        <Box sx={{ pl: 4.75, pr: 1.25, pb: 1.25 }}>
          {[...new Set([alert.description, alert.instruction])].map(
            (text) =>
              text && (
                <Typography
                  key={text}
                  variant="body2"
                  sx={{ mb: 1, whiteSpace: "pre-line", overflowWrap: "anywhere" }}
                >
                  {text}
                </Typography>
              ),
          )}
          <Typography variant="caption" sx={{ display: "block" }}>
            {alert.senderName
              ? t("issuedBy", { issuer: alert.senderName, time: issued })
              : t("issuedOn", { time: issued })}
          </Typography>
          {web && (
            <Link href={safeHref(web)} target="_blank" rel="noopener noreferrer" variant="caption">
              {t("moreInfo")}
            </Link>
          )}
        </Box>
      )}
    </Box>
  );
}
