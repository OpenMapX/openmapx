"use client";

import type { DataSourceResult, LngLat } from "@openmapx/core";
import {
  applyClientSideFilters,
  geoJsonBBox,
  PANEL,
  splitFilters,
  useDataSourceSearch,
  useDataSourceStore,
  useDataSources,
  useOpeningHoursStore,
  useSidebarStore,
} from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { isI18nToken } from "@openmapx/integration-framework/strings";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForField,
  contributorsForRecordFields,
  readCapturedContributors,
  serializeContributors,
  snapshotContributors,
  withContributors,
} from "@openmapx/mobility-core/contributors";
import type * as maplibregl from "maplibre-gl";
import type { Map as MaplibreMap } from "maplibre-gl";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDataSourceI18nResolver } from "@/components/panels/place/useDataSourceI18nResolver";
import { usePinMarker } from "@/hooks/usePinMarker";
import {
  buildGeoJson,
  buildTrackGeoJson,
  buildVariantColorExpression,
  DATA_SOURCE_TRACK_LAYOUT,
  dataSourceCirclePaint,
  dataSourceTrackPaint,
} from "@/integration-api/map/dataSourceFeatures";
import { openDataSourceItem } from "@/integration-api/map/dataSourceOverlay";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup, SlottedLayer } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { dataSourceRecordContributors } from "@/lib/attributionForProviders";
import { dataSourceBrandImageId, loadDataSourceBrandMarker } from "@/lib/dataSourceBrandMarker";
import { translateDataSourceSummary } from "@/lib/dataSourceSummaryI18n";
import { createMarkerSvg } from "@/lib/markerSvg";
import { useDataSourceAreas } from "@/lib/useDataSourceAreas";
import { pickDataSourceContextAction } from "./dataSourceContextInteraction";
import {
  contextColorExpression,
  contextFillOpacityExpression,
  contextLineWidthExpression,
  contextSortKeyExpression,
} from "./dataSourceContextStyle";
import { pickHoveredDataSourceItemId } from "./dataSourceHover";

function sourceId(dsId: string) {
  return `ds-${dsId}`;
}

function markersLayerId(dsId: string) {
  return `ds-${dsId}-markers`;
}

function brandLogosLayerId(dsId: string) {
  return `ds-${dsId}-brand-logos`;
}

function brandHalosLayerId(dsId: string) {
  return `ds-${dsId}-brand-halos`;
}

function labelsLayerId(dsId: string) {
  return `ds-${dsId}-labels`;
}

function tracksSourceId(dsId: string) {
  return `ds-${dsId}-tracks`;
}

function tracksLayerId(dsId: string) {
  return `ds-${dsId}-tracks`;
}

function mapContextSourceId(dsId: string) {
  return `ds-${dsId}-map-context`;
}

function mapContextFillLayerId(dsId: string) {
  return `ds-${dsId}-map-context-fill`;
}

function mapContextOutlineLayerId(dsId: string) {
  return `ds-${dsId}-map-context-outline`;
}

const loadedBrandAssets = new WeakMap<MaplibreMap, Map<string, readonly Attribution[]>>();
const EMPTY_BRAND_URLS: ReadonlySet<string> = new Set();
const EMPTY_BRAND_ASSETS: ReadonlyMap<string, readonly Attribution[]> = new Map();

/**
 * Creates a 64x64 SVG (2x for retina): colored circle with white icon path.
 */

