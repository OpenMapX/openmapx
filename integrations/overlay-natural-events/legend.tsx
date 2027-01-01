"use client";

import ToggleButton from "@mui/material/ToggleButton";
import Typography from "@mui/material/Typography";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendChoice, LegendFilters, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { CATEGORY_COLORS } from "./map-layer";
import { ALL_CATEGORIES, useNaturalEventStore } from "./store";

/**
 * Stands in for "no day limit" as a toggle-button value. A ToggleButton's value
 * cannot be null (the group reserves null for "nothing selected") so the
 * store's `days: null` is mapped to this sentinel at the boundary.
 */
const ALL_DAYS = 0;

const DAY_OPTIONS: { value: number; labelKey: string }[] = [
  { value: ALL_DAYS, labelKey: "allOpen" },
  { value: 30, labelKey: "nDays" },
  { value: 90, labelKey: "nDays" },
  { value: 365, labelKey: "nDays" },
];

export function NaturalEventLegend() {
  const t = useTranslations("naturalEvents");

  const panelOpen = useNaturalEventStore((s) => s.panelOpen);
  const layerVisible = useNaturalEventStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("natural-events");
  const loading = useNaturalEventStore((s) => s.loading);
  const days = useNaturalEventStore((s) => s.days);
  const setDays = useNaturalEventStore((s) => s.setDays);
  const activeCategories = useNaturalEventStore((s) => s.activeCategories);
  const toggleCategory = useNaturalEventStore((s) => s.toggleCategory);
  const eventCount = useNaturalEventStore((s) => s.eventCount);
  const lastUpdated = useNaturalEventStore((s) => s.lastUpdated);
  const unavailable = useNaturalEventStore((s) => s.unavailable);
  const partial = useNaturalEventStore((s) => s.partial);

  return (
    <OverlayLegend
      title={t("naturalEvents")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendChoice
        label={t("timeRange")}
        value={days ?? ALL_DAYS}
        options={DAY_OPTIONS.map(({ value, labelKey }) => ({
          value,
          label: value === ALL_DAYS ? t(labelKey) : t(labelKey, { count: value }),
        }))}
        onReselect={() => setDays(null)}
        onChange={(value) => setDays(value === ALL_DAYS ? null : value)}
      />
      <LegendFilters
        label={t("categories")}
        selected={[...activeCategories]}
        onToggle={toggleCategory}
        options={ALL_CATEGORIES.map((value) => ({
          value,
          label: t(value),
          color: CATEGORY_COLORS[value],
        }))}
      />
      {eventCount > 0 && (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("eventsShowing", { count: eventCount })}
        </Typography>
      )}
      {/* A hidden layer has no count to report. */}
      {layerVisible && (
        <>
          {loading ? (
            <LegendStatus state="loading" />
          ) : unavailable ? (
            <LegendStatus state="unavailable" />
          ) : partial ? (
            <LegendStatus state="partial" />
          ) : (
            eventCount === 0 && lastUpdated != null && <LegendStatus state="empty" />
          )}
          <LegendStatus state="updated" at={lastUpdated} />
        </>
      )}
    </OverlayLegend>
  );
}
