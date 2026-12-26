"use client";

import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Box from "@mui/material/Box";
import Collapse from "@mui/material/Collapse";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useVehicleJourney } from "@openmapx/core";
import { sliceJourneyToLeg } from "@openmapx/core/navigation";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { contributorKey, contributorsForRecords } from "@openmapx/mobility-core/contributors";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { stopTransitTime } from "@/lib/transitTime";
import { SEVERITY_CONFIG } from "./AlertCard";
import { DepartureTime } from "./DepartureTime";

interface TransitLegStopsProps {
  covered?: readonly Attribution[];
  tripId?: string;
  /** Number of intermediate stops between from/to — shown before expansion. */
  stopCount?: number;
  /** Stop ID where we board — used to slice the full journey to this leg only. */
  fromStopId?: string;
  /** Stop ID where we alight — used to slice the full journey to this leg only. */
  toStopId?: string;
}

export function TransitLegStops({
  covered,
  tripId,
  stopCount,
  fromStopId,
  toStopId,
}: TransitLegStopsProps) {
  const tc = useTranslations("common");
  const tNav = useTranslations("navigation");
  const [expanded, setExpanded] = useState(false);
  // Fetch eagerly — React Query deduplicates with any other useVehicleJourney(tripId) call
  const { data: journey } = useVehicleJourney(tripId ?? null);

  if (!tripId) return null;

  // Slice the full vehicle journey to only the stops for this leg.
  // For circular routes (Ringlinie), a stop ID can appear multiple times.
  // Always search for the to-stop AFTER the from-stop to get the correct segment.
  const allStops = journey?.stops ?? [];
  const legStops = sliceJourneyToLeg(allStops, fromStopId, toStopId);

  const represented = new Set(covered?.map(contributorKey));
  const stopCredits = contributorsForRecords(legStops).filter(
    (a) => !represented.has(contributorKey(a)),
  );
  const intermediateStops = legStops.slice(1, -1);

  // Use actual intermediate count from journey when available, otherwise fall back to planning.
  // Add 1 so the label counts the exit stop: "1 stop" = direct (board → exit, no stops in between).
  const rawCount = journey != null ? intermediateStops.length : stopCount;
  const count = rawCount != null ? rawCount + 1 : null;

  // No count info available at all → hide.
  if (count == null) return null;

  const label = tc("stopsCount", { count });
  const hasStops = journey != null && intermediateStops.length > 0;

  // Journey hasn't loaded yet but planning reports stops — show non-expandable count.
  if (!hasStops) {
    return (
      <Box sx={{ mt: 0.5 }}>
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
          }}
        >
          {label}
        </Typography>
        <AttributionStrip attributions={stopCredits} variant="inline" />
      </Box>
    );
  }

  return (
    <Box sx={{ mt: 0.5 }}>
      <ClickableRow
        aria-expanded={expanded}
        onClick={() => setExpanded((e) => !e)}
        sx={{
          width: "auto",
          display: "inline-flex",
          alignItems: "center",
          gap: 0.25,
          color: "text.secondary",
          userSelect: "none",
          "&:hover": { color: "text.primary" },
        }}
      >
        {expanded ? <ExpandLessIcon fontSize="inline" /> : <ExpandMoreIcon fontSize="inline" />}
        <Typography variant="caption">{label}</Typography>
      </ClickableRow>
      <AttributionStrip attributions={stopCredits} variant="inline" />
      <Collapse in={expanded}>
        <Box sx={{ mt: 0.25, mb: 0.25 }}>
          {intermediateStops.map((stop, i) => {
            return (
              <Box
                // biome-ignore lint/suspicious/noArrayIndexKey: intermediate stops ordered by sequence
                key={i}
                sx={{ display: "flex", alignItems: "center", gap: 0.75, py: 0.2 }}
              >
                <Box
                  sx={{ width: "5.5em", typography: "caption", textAlign: "right", flexShrink: 0 }}
                >
                  <DepartureTime
                    {...stopTransitTime(stop)}
                    variant="caption"
                    canceled={stop.canceled}
                    location={stop}
                  />
                </Box>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 0 }}>
                    <Typography
                      variant="caption"
                      noWrap
                      sx={{
                        color: stop.canceled ? "error.main" : "text.secondary",
                        textDecoration: stop.canceled ? "line-through" : "none",
                      }}
                    >
                      {stop.name}
                    </Typography>
                    {stop.alerts?.[0] && (
                      <Tooltip title={stop.alerts[0].title} placement="top" arrow>
                        <WarningAmberIcon
                          fontSize="inline"
                          sx={{
                            color:
                              SEVERITY_CONFIG[stop.alerts[0].severity]?.border ?? "warning.main",
                            flexShrink: 0,
                          }}
                        />
                      </Tooltip>
                    )}
                  </Box>
                  {stop.canceled && (
                    <Typography variant="caption" sx={{ color: "error.main", fontWeight: 600 }}>
                      {tNav("stopSkipped")}
                    </Typography>
                  )}
                </Box>
              </Box>
            );
          })}
        </Box>
      </Collapse>
    </Box>
  );
}
