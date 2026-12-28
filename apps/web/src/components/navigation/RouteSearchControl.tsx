"use client";

import AddLocationAltIcon from "@mui/icons-material/AddLocationAlt";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import CloseIcon from "@mui/icons-material/Close";
import MyLocationIcon from "@mui/icons-material/MyLocation";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import List from "@mui/material/List";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Paper from "@mui/material/Paper";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  type AlongRoutePoi,
  type BrandSummary,
  type CategoryPlace,
  formatMeasurementDistance,
  geoJsonBBox,
  MAX_DIRECTIONS_WAYPOINTS,
  stationPlugs,
  travellerPosition,
  useBrandSuggest,
  useDebounce,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { MapMovementEvent } from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { useDataSourceI18nResolver } from "@/components/panels/place/useDataSourceI18nResolver";
import { BrandLogo } from "@/components/search/BrandLogo";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { useMapOptional } from "@/integration-api/map/MapContext";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { FUEL_SOURCE_ID } from "@/lib/fuel/fuelGrades";
import { NAV_CHROME_INSET, NAV_CHROME_TOP } from "@/lib/layout";
import { useRouteSearchStore } from "@/lib/navigation/routeSearchStore";
import { routeStopCopy } from "@/lib/navigation/routeStopCopy";
import { routeSearchQueryFor, useRouteSearch } from "@/lib/navigation/useRouteSearch";
import { plugFields, useStationText } from "@/lib/useStationText";
import { RouteSearchResultsLayer } from "./RouteSearchResultsLayer";
import {
  RouteSearchGlyph as Glyph,
  PLACE_ICON_PATH,
  routeSearchCategories,
} from "./routeSearchCategories";
import { routeStopFuelPriceCredits, routeStopFuelPriceText } from "./routeStopFuelPrice";

/**
 * "Search along route" picker sheet, result pins and POI card. The entry button
 * lives in the map control stack (see {@link MapControls}); this component reacts
 * to {@link useRouteSearchStore}. Choosing a category, or a specific chain from
 * the brand suggestions below the category grid, drops POI pins along the
 * route ahead (each with an estimated detour); tapping one offers to add it as
 * a stop, which re-plans the trip. Reuses the Explore category search
 * (`useCategorySearch`) and, for a brand, the same filter search the Explore
 * panel uses — both via {@link useRouteSearch}.
 */
