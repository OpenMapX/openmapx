"use client";

import Typography from "@mui/material/Typography";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { TransportMode } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { useEffect, useReducer } from "react";
import { modeColor } from "@/integration-api/map/transitMarkers";
import { LegendFilters, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useLiveTransitStore } from "./store";

const MODE_LABEL_KEYS: Partial<Record<TransportMode, string>> = {
  rail: "trains",
  subway: "subway",
  tram: "trams",
  bus: "buses",
  ferry: "ferries",
  gondola: "gondola",
  funicular: "funicular",
  cable_car: "cableCar",
  monorail: "monorail",
  other: "otherModes",
};

function providerLabel(
  registry: ReturnType<typeof useIntegrationRegistry>,
  sourceId: string,
): string {
  const integration = registry
    .getByDomain("live-transit")
    .find((candidate) => candidate.dataSources?.some((source) => source.sourceId === sourceId));
  if (integration?.name) {
    return integration.name.replace(/\s+Live Transit$/i, "");
  }
  return registry.findDataSource(sourceId)?.name ?? sourceId;
}

export function LiveTransitLegend() {
  const t = useTranslations("liveTransit");
  const status = useLiveTransitStore((s) => s.status);
  const transitT = useTranslations("transit");
  const registry = useIntegrationRegistry();
  const panelOpen = useLiveTransitStore((s) => s.panelOpen);
  const layerVisible = useLiveTransitStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("live-transit");
  const loading = useLiveTransitStore((s) => s.loading);
  const totalVehicleCount = useLiveTransitStore((s) => s.totalVehicleCount);
  const visibleVehicleCount = useLiveTransitStore((s) => s.visibleVehicleCount);
  const lastUpdated = useLiveTransitStore((s) => s.lastUpdated);
  const availableProviders = useLiveTransitStore((s) => s.availableProviders);
  const availableModes = useLiveTransitStore((s) => s.availableModes);
  const availableCodespaces = useLiveTransitStore((s) => s.availableCodespaces);
  const excludedProviders = useLiveTransitStore((s) => s.excludedProviders);
  const excludedModes = useLiveTransitStore((s) => s.excludedModes);
  const excludedCodespaces = useLiveTransitStore((s) => s.excludedCodespaces);
  const toggleProvider = useLiveTransitStore((s) => s.toggleProvider);
  const toggleMode = useLiveTransitStore((s) => s.toggleMode);
  const toggleCodespace = useLiveTransitStore((s) => s.toggleCodespace);
  // Keep the relative age current between vehicle updates.
  const [, tick] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!panelOpen || lastUpdated == null) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [lastUpdated, panelOpen]);

  return (
    <OverlayLegend
      title={t("liveTransit")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      {availableProviders.length > 0 && (
        <LegendFilters
          label={t("providers")}
          options={availableProviders.map((value) => ({
            value,
            label: providerLabel(registry, value),
          }))}
          selected={availableProviders.filter((id) => !excludedProviders.has(id))}
          onToggle={toggleProvider}
        />
      )}
      {availableModes.length > 0 && (
        <LegendFilters
          label={t("modes")}
          options={availableModes.map((value) => {
            const key = MODE_LABEL_KEYS[value];
            return { value, label: key ? transitT(key) : value, color: modeColor(value) };
          })}
          selected={availableModes.filter((mode) => !excludedModes.has(mode))}
          onToggle={toggleMode}
        />
      )}
      {availableCodespaces.length > 0 && (
        <LegendFilters
          label={t("codespaces")}
          options={availableCodespaces.map((value) => ({ value, label: value }))}
          selected={availableCodespaces.filter((id) => !excludedCodespaces.has(id))}
          onToggle={toggleCodespace}
        />
      )}
      {totalVehicleCount > 0 && (
        <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
          {visibleVehicleCount === totalVehicleCount
            ? t("vehiclesShowing", { count: visibleVehicleCount })
            : t("vehiclesFiltered", { visible: visibleVehicleCount, total: totalVehicleCount })}
        </Typography>
      )}
      {/* A hidden layer has no count to report. */}
      {layerVisible && (
        <>
          {loading ? (
            <LegendStatus state="loading" />
          ) : status ? (
            <LegendStatus state={status} />
          ) : (
            totalVehicleCount === 0 && lastUpdated != null && <LegendStatus state="empty" />
          )}
          <LegendStatus state="updated" at={lastUpdated} />
        </>
      )}
    </OverlayLegend>
  );
}
