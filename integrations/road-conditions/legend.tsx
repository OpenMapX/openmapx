"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import {
  useDataSourceColorKey,
  useDataSourceListing,
  useDataSourceName,
} from "@/integration-api/map/dataSourceOverlay";
import {
  LegendChoice,
  LegendFilters,
  LegendKey,
  LegendSection,
  LegendStatus,
  LegendSwitch,
} from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { GLYPHS, glyphFor } from "./markers";
import { useRestoredRoadConditionsChoices } from "./restore-choices";
import { ROAD_SOURCE_IDS } from "./road-sources";
import { SEVERITY_COLORS } from "./severity";
import { type Horizon, type MinSeverity, useRoadConditionsStore } from "./store";
import {
  ROAD_CONDITION_ACTIVE_LINE_DASHARRAY,
  ROAD_CONDITION_ACTIVE_LINE_OPACITY,
  ROAD_CONDITION_FUTURE_LINE_DASHARRAY,
  ROAD_CONDITION_FUTURE_LINE_OPACITY,
} from "./visual-style";

/**
 * Registry kinds offered as filter chips. Also the glyph legend, so the same
 * row both explains the marker icons and hides a kind from the query when
 * turned off. Curated to the common road situations; the other kinds always
 * show.
 */
const FILTER_KINDS = [
  "roadworks",
  "closure",
  "incident",
  "congestion",
  "restriction",
  "road_hazard",
  "weather_condition",
  "public_event",
] as const;

/** Min-severity threshold steps (minor→critical), each carrying its ramp color
 * so the control doubles as the severity color key. */
const SEVERITY_STEPS: { value: MinSeverity; color?: string }[] = [
  { value: "all" },
  { value: "minor", color: SEVERITY_COLORS.minor },
  { value: "moderate", color: SEVERITY_COLORS.moderate },
  { value: "major", color: SEVERITY_COLORS.major },
  { value: "critical", color: SEVERITY_COLORS.critical },
];

/**
 * Labels below every threshold step, keyed beside the control: a declared
 * absence of impact and a missing rating. Any threshold hides both.
 */
const UNRATED_KEYS = ["none", "unknown"] as const;

/** Time-horizon steps, narrowest first: the default is the first. */
const HORIZON_STEPS: Horizon[] = ["active", "week", "all"];

// Forward `className` so MUI's Chip can tag the svg with `.MuiChip-icon`
// when it clones the icon element.
function Glyph({ kind, className }: { kind: string; className?: string }) {
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path d={GLYPHS[glyphFor(kind)] ?? (GLYPHS.other as string)} fill="currentColor" />
    </svg>
  );
}

function SvgIcon({ path }: { path: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path d={path} fill="currentColor" />
    </svg>
  );
}

function RoadSourceRow({ sourceId }: { sourceId: string }) {
  const listing = useDataSourceListing(sourceId);
  const name = useDataSourceName(sourceId);
  const colorKey = useDataSourceColorKey(sourceId);
  const shown = useRoadConditionsStore((s) => s.shownSources.includes(sourceId));
  const status = useRoadConditionsStore((s) => s.sourceStatus[sourceId]);
  const toggleSource = useRoadConditionsStore((s) => s.toggleSource);
  if (!listing) return null;

  const note =
    status?.state === "loading" ? (
      <LegendStatus state="loading" />
    ) : status?.state === "error" ? (
      <LegendStatus state="unavailable" />
    ) : status?.state === "ready" && status.count === 0 ? (
      <LegendStatus state="empty" />
    ) : colorKey.length > 0 ? (
      <LegendKey items={colorKey} />
    ) : null;

  return (
    <LegendSwitch
      icon={<SvgIcon path={listing.markerStyle.iconPath} />}
      label={name}
      checked={shown}
      onChange={() => toggleSource(sourceId)}
    >
      {note}
    </LegendSwitch>
  );
}