function loadMarkerImage(map: MaplibreMap, imageId: string, iconPath: string, fill: string) {
  if (map.hasImage(imageId)) return;
  const img = new Image(64, 64);
  img.onload = () => {
    if (!map.hasImage(imageId)) map.addImage(imageId, img, { pixelRatio: 2 });
  };
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(createMarkerSvg(iconPath, fill))}`;
}

/**
 * Results the user asked for win over ambient overlays drawn beneath them.
 * Data-source results draw below the other host results, so they rank lowest.
 */
const RESULT_INTERACTION_PRIORITY = 200;
/** Context zones are areas beneath the results; a result on top of one wins. */
const CONTEXT_INTERACTION_PRIORITY = 15;

export function DataSourceLayer() {
  const t = useTranslations("dataSources");
  const mapContext = useMap();
  const { mapRef, mapReady, styleVersion, fitBounds } = mapContext;
  const activeSource = useDataSourceStore((s) => s.activeSource);
  const filters = useDataSourceStore((s) => s.filters);
  const selectItem = useDataSourceStore((s) => s.selectItem);
  const searchBbox = useDataSourceStore((s) => s.searchBbox);
  const isDark = useDarkMap();
  const viewportZoom = useDataSourceStore((s) => s.viewportZoom);
  const setViewport = useDataSourceStore((s) => s.setViewport);
  const setSearchBbox = useDataSourceStore((s) => s.setSearchBbox);
  const setMapMoved = useDataSourceStore((s) => s.setMapMoved);
  const hoveredItemId = useDataSourceStore((s) => s.hoveredItemId);
  const setHoveredItemId = useDataSourceStore((s) => s.setHoveredItemId);
  const areasVisible = useDataSourceStore((s) => s.areasVisible);
  const inspectedArea = useDataSourceStore((s) => s.inspectedArea);
  const inspectArea = useDataSourceStore((s) => s.inspectArea);

  const openingHoursFilter = useOpeningHoursStore((s) => s.openingHoursFilter);

  const { data: sourcesData } = useDataSources();

  const activeMeta = useMemo(() => {
    if (!activeSource || !sourcesData?.sources) return null;
    return sourcesData.sources.find((s) => s.id === activeSource) ?? null;
  }, [activeSource, sourcesData]);

  const registry = useIntegrationRegistry();
  const resolveToken = useDataSourceI18nResolver(activeSource ?? undefined);

  // Separate server-side filters (sent to the API) from client-side filters
  // (applied locally on the result set). Uses the `clientSide` flag from
  // provider filter definitions instead of a hardcoded list.
  const serverFilters = useMemo(
    () => splitFilters(filters, activeMeta?.filters ?? []).serverFilters,
    [filters, activeMeta?.filters],
  );

  // Only fetch if zoom >= minZoom, using searchBbox (not viewportBbox)
  const shouldFetch =
    activeSource !== null &&
    searchBbox !== null &&
    (activeMeta ? viewportZoom >= activeMeta.minZoom : true);

  const { data: searchResults, attributions: searchAttributions } = useDataSourceSearch(
    shouldFetch ? activeSource : null,
    shouldFetch ? searchBbox : null,
    serverFilters,
  );

  // Keep a legacy record's receipt with its identity while the same cached
  // record remains visible, even if a refresh or registry generation changes.
  const capturedRecords = useRef(new WeakMap<DataSourceResult, DataSourceResult>());
  const previousCapturedResults = useRef<DataSourceResult[]>([]);
  const capturedResults = useMemo(() => {
    const next = (searchResults ?? []).map((record) => {
      const retained = capturedRecords.current.get(record);
      if (retained) return retained;
      const captured = withContributors(
        record,
        dataSourceRecordContributors(
          record,
          searchAttributions,
          registry.get(activeSource ?? "")?.dataSources ?? [],
        ),
      );
      capturedRecords.current.set(record, captured);
      return captured;
    });
    const previous = previousCapturedResults.current;
    if (
      next.length === previous.length &&
      next.every((record, index) => record === previous[index])
    )
      return previous;
    previousCapturedResults.current = next;
    return next;
  }, [searchResults, searchAttributions, registry, activeSource]);

  // Apply client-side filters (speed, operator, opening hours) to the search
  // results from React Query. No manual accumulation: React Query is the
  // single source of truth and handles caching/staleness.
  const filteredResults = useMemo(
    () => applyClientSideFilters(capturedResults, filters, openingHoursFilter),
    [capturedResults, filters, openingHoursFilter],
  );

  const { areas, isFetching: fetchingAreas } = useDataSourceAreas(
    shouldFetch ? activeSource : null,
    filteredResults,
    serverFilters,
  );
  const mapContextData = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: "FeatureCollection",
      features: areasVisible ? areas.flatMap((area) => (area.feature ? [area.feature] : [])) : [],
    }),
    [areas, areasVisible],
  );
  useEffect(() => {
    if (inspectedArea && !fetchingAreas && !areas.some((area) => area.id === inspectedArea.id))
      inspectArea(null);
  }, [inspectedArea, fetchingAreas, areas, inspectArea]);

  const attributionLayerIds = useMemo(
    () =>
      activeSource
        ? [
            markersLayerId(activeSource),
            labelsLayerId(activeSource),
            brandLogosLayerId(activeSource),
            brandHalosLayerId(activeSource),
            mapContextFillLayerId(activeSource),
            mapContextOutlineLayerId(activeSource),
            tracksLayerId(activeSource),
          ]
        : [],
    [activeSource],
  );
  const rawDataSourceContributors = (
    feature: maplibregl.MapGeoJSONFeature,
  ): { handled: false } | { handled: true; raw: unknown } => {
    const properties = feature.properties ?? {};
    if (!activeSource) return { handled: true, raw: undefined };
    if (feature.layer.id === labelsLayerId(activeSource)) {
      const summaryZoom = Math.max(11, (activeMeta?.minZoom ?? 0) + 2) + 2;
      return {
        handled: true,
        raw: properties[
          (mapRef.current?.getZoom() ?? 0) >= summaryZoom
            ? "_mapSummaryLabelAttributions"
            : "_mapLabelAttributions"
        ],
      };
    }
    if (feature.layer.id === brandLogosLayerId(activeSource))
      return {
        handled: true,
        raw: properties.brandImageId ? properties._mapBrandAttributions : undefined,
      };
    if (feature.layer.id === brandHalosLayerId(activeSource))
      return {
        handled: true,
        raw: properties.brandImageId ? properties._mapHaloAttributions : undefined,
      };
    if (feature.layer.id === markersLayerId(activeSource))
      return { handled: true, raw: properties._mapMarkerAttributions };
    if (feature.layer.id === tracksLayerId(activeSource))
      return { handled: true, raw: properties._mapTrackAttributions };
    // Shared-mobility context geometry carries its own producer receipts.
    return { handled: false };
  };
  useRenderedMapAttributions(
    activeSource ? `data-source:${activeSource}` : "data-source",
    attributionLayerIds,
    activeSource !== null && !!activeMeta && viewportZoom >= activeMeta.minZoom,
    {
      featureContributorKey: (feature) => {
        const result = rawDataSourceContributors(feature);
        if (!result.handled) return undefined;
        if (result.raw === undefined) return "";
        return typeof result.raw === "string" ? result.raw : undefined;
      },
      resolveFeatureContributors: (feature) => {
        const result = rawDataSourceContributors(feature);
        if (!result.handled) return undefined;
        return readCapturedContributors(result.raw) ?? [];
      },
    },
  );

  // Show pin marker for hovered item
  const hoveredResult = filteredResults.find((r) => r.id === hoveredItemId) ?? null;
  usePinMarker(
    hoveredResult?.coordinates ?? null,
    hoveredResult ? hoveredResult.name || resolveToken(hoveredResult.fallbackName) : "",
    true,
    undefined,
    undefined,
    hoveredResult ? contributorsForField(hoveredResult, "coordinates") : [],
    hoveredResult
      ? contributorsForRecordFields(hoveredResult, [
          "coordinates",
          hoveredResult.name ? "name" : "fallbackName",
        ])
      : [],
  );

  // The source whose search area the first camera report set. Every later
  // move only marks the map as moved, so the search waits for the reader.
  const searchBboxSourceRef = useRef<string | null>(null);

  // Viewport tracking
  const handleMoveEnd = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;

    const bounds = map.getBounds();
    const bbox = {
      south: bounds.getSouth(),
      west: bounds.getWest(),
      north: bounds.getNorth(),
      east: bounds.getEast(),
    };
    const zoom = map.getZoom();

    setViewport(bbox, zoom);

    if (searchBboxSourceRef.current !== activeSource) {
      searchBboxSourceRef.current = activeSource;
      setSearchBbox(bbox);
    } else {
      setMapMoved(true);
    }
  }, [activeSource, mapRef, setViewport, setSearchBbox, setMapMoved]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !activeSource) return;

    handleMoveEnd();

    map.on("moveend", handleMoveEnd);
    return () => {
      map.off("moveend", handleMoveEnd);
      searchBboxSourceRef.current = null;
    };
  }, [mapReady, mapRef, activeSource, handleMoveEnd]);

  const geojson = useMemo(
    () =>
      buildGeoJson(
        filteredResults,
        (summary) => {
          if (summary === undefined) return undefined;
          if (isI18nToken(summary)) return resolveToken(summary);
          if (typeof summary === "number") return String(summary);
          return translateDataSourceSummary(summary, t);
        },
        activeMeta?.markerStyle.type === "icon" ? `ds-marker-${activeSource}` : undefined,
        activeMeta?.markerStyle,
      ),
    [filteredResults, activeMeta, activeSource, resolveToken, t],
  );
  const trackGeojson = useMemo(() => buildTrackGeoJson(filteredResults), [filteredResults]);

  // Brand logos load asynchronously. Coalesced flushes re-render once per turn
  // so matching results switch to their logo with the receipts of its file.
  const [brandLoads, setBrandLoads] = useState(0);
  const firstFeatureByLogoUrl = useMemo(() => {
    const byUrl = new Map<string, (typeof geojson.features)[number]>();
    for (const feature of geojson.features) {
      const url = feature.properties.logoUrl;
      if (url && !byUrl.has(url)) byUrl.set(url, feature);
    }
    return byUrl;
  }, [geojson]);
  const logoUrls = useMemo(() => [...firstFeatureByLogoUrl.keys()], [firstFeatureByLogoUrl]);
  const [loadedBrands, setLoadedBrands] = useState<{
    styleVersion: number;
    urls: ReadonlySet<string>;
    assets: ReadonlyMap<string, readonly Attribution[]>;
  }>(() => ({ styleVersion, urls: EMPTY_BRAND_URLS, assets: EMPTY_BRAND_ASSETS }));

  useMapStyleEffect(
    mapContext,
    (map, currentStyleVersion) => {
      const mapAssets = loadedBrandAssets.get(map);
      const nextUrls = new Set<string>();
      const nextAssets = new Map<string, readonly Attribution[]>();
      for (const url of logoUrls) {
        if (map.hasImage(dataSourceBrandImageId(url))) {
          nextUrls.add(url);
          const receipts = mapAssets?.get(url);
          if (receipts) nextAssets.set(url, receipts);
        }
      }
      setLoadedBrands((prev) => {
        if (
          prev.styleVersion === currentStyleVersion &&
          prev.urls.size === nextUrls.size &&
          [...nextUrls].every(
            (url) => prev.urls.has(url) && prev.assets.get(url) === nextAssets.get(url),
          )
        ) {
          return prev;
        }
        return {
          styleVersion: currentStyleVersion,
          urls: nextUrls.size === 0 ? EMPTY_BRAND_URLS : nextUrls,
          assets: nextAssets.size === 0 ? EMPTY_BRAND_ASSETS : nextAssets,
        };
      });
    },
    { deps: [brandLoads, logoUrls] },
  );

  const activeLoadedBrands = loadedBrands.styleVersion === styleVersion ? loadedBrands : null;
  const brandedData = useMemo(() => {
    if (!activeLoadedBrands || activeLoadedBrands.urls.size === 0) return geojson;
    return {
      ...geojson,
      features: geojson.features.map((feature) =>
        activeLoadedBrands.urls.has(feature.properties.logoUrl)
          ? {
              ...feature,
              properties: {
                ...feature.properties,
                brandImageId: dataSourceBrandImageId(feature.properties.logoUrl),
                _mapBrandAttributions: serializeContributors(
                  snapshotContributors(
                    readCapturedContributors(feature.properties._mapLogoSelectionAttributions) ??
                      [],
                    activeLoadedBrands.assets.get(feature.properties.logoUrl) ?? [],
                  ),
                ),
              },
            }
          : feature,
      ),
    };
  }, [geojson, activeLoadedBrands]);

  const mounted = useRef(true);
  const brandLoadFlushScheduled = useRef(false);
  const scheduleBrandLoadFlush = useCallback(() => {
    if (brandLoadFlushScheduled.current) return;
    brandLoadFlushScheduled.current = true;
    queueMicrotask(() => {
      brandLoadFlushScheduled.current = false;
      if (mounted.current) setBrandLoads((count) => count + 1);
    });
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      brandLoadFlushScheduled.current = false;
    };
  }, []);

  /** The images the current descriptor asks for; a load for any other is stale. */
  const wantedImages = useRef(new Set<string>());

  const group = useMemo<MapLayerGroup | null>(() => {
    if (!activeSource || !activeMeta || viewportZoom < activeMeta.minZoom) return null;
    const style = activeMeta.markerStyle;
    const sid = sourceId(activeSource);
    const images: NonNullable<MapLayerGroup["images"]> = {};
    for (const url of logoUrls) {
      images[dataSourceBrandImageId(url)] = (map) => {
        // A logo the current results no longer ask for (another source, or
        // results without that brand) is dropped. One that outlives a style
        // switch still lands in the style now shown, which wants it too.
        const imageId = dataSourceBrandImageId(url);
        const isCurrent = () =>
          mounted.current && mapRef.current === map && wantedImages.current.has(imageId);
        // This URL's first retained owner initiated the acquisition. Other rows
        // keep their selector receipts; they do not retroactively supply its bytes.
        const acquisitionReceipts = snapshotContributors(
          readCapturedContributors(
            firstFeatureByLogoUrl.get(url)?.properties._mapLogoFileAttributions,
          ) ?? [],
        );
        void loadDataSourceBrandMarker(map, url, isCurrent).then((loaded) => {
          if (!loaded || !isCurrent()) return;
          let assets = loadedBrandAssets.get(map);
          if (!assets) {
            assets = new Map();
            loadedBrandAssets.set(map, assets);
          }
          assets.set(url, acquisitionReceipts);
          scheduleBrandLoadFlush();
        });
      };
    }
    const layers: SlottedLayer[] = [];
    const sources: MapLayerGroup["sources"] = { [sid]: { type: "geojson", data: brandedData } };

    if (logoUrls.length) {
      const filter: maplibregl.FilterSpecification = ["has", "brandImageId"];
      const opacity: maplibregl.ExpressionSpecification = [
        "case",
        ["==", ["get", "status"], "non-operational"],
        style.inactiveOpacity,
        1,
      ];
      layers.push(
        {
          id: brandHalosLayerId(activeSource),
          type: "circle",
          source: sid,
          filter,
          paint: {
            "circle-radius": 18,
            "circle-color": [
              "match",
              ["get", "availState"],
              "available",
              "#2E7D32",
              "busy",
              "#F9A825",
              buildVariantColorExpression(style),
            ],
            "circle-opacity": opacity,
            "circle-stroke-color": "white",
            "circle-stroke-width": 1.5,
            "circle-stroke-opacity": opacity,
          },
          slot: "overlay-markers",
          order: 17,
        },
        {
          id: brandLogosLayerId(activeSource),
          type: "symbol",
          source: sid,
          filter,
          layout: {
            "icon-image": ["get", "brandImageId"],
            "icon-allow-overlap": true,
            "icon-ignore-placement": true,
          },
          paint: { "icon-opacity": opacity },
          slot: "overlay-markers",
          order: 18,
        },
      );
    }

    if (trackGeojson.features.length > 0) {
      const tracksSid = tracksSourceId(activeSource);
      sources[tracksSid] = { type: "geojson", data: trackGeojson };
      layers.push({
        id: tracksLayerId(activeSource),
        type: "line",
        source: tracksSid,
        layout: DATA_SOURCE_TRACK_LAYOUT,
        paint: dataSourceTrackPaint(style),
        slot: "overlay-lines",
        order: 17,
      });
    }

    if (mapContextData.features.length > 0) {
      const contextSid = mapContextSourceId(activeSource);
      const width: maplibregl.ExpressionSpecification = inspectedArea
        ? ["case", ["==", ["get", "contextId"], inspectedArea.id], 4, contextLineWidthExpression]
        : contextLineWidthExpression;
      sources[contextSid] = { type: "geojson", data: mapContextData };
      layers.push(
        {
          id: mapContextFillLayerId(activeSource),
          type: "fill",
          source: contextSid,
          filter: ["==", ["geometry-type"], "Polygon"],
          layout: { "fill-sort-key": contextSortKeyExpression },
          paint: {
            "fill-color": contextColorExpression(isDark),
            "fill-opacity": contextFillOpacityExpression,
          },
          slot: "area-overlays",
          order: 6,
        },
        {
          id: mapContextOutlineLayerId(activeSource),
          type: "line",
          source: contextSid,
          layout: { "line-sort-key": contextSortKeyExpression, "line-join": "round" },
          paint: {
            "line-color": contextColorExpression(isDark),
            "line-width": width,
            "line-opacity": 0.85,
          },
          slot: "overlay-lines",
          order: 12,
        },
      );
    }

    if (style.type === "icon") {
      const imageId = `ds-marker-${activeSource}`;
      images[imageId] = (map) => loadMarkerImage(map, imageId, style.iconPath, style.defaultColor);
      // Label zoom thresholds scale with minZoom to avoid clutter on dense layers
      const nameZoom = Math.max(11, activeMeta.minZoom + 2);
      const summaryZoom = nameZoom + 2;
      layers.push(
        {
          id: markersLayerId(activeSource),
          type: "symbol",
          source: sid,
          layout: {
            "icon-image": ["literal", imageId],
            "icon-allow-overlap": true,
            "icon-ignore-placement": true,
          },
          slot: "overlay-markers",
          order: 11,
        },
        {
          id: labelsLayerId(activeSource),
          type: "symbol",
          source: sid,
          minzoom: nameZoom,
          layout: {
            "text-field": [
              "step",
              ["zoom"],
              ["get", "name"],
              summaryZoom,
              [
                "case",
                ["!=", ["get", "summary"], ""],
                ["concat", ["get", "name"], "\n", ["get", "summary"]],
                ["get", "name"],
              ],
            ] as unknown as maplibregl.ExpressionSpecification,
            "text-size": 11,
            "text-offset": [0, 2.0] as [number, number],
            "text-anchor": "top",
            "text-max-width": 8,
            "text-optional": true,
          },
          paint: labelPaint(isDark),
          slot: "overlay-markers",
          order: 12,
        },
      );
    } else {
      // Circle marker mode (default, e.g. EV charging)
      layers.push({
        id: markersLayerId(activeSource),
        type: "circle",
        source: sid,
        paint: dataSourceCirclePaint(style),
        slot: "overlay-points",
        order: 15,
      });
    }
    return { sources, layers, images };
  }, [
    activeSource,
    activeMeta,
    viewportZoom,
    logoUrls,
    firstFeatureByLogoUrl,
    brandedData,
    trackGeojson,
    mapContextData,
    inspectedArea,
    isDark,
    mapRef,
    scheduleBrandLoadFlush,
  ]);
  useEffect(() => {
    wantedImages.current = new Set(Object.keys(group?.images ?? {}));
  }, [group]);
  useMapLayerGroup(group);

  useEffect(() => {
    const onFocusContext = (event: Event) => {
      const contextId = (event as CustomEvent<{ contextId?: string }>).detail?.contextId;
      const area = areas.find((candidate) => candidate.id === contextId);
      if (!area) return;
      const bounds = geoJsonBBox(area.geometry);
      if (!bounds) return;
      useDataSourceStore.getState().setAreasVisible(true);
      fitBounds(
        [
          [bounds[0], bounds[1]],
          [bounds[2], bounds[3]],
        ],
        48,
        { maxZoom: 17 },
      );
    };
    window.addEventListener("openmapx:focus-data-source-context", onFocusContext);
    return () => window.removeEventListener("openmapx:focus-data-source-context", onFocusContext);
  }, [areas, fitBounds]);

  const markersLid = activeSource ? markersLayerId(activeSource) : "";
  useMapOverlayInteraction({
    id: "data-source-results",
    layerIds: activeSource
      ? [
          brandLogosLayerId(activeSource),
          brandHalosLayerId(activeSource),
          markersLid,
          labelsLayerId(activeSource),
        ]
      : [],
    priority: RESULT_INTERACTION_PRIORITY,
    enabled: activeSource !== null,
    onClick: ({ features: [feature] }) => {
      if (!activeSource || !feature) return;
      const props = feature.properties as {
        id: string;
        name: string;
        summary?: string;
        kind?: string;
      };
      const coords = (feature.geometry as { coordinates: number[] }).coordinates as LngLat;
      openDataSourceItem(activeSource, props, coords, activeMeta);
    },
    onHover: (features) =>
      setHoveredItemId(features ? pickHoveredDataSourceItemId(features, markersLid) : null),
  });
  // A result drawn over a zone takes the click, so a zone click never has a result under it.
  useMapOverlayInteraction({
    id: "data-source-context",
    layerIds: activeSource
      ? [mapContextFillLayerId(activeSource), mapContextOutlineLayerId(activeSource)]
      : [],
    priority: CONTEXT_INTERACTION_PRIORITY,
    enabled: mapContextData.features.length > 0,
    onClick: ({ features }) => {
      if (!activeSource) return;
      const action = pickDataSourceContextAction(
        features[0]?.properties as Record<string, unknown> | undefined,
      );
      if (action.type === "select-station") {
        selectItem(activeSource, action.stationId);
        useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
        return;
      }
      if (action.type === "inspect" && typeof action.properties.contextId === "string") {
        // Read typed rules from the query. MapLibre serializes arrays to strings.
        inspectArea(action.properties.contextId, true);
        const sidebar = useSidebarStore.getState();
        sidebar.closeDetail();
        sidebar.openSidebar(PANEL.DATASOURCE);
      }
    },
  });
  // A hover that outlives its source would pin a marker for a result no longer drawn.
  useEffect(() => {
    if (!activeSource) setHoveredItemId(null);
    return () => setHoveredItemId(null);
  }, [activeSource, setHoveredItemId]);

  return null;
}
