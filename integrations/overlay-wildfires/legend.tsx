"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { useMapStore, useOverlayVisibilitySetter } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import {
  LegendChoice,
  LegendKey,
  LegendScale,
  LegendStatus,
  LegendSwitch,
} from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { HOTSPOT_POINTS_MIN_ZOOM } from "./bounds";
import {
  EFFIS_BURNED_AREA_STYLE,
  NIFC_PERIMETER_STYLE,
  NOAA_SMOKE_DENSITY_STYLE,
  NOAA_SMOKE_STYLE,
} from "./presentation";
import type { WildfireSourceStatus } from "./store";
import { useWildfireStore } from "./store";

const DAY_RANGES = [1, 2, 3] as const;

const RECENCY_LEGEND = [
  { labelKey: "lessThan1h", color: "#ef4444" },
  { labelKey: "1to6h", color: "#f97316" },
  { labelKey: "6to12h", color: "#fb923c" },
  { labelKey: "12to24h", color: "#fbbf24" },
  { labelKey: "1to2d", color: "#fcd34d" },
  { labelKey: "2to3d", color: "#fde68a" },
] as const;

const FRP_SIZES = [
  { label: "< 10", size: 5 },
  { label: "50", size: 10 },
  { label: "500+", size: 20 },
] as const;

interface SourceRowProps {
  id: string;
  title: string;
  coverage: string;
  switchLabel: string;
  checked: boolean;
  onChange(checked: boolean): void;
  status: WildfireSourceStatus;
  zoomGated?: boolean;
  children?: ReactNode;
}

function SourceRow({
  id,
  title,
  coverage,
  switchLabel,
  checked,
  onChange,
  status,
  zoomGated = false,
  children,
}: SourceRowProps) {
  return (
    <Box
      component="section"
      data-testid={`wildfire-source-${id}`}
      sx={{ borderTop: "1px solid", borderColor: "divider", pt: 0.8, mt: 0.8 }}
    >
      <LegendSwitch
        label={title}
        ariaLabel={switchLabel}
        description={coverage}
        checked={checked}
        onChange={onChange}
      />
      <SourceStatus enabled={checked} status={status} zoomGated={zoomGated} />
      {children}
    </Box>
  );
}

function SourceStatus({
  enabled,
  status,
  zoomGated,
}: {
  enabled: boolean;
  status: WildfireSourceStatus;
  zoomGated: boolean;
}) {
  const t = useTranslations("wildfires");
  if (!enabled) return null;
  if (zoomGated) return <LegendStatus state="zoom" />;
  const fetchedAt =
    status.fetchedAt !== null && Number.isFinite(new Date(status.fetchedAt).getTime())
      ? status.fetchedAt
      : null;
  return (
    <>
      {status.loading ? (
        <LegendStatus state="loading" />
      ) : status.error !== null ? (
        <LegendStatus state="unavailable" />
      ) : (
        status.featureCount === 0 && <LegendStatus state="empty" />
      )}
      {status.featureCount !== null && status.featureCount > 0 && (
        <Typography role="status" variant="caption" sx={{ color: "text.secondary" }}>
          {t("featureCount", { count: status.featureCount })}
        </Typography>
      )}
      <LegendStatus state={status.stale ? "stale" : "updated"} at={fetchedAt} />
      {status.truncated && <LegendStatus state="partial">{t("truncatedForView")}</LegendStatus>}
    </>
  );
}

function Caveat({ children }: { children: ReactNode }) {
  return (
    <Typography component="p" variant="caption" sx={{ color: "text.secondary", mt: 0.45 }}>
      {children}
    </Typography>
  );
}

