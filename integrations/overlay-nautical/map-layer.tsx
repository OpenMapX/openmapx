"use client";

import {
  createPlace,
  PANEL,
  useOverlayExclusion,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef } from "react";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { addLayerInSlot, removeSlottedLayers } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import { EMPTY_FEATURE_COLLECTION } from "@/integration-api/map/mapLayerGroup";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useSlottedLayersCleanup } from "@/integration-api/map/useSlottedLayersCleanup";
import { addAttributedRasterSource } from "@/integration-api/overlay/rasterMapContribution";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useRasterMapAttributions } from "@/integration-api/overlay/useRasterMapAttributions";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import type { HarborCollection, HarborType } from "./harbors";
import { useNauticalStore } from "./store";

const SEAMARK_SOURCE = "openmapx-nautical-seamark-source";
const SEAMARK_LAYER = "openmapx-nautical-seamark-layer";

const DEPTH_RELIEF_SOURCE = "openmapx-nautical-depth-relief-source";
const DEPTH_RELIEF_LAYER = "openmapx-nautical-depth-relief-layer";
const DEPTH_CONTOUR_SOURCE = "openmapx-nautical-depth-contour-source";
const DEPTH_CONTOUR_LAYER = "openmapx-nautical-depth-contour-layer";

const NOAA_SOURCE = "openmapx-nautical-noaa-source";
const NOAA_LAYER = "openmapx-nautical-noaa-layer";

const KARTVERKET_SOURCE = "openmapx-nautical-kartverket-source";
const KARTVERKET_LAYER = "openmapx-nautical-kartverket-layer";

const HARBOR_SOURCE = "openmapx-nautical-harbor-source";
const HARBOR_ICON_LAYER = "openmapx-nautical-harbor-icons";
const HARBOR_LABEL_LAYER = "openmapx-nautical-harbor-labels";

const STATION_SOURCE = "openmapx-nautical-station-source";
const STATION_CIRCLE_LAYER = "openmapx-nautical-station-circles";
const STATION_LABEL_LAYER = "openmapx-nautical-station-labels";
/** Markers are neither drawn nor requested below these zooms. */
const STATION_MIN_ZOOM = 6;
/** OpenStreetMap does not rank harbours, so all of them are drawn from here on. */
const HARBOR_MIN_ZOOM = 9;
/** Every layer this overlay adds, top-most first, and the sources they read. */
const OWNED_LAYERS = [
  STATION_LABEL_LAYER,
  STATION_CIRCLE_LAYER,
  HARBOR_ICON_LAYER,
  HARBOR_LABEL_LAYER,
  SEAMARK_LAYER,
  KARTVERKET_LAYER,
  NOAA_LAYER,
  DEPTH_CONTOUR_LAYER,
  DEPTH_RELIEF_LAYER,
];
const OWNED_SOURCES = [
  STATION_SOURCE,
  HARBOR_SOURCE,
  SEAMARK_SOURCE,
  KARTVERKET_SOURCE,
  NOAA_SOURCE,
  DEPTH_CONTOUR_SOURCE,
  DEPTH_RELIEF_SOURCE,
];

/** Station marker palette — keyed by primary-type rank assigned by the backend. */
const STATION_COLOR_BY_RANK = [
  "match",
  ["get", "rank"],
  0,
  "#0284c7", // tide-predictions — strong blue
  1,
  "#0ea5e9", // water-level — sky blue
  2,
  "#14b8a6", // currents — teal
  3,
  "#10b981", // currents-predictions — green
  "#475569",
] as unknown as maplibregl.ExpressionSpecification;

const STATION_RADIUS_EXPR = [
  "interpolate",
  ["linear"],
  ["zoom"],
  6,
  3,
  10,
  5,
  14,
  7,
] as unknown as maplibregl.ExpressionSpecification;

function stationFilterToQuery(filter: "all" | "tide" | "water-level" | "currents"): string {
  switch (filter) {
    case "tide":
      return "types=tide-predictions";
    case "water-level":
      return "types=water-level";
    case "currents":
      return "types=currents,currents-predictions";
    default:
      return "";
  }
}

/** Rough US-waters bounding boxes for the NOAA chart coverage gate. */
const US_WATERS_BBOXES: ReadonlyArray<{
  south: number;
  north: number;
  west: number;
  east: number;
}> = [
  { south: 24, north: 50, west: -130, east: -65 },
  { south: 17, north: 22, west: -68, east: -64 },
  { south: 18, north: 29, west: -162, east: -154 },
  { south: 51, north: 72, west: -180, east: -130 },
  { south: 13, north: 20, west: 144, east: 147 },
];

