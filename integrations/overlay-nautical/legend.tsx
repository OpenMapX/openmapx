"use client";

import AnchorIcon from "@mui/icons-material/Anchor";
import LocationOnIcon from "@mui/icons-material/LocationOn";
import MapIcon from "@mui/icons-material/Map";
import SailingIcon from "@mui/icons-material/Sailing";
import WavesIcon from "@mui/icons-material/Waves";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import {
  LegendChoice,
  LegendKey,
  LegendSection,
  LegendStatus,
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
  const harborsStatus = useNauticalStore((s) =>
    s.layerVisible && s.showHarbors ? s.harborsStatus : null,
  );
  const stationsStatus = useNauticalStore((s) =>
    s.layerVisible && s.showTideStations ? s.stationsStatus : null,
  );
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
      loading={harborsStatus === "loading" || stationsStatus === "loading"}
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
        <LegendSwitch
          icon={<MapIcon fontSize="small" />}
          label={t("charts")}
          description={t("chartsDescription")}
          checked={showNoaaCharts}
          onChange={setShowNoaaCharts}
        />
        <LegendSwitch
          icon={<AnchorIcon fontSize="small" />}
          label={t("harbors")}
          description={t("harborsDescription")}
          checked={showHarbors}
          onChange={setShowHarbors}
        >
          {harborsStatus && <LegendStatus state={harborsStatus} />}
        </LegendSwitch>
        <LegendSwitch
          icon={<LocationOnIcon fontSize="small" />}
          label={t("tideStations")}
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
          {stationsStatus && <LegendStatus state={stationsStatus} />}
        </LegendSwitch>
      </LegendSection>
    </OverlayLegend>
  );
}

export default NauticalLegend;