export function WildfireLegend() {
  const t = useTranslations("wildfires");
  const registry = useIntegrationRegistry();
  /** The region a layer covers, then the names of the sources behind what it last drew. */
  const coverage = (regionKey: string, status: WildfireSourceStatus) =>
    [t(regionKey), status.sources.map((id) => registry.findDataSource(id)?.name ?? id).join(", ")]
      .filter(Boolean)
      .join(": ");
  const zoom = useMapStore((state) => state.zoom);
  const panelOpen = useWildfireStore((state) => state.panelOpen);
  const layerVisible = useWildfireStore((state) => state.layerVisible);
  const dayRange = useWildfireStore((state) => state.dayRange);
  const source = useWildfireStore((state) => state.source);
  const showHotspots = useWildfireStore((state) => state.showHotspots);
  const showNifcPerimeters = useWildfireStore((state) => state.showNifcPerimeters);
  const showEffisBurnedAreas = useWildfireStore((state) => state.showEffisBurnedAreas);
  const showNoaaSmoke = useWildfireStore((state) => state.showNoaaSmoke);
  const showHeatmap = useWildfireStore((state) => state.showHeatmap);
  const showLowConfidence = useWildfireStore((state) => state.showLowConfidence);
  const statuses = useWildfireStore((state) => state.statuses);
  const setLayerVisible = useOverlayVisibilitySetter("wildfires");
  const setDayRange = useWildfireStore((state) => state.setDayRange);
  const setSource = useWildfireStore((state) => state.setSource);
  const setShowHotspots = useWildfireStore((state) => state.setShowHotspots);
  const setShowNifcPerimeters = useWildfireStore((state) => state.setShowNifcPerimeters);
  const setShowEffisBurnedAreas = useWildfireStore((state) => state.setShowEffisBurnedAreas);
  const setShowNoaaSmoke = useWildfireStore((state) => state.setShowNoaaSmoke);
  const setShowHeatmap = useWildfireStore((state) => state.setShowHeatmap);
  const setShowLowConfidence = useWildfireStore((state) => state.setShowLowConfidence);
  const loading =
    layerVisible &&
    ((showHotspots && statuses.firms.loading) ||
      (showNifcPerimeters && statuses.nifc.loading) ||
      (showEffisBurnedAreas && statuses.effis.loading) ||
      (showNoaaSmoke && statuses["noaa-hms"].loading));

  return (
    <OverlayLegend
      title={t("wildfires")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <SourceRow
        id="firms"
        title={t("hotspotDetections")}
        coverage={coverage("coverageGlobal", statuses.firms)}
        switchLabel={t("showHotspots")}
        checked={showHotspots}
        onChange={setShowHotspots}
        status={statuses.firms}
      >
        <Caveat>{t("firmsHotspotCaveat")}</Caveat>
        {showHotspots && zoom < HOTSPOT_POINTS_MIN_ZOOM ? (
          <Caveat>{t("densityView")}</Caveat>
        ) : null}
        {showHotspots ? (
          <>
            <LegendChoice
              label={t("hotspotAge")}
              value={dayRange}
              options={DAY_RANGES.map((value) => ({ value, label: t("nDays", { count: value }) }))}
              onChange={setDayRange}
            />
            <LegendChoice
              label={t("sensor")}
              value={source}
              options={[
                { value: "viirs", label: t("viirs375m") },
                { value: "modis", label: t("modis1km") },
                { value: "slstr", label: t("slstr1km") },
              ]}
              onChange={setSource}
            />
            <LegendSwitch label={t("heatmap")} checked={showHeatmap} onChange={setShowHeatmap} />
            <LegendSwitch
              label={t("lowConfidence")}
              ariaLabel={t("showLowConfidence")}
              checked={showLowConfidence}
              onChange={setShowLowConfidence}
            >
              <Caveat>{t("lowConfidenceCaveat")}</Caveat>
            </LegendSwitch>
            <LegendScale
              label={t("recencyScale")}
              stops={RECENCY_LEGEND.map(({ color, labelKey }) => ({ color, label: t(labelKey) }))}
            />
            <LegendKey
              label={t("frpSize")}
              items={FRP_SIZES.map((item) => ({ ...item, color: RECENCY_LEGEND[0].color }))}
            />
          </>
        ) : null}
      </SourceRow>

      <SourceRow
        id="nifc"
        title={t("nifcPerimeters")}
        coverage={coverage("coverageUnitedStates", statuses.nifc)}
        switchLabel={t("showReportedPerimeters")}
        checked={showNifcPerimeters}
        onChange={setShowNifcPerimeters}
        status={statuses.nifc}
        zoomGated={zoom < 3}
      >
        <LegendKey
          items={[
            {
              shape: "area",
              label: t("reportedPerimeter"),
              color: NIFC_PERIMETER_STYLE.fillColor,
              opacity: NIFC_PERIMETER_STYLE.fillOpacity,
              outline: NIFC_PERIMETER_STYLE.lineColor,
            },
          ]}
        />
        <Caveat>{t("nifcCurrentPerimeterCaveat")}</Caveat>
      </SourceRow>

      <SourceRow
        id="effis"
        title={t("effisBurnedAreas")}
        coverage={coverage("coverageEffisRegion", statuses.effis)}
        switchLabel={t("showSatelliteBurnedAreas")}
        checked={showEffisBurnedAreas}
        onChange={setShowEffisBurnedAreas}
        status={statuses.effis}
        zoomGated={zoom < 3}
      >
        <LegendKey
          items={[
            {
              shape: "area",
              label: t("effisSevenDayProduct"),
              color: EFFIS_BURNED_AREA_STYLE.fillColor,
              opacity: EFFIS_BURNED_AREA_STYLE.fillOpacity,
              outline: EFFIS_BURNED_AREA_STYLE.lineColor,
              dashedOutline: true,
            },
          ]}
        />
        <Caveat>{t("effisBurnedAreaCaveat")}</Caveat>
      </SourceRow>

      <SourceRow
        id="noaa-hms"
        title={t("observedSmoke")}
        coverage={coverage("coverageNorthAmerica", statuses["noaa-hms"])}
        switchLabel={t("showObservedSmoke")}
        checked={showNoaaSmoke}
        onChange={setShowNoaaSmoke}
        status={statuses["noaa-hms"]}
      >
        <LegendKey
          label={t("qualitativeDensity")}
          items={(["light", "medium", "heavy"] as const).map((density) => ({
            shape: "area",
            label: t(density),
            color: NOAA_SMOKE_DENSITY_STYLE[density].fillColor,
            opacity: NOAA_SMOKE_DENSITY_STYLE[density].fillOpacity,
            outline: NOAA_SMOKE_STYLE.lineColor,
          }))}
        />
        <Caveat>{t("noaaObservedSmokeCaveat")}</Caveat>
        <Caveat>{t("noaaSmokeDensityCaveat")}</Caveat>
      </SourceRow>
    </OverlayLegend>
  );
}