function bboxIntersectsUsWaters(map: maplibregl.Map): boolean {
  const b = map.getBounds();
  const west = b.getWest();
  const east = b.getEast();
  const south = b.getSouth();
  const north = b.getNorth();
  return US_WATERS_BBOXES.some(
    (w) => west <= w.east && east >= w.west && south <= w.north && north >= w.south,
  );
}

/** Norway + Svalbard envelope — frontend gate for the Kartverket chart layer. */
const NORWAY_WATERS_BBOXES: ReadonlyArray<{
  south: number;
  north: number;
  west: number;
  east: number;
}> = [
  { south: 57, north: 72, west: 4, east: 32 }, // mainland + coast
  { south: 74, north: 81, west: 10, east: 35 }, // Svalbard
];

function bboxIntersectsNorwayWaters(map: maplibregl.Map): boolean {
  const b = map.getBounds();
  const west = b.getWest();
  const east = b.getEast();
  const south = b.getSouth();
  const north = b.getNorth();
  return NORWAY_WATERS_BBOXES.some(
    (w) => west <= w.east && east >= w.west && south <= w.north && north >= w.south,
  );
}

/** The paths of the Material icons Anchor, Sailing and Phishing. */
const ANCHOR_PATH =
  "M17 15l1.55 1.55c-.96 1.69-3.33 3.04-5.55 3.37V11h3V9h-3V7.82C14.16 7.4 15 6.3 15 5c0-1.65-1.35-3-3-3S9 3.35 9 5c0 1.3.84 2.4 2 2.82V9H8v2h3v8.92c-2.22-.33-4.59-1.68-5.55-3.37L7 15l-4-3v3c0 3.88 4.92 7 9 7s9-3.12 9-7v-3l-4 3zM12 4c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1z";
const SAILING_PATH =
  "M11 13.5V2L3 13.5zm10 0C21 6.5 14.5 1 12.5 1c0 0 1 3 1 6.5s-1 6-1 6zm1 1.5H2c.31 1.53 1.16 2.84 2.33 3.73.65-.27 1.22-.72 1.67-1.23.73.84 1.8 1.5 3 1.5s2.27-.66 3-1.5c.73.84 1.8 1.5 3 1.5s2.26-.66 3-1.5c.45.51 1.02.96 1.67 1.23 1.17-.89 2.02-2.2 2.33-3.73m0 8v-2h-1c-1.04 0-2.08-.35-3-1-1.83 1.3-4.17 1.3-6 0-1.83 1.3-4.17 1.3-6 0-.91.65-1.96 1-3 1H2v2h1c1.03 0 2.05-.25 3-.75 1.89 1 4.11 1 6 0 1.89 1 4.11 1 6 0 .95.5 1.97.75 3 .75z";
const FISHING_PATH =
  "M19 9c0-1.3-.84-2.4-2-2.82V2h-2v4.18C13.84 6.6 13 7.7 13 9s.84 2.4 2 2.82V15c0 2.21-1.79 4-4 4s-4-1.79-4-4v-1h3L5 9v6c0 3.31 2.69 6 6 6s6-2.69 6-6v-3.18c1.16-.42 2-1.52 2-2.82m-3 1c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1";

const HARBOR_TYPE_STYLE: Record<HarborType, { color: string; path: string; labelKey: string }> = {
  marina: { color: "#1A73E8", path: SAILING_PATH, labelKey: "harborMarina" },
  anchorage: { color: "#0F9D58", path: ANCHOR_PATH, labelKey: "harborAnchorage" },
  fishing: { color: "#F29900", path: FISHING_PATH, labelKey: "harborFishing" },
  harbour: { color: "#475569", path: ANCHOR_PATH, labelKey: "harborGeneric" },
};
const HARBOR_TYPES = Object.keys(HARBOR_TYPE_STYLE) as HarborType[];

