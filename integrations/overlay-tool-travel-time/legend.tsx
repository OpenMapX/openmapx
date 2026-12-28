"use client";

import CloseIcon from "@mui/icons-material/Close";
import DirectionsBikeIcon from "@mui/icons-material/DirectionsBike";
import DirectionsCarIcon from "@mui/icons-material/DirectionsCar";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import MyLocationIcon from "@mui/icons-material/MyLocation";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Switch from "@mui/material/Switch";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import {
  type LngLat,
  TRANSIT_WALK_PROFILE,
  type TransitIsochroneRequest,
  type TransitReachabilitySurfaceRequest,
  useIsochrone,
  useTransitIsochrone,
  useTransitReachability,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { FilterChip } from "@/integration-api/components/FilterChip";
import { downloadFile } from "@/integration-api/runtime/downloadFile";
import { RADIUS } from "@/integration-api/runtime/theme";
import { transitIsochroneFile, transitIsochroneFilename } from "./export-geojson";
import {
  resolveTravelTimeBackend,
  TRAVEL_TIME_PRESETS,
  type TransitSurfaceKind,
  type TravelTimeMode,
  useTravelTimeStore,
} from "./store";

function formatPresetLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m}`;
}

export function TravelTimeToolbar() {
  const active = useTravelTimeStore((s) => s.isActive);
  return active ? <TravelTimeControls /> : null;
}

function TravelTimeControls() {
  const t = useTranslations("travelTime");
  const origin = useTravelTimeStore((s) => s.origin);
  const mode = useTravelTimeStore((s) => s.mode);
  const selectedMinutes = useTravelTimeStore((s) => s.selectedMinutes);
  const anchored = useTravelTimeStore((s) => s.anchored);
  const onlyWithinReach = useTravelTimeStore((s) => s.onlyWithinReach);
  const queryTime = useTravelTimeStore((s) => s.queryTime);
  const showTransitStops = useTravelTimeStore((s) => s.showTransitStops);
  const transitFieldUnsupported = useTravelTimeStore((s) => s.transitFieldUnsupported);
  const transitFilterState = useTravelTimeStore((s) => s.transitFilterState);
  const transitSurfaceKind = useTravelTimeStore((s) => s.transitSurfaceKind);
  const transitPolygonBbox = useTravelTimeStore((s) => s.transitPolygonBbox);
  const setTransitSurfaceKind = useTravelTimeStore((s) => s.setTransitSurfaceKind);
  const requestTransitPolygons = useTravelTimeStore((s) => s.requestTransitPolygons);
  const setMode = useTravelTimeStore((s) => s.setMode);
  const toggleMinutes = useTravelTimeStore((s) => s.toggleMinutes);
  const setOrigin = useTravelTimeStore((s) => s.setOrigin);
  const setOnlyWithinReach = useTravelTimeStore((s) => s.setOnlyWithinReach);
  const setShowTransitStops = useTravelTimeStore((s) => s.setShowTransitStops);
  const setShowWholeArea = useTravelTimeStore((s) => s.setShowWholeArea);
  const deactivate = useTravelTimeStore((s) => s.deactivate);

  const backend = resolveTravelTimeBackend(mode);
  const isTransit = backend.kind === "transit-reachability";
  const { isFetching: isochroneFetching } = useIsochrone({
    origin,
    mode: backend.kind === "street-isochrone" ? backend.mode : "walking",
    contourMinutes: selectedMinutes,
    enabled: !isTransit,
  });
  const transitRequest = useMemo<TransitReachabilitySurfaceRequest | null>(() => {
    if (!origin || !queryTime || !isTransit || selectedMinutes.length === 0) return null;
    return {
      origin: { lng: origin[0], lat: origin[1] },
      queryTime,
      direction: "depart-at",
      thresholdsMinutes: [Math.max(...selectedMinutes)],
      walkProfileId: TRANSIT_WALK_PROFILE.id,
    };
  }, [isTransit, origin, queryTime, selectedMinutes]);
  const { data: transitSurface, isFetching: reachFetching } = useTransitReachability(
    transitRequest,
    isTransit,
  );
  const showPolygons = isTransit && transitSurfaceKind === "polygons";
  // Mirrors the map layer's request so react-query serves both from one fetch.
  const isochroneRequest = useMemo<TransitIsochroneRequest | null>(() => {
    if (!origin || !queryTime || !showPolygons || !transitPolygonBbox) return null;
    if (selectedMinutes.length === 0) return null;
    return {
      origin: { lng: origin[0], lat: origin[1] },
      queryTime,
      direction: "depart-at",
      thresholdsMinutes: [...selectedMinutes].sort((a, b) => a - b),
      walkProfileId: TRANSIT_WALK_PROFILE.id,
      bbox: transitPolygonBbox,
    };
  }, [origin, queryTime, selectedMinutes, showPolygons, transitPolygonBbox]);
  const {
    data: transitIsochrone,
    isFetching: isochroneSampling,
    error: isochroneError,
  } = useTransitIsochrone(isochroneRequest, showPolygons);

  const isFetching = isTransit ? reachFetching : isochroneFetching;
  const polygonsSupported = transitSurface?.capabilities.exportableIsochrones === true;

  const presets = TRAVEL_TIME_PRESETS[mode];

  const handleMyLocation = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lngLat: LngLat = [pos.coords.longitude, pos.coords.latitude];
        setOrigin(lngLat);
        setShowWholeArea(true);
      },
      () => {},
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  };

  return (
    <Paper
      elevation={3}
      sx={{
        px: 1.5,
        py: 1,
        borderRadius: RADIUS.card,
        display: "flex",
        flexDirection: "column",
        gap: 1,
        maxWidth: { xs: "calc(100vw - 24px)", sm: 480 },
      }}
    >
      {/* Top row: mode + my location + status + close */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
        <ToggleButtonGroup
          sx={{ flexWrap: "wrap", maxWidth: "100%" }}
          value={mode}
          exclusive
          size="small"
          onChange={(_, v: TravelTimeMode | null) => {
            if (!v) return;
            setMode(v);
            setShowWholeArea(true);
          }}
        >
          <ToggleButton value="driving" aria-label={t("driving")}>
            <Tooltip title={t("driving")}>
              <DirectionsCarIcon fontSize="small" />
            </Tooltip>
          </ToggleButton>
          <ToggleButton value="walking" aria-label={t("walking")}>
            <Tooltip title={t("walking")}>
              <DirectionsWalkIcon fontSize="small" />
            </Tooltip>
          </ToggleButton>
          <ToggleButton value="cycling" aria-label={t("cycling")}>
            <Tooltip title={t("cycling")}>
              <DirectionsBikeIcon fontSize="small" />
            </Tooltip>
          </ToggleButton>
          <ToggleButton value="transit" aria-label={t("transit")}>
            <Tooltip title={t("transit")}>
              <DirectionsTransitIcon fontSize="small" />
            </Tooltip>
          </ToggleButton>
        </ToggleButtonGroup>

        <Tooltip title={t("myLocation")}>
          <IconButton size="small" onClick={handleMyLocation} aria-label={t("myLocation")}>
            <MyLocationIcon fontSize="small" />
          </IconButton>
        </Tooltip>

        <Box sx={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
          {isFetching ? (
            <CircularProgress size={16} />
          ) : (
            <Typography
              component="p"
              variant="caption"
              sx={{ color: "text.secondary", textAlign: "center" }}
            >
              {origin ? t("dragToMove") : t("clickToPlace")}
            </Typography>
          )}
        </Box>

        <Tooltip title={t("close")}>
          <IconButton size="small" onClick={deactivate} aria-label={t("close")}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </Box>

      <Divider />

      {/* Bottom row: time preset chips */}
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, justifyContent: "center" }}>
        {presets.map((minutes) => {
          const selected = selectedMinutes.includes(minutes);
          return (
            <FilterChip
              key={minutes}
              label={formatPresetLabel(minutes)}
              size="small"
              selected={selected}
              onClick={() => {
                toggleMinutes(minutes);
                setShowWholeArea(true);
              }}
            />
          );
        })}
      </Box>

      {isTransit && (
        <>
          <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
            {t("estimatedSurface", {
              speed: TRANSIT_WALK_PROFILE.speedMetresPerSecond,
              minutes: TRANSIT_WALK_PROFILE.egressSeconds / 60,
            })}
          </Typography>
          {transitFieldUnsupported && !showPolygons && (
            <Typography
              role="status"
              component="p"
              variant="caption"
              sx={{ color: "warning.main" }}
            >
              {t("fieldFallback")}
            </Typography>
          )}

          {polygonsSupported && (
            <>
              <ToggleButtonGroup
                value={transitSurfaceKind}
                exclusive
                size="small"
                onChange={(_, v: TransitSurfaceKind | null) => {
                  if (v) setTransitSurfaceKind(v);
                }}
                sx={{ alignSelf: "flex-start", flexWrap: "wrap" }}
              >
                <ToggleButton value="estimated">{t("surfaceKindEstimated")}</ToggleButton>
                <ToggleButton value="polygons">{t("surfaceKindPolygons")}</ToggleButton>
              </ToggleButtonGroup>

              {showPolygons && (
                <>
                  <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                    {t("polygonAccuracy")}
                  </Typography>
                  <Box sx={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap" }}>
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={isochroneSampling || !origin}
                      onClick={requestTransitPolygons}
                    >
                      {isochroneSampling ? t("generatingPolygons") : t("generatePolygons")}
                    </Button>
                    {transitIsochrone && !isochroneSampling && (
                      <Button
                        size="small"
                        variant="text"
                        onClick={() =>
                          void downloadFile(
                            transitIsochroneFile(transitIsochrone.featureCollection),
                            transitIsochroneFilename(transitIsochrone.queryTime),
                          )
                        }
                      >
                        {t("downloadGeoJson")}
                      </Button>
                    )}
                  </Box>
                  <Typography
                    aria-live="polite"
                    component="p"
                    variant="caption"
                    sx={{ color: "text.secondary" }}
                  >
                    {isochroneSampling
                      ? t("polygonStatusSampling")
                      : isochroneError
                        ? t("polygonFailed")
                        : transitIsochrone
                          ? t("polygonStatusReady", {
                              samples: transitIsochrone.sampling.sampleCount,
                              metres: Math.round(transitIsochrone.sampling.resolutionMetres),
                            })
                          : t("polygonStatusIdle")}
                  </Typography>
                  {transitIsochrone?.sampling.clippedToBbox && (
                    <Typography component="p" variant="caption" sx={{ color: "warning.main" }}>
                      {t("polygonClipped")}
                    </Typography>
                  )}
                </>
              )}
            </>
          )}
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={showTransitStops}
                onChange={(e) => setShowTransitStops(e.target.checked)}
              />
            }
            label={
              <Typography component="p" variant="caption">
                {t("showTransitStops")}
              </Typography>
            }
            sx={{ m: 0, alignSelf: "flex-start" }}
          />
        </>
      )}

      {anchored && (
        <>
          <Divider />
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={onlyWithinReach}
                disabled={
                  isTransit &&
                  transitSurface !== undefined &&
                  !transitSurface.capabilities.exactPointChecks
                }
                onChange={(e) => setOnlyWithinReach(e.target.checked)}
              />
            }
            label={
              <Typography component="p" variant="caption">
                {t("onlyWithinReach")}
              </Typography>
            }
            sx={{ m: 0, alignSelf: "flex-start" }}
          />
          {isTransit && transitSurface && !transitSurface.capabilities.exactPointChecks && (
            <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
              {t("exactFilterUnavailable")}
            </Typography>
          )}
          {isTransit && onlyWithinReach && (
            <Typography
              aria-live="polite"
              component="p"
              variant="caption"
              sx={{ color: "text.secondary" }}
            >
              {t(`filterState.${transitFilterState}`)}
            </Typography>
          )}
        </>
      )}
    </Paper>
  );
}
