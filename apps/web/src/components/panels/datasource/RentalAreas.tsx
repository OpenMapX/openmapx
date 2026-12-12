"use client";

import BlockIcon from "@mui/icons-material/Block";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import GarageOutlinedIcon from "@mui/icons-material/GarageOutlined";
import LocalParkingIcon from "@mui/icons-material/LocalParking";
import LocationOffOutlinedIcon from "@mui/icons-material/LocationOffOutlined";
import MapOutlinedIcon from "@mui/icons-material/MapOutlined";
import SpeedIcon from "@mui/icons-material/Speed";
import WrongLocationOutlinedIcon from "@mui/icons-material/WrongLocationOutlined";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import Switch from "@mui/material/Switch";
import Typography from "@mui/material/Typography";
import {
  type DataSourceResult,
  geoJsonBBox,
  PANEL,
  useDataSourceStore,
  useSidebarStore,
} from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import {
  CONTEXT_ZONE_STYLES,
  type ContextZoneClass,
  contextZoneClassesIn,
} from "@/components/map/layers/dataSourceContextStyle";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { useMap } from "@/integration-api/map/MapContext";
import { SEARCH_BAR_CLEARANCE } from "@/lib/layout";
import { type RentalArea, useDataSourceAreas } from "@/lib/useDataSourceAreas";
import { useMobileSheet } from "../sheet/sheetState";

const ZONES = {
  no_ride: ["contextNoRide", BlockIcon],
  no_parking: ["contextNoParking", WrongLocationOutlinedIcon],
  no_start: ["contextNoStart", LocationOffOutlinedIcon],
  parking_hub: ["contextStationParking", LocalParkingIcon],
  slow_zone: ["contextSlowZone", SpeedIcon],
  station_area: ["contextStationArea", GarageOutlinedIcon],
} as const satisfies Record<ContextZoneClass, readonly [string, typeof BlockIcon]>;

function AreaRules({ area }: { area: RentalArea }) {
  const t = useTranslations("dataSources");
  const { fitBounds } = useMap();
  const { snapTo, inSheet } = useMobileSheet();
  const { properties: p } = area;
  const permission = (value: unknown) =>
    value === true ? t("yes") : value === false ? t("no") : t("contextUnknown");
  const vehicles = Array.isArray(p.formFactors)
    ? p.formFactors
        .filter((form): form is string => typeof form === "string")
        .map((form) => t("contextVehicle", { form }))
    : [];
  const bounds = area.feature && geoJsonBBox(area.geometry);
  return (
    <Box sx={{ pl: 4.5, pr: 1, pb: 1.5 }}>
      {vehicles.length > 0 && (
        <Typography variant="caption" color="textSecondary">
          {t("contextVehicles", { vehicles: vehicles.join(", ") })}
        </Typography>
      )}
      <Box
        component="dl"
        sx={{
          display: "grid",
          gridTemplateColumns: "1fr auto",
          columnGap: 1,
          rowGap: 0.5,
          m: 0,
          mt: 0.5,
          typography: "body2",
          "& dt": { color: "text.secondary" },
          "& dd": { m: 0, textAlign: "right", fontWeight: 500 },
        }}
      >
        <dt>{t("contextRideStart")}</dt>
        <dd>{permission(p.rideStartAllowed)}</dd>
        <dt>{t("contextRideEnd")}</dt>
        <dd>
          {p.stationParking === true && p.rideEndAllowed === true
            ? t("contextStationsOnly")
            : permission(p.rideEndAllowed)}
        </dd>
        <dt>{t("contextRideThrough")}</dt>
        <dd>{permission(p.rideThroughAllowed)}</dd>
      </Box>
      {typeof p.maximumSpeedKph === "number" && p.maximumSpeedKph > 0 && (
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {t("contextMaximumSpeed", { speed: p.maximumSpeedKph })}
        </Typography>
      )}
      {bounds && (
        <Button
          size="small"
          startIcon={<MapOutlinedIcon />}
          sx={{ mt: 0.75 }}
          onClick={() => {
            useDataSourceStore.getState().setAreasVisible(true);
            if (inSheet) snapTo("peek");
            fitBounds(
              [
                [bounds[0], bounds[1]],
                [bounds[2], bounds[3]],
              ],
              48,
              { maxZoom: 17 },
            );
          }}
        >
          {t("contextShowArea")}
        </Button>
      )}
    </Box>
  );
}