/** A white icon in a coloured circle, 36 px wide and drawn at twice that for sharp screens. */
function createHarborMarkerSvg(color: string, iconPath: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 36 36">
  <circle cx="18" cy="18" r="14" fill="${color}" stroke="white" stroke-width="2"/>
  <path d="${iconPath}" fill="white" transform="translate(6, 6)"/>
</svg>`;
}

const HARBOR_IMAGE_PREFIX = "openmapx-nautical-harbor-";

function loadHarborImage(map: maplibregl.Map, type: HarborType): Promise<void> {
  const imageId = `${HARBOR_IMAGE_PREFIX}${type}`;
  return new Promise((resolve) => {
    if (map.hasImage(imageId)) {
      resolve();
      return;
    }
    const style = HARBOR_TYPE_STYLE[type];
    const img = new Image(72, 72);
    img.onload = () => {
      if (!map.hasImage(imageId)) map.addImage(imageId, img, { pixelRatio: 2 });
      resolve();
    };
    img.onerror = () => resolve();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(createHarborMarkerSvg(style.color, style.path))}`;
  });
}

const HARBOR_ICON_SIZE_EXPR = [
  "interpolate",
  ["linear"],
  ["zoom"],
  HARBOR_MIN_ZOOM,
  0.4,
  14,
  0.75,
] as unknown as maplibregl.ExpressionSpecification;

function makeSeamarkTileUrl(apiUrl: string): string {
  if (apiUrl) {
    const base = apiUrl.replace(/\/$/, "");
    return `${base}/api/integrations/overlay-nautical/seamark/{z}/{x}/{y}.png`;
  }
  return "/api/integrations/overlay-nautical/seamark/{z}/{x}/{y}.png";
}

function makeDepthContourTileUrl(apiUrl: string): string {
  const base = apiUrl.replace(/\/$/, "");
  return `${base}/api/integrations/overlay-nautical/depth/contour/{z}/{x}/{y}.png`;
}

function makeDepthReliefTileUrl(apiUrl: string): string {
  const base = apiUrl.replace(/\/$/, "");
  return `${base}/api/integrations/overlay-nautical/depth/relief/{z}/{x}/{y}.png`;
}

function makeNoaaTileUrl(apiUrl: string): string {
  const base = apiUrl.replace(/\/$/, "");
  return `${base}/api/integrations/overlay-nautical/noaa/{z}/{x}/{y}.png`;
}

function makeKartverketTileUrl(apiUrl: string): string {
  const base = apiUrl.replace(/\/$/, "");
  return `${base}/api/integrations/overlay-nautical/charts/no/{z}/{x}/{y}.png`;
}

interface RasterSubLayer {
  sourceId: string;
  source: maplibregl.RasterSourceSpecification;
  contributors: Parameters<typeof addAttributedRasterSource>[3];
  layer: maplibregl.RasterLayerSpecification;
  order: number;
}

/** Install one attributed raster sub-layer while it is wanted, else remove it. */
function syncRasterSubLayer(map: maplibregl.Map, wanted: boolean, sub: RasterSubLayer): void {
  if (!wanted) {
    removeSlottedLayers(map, [sub.layer.id], [sub.sourceId]);
    return;
  }
  if (!map.getSource(sub.sourceId)) {
    addAttributedRasterSource(map, sub.sourceId, sub.source, sub.contributors);
  }
  if (!map.getLayer(sub.layer.id)) {
    addLayerInSlot(map, sub.layer, "raster-overlays", sub.order);
  }
}

