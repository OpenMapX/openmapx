"use client";

import AddLocationAltIcon from "@mui/icons-material/AddLocationAlt";
import StorefrontIcon from "@mui/icons-material/Storefront";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import LinearProgress from "@mui/material/LinearProgress";
import List from "@mui/material/List";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  type AlongRoutePoi,
  type BrandSummary,
  type CategoryPlace,
  categoryPlaceToPlace,
  type DirectionsQueryParams,
  formatOverviewDistance,
  MAX_DIRECTIONS_WAYPOINTS,
  type Route,
  routeFingerprint,
  routeStopInsertIndex,
  stationPlugs,
  useBrandSuggest,
  useDebounce,
  useDirectionsStore,
  waypointPlace,
} from "@openmapx/core";
import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { type ReactElement, useMemo, useRef, useState } from "react";
import { RouteSearchResultsLayer } from "@/components/navigation/RouteSearchResultsLayer";
import {
  PLACE_ICON_PATH,
  RouteSearchGlyph,
  routeSearchCategories,
} from "@/components/navigation/routeSearchCategories";
import {
  routeStopFuelPriceCredits,
  routeStopFuelPriceText,
} from "@/components/navigation/routeStopFuelPrice";
import { useDataSourceI18nResolver } from "@/components/panels/place/useDataSourceI18nResolver";
import { useMobileSheet } from "@/components/panels/sheet/sheetState";
import { BrandLogo } from "@/components/search/BrandLogo";
import { floatingChipSx } from "@/components/search/floatingChipSx";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { useMapOptional } from "@/integration-api/map/MapContext";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { FUEL_SOURCE_ID } from "@/lib/fuel/fuelGrades";
import { hasRouteModifier, plannedStopIntent } from "@/lib/navigation/plannedStopIntent";
import { routeStopCopy } from "@/lib/navigation/routeStopCopy";
import {
  usePlannedRouteSearch,
  usePlannedStopDetour,
} from "@/lib/navigation/usePlannedRouteSearch";
import { routeSearchQueryFor } from "@/lib/navigation/useRouteSearch";
import { plugFields, useStationText } from "@/lib/useStationText";
import { placedCoordinates } from "./directionsRequests";
import { useScrollSelectedRouteStop } from "./useScrollSelectedRouteStop";

/** Rows shown at first and added by each "Show more". */
const PAGE_SIZE = 20;
const METERS_PER_MILE = 1609.34;

type Units = "metric" | "imperial";

function formatRoundDistance(meters: number, units: Units, locale: string): string {
  const value = units === "imperial" ? meters / METERS_PER_MILE : meters / 1000;
  return `${new Intl.NumberFormat(locale).format(Math.round(value))} ${units === "imperial" ? "mi" : "km"}`;
}

/**
 * A chip icon in the same wrapper the Explore category chips use: the wrapper
 * takes the chip's icon class (and its spacing), a bare SVG would not.
 */
function chipIcon(icon: ReactElement): ReactElement {
  return (
    <Box sx={{ display: "flex", alignItems: "center", color: "inherit !important" }}>{icon}</Box>
  );
}

export interface RouteStopSearchProps {
  /** The selected route the stops are searched along. */
  route: Route;
  /** The provider that answered the displayed route. */
  provider?: string;
  /** The displayed route's request, so detours compare like with like. */
  request: Omit<DirectionsQueryParams, "waypoints">;
  units: Units;
}

/**
 * "Stops along the route" before navigation starts: pick a kind of stop or a
 * chain, browse what lies within the corridor of the selected route (in route
 * order, with pins on the map), compare one result's road detour and add it as
 * a stop. Adding inserts an ordinary waypoint, so the directions panel replans
 * exactly as it does for any edit of the waypoint list.
 */