export function RouteSearchControl() {
  const t = useTranslations("navigation");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const mapCtx = useMapOptional();
  const open = useRouteSearchStore((s) => s.open);
  const categoryKey = useRouteSearchStore((s) => s.categoryKey);
  const brand = useRouteSearchStore((s) => s.brand);
  const closePicker = useRouteSearchStore((s) => s.closePicker);
  const setCategoryKey = useRouteSearchStore((s) => s.setCategoryKey);
  const setBrand = useRouteSearchStore((s) => s.setBrand);
  const resetStore = useRouteSearchStore((s) => s.reset);
  const setCameraMode = useNavigationStore((s) => s.setCameraMode);
  const atLimit = useNavigationStore(
    (s) => (s.journey?.waypoints.length ?? 0) >= MAX_DIRECTIONS_WAYPOINTS,
  );
  const categories = routeSearchCategories(useNavigationStore((s) => s.mode));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addFailed, setAddFailed] = useState(false);
  const selectionIntent = useRef(0);
  const [brandQuery, setBrandQuery] = useState("");
  const brandLabelId = useId();
  const debouncedBrandQuery = useDebounce(brandQuery, 200);
  const { data: brandSuggestData } = useBrandSuggest(debouncedBrandQuery);
  const brandMatches = brandSuggestData?.matches ?? [];

  const category = categories.find((c) => c.key === categoryKey) ?? null;
  // A stable identity for whichever selection is active, used to gate the
  // result layer and the center/clear/card chrome below; `brand:<qid>` keeps
  // the pin-image cache in RouteSearchResultsLayer keyed per chain.
  const activeKey = category?.key ?? (brand ? `brand:${brand.qid}` : null);
  const activeIconPath = category?.iconPath ?? PLACE_ICON_PATH;
  const query = category
    ? routeSearchQueryFor({ category: category.key })
    : brand
      ? routeSearchQueryFor({ brand })
      : null;
  const { results, isLoading, fuelPrices, addStop, cancelAddStop } = useRouteSearch(query);
  const resolveFuel = useDataSourceI18nResolver(FUEL_SOURCE_ID);
  const station = useStationText();
  const selected = results.find((poi) => poi.place.id === selectedId) ?? null;
  const copy = selected ? routeStopCopy(selected) : null;
  const selectedPrice = selected ? fuelPrices?.get(selected.place.id) : undefined;
  const priceText = routeStopFuelPriceText(selectedPrice, resolveFuel, t("rsFuelPriceUnknown"));
  const plugs = stationPlugs(selected?.place.osmTags ?? {});
  const selectedAttributions = selected
    ? snapshotContributors(
        contributorsForRecordFields(selected.place, [
          "name",
          selected.detour?.access.kind === "entrance" || selected.place.routingEntrance
            ? "routingEntrance"
            : "coordinates",
          ...plugFields(plugs),
        ]),
        selected.detour?.kind === "network"
          ? contributorsForRecordFields(selected.detour, ["seconds", "meters"])
          : [],
        routeStopFuelPriceCredits(selectedPrice),
      )
    : [];
  // A new search or route must retire any pending selection in this sheet.
  const route = useNavigationStore((s) => s.tripPlanId);
  const session = useNavigationStore((s) => s.tripSessionId);
  useEffect(() => {
    void activeKey;
    void route;
    void session;
    selectionIntent.current++;
    setSelectedId(null);
    setAdding(false);
    setAddFailed(false);
    cancelAddStop();
  }, [activeKey, route, session, cancelAddStop]);
  // The search belongs to this navigation; the next one starts without it.
  useEffect(() => resetStore, [resetStore]);
  const selectedTarget = selected?.place.routingEntrance ?? selected?.place.coordinates;
  const targetLng = selectedTarget?.[0];
  const targetLat = selectedTarget?.[1];
  useEffect(() => {
    void targetLng;
    void targetLat;
    selectionIntent.current++;
    cancelAddStop();
    setAdding(false);
    setAddFailed(false);
  }, [targetLng, targetLat, cancelAddStop]);

  const handleSelectBrand = (b: BrandSummary) => {
    setBrand(b);
    setBrandQuery("");
  };

  /** Frame the POIs (plus the current position) in the current top-down view. */
  const fitToResults = () => {
    const coords = results.map((r) => r.place.coordinates);
    const { progress } = useNavigationStore.getState();
    if (progress) coords.push(travellerPosition(progress));
    const anchor = coords[0];
    if (!anchor) return;
    // Keep nearby stops and the traveller in one world copy, even across ±180°.
    const coordinates = coords.map(([lng, lat]) => [
      lng + 360 * Math.round((anchor[0] - lng) / 360),
      lat,
    ]);
    const box = geoJsonBBox({ type: "MultiPoint", coordinates });
    if (box) {
      // North-up and level again, not "wherever the reset ease has reached":
      // cached results can arrive while it is still running, and this framing
      // stops it where it stands — so the view it was heading for has to be
      // asked for here too.
      mapCtx?.fitBounds(
        [
          [box[0], box[1]],
          [box[2], box[3]],
        ],
        80,
        { bearing: 0, pitch: 0 },
      );
    }
  };

  // While searching, leave the 3D follow camera for a north-up, top-down
  // overview so the spread of POIs along the route is visible; restore follow
  // (which re-tilts and resumes tracking) when the search is cleared.
  const searching = activeKey !== null;
  const fittedRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: run on enter/exit of search only.
  useEffect(() => {
    if (!searching) return;
    fittedRef.current = false;
    setCameraMode("overview");
    mapCtx?.resetBearing(); // ease bearing + pitch to 0 (north-up, top-down)
    return () => setCameraMode("follow");
  }, [searching]);

  // A gesture takes control even if the second area hasn't answered yet.
  // Ignore the north-up transition we started above.
  useEffect(() => {
    const map = mapCtx?.mapRef.current;
    if (!searching || !map || fittedRef.current) return;
    const movement = map.on("movestart", ({ originalEvent }) => {
      if (originalEvent) fittedRef.current = true;
    });
    // Zoom buttons have no originalEvent. Center uses a camera request and
    // should still frame the full set when the remaining results arrive.
    const zoom = map.on("zoomstart", (event: MapMovementEvent & { cameraRequest?: boolean }) => {
      if (!event.cameraRequest) fittedRef.current = true;
    });
    return () => {
      movement.unsubscribe();
      zoom.unsubscribe();
    };
  }, [mapCtx, searching]);

  // Frame the results once they arrive for this search (not on every position
  // update, which would keep yanking the camera while the user pans).
  // biome-ignore lint/correctness/useExhaustiveDependencies: fit once per search session.
  useEffect(() => {
    if (searching && !isLoading && !fittedRef.current && results.length > 0) {
      fittedRef.current = true;
      fitToResults();
    }
  }, [searching, isLoading, results]);

  const reset = () => {
    selectionIntent.current++;
    cancelAddStop();
    resetStore();
    setSelectedId(null);
    setAdding(false);
    setAddFailed(false);
    setBrandQuery("");
  };

  const handleSelect = (poi: AlongRoutePoi<CategoryPlace>) => {
    // A later search response must not reframe the map over this selection.
    fittedRef.current = true;
    selectionIntent.current++;
    cancelAddStop();
    setSelectedId(poi.place.id);
    setAdding(false);
    setAddFailed(false);
    mapCtx?.flyTo(poi.place.coordinates, 15);
  };

  const handleCenter = () => {
    fitToResults();
  };

  const handleAdd = async () => {
    if (!selected) return;
    const intent = ++selectionIntent.current;
    setAddFailed(false);
    setAdding(true);
    const ok = await addStop(selected.place);
    // Success means this selection committed. Its route change also retires
    // the card's intent, so complete search before guarding stale failures.
    if (ok) {
      reset();
      return;
    }
    if (intent !== selectionIntent.current) return;
    setAdding(false);
    setAddFailed(true);
  };

  const renderSelectedHeading = (mark: ReactNode, credits?: ReactNode) =>
    selected && (
      <>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, mb: 1.5 }}>
          <Box
            sx={{
              width: 40,
              height: 40,
              borderRadius: RADIUS.full,
              bgcolor: brand ? "background.paper" : BRAND,
              border: brand ? "1px solid" : "none",
              borderColor: "divider",
              color: brand ? "text.primary" : "primary.contrastText",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            {mark}
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }} noWrap>
              {selected.place.name}
            </Typography>
            <Typography variant="body2" sx={{ color: "text.secondary" }} aria-live="polite">
              {copy && t(copy.key, copy.values)}
            </Typography>
            {selected.detour?.kind === "network" && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {t("rsDetourDistance", {
                  distance: formatMeasurementDistance(selected.detour.meters, units, locale),
                })}
              </Typography>
            )}
            {priceText && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {priceText}
              </Typography>
            )}
            {plugs.length > 0 && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {station.plugsSummary(plugs)}
              </Typography>
            )}
          </Box>
        </Box>
        {credits && (
          <Box sx={{ mb: 1.5, color: "text.secondary", typography: "caption" }}>{credits}</Box>
        )}
      </>
    );

  return (
    <>
      {/* Result pins stay rendered whenever a category or brand is active. */}
      {activeKey && (
        <RouteSearchResultsLayer
          results={results}
          iconPath={activeIconPath}
          categoryKey={activeKey}
          brandQid={brand?.qid}
          onSelect={handleSelect}
        />
      )}

      {/* Category picker sheet at the top (over the maneuver banner while open);
          the POI card and center/clear controls stay at the bottom. */}
      {open && (
        <Paper
          elevation={8}
          sx={{
            pointerEvents: "auto",
            position: "fixed",
            left: "50%",
            transform: "translateX(-50%)",
            top: NAV_CHROME_TOP,
            width: { xs: `calc(100% - ${2 * NAV_CHROME_INSET}px)`, sm: 480 },
            borderRadius: RADIUS.surface,
            zIndex: 1350,
            p: 2,
          }}
        >
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1.5 }}>
            <IconButton
              size="small"
              onClick={() => {
                closePicker();
                setBrandQuery("");
              }}
              aria-label={t("rsCancel")}
            >
              <ArrowBackIcon fontSize="small" />
            </IconButton>
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
              {t("searchAlongRoute")}
            </Typography>
          </Box>
          <Box sx={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 1 }}>
            {categories.map((c) => (
              <Box
                key={c.key}
                component="button"
                type="button"
                onClick={() => setCategoryKey(c.key)}
                sx={{
                  cursor: "pointer",
                  border: "1px solid",
                  borderColor: "divider",
                  bgcolor: "background.paper",
                  borderRadius: RADIUS.surface,
                  py: 1.5,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 0.5,
                  color: BRAND,
                  "&:hover": { bgcolor: "action.hover" },
                }}
              >
                <Glyph path={c.iconPath} />
                <Typography variant="caption" sx={{ fontWeight: 600, color: "text.primary" }}>
                  {t(c.labelKey)}
                </Typography>
              </Box>
            ))}
          </Box>

          <Divider sx={{ my: 1.5 }} />
          <Typography
            id={brandLabelId}
            variant="caption"
            sx={{ color: "text.secondary", display: "block", mb: 0.5 }}
          >
            {t("rsBrandLabel")}
          </Typography>
          <TextField
            size="small"
            fullWidth
            placeholder={t("rsBrandPlaceholder")}
            slotProps={{ htmlInput: { "aria-labelledby": brandLabelId } }}
            value={brandQuery}
            onChange={(e) => setBrandQuery(e.target.value)}
          />
          {brandMatches.length > 0 && (
            <List dense sx={{ mt: 0.5, maxHeight: 240, overflowY: "auto" }}>
              {brandMatches.map((b) => (
                <BrandLogo
                  key={b.qid}
                  brand={b}
                  size={20}
                  render={({ mark, credits }) => (
                    <li>
                      <ListItemButton
                        onClick={() => handleSelectBrand(b)}
                        sx={{ borderRadius: RADIUS.field }}
                      >
                        <ListItemIcon sx={{ minWidth: 32 }}>{mark}</ListItemIcon>
                        <ListItemText primary={b.name} secondary={b.description} />
                      </ListItemButton>
                      {credits && (
                        <Box sx={{ px: 2, pb: 1, color: "text.secondary", typography: "caption" }}>
                          {credits}
                        </Box>
                      )}
                    </li>
                  )}
                />
              ))}
            </List>
          )}
        </Paper>
      )}

      {/* Center / Clear controls while showing results (no POI selected). */}
      {activeKey && !open && !selected && (
        <Box
          sx={{
            pointerEvents: "auto",
            position: "fixed",
            left: "50%",
            transform: "translateX(-50%)",
            bottom: "calc(var(--omx-safe-bottom) + 180px)",
            display: "flex",
            gap: 1,
            zIndex: 1350,
          }}
        >
          <Button
            variant="contained"
            color="inherit"
            startIcon={isLoading ? <CircularProgress size={16} /> : <MyLocationIcon />}
            onClick={handleCenter}
            sx={{ bgcolor: "background.paper", color: BRAND }}
          >
            {t("rsCenter")}
          </Button>
          <Button
            variant="contained"
            color="inherit"
            startIcon={<CloseIcon />}
            onClick={reset}
            sx={{ bgcolor: "background.paper", color: "text.primary" }}
          >
            {t("rsClear")}
          </Button>
        </Box>
      )}

      {/* Selected POI card. */}
      {activeKey && !open && selected && (
        <Paper
          elevation={8}
          sx={{
            pointerEvents: "auto",
            position: "fixed",
            left: "50%",
            transform: "translateX(-50%)",
            bottom: `calc(var(--omx-safe-bottom) + ${NAV_CHROME_INSET}px)`,
            width: { xs: `calc(100% - ${2 * NAV_CHROME_INSET}px)`, sm: 420 },
            borderRadius: RADIUS.surface,
            zIndex: 1350,
            p: 2,
          }}
        >
          {brand ? (
            <BrandLogo
              brand={brand}
              size={28}
              render={({ mark, credits }) => renderSelectedHeading(mark, credits)}
            />
          ) : (
            renderSelectedHeading(<Glyph path={activeIconPath} size={22} />)
          )}
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1.5 }}>
            {t(
              selected.detour?.access.kind === "entrance" || selected.place.routingEntrance
                ? "rsDetourEntrance"
                : "rsDetourCoordinate",
            )}
          </Typography>
          <AttributionStrip attributions={selectedAttributions} variant="plain" />
          {atLimit && (
            <Typography variant="body2" sx={{ color: "text.secondary", mb: 1 }}>
              {t("rsPlanStopLimit")}
            </Typography>
          )}
          {addFailed && !atLimit && (
            <Typography role="alert" color="error" variant="body2" sx={{ mb: 1 }}>
              {t("rsAddFailed")}
            </Typography>
          )}
          <Box sx={{ display: "flex", gap: 1, justifyContent: "flex-end" }}>
            <Button
              onClick={() => {
                selectionIntent.current++;
                cancelAddStop();
                setSelectedId(null);
                setAdding(false);
                setAddFailed(false);
              }}
              color="inherit"
            >
              {t("rsCancel")}
            </Button>
            <Button
              variant="contained"
              startIcon={
                adding ? <CircularProgress size={16} color="inherit" /> : <AddLocationAltIcon />
              }
              disabled={atLimit || adding || selected.detour?.kind === "unreachable"}
              onClick={handleAdd}
            >
              {t("rsAdd")}
            </Button>
          </Box>
        </Paper>
      )}
    </>
  );
}