export function NauticalLayer() {
  const mapContext = useMap();
  const { mapRef, mapReady, styleVersion } = mapContext;
  useSlottedLayersCleanup(mapRef, () => ({ layerIds: OWNED_LAYERS, sourceIds: OWNED_SOURCES }));
  const env = useEnv();
  const t = useTranslations("nautical");

  const layerVisible = useNauticalStore((s) => s.panelOpen && s.layerVisible);
  const resolve = useContributorResolver();
  // Sources are added from an effect that must not rerun when the registry
  // loads: a new resolver reaches existing sources through the attribution
  // hook below, which updates their credit in place.
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  // Read when a replaced style adds the labels again.
  const darkRef = useRef(false);
  darkRef.current = useDarkMap();
  useRasterMapAttributions(
    "nautical",
    [
      {
        sourceId: SEAMARK_SOURCE,
        layerId: SEAMARK_LAYER,
        contributors: resolve({ sourceIds: ["openseamap", "openstreetmap"] }),
      },
      {
        sourceId: DEPTH_RELIEF_SOURCE,
        layerId: DEPTH_RELIEF_LAYER,
        contributors: resolve({ sourceIds: ["gebco"] }),
      },
      {
        sourceId: DEPTH_CONTOUR_SOURCE,
        layerId: DEPTH_CONTOUR_LAYER,
        contributors: resolve({ sourceIds: ["openseamap"] }),
      },
      {
        sourceId: NOAA_SOURCE,
        layerId: NOAA_LAYER,
        contributors: resolve({ sourceIds: ["noaa-ncds"] }),
      },
      {
        sourceId: KARTVERKET_SOURCE,
        layerId: KARTVERKET_LAYER,
        contributors: resolve({ sourceIds: ["kartverket-sjokart"] }),
      },
    ],
    layerVisible,
  );
  useRenderedMapAttributions(
    "nautical",
    [HARBOR_ICON_LAYER, HARBOR_LABEL_LAYER, STATION_CIRCLE_LAYER, STATION_LABEL_LAYER],
    layerVisible,
  );
  const showSeamarks = useNauticalStore((s) => s.showSeamarks);
  const showDepth = useNauticalStore((s) => s.showDepth);
  const showNoaaCharts = useNauticalStore((s) => s.showNoaaCharts);
  const showHarbors = useNauticalStore((s) => s.showHarbors);
  const showTideStations = useNauticalStore((s) => s.showTideStations);
  const tideStationFilter = useNauticalStore((s) => s.tideStationFilter);
  const setHarborsStatus = useNauticalStore((s) => s.setHarborsStatus);
  const setStationsStatus = useNauticalStore((s) => s.setStationsStatus);

  useOverlayExclusion("nautical", layerVisible);

  const harborsFetchKeyRef = useRef<string | null>(null);
  const stationsFetchKeyRef = useRef<string | null>(null);
  const { publish: publishHarborGeoJson, beginRequest: beginHarborRequest } =
    useGeoJsonSourceDataBridge({
      mapRef,
      mapReady,
      styleVersion,
      visible: layerVisible && showHarbors,
    });
  const { publish: publishStationGeoJson, beginRequest: beginStationRequest } =
    useGeoJsonSourceDataBridge({
      mapRef,
      mapReady,
      styleVersion,
      visible: layerVisible && showTideStations,
    });

  const fetchStations = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    const b = map.getBounds();
    const params = new URLSearchParams({
      west: String(b.getWest()),
      south: String(b.getSouth()),
      east: String(b.getEast()),
      north: String(b.getNorth()),
    });
    const typeQuery = stationFilterToQuery(tideStationFilter);
    if (typeQuery) {
      const [k, v] = typeQuery.split("=");
      if (k && v !== undefined) params.set(k, v);
    }
    const url = `${env.apiUrl.replace(/\/$/, "")}/api/integrations/overlay-nautical/stations?${params.toString()}`;
    if (stationsFetchKeyRef.current === url) return;
    const request = beginStationRequest();
    if (map.getZoom() < STATION_MIN_ZOOM) {
      stationsFetchKeyRef.current = null;
      setStationsStatus("zoom");
      return;
    }
    stationsFetchKeyRef.current = url;
    setStationsStatus("loading");
    const fail = () => {
      stationsFetchKeyRef.current = null;
      publishStationGeoJson([{ sourceId: STATION_SOURCE, data: EMPTY_FEATURE_COLLECTION }]);
      setStationsStatus("unavailable");
    };
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!res.ok) {
        fail();
        return;
      }
      const data = (await res.json()) as GeoJSON.FeatureCollection & { partial?: true };
      if (!request.isCurrent()) return;
      publishStationGeoJson([{ sourceId: STATION_SOURCE, data }]);
      setStationsStatus(data.partial ? "partial" : data.features.length === 0 ? "empty" : null);
    } catch {
      if (request.isCurrent()) fail();
    }
  }, [
    beginStationRequest,
    env.apiUrl,
    mapRef,
    publishStationGeoJson,
    setStationsStatus,
    tideStationFilter,
  ]);

  const fetchHarbors = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    const b = map.getBounds();
    const url = `${env.apiUrl.replace(/\/$/, "")}/api/integrations/overlay-nautical/harbors?south=${b.getSouth()}&north=${b.getNorth()}&west=${b.getWest()}&east=${b.getEast()}`;
    if (harborsFetchKeyRef.current === url) return;
    const request = beginHarborRequest();
    if (map.getZoom() < HARBOR_MIN_ZOOM) {
      harborsFetchKeyRef.current = null;
      setHarborsStatus("zoom");
      return;
    }
    harborsFetchKeyRef.current = url;
    setHarborsStatus("loading");
    const fail = () => {
      harborsFetchKeyRef.current = null;
      publishHarborGeoJson([{ sourceId: HARBOR_SOURCE, data: EMPTY_FEATURE_COLLECTION }]);
      setHarborsStatus("unavailable");
    };
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!res.ok) {
        fail();
        return;
      }
      const data = (await res.json()) as HarborCollection;
      if (!request.isCurrent()) return;
      publishHarborGeoJson([{ sourceId: HARBOR_SOURCE, data }]);
      setHarborsStatus(data.partial ? "partial" : data.features.length === 0 ? "empty" : null);
    } catch {
      if (request.isCurrent()) fail();
    }
  }, [beginHarborRequest, env.apiUrl, mapRef, publishHarborGeoJson, setHarborsStatus]);

  useMapStyleEffect(
    mapContext,
    (map) => {
      // Charts: multi-provider raster (US: NOAA, Norway+Svalbard: Kartverket).
      // Each provider's source is added/removed based on viewport bbox so they
      // stack naturally when both regions are visible (e.g. cross-Atlantic).
      const syncCharts = () => {
        syncRasterSubLayer(map, layerVisible && showNoaaCharts && bboxIntersectsUsWaters(map), {
          sourceId: NOAA_SOURCE,
          source: {
            type: "raster",
            tiles: [makeNoaaTileUrl(env.apiUrl)],
            tileSize: 256,
            minzoom: 3,
            maxzoom: 18,
          },
          contributors: resolveRef.current({ sourceIds: ["noaa-ncds"] }),
          layer: {
            id: NOAA_LAYER,
            type: "raster",
            source: NOAA_SOURCE,
            paint: { "raster-opacity": 0.9, "raster-fade-duration": 200 },
          },
          order: 12,
        });
        syncRasterSubLayer(map, layerVisible && showNoaaCharts && bboxIntersectsNorwayWaters(map), {
          sourceId: KARTVERKET_SOURCE,
          source: {
            type: "raster",
            tiles: [makeKartverketTileUrl(env.apiUrl)],
            tileSize: 256,
            minzoom: 3,
            maxzoom: 18,
          },
          contributors: resolveRef.current({ sourceIds: ["kartverket-sjokart"] }),
          layer: {
            id: KARTVERKET_LAYER,
            type: "raster",
            source: KARTVERKET_SOURCE,
            paint: { "raster-opacity": 0.9, "raster-fade-duration": 200 },
          },
          order: 13,
        });
      };

      const sync = () => {
        // Depth shaded relief (lowest layer)
        syncRasterSubLayer(map, layerVisible && showDepth, {
          sourceId: DEPTH_RELIEF_SOURCE,
          source: {
            type: "raster",
            tiles: [makeDepthReliefTileUrl(env.apiUrl)],
            tileSize: 256,
            minzoom: 0,
            maxzoom: 8,
          },
          contributors: resolveRef.current({ sourceIds: ["gebco"] }),
          layer: {
            id: DEPTH_RELIEF_LAYER,
            type: "raster",
            source: DEPTH_RELIEF_SOURCE,
            maxzoom: 8,
            paint: { "raster-opacity": 0.55, "raster-fade-duration": 200 },
          },
          order: 10,
        });

        // Depth contour lines (zoom 7+)
        syncRasterSubLayer(map, layerVisible && showDepth, {
          sourceId: DEPTH_CONTOUR_SOURCE,
          source: {
            type: "raster",
            tiles: [makeDepthContourTileUrl(env.apiUrl)],
            tileSize: 256,
            minzoom: 6,
          },
          contributors: resolveRef.current({ sourceIds: ["openseamap"] }),
          layer: {
            id: DEPTH_CONTOUR_LAYER,
            type: "raster",
            source: DEPTH_CONTOUR_SOURCE,
            minzoom: 6,
            paint: { "raster-opacity": 0.9, "raster-fade-duration": 200 },
          },
          order: 11,
        });

        syncCharts();

        // Seamarks (always on top of bathymetry/chart raster)
        syncRasterSubLayer(map, layerVisible && showSeamarks, {
          sourceId: SEAMARK_SOURCE,
          source: {
            type: "raster",
            tiles: [makeSeamarkTileUrl(env.apiUrl)],
            tileSize: 256,
            maxzoom: 18,
          },
          contributors: resolveRef.current({ sourceIds: ["openseamap", "openstreetmap"] }),
          layer: {
            id: SEAMARK_LAYER,
            type: "raster",
            source: SEAMARK_SOURCE,
            paint: { "raster-opacity": 0.95, "raster-fade-duration": 200 },
          },
          order: 14,
        });

        // Harbor markers (top layer)
        if (layerVisible && showHarbors) {
          if (!map.getSource(HARBOR_SOURCE)) {
            map.addSource(HARBOR_SOURCE, {
              type: "geojson",
              data: { type: "FeatureCollection", features: [] },
            });
          }
          // Symbol layer needs the per-type marker images. Loading is async; the
          // layer can be added before images resolve (MapLibre tolerates a missing
          // image by skipping the feature) so we kick off loads in parallel and
          // don't await them inside the sync handler.
          for (const type of HARBOR_TYPES) {
            void loadHarborImage(map, type);
          }
          if (!map.getLayer(HARBOR_ICON_LAYER)) {
            addLayerInSlot(
              map,
              {
                id: HARBOR_ICON_LAYER,
                type: "symbol",
                source: HARBOR_SOURCE,
                minzoom: HARBOR_MIN_ZOOM,
                layout: {
                  "icon-image": ["concat", HARBOR_IMAGE_PREFIX, ["get", "type"]],
                  "icon-size": HARBOR_ICON_SIZE_EXPR,
                  // The harbour of a town must not give way to the town's name.
                  "icon-allow-overlap": true,
                },
              },
              "overlay-markers",
              6,
            );
          }
          if (!map.getLayer(HARBOR_LABEL_LAYER)) {
            addLayerInSlot(
              map,
              {
                id: HARBOR_LABEL_LAYER,
                type: "symbol",
                source: HARBOR_SOURCE,
                minzoom: 11,
                layout: {
                  "text-field": ["get", "name"],
                  "text-font": ["Noto Sans Bold"],
                  "text-size": 11,
                  "text-anchor": "top",
                  "text-offset": [0, 1.6],
                },
                paint: labelPaint(darkRef.current),
              },
              "overlay-markers",
              5,
            );
          }
        } else {
          removeSlottedLayers(map, [HARBOR_LABEL_LAYER, HARBOR_ICON_LAYER], [HARBOR_SOURCE]);
        }

        // Tide / water-level / currents station markers
        if (layerVisible && showTideStations) {
          if (!map.getSource(STATION_SOURCE)) {
            map.addSource(STATION_SOURCE, {
              type: "geojson",
              data: { type: "FeatureCollection", features: [] },
            });
          }
          if (!map.getLayer(STATION_CIRCLE_LAYER)) {
            addLayerInSlot(
              map,
              {
                id: STATION_CIRCLE_LAYER,
                type: "circle",
                source: STATION_SOURCE,
                minzoom: STATION_MIN_ZOOM,
                paint: {
                  "circle-radius": STATION_RADIUS_EXPR,
                  "circle-color": STATION_COLOR_BY_RANK,
                  "circle-opacity": 0.9,
                  "circle-stroke-color": "#ffffff",
                  "circle-stroke-width": 1.5,
                },
              },
              "overlay-points",
              8,
            );
          }
          if (!map.getLayer(STATION_LABEL_LAYER)) {
            addLayerInSlot(
              map,
              {
                id: STATION_LABEL_LAYER,
                type: "symbol",
                source: STATION_SOURCE,
                minzoom: 10,
                layout: {
                  "text-field": ["get", "name"],
                  "text-font": ["Noto Sans Bold"],
                  "text-size": 11,
                  "text-anchor": "top",
                  "text-offset": [0, 0.8],
                  "text-allow-overlap": false,
                  "text-optional": true,
                },
                paint: labelPaint(darkRef.current),
              },
              "overlay-markers",
              7,
            );
          }
        } else {
          removeSlottedLayers(map, [STATION_LABEL_LAYER, STATION_CIRCLE_LAYER], [STATION_SOURCE]);
        }
      };

      const unsubscribeStyle = subscribeStyleLoaded(map, sync);
      if (!layerVisible || !showNoaaCharts) return unsubscribeStyle;

      // Panning can bring a chart provider's region into or out of view. A
      // stylesheet that is still being replaced rejects new sources; its own
      // load re-runs the full sync.
      const onMoveEnd = () => {
        if (map.getStyle()) syncCharts();
      };
      map.on("moveend", onMoveEnd);
      return () => {
        unsubscribeStyle();
        map.off("moveend", onMoveEnd);
      };
    },
    {
      deps: [
        layerVisible,
        showSeamarks,
        showDepth,
        showNoaaCharts,
        showHarbors,
        showTideStations,
        env.apiUrl,
      ],
    },
  );

  // Refetch harbors on viewport change
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !layerVisible || !showHarbors) return;
    void fetchHarbors();
    const onMoveEnd = () => {
      void fetchHarbors();
    };
    map.on("moveend", onMoveEnd);
    return () => {
      map.off("moveend", onMoveEnd);
      harborsFetchKeyRef.current = null;
    };
  }, [mapReady, mapRef, layerVisible, showHarbors, fetchHarbors]);

  // The URL includes the filter. One effect owns all station requests.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !layerVisible || !showTideStations) return;
    void fetchStations();
    const onMoveEnd = () => {
      void fetchStations();
    };
    map.on("moveend", onMoveEnd);
    return () => {
      map.off("moveend", onMoveEnd);
      stationsFetchKeyRef.current = null;
    };
  }, [mapReady, mapRef, layerVisible, showTideStations, fetchStations]);

  // Click handling — open place panel for clicked harbor
  useMapOverlayInteraction({
    id: "overlay-nautical-harbours",
    layerIds: [HARBOR_ICON_LAYER],
    priority: 50,
    enabled: layerVisible && showHarbors,
    onClick: ({ features }) => {
      const f = features[0];
      if (!f) return;
      const { id, type, name } = f.properties as HarborCollection["features"][number]["properties"];
      // These layers render Point features; narrowing beats a cast, which
      // silently produced undefined coordinates for any other geometry.
      if (f.geometry.type !== "Point") return;
      const [lng, lat] = f.geometry.coordinates;
      if (lng === undefined || lat === undefined) return;
      const kind = t(HARBOR_TYPE_STYLE[type].labelKey);
      const place = createPlace({
        primaryScheme: "osm",
        ids: { osm: id },
        name: name ?? kind,
        address: "",
        coordinates: [lng, lat],
        category: type,
        categoryLabel: kind,
        rawCategory: `nautical/${type}`,
      });
      usePlaceStore.getState().setSelectedPlace(place);
      useSidebarStore.getState().openSidebar(PANEL.PLACE);
    },
  });

  // Click handling — open place panel for clicked NOAA tide station.
  // Each station carries a `network` property; we route to the matching
  // place-resolver scheme (registered by the per-network knowledge integration).
  useMapOverlayInteraction({
    id: "overlay-nautical-tide-stations",
    layerIds: [STATION_CIRCLE_LAYER],
    priority: 50,
    enabled: layerVisible && showTideStations,
    onClick: ({ features }) => {
      const f = features[0];
      if (!f) return;
      const p = f.properties as Record<string, string | number | undefined>;
      const id = String(p.id ?? "").trim();
      if (!id) return;
      // These layers render Point features; narrowing beats a cast, which
      // silently produced undefined coordinates for any other geometry.
      if (f.geometry.type !== "Point") return;
      const [lng, lat] = f.geometry.coordinates;
      if (lng === undefined || lat === undefined) return;
      const name = String(p.name ?? id);
      const network = String(p.network ?? "noaa");
      const country = p.country ? String(p.country) : undefined;

      // Network → place scheme. Each knowledge-tides-* integration owns its
      // own resolver. Falls back to `coops:` for legacy NOAA entries.
      const scheme = (() => {
        switch (network) {
          case "noaa":
            return "coops";
          case "ca-iwls":
            return "ca-iwls";
          case "kartverket":
            return "kartverket";
          case "pegel":
            return "pegel";
          case "ioc":
            return "ioc";
          default:
            return "coops";
        }
      })();

      const place = createPlace({
        primaryScheme: scheme,
        ids: { [scheme]: id },
        name,
        address: "",
        countryCode: country?.toLowerCase(),
        coordinates: [lng, lat],
        category: "Tide Station",
        rawCategory: "marine/tide_station",
      });
      usePlaceStore.getState().setSelectedPlace(place);
      useSidebarStore.getState().openSidebar(PANEL.PLACE);
    },
  });

  return null;
}

export default NauticalLayer;