export function RouteStopSearch({ route, provider, request, units }: RouteStopSearchProps) {
  const t = useTranslations("navigation");
  const td = useTranslations("directions");
  const tc = useTranslations("common");
  const locale = useLocale();
  const mapCtx = useMapOptional();
  const resolveFuel = useDataSourceI18nResolver(FUEL_SOURCE_ID);
  const station = useStationText();
  const { inSheet, detent, snapTo } = useMobileSheet();
  const waypoints = useDirectionsStore((s) => s.waypoints);
  const activeRouteIndex = useDirectionsStore((s) => s.activeRouteIndex);
  const insertWaypoint = useDirectionsStore((s) => s.insertWaypoint);

  const categories = routeSearchCategories(route.mode);
  const [categoryKey, setCategoryKey] = useState<string | null>(null);
  const [brand, setBrand] = useState<BrandSummary | null>(null);
  const [chainOpen, setChainOpen] = useState(false);
  const [brandQuery, setBrandQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [addFailed, setAddFailed] = useState(false);
  const [scrollRequest, setScrollRequest] = useState(0);
  const selectedRowRef = useRef<HTMLLIElement | null>(null);

  const intent = chainOpen && route.geometry.length >= 2 ? plannedStopIntent(brandQuery) : null;
  const suggestion = intent && categories.find((c) => c.key === intent.category);
  // A stop suggestion is local. Show no stale chain matches while the text changes.
  const unsupported = !suggestion && hasRouteModifier(brandQuery);
  const chainText = chainOpen && !suggestion && !unsupported ? brandQuery : "";
  const debouncedBrandQuery = useDebounce(chainText, 200);
  const showChains = chainText !== "" && chainText === debouncedBrandQuery;
  const { data: brandSuggestData } = useBrandSuggest(showChains ? chainText : "", undefined, {
    enabled: showChains,
  });
  const brandMatches = showChains ? (brandSuggestData?.matches ?? []) : [];

  // Null too after a switch to a mode of travel that does not offer the chosen kind.
  const category = categories.find((c) => c.key === categoryKey) ?? null;
  const activeKey = category?.key ?? (brand ? `brand:${brand.qid}` : null);
  const iconPath = category?.iconPath ?? PLACE_ICON_PATH;
  const query = useMemo(
    () =>
      category
        ? routeSearchQueryFor({ category: category.key })
        : brand
          ? routeSearchQueryFor({ brand })
          : null,
    [category, brand],
  );
  const search = usePlannedRouteSearch(route.geometry, query, locale, route.mode);

  const waypointCoords = useMemo(() => placedCoordinates(waypoints), [waypoints]);
  // A selection belongs to one drawn route; another alternative or a replan
  // retires it, while the chosen kind of stop stays active.
  const fingerprint = useMemo(() => routeFingerprint(route.geometry), [route.geometry]);
  const routeKey = JSON.stringify([waypointCoords, activeRouteIndex, route.distance, fingerprint]);
  const [prevRouteKey, setPrevRouteKey] = useState(routeKey);
  if (prevRouteKey !== routeKey) {
    setPrevRouteKey(routeKey);
    setSelectedId(null);
    setVisibleCount(PAGE_SIZE);
    setAddFailed(false);
  }

  const selectedBase = search.results.find((r) => r.place.id === selectedId) ?? null;
  const { detour, isPending: detourPending } = usePlannedStopDetour({
    route,
    waypoints: waypointCoords,
    candidate: selectedBase?.place ?? null,
    provider,
    request,
  });
  const selected = useMemo<AlongRoutePoi<CategoryPlace> | null>(
    () =>
      selectedBase
        ? {
            ...selectedBase,
            ...(detour ? { detour } : {}),
            ...(detourPending && !detour ? { detourPending: true } : {}),
            ...(detour?.kind === "network"
              ? { detourSeconds: detour.seconds, detourMeters: detour.meters }
              : {}),
          }
        : null,
    [selectedBase, detour, detourPending],
  );
  const pinResults = useMemo(
    () =>
      selected
        ? search.results.map((r) => (r.place.id === selected.place.id ? selected : r))
        : search.results,
    [search.results, selected],
  );

  // A pin tap brings its card into view. In a phone sheet the content only
  // scrolls once the sheet is fully open; scrolling earlier would move the
  // sheet itself and leave it short of full.
  useScrollSelectedRouteStop({ scrollRequest, inSheet, detent, rowRef: selectedRowRef });

  const clearSelection = () => {
    setSelectedId(null);
    setAddFailed(false);
  };
  const reset = () => {
    setCategoryKey(null);
    setBrand(null);
    setChainOpen(false);
    setBrandQuery("");
    setVisibleCount(PAGE_SIZE);
    clearSelection();
  };

  const chooseCategory = (key: string) => {
    const next = key === categoryKey ? null : key;
    reset();
    setCategoryKey(next);
  };
  const toggleChain = () => {
    if (brand || chainOpen) {
      reset();
      return;
    }
    reset();
    setChainOpen(true);
  };
  const chooseBrand = (b: BrandSummary) => {
    reset();
    setBrand(b);
  };

  const select = (poi: AlongRoutePoi<CategoryPlace>, fromMap: boolean) => {
    setAddFailed(false);
    if (!fromMap && poi.place.id === selectedId) {
      setSelectedId(null);
      return;
    }
    setSelectedId(poi.place.id);
    const index = search.results.findIndex((r) => r.place.id === poi.place.id);
    if (index >= visibleCount) setVisibleCount(Math.ceil((index + 1) / PAGE_SIZE) * PAGE_SIZE);
    if (fromMap) {
      if (inSheet) snapTo("full");
      setScrollRequest((n) => n + 1);
    } else {
      mapCtx?.flyTo(poi.place.coordinates, 14);
    }
  };

  const atLimit = waypoints.length >= MAX_DIRECTIONS_WAYPOINTS;
  // Every searched area failed: there is no answer, not an empty one.
  const nothingAnswered =
    !search.isSearching && search.totalChunks > 0 && search.failedChunks === search.totalChunks;
  const handleAdd = () => {
    if (!selected) return;
    const target = selected.place.routingEntrance ?? selected.place.coordinates;
    const index =
      waypointCoords.length === waypoints.length
        ? routeStopInsertIndex(route.geometry, waypointCoords, target)
        : -1;
    if (
      index > 0 &&
      insertWaypoint(
        index,
        selected.place.coordinates,
        selected.place.name,
        waypointPlace(categoryPlaceToPlace(selected.place)),
      )
    ) {
      reset();
      return;
    }
    setAddFailed(true);
  };

  const shown = useMemo(
    () => search.results.slice(0, visibleCount),
    [search.results, visibleCount],
  );
  const fuelPrices = search.fuelPrices;
  const listAttributions = useMemo(
    () =>
      snapshotContributors(
        ...shown.map((r) =>
          contributorsForRecordFields(r.place, [
            "name",
            "coordinates",
            ...plugFields(stationPlugs(r.place.osmTags ?? {})),
          ]),
        ),
        ...shown.map((r) => routeStopFuelPriceCredits(fuelPrices?.get(r.place.id))),
      ),
    [shown, fuelPrices],
  );

  const renderSelectedCard = (poi: AlongRoutePoi<CategoryPlace>) => {
    const copy = routeStopCopy(poi);
    const entrance = poi.detour?.access.kind === "entrance" || !!poi.place.routingEntrance;
    const credits = snapshotContributors(
      contributorsForRecordFields(poi.place, [
        "name",
        entrance ? "routingEntrance" : "coordinates",
      ]),
      poi.detour?.kind === "network"
        ? contributorsForRecordFields(poi.detour, ["seconds", "meters"])
        : [],
    );
    return (
      <Box
        role="region"
        aria-label={poi.place.name}
        sx={{ px: 2, pb: 1.5, pt: 0.5, bgcolor: "action.hover" }}
      >
        <Typography variant="body2" aria-live="polite">
          {t(copy.key, "values" in copy ? copy.values : undefined)}
        </Typography>
        {poi.detour?.kind === "network" && (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("rsPlanDetourDistance", {
              distance: formatOverviewDistance(poi.detour.meters, units, locale),
            })}
          </Typography>
        )}
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1 }}>
          {t(entrance ? "rsDetourEntrance" : "rsDetourCoordinate")}
        </Typography>
        <AttributionStrip attributions={credits} variant="plain" />
        {atLimit && (
          <Typography variant="body2" sx={{ color: "text.secondary", mt: 1 }}>
            {t("rsPlanStopLimit")}
          </Typography>
        )}
        {addFailed && (
          <Typography role="alert" color="error" variant="body2" sx={{ mt: 1 }}>
            {t("rsAddFailed")}
          </Typography>
        )}
        <Box sx={{ display: "flex", gap: 1, justifyContent: "flex-end", mt: 1 }}>
          <Button color="inherit" onClick={clearSelection}>
            {t("rsCancel")}
          </Button>
          <Button
            variant="contained"
            startIcon={<AddLocationAltIcon />}
            disabled={atLimit || poi.detour?.kind === "unreachable"}
            onClick={handleAdd}
          >
            {td("addStop")}
          </Button>
        </Box>
      </Box>
    );
  };

  return (
    <Box component="section" aria-label={t("rsPlanTitle")} sx={{ pt: 1.5, pb: 1 }}>
      <Typography variant="subtitle2" sx={{ px: 2, mb: 1, fontWeight: 600 }}>
        {t("rsPlanTitle")}
      </Typography>
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, px: 2 }}>
        {categories.map((c) => {
          const active = c.key === categoryKey;
          return (
            <Chip
              key={c.key}
              clickable
              aria-pressed={active}
              variant={active ? "filled" : "outlined"}
              icon={chipIcon(<RouteSearchGlyph path={c.iconPath} size={16} />)}
              label={t(c.labelKey)}
              onClick={() => chooseCategory(c.key)}
              sx={floatingChipSx(active, "category")}
            />
          );
        })}
        <Chip
          clickable
          aria-pressed={brand !== null || chainOpen}
          variant={brand !== null || chainOpen ? "filled" : "outlined"}
          icon={chipIcon(<StorefrontIcon fontSize="inline" />)}
          label={brand ? brand.name : t("rsPlanChain")}
          onClick={toggleChain}
          sx={floatingChipSx(brand !== null || chainOpen, "category")}
        />
      </Box>

      {chainOpen && (
        <Box sx={{ px: 2, pt: 1.5 }}>
          <TextField
            size="small"
            fullWidth
            autoFocus
            label={t("rsPlanQuery")}
            placeholder={t("rsBrandPlaceholder")}
            helperText={unsupported ? t("rsPlanUnsupported") : !brandQuery && t("rsPlanExample")}
            value={brandQuery}
            onChange={(e) => setBrandQuery(e.target.value)}
          />
          {suggestion && (
            <Button
              type="button"
              startIcon={<RouteSearchGlyph path={suggestion.iconPath} size={20} />}
              onClick={() => chooseCategory(suggestion.key)}
              sx={{ mt: 1, textAlign: "left" }}
            >
              {t("rsPlanSuggestion", { category: t(suggestion.labelKey) })}
            </Button>
          )}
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
                        onClick={() => chooseBrand(b)}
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
        </Box>
      )}

      {query && (
        <Box sx={{ px: 2, pt: 1.5 }} role="status" aria-live="polite">
          {search.isSearching ? (
            <>
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {t("rsPlanSearching")}
              </Typography>
              <LinearProgress
                aria-label={t("rsPlanSearching")}
                variant="determinate"
                value={search.totalChunks ? (100 * search.settledChunks) / search.totalChunks : 0}
                sx={{ mt: 0.75, borderRadius: RADIUS.field }}
              />
            </>
          ) : nothingAnswered ? (
            <Typography variant="body2" color="error">
              {t("rsPlanFailed")}
            </Typography>
          ) : (
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("rsPlanCount", { count: search.results.length })}
            </Typography>
          )}
          {search.capped && (
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {t("rsPlanCapped", {
                distance: formatRoundDistance(search.searchedMeters, units, locale),
              })}
            </Typography>
          )}
          {search.truncated && (
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {t("rsPlanTruncated")}
            </Typography>
          )}
          {(search.failedChunks > 0 || search.incomplete) && (
            <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
              {!nothingAnswered && (
                <Typography variant="caption" color="error">
                  {t("rsPlanIncomplete")}
                </Typography>
              )}
              {search.failedChunks > 0 && (
                <Button size="small" onClick={search.retry}>
                  {tc("retry")}
                </Button>
              )}
            </Box>
          )}
        </Box>
      )}

      {query && shown.length > 0 && (
        <>
          <List dense disablePadding sx={{ mt: 1 }}>
            {shown.map((poi) => {
              const isSelected = poi.place.id === selectedId;
              const row = isSelected && selected ? selected : poi;
              const copy = routeStopCopy(row, true);
              const price = routeStopFuelPriceText(
                fuelPrices?.get(poi.place.id),
                resolveFuel,
                t("rsFuelPriceUnknown"),
              );
              const plugs = station.plugsSummary(stationPlugs(poi.place.osmTags ?? {}));
              return (
                <Box
                  component="li"
                  key={poi.place.id}
                  ref={isSelected ? selectedRowRef : undefined}
                >
                  <ListItemButton
                    selected={isSelected}
                    aria-expanded={isSelected}
                    onClick={() => select(poi, false)}
                    sx={{ px: 2 }}
                  >
                    <ListItemIcon sx={{ minWidth: 36, color: BRAND }}>
                      <RouteSearchGlyph path={iconPath} size={22} />
                    </ListItemIcon>
                    <ListItemText
                      primary={poi.place.name}
                      secondary={[
                        t("rsPlanFromStart", {
                          distance: formatOverviewDistance(poi.alongMeters, units, locale),
                        }),
                        t(copy.key, "values" in copy ? copy.values : undefined),
                        ...(price ? [price] : []),
                        ...(plugs ? [plugs] : []),
                      ].join(", ")}
                    />
                  </ListItemButton>
                  {isSelected && selected && renderSelectedCard(selected)}
                </Box>
              );
            })}
          </List>
          {search.results.length > shown.length && (
            <Box sx={{ px: 2 }}>
              <Button size="small" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
                {t("rsPlanShowMore")}
              </Button>
            </Box>
          )}
          <Box sx={{ px: 2, pt: 0.5 }}>
            <AttributionStrip attributions={listAttributions} variant="plain" placeList />
          </Box>
        </>
      )}

      {query && activeKey && mapCtx && (
        <RouteSearchResultsLayer
          results={pinResults}
          iconPath={iconPath}
          categoryKey={activeKey}
          brandQid={brand?.qid}
          onSelect={(poi) => select(poi, true)}
        />
      )}
    </Box>
  );
}