function AreaRow({
  area,
  zone,
  source,
}: {
  area: RentalArea;
  zone: ContextZoneClass;
  source: string;
}) {
  const t = useTranslations("dataSources");
  const { id, properties: p } = area;
  const inspected = useDataSourceStore((s) => s.inspectedArea);
  const expanded = inspected?.id === id;
  const { inSheet, snapTo } = useMobileSheet();
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded || !inspected?.fromMap) return;
    if (inSheet) snapTo("mid");
    // Reveal the full rule without moving an already-visible selection.
    row.current?.scrollIntoView?.({ block: "nearest" });
    useDataSourceStore.getState().inspectArea(id);
  }, [expanded, inspected, inSheet, snapTo, id]);
  const [label, Icon] = ZONES[zone];
  const colors = CONTEXT_ZONE_STYLES[zone];
  const stationId = zone === "station_area" && typeof p.stationId === "string" ? p.stationId : null;
  // Feed export names (dates, internal codes and filenames) are not place names.
  const location = stationId
    ? p.stationName
    : typeof p.zoneName === "string" && !/_|^\d{8}|\.(geo)?json$/i.test(p.zoneName)
      ? p.zoneName.trim()
      : "";
  const subtitle = [p.providerName, location, !area.feature && t("contextEntireView")].filter(
    (value): value is string =>
      typeof value === "string" && value.trim() !== "" && value !== t(label),
  );
  return (
    <Box ref={row} sx={{ scrollMarginTop: inSheet ? 0 : SEARCH_BAR_CLEARANCE }}>
      <ButtonBase
        aria-expanded={stationId ? undefined : expanded}
        onClick={() => {
          const store = useDataSourceStore.getState();
          if (stationId) {
            store.selectItem(source, stationId);
            useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
          } else store.inspectArea(expanded ? null : id);
        }}
        sx={{
          width: "100%",
          gap: 1.5,
          py: 1,
          textAlign: "left",
          justifyContent: "flex-start",
          borderRadius: 1,
          "&:hover": { bgcolor: "action.hover" },
          "&.Mui-focusVisible": { outline: "2px solid", outlineColor: "primary.main" },
        }}
      >
        <Icon
          sx={(theme) => ({
            color: colors.light,
            ...theme.applyStyles("dark", { color: colors.dark }),
          })}
        />
        <Box component="span" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
          <Typography component="span" variant="body2" sx={{ fontWeight: 500, display: "block" }}>
            {t(label)}
          </Typography>
          {subtitle.length > 0 && (
            <Typography component="span" variant="caption" color="textSecondary">
              {[...new Set(subtitle)].join(" · ")}
            </Typography>
          )}
        </Box>
        {stationId ? (
          <ChevronRightIcon color="action" fontSize="small" />
        ) : expanded ? (
          <ExpandLessIcon color="action" fontSize="small" />
        ) : (
          <ExpandMoreIcon color="action" fontSize="small" />
        )}
      </ButtonBase>
      {expanded && <AreaRules area={area} />}
    </Box>
  );
}

export function RentalAreas({
  source,
  results,
  serverFilters,
}: {
  source: string;
  results: DataSourceResult[];
  serverFilters: Record<string, unknown>;
}) {
  const t = useTranslations("dataSources");
  const tc = useTranslations("common");
  const { areas, isError, isFetching, refetch } = useDataSourceAreas(
    source,
    results,
    serverFilters,
  );
  const visible = useDataSourceStore((s) => s.areasVisible);
  const setVisible = useDataSourceStore((s) => s.setAreasVisible);
  const inspected = useDataSourceStore((s) => s.inspectedArea);
  const [showAll, setShowAll] = useState(false);
  const classes = contextZoneClassesIn(areas);
  if (!classes.length)
    return isError ? (
      <Box sx={{ mb: 2 }}>
        <ResultNotice
          tone="info"
          pending={isFetching}
          action={{ kind: "retry", label: tc("retry"), onClick: () => void refetch() }}
        >
          {t("contextUnavailable")}
        </ResultNotice>
      </Box>
    ) : null;
  // Keep the key compact in dense cities, with one example of every rule
  // and the selected zone always within reach.
  const rows = classes.flatMap((zone) => {
    const matches = areas.filter((area) => area.properties.zoneClass === zone);
    const selected = matches.find((area) => area.id === inspected?.id);
    return (showAll ? matches : [selected ?? matches[0]]).flatMap((area) =>
      area ? [{ area, zone }] : [],
    );
  });
  return (
    <Box component="section" aria-label={t("contextLegend")} sx={{ mb: 1.5 }}>
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <Typography component="h2" variant="body2" sx={{ fontWeight: 600 }}>
          {t("contextLegend")}
        </Typography>
        {areas.some((area) => area.feature) && (
          <Switch
            size="small"
            checked={visible}
            onChange={(_, checked) => setVisible(checked)}
            slotProps={{ input: { "aria-label": t("contextShowAreas") } }}
          />
        )}
      </Box>
      {rows.map(({ area, zone }) => (
        <AreaRow key={area.id} source={source} area={area} zone={zone} />
      ))}
      {areas.length > classes.length && (
        <Button size="small" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? tc("showLess") : t("contextShowAll", { count: areas.length })}
        </Button>
      )}
      <AttributionStrip
        variant="plain"
        attributions={contributorsForRecords(rows.map((row) => row.area))}
      />
    </Box>
  );
}
