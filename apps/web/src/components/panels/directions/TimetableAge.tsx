"use client";

import Typography from "@mui/material/Typography";
import { formatRelativeTime } from "@openmapx/core";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import { useLocale, useTranslations } from "next-intl";
import { useNow } from "@/lib/useNow";

export function TimetableAge({ freshness }: { freshness: Freshness }) {
  const now = useNow(30_000);
  const t = useTranslations("directions");
  const locale = useLocale();
  // On mixed plans dataAsOf dates the live predictions. Only a schedule-only
  // source can date the timetable itself. Otherwise name the retrieval time.
  const asOf = !freshness.hasRealtimeData && freshness.dataAsOf;
  const stamp = Date.parse(asOf || freshness.fetchedAt);
  // Match useTransitPlan's two-minute cache freshness window.
  if (!Number.isFinite(stamp) || now - stamp < 120_000) return null;
  return (
    <Typography variant="caption" sx={{ display: "block", mt: 0.5, color: "text.secondary" }}>
      {t(asOf ? "timetableAsOf" : "timetableFetched", {
        when: formatRelativeTime(stamp, { locale, now }),
      })}
    </Typography>
  );
}
