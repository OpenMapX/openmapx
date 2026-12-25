"use client";

import AnchorIcon from "@mui/icons-material/Anchor";
import LocationOnIcon from "@mui/icons-material/LocationOn";
import MapIcon from "@mui/icons-material/Map";
import SailingIcon from "@mui/icons-material/Sailing";
import WavesIcon from "@mui/icons-material/Waves";
import Box from "@mui/material/Box";
import Tooltip from "@mui/material/Tooltip";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import {
  LegendChoice,
  LegendKey,
  LegendSection,
  LegendSwitch,
} from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useNauticalStore } from "./store";

const STATION_TYPE_SWATCHES: Array<{ key: string; color: string }> = [
  { key: "tide", color: "#0284c7" },
  { key: "waterLevel", color: "#0ea5e9" },
  { key: "currents", color: "#14b8a6" },
];

export function NauticalLegend() {
  const t = useTranslations("nautical");
  const panelOpen = useNauticalStore((s) => s.panelOpen);
  const layerVisible = useNauticalStore((s) => s.layerVisible);
  const loading = useNauticalStore((s) => s.loading);
  const showSeamarks = useNauticalStore((s) => s.showSeamarks);
  const showDepth = useNauticalStore((s) => s.showDepth);
  const showNoaaCharts = useNauticalStore((s) => s.showNoaaCharts);
  const showHarbors = useNauticalStore((s) => s.showHarbors);
  const showTideStations = useNauticalStore((s) => s.showTideStations);
  const tideStationFilter = useNauticalStore((s) => s.tideStationFilter);
  const setShowSeamarks = useNauticalStore((s) => s.setShowSeamarks);
  const setShowDepth = useNauticalStore((s) => s.setShowDepth);
  const setShowNoaaCharts = useNauticalStore((s) => s.setShowNoaaCharts);
  const setShowHarbors = useNauticalStore((s) => s.setShowHarbors);
  const setShowTideStations = useNauticalStore((s) => s.setShowTideStations);
  const setTideStationFilter = useNauticalStore((s) => s.setTideStationFilter);
  const setLayerVisible = useOverlayVisibilitySetter("nautical");

  return (
    <OverlayLegend
      title={t("title")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendSection label={t("subLayersLabel")}>
        <LegendSwitch
          icon={<SailingIcon fontSize="small" />}
          label={t("seamarks")}
          description={t("seamarksDescription")}
          checked={showSeamarks}
          onChange={setShowSeamarks}
        />
        <LegendSwitch
          icon={<WavesIcon fontSize="small" />}
          label={t("depth")}
          description={t("depthDescription")}
          checked={showDepth}
          onChange={setShowDepth}
        />
        <Tooltip title={t("outsideUsWaters")} placement="left" enterDelay={500}>
          <Box>
            <LegendSwitch
              icon={<MapIcon fontSize="small" />}
              label={`${t("noaaCharts")} (${t("noaaChartsRegion")})`}
              description={t("noaaChartsDescription")}
              checked={showNoaaCharts}
              onChange={setShowNoaaCharts}
            />
          </Box>
        </Tooltip>
        <LegendSwitch
          icon={<AnchorIcon fontSize="small" />}
          label={t("harbors")}
          description={t("harborsDescription")}
          checked={showHarbors}
          onChange={setShowHarbors}
        />
        <LegendSwitch
          icon={<LocationOnIcon fontSize="small" />}
          label={`${t("tideStations")} (${t("noaaChartsRegion")})`}
          description={t("tideStationsDescription")}
          checked={showTideStations}
          onChange={setShowTideStations}
        >
          <LegendChoice
            label={t("stationFilterLabel")}
            value={tideStationFilter}
            onChange={setTideStationFilter}
            options={[
              { value: "all", label: t("stationFilterAll") },
              { value: "tide", label: t("stationFilterTide") },
              { value: "water-level", label: t("stationFilterWaterLevel") },
              { value: "currents", label: t("stationFilterCurrents") },
            ]}
          />
          <LegendKey
            label={t("stationTypesLabel")}
            items={STATION_TYPE_SWATCHES.map(({ key, color }) => ({
              label: t(`stationType_${key}`),
              color,
            }))}
          />
        </LegendSwitch>
      </LegendSection>
    </OverlayLegend>
  );
}

export default NauticalLegend;