/** The incidents' line key and filters: type, severity and time horizon. */
function IncidentControls() {
  const t = useTranslations("roadConditions");
  const hiddenKinds = useRoadConditionsStore((s) => s.hiddenKinds);
  const minSeverity = useRoadConditionsStore((s) => s.minSeverity);
  const horizon = useRoadConditionsStore((s) => s.horizon);
  const toggleKind = useRoadConditionsStore((s) => s.toggleKind);
  const setMinSeverity = useRoadConditionsStore((s) => s.setMinSeverity);
  const setHorizon = useRoadConditionsStore((s) => s.setHorizon);
  const resetFilters = useRoadConditionsStore((s) => s.resetFilters);
  const filtersActive = hiddenKinds.length > 0 || minSeverity !== "all" || horizon !== "active";

  return (
    <>
      <LegendKey
        label={t("line.label")}
        items={[
          {
            label: t("line.active"),
            color: SEVERITY_COLORS.moderate,
            shape: "line",
            opacity: ROAD_CONDITION_ACTIVE_LINE_OPACITY,
            testId: "road-conditions-line-active",
            dashArray: ROAD_CONDITION_ACTIVE_LINE_DASHARRAY,
          },
          {
            label: t("line.future"),
            color: SEVERITY_COLORS.moderate,
            shape: "dashed",
            opacity: ROAD_CONDITION_FUTURE_LINE_OPACITY,
            testId: "road-conditions-line-future",
            dashArray: ROAD_CONDITION_FUTURE_LINE_DASHARRAY,
          },
        ]}
      />
      <LegendFilters
        label={t("filterByType")}
        selected={FILTER_KINDS.filter((kind) => !hiddenKinds.includes(kind))}
        options={FILTER_KINDS.map((value) => ({
          value,
          label: t(`kind.${value}`),
          icon: <Glyph kind={value} />,
        }))}
        onToggle={toggleKind}
      />
      <LegendChoice
        label={t("severity")}
        value={minSeverity}
        options={SEVERITY_STEPS.map(({ value, color }) => ({
          value,
          color,
          label: value === "all" ? t("all") : t(`sev.${value}`),
        }))}
        onChange={setMinSeverity}
      />
      <LegendKey
        items={UNRATED_KEYS.map((key) => ({ label: t(`sev.${key}`), color: SEVERITY_COLORS[key] }))}
      />
      <LegendChoice
        label={t("timeHorizon")}
        value={horizon}
        options={HORIZON_STEPS.map((value) => ({ value, label: t(`horizon.${value}`) }))}
        onChange={setHorizon}
      />

      {filtersActive ? (
        <Box sx={{ mt: 0.75 }}>
          <Button size="small" variant="outlined" onClick={resetFilters}>
            {t("reset")}
          </Button>
        </Box>
      ) : null}
    </>
  );
}

export function RoadConditionsLegend() {
  const t = useTranslations("roadConditions");
  useRestoredRoadConditionsChoices();
  const panelOpen = useRoadConditionsStore((s) => s.panelOpen);
  const layerVisible = useRoadConditionsStore((s) => s.layerVisible);
  const showIncidents = useRoadConditionsStore((s) => s.showIncidents);
  const toggleIncidents = useRoadConditionsStore((s) => s.toggleIncidents);
  const setLayerVisible = useOverlayVisibilitySetter("road-conditions");
  const viewportFetchStatus = useRoadConditionsStore((s) => s.viewportFetchStatus);
  const routeFetchStatus = useRoadConditionsStore((s) => s.routeFetchStatus);
  const sourcesLoading = useRoadConditionsStore((s) =>
    Object.values(s.sourceStatus).some((status) => status.state === "loading"),
  );
  const fetchStatus =
    (["loading", "error", "stale", "partial", "cut"] as const).find((status) =>
      [viewportFetchStatus, routeFetchStatus].includes(status),
    ) ?? "ready";

  return (
    <OverlayLegend
      title={t("title")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={(showIncidents && fetchStatus === "loading") || sourcesLoading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendSection label={t("layersLabel")}>
        <LegendSwitch
          icon={<SvgIcon path={GLYPHS.hazard as string} />}
          label={t("incidentsLayer")}
          checked={showIncidents}
          onChange={toggleIncidents}
        >
          {fetchStatus === "partial" || fetchStatus === "cut" ? (
            <LegendStatus state="partial">
              {t(fetchStatus === "cut" ? "missing.area" : "missing.source")}
            </LegendStatus>
          ) : fetchStatus !== "ready" ? (
            <LegendStatus state={fetchStatus === "error" ? "unavailable" : fetchStatus} />
          ) : null}
        </LegendSwitch>
        {ROAD_SOURCE_IDS.map((id) => (
          <RoadSourceRow key={id} sourceId={id} />
        ))}
      </LegendSection>
      {showIncidents && (
        <>
          <Divider sx={{ my: 1 }} />
          <LegendSection label={t("incidentFilters")}>
            <IncidentControls />
          </LegendSection>
        </>
      )}
    </OverlayLegend>
  );
}

export default RoadConditionsLegend;
