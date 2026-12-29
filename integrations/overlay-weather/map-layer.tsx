"use client";

import {
  type CurrentWeather,
  type RadarMeta,
  useDebouncedCallback,
  useOverlayExclusion,
  type WeatherSubLayer,
} from "@openmapx/core";
import { useEffect, useMemo, useRef } from "react";
import { addLayerInSlot, removeSlottedLayers } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useSlottedLayersCleanup } from "@/integration-api/map/useSlottedLayersCleanup";
import { addAttributedRasterSource } from "@/integration-api/overlay/rasterMapContribution";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useOverlayInForeground } from "@/integration-api/overlay/useOverlayInForeground";
import { useRasterMapAttributions } from "@/integration-api/overlay/useRasterMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { effectiveWeatherSubLayer, useWeatherStore } from "./store";

const RADAR_SOURCE_PREFIX = "weather-radar-";
const RADAR_LAYER_PREFIX = "weather-radar-layer-";
const OWM_SOURCE_ID = "weather-owm-source";
const OWM_LAYER_ID = "weather-owm-layer";
const WINDOW_SIZE = 5;
const RADAR_REFRESH_MS = 5 * 60 * 1000;
const RADAR_RETRY_MS = 60_000;

const OWM_LAYER_MAP: Record<WeatherSubLayer, string | null> = {
  radar: null,
  temperature: "temp_new",
  clouds: "clouds_new",
  wind: "wind_new",
  pressure: "pressure_new",
  precipitation: "precipitation_new",
};

interface CurrentWeatherAnswer {
  current?: CurrentWeather;
  contributors?: unknown;
  source?: string;
}

interface ReverseGeocodeAnswer {
  city?: string;
  address?: string;
  contributors?: unknown;
  sourceIds?: string[];
  sourceId?: string;
  source?: string;
}

export function WeatherLayer() {
  const mapContext = useMap();
  const { mapRef, mapReady } = mapContext;
  const env = useEnv();
  const layerVisible = useWeatherStore((s) => s.layerVisible);
  const resolve = useContributorResolver();
  // Sources are added from effects that must not rerun when the registry loads:
  // a new resolver reaches existing sources through the attribution hook below,
  // which updates their credit in place.
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  // What to render, not what was asked for: an OWM layer requested while OWM
  // is unavailable (deep link, key removed) renders radar instead of 503 tiles.
  const activeSubLayer = useWeatherStore(effectiveWeatherSubLayer);
  const radarPastFrames = useWeatherStore((s) => s.radarPastFrames);
  const radarNowcastFrames = useWeatherStore((s) => s.radarNowcastFrames);
  const radarFrameIndex = useWeatherStore((s) => s.radarFrameIndex);
  const radarPlaying = useWeatherStore((s) => s.radarPlaying);
  const setRadarMeta = useWeatherStore((s) => s.setRadarMeta);
  const setRadarFrameIndex = useWeatherStore((s) => s.setRadarFrameIndex);
  const setOwmAvailable = useWeatherStore((s) => s.setOwmAvailable);
  const setRadarLoading = useWeatherStore((s) => s.setRadarLoading);
  const setRadarUnavailable = useWeatherStore((s) => s.setRadarUnavailable);

  useOverlayExclusion("weather", layerVisible);

  const mountedRadarFrames = useRef(new Map<number, string>());
  useSlottedLayersCleanup(mapRef, () => {
    const frames = [...mountedRadarFrames.current.keys()];
    return {
      layerIds: [OWM_LAYER_ID, ...frames.map((i) => `${RADAR_LAYER_PREFIX}${i}`)],
      sourceIds: [OWM_SOURCE_ID, ...frames.map((i) => `${RADAR_SOURCE_PREFIX}${i}`)],
    };
  });
  const allFrames = useMemo(
    () => [...radarPastFrames, ...radarNowcastFrames],
    [radarPastFrames, radarNowcastFrames],
  );

  useRasterMapAttributions(
    "weather",
    activeSubLayer === "radar"
      ? allFrames.map((_, i) => ({
          sourceId: `${RADAR_SOURCE_PREFIX}${i}`,
          layerId: `${RADAR_LAYER_PREFIX}${i}`,
          contributors: resolve({ sourceIds: ["rainviewer"] }),
        }))
      : [
          {
            sourceId: OWM_SOURCE_ID,
            layerId: OWM_LAYER_ID,
            contributors: resolve({ sourceIds: ["openweathermap"] }),
          },
        ],
    layerVisible,
  );

  // Fetch OWM availability
  useEffect(() => {
    if (!layerVisible) return;
    const controller = new AbortController();
    const { signal } = controller;
    fetch(`${env.apiUrl}/api/integrations/overlay-weather/config`, { signal })
      .then((r) => r.json())
      .then((cfg: Record<string, boolean>) => {
        if (!signal.aborted) setOwmAvailable(cfg.temperature === true);
      })
      .catch(() => {
        if (!signal.aborted) setOwmAvailable(false);
      });
    return () => {
      controller.abort();
      // A reopened overlay must recheck the supplier policy. Only reuse
      // frames during tab or sub-layer switches within this open session.
      if (useWeatherStore.getState().radarHost) setRadarMeta("", [], []);
    };
  }, [layerVisible, env.apiUrl, setOwmAvailable, setRadarMeta]);

  const radarActive = useOverlayInForeground(layerVisible && activeSubLayer === "radar");
  useEffect(() => {
    if (!radarActive) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      // Keep a regular refresh scheduled even if this request hangs.
      timer = setTimeout(tick, RADAR_REFRESH_MS);
      void refresh();
    };
    const refresh = async () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      let res: Response | undefined;
      try {
        setRadarLoading(true);
        res = await fetch(`${env.apiUrl}/api/integrations/overlay-weather/radar/meta`, {
          signal,
        });
        if (signal.aborted) return;
        if (!res.ok) throw new Error("Radar unavailable");
        const data = (await res.json()) as RadarMeta;
        if (signal.aborted) return;
        setRadarMeta(data.host, data.past, data.nowcast);
        setRadarUnavailable(false);
      } catch {
        if (signal.aborted) return;
        // The unavailable legend has no playback controls. Retire the frames
        // with it so the map cannot keep cycling through stale observations.
        setRadarMeta("", [], []);
        setRadarUnavailable(true);
        // A policy denial can wait until the usual refresh.
        if (res?.status !== 451) {
          clearTimeout(timer);
          timer = setTimeout(tick, RADAR_RETRY_MS);
        }
      } finally {
        if (!signal.aborted) setRadarLoading(false);
      }
    };
    // Keep the remaining interval across quick switches. After missing a
    // refresh, retire the old "Now" frame before starting playback again.
    const { radarUpdatedAt } = useWeatherStore.getState();
    const age = radarUpdatedAt === null ? null : Date.now() - radarUpdatedAt;
    if (age !== null && age >= 0 && age < RADAR_REFRESH_MS) {
      timer = setTimeout(tick, RADAR_REFRESH_MS - age);
    } else {
      if (age !== null) setRadarMeta("", [], []);
      tick();
    }
    return () => {
      clearTimeout(timer);
      controller?.abort();
      setRadarLoading(false);
    };
  }, [radarActive, env.apiUrl, setRadarMeta, setRadarLoading, setRadarUnavailable]);

  // Radar animation: use store.getState() to avoid re-creating interval on every frame
  const frameCountRef = useRef(allFrames.length);
  frameCountRef.current = allFrames.length;

  useEffect(() => {
    if (!radarActive || !radarPlaying || allFrames.length === 0) return;

    const animation = setInterval(() => {
      const current = useWeatherStore.getState().radarFrameIndex;
      setRadarFrameIndex((current + 1) % frameCountRef.current);
    }, 500);

    return () => clearInterval(animation);
  }, [radarActive, radarPlaying, allFrames.length, setRadarFrameIndex]);

  // Manage radar tile sources/layers with sliding window
  useMapStyleEffect(
    mapContext,
    (map) => {
      const removeFrame = (i: number) => {
        removeSlottedLayers(map, [`${RADAR_LAYER_PREFIX}${i}`], [`${RADAR_SOURCE_PREFIX}${i}`]);
        mountedRadarFrames.current.delete(i);
      };
      const syncLayer = () => {
        // Catalog indices are reusable; a different path is a new acquisition.
        // Iterate mounted ownership, not the new (possibly shorter) catalog.
        for (const [i, path] of mountedRadarFrames.current) {
          if (allFrames[i]?.path !== path) removeFrame(i);
        }
        // The refresh effect may already have retired this catalog in this commit.
        if (
          !layerVisible ||
          activeSubLayer !== "radar" ||
          allFrames.length === 0 ||
          !useWeatherStore.getState().radarHost
        ) {
          for (const i of mountedRadarFrames.current.keys()) removeFrame(i);
          return;
        }

        // During playback, bias the window forward to preload upcoming frames
        const preloadAhead = radarPlaying ? 2 : 0;
        const halfWindow = Math.floor(WINDOW_SIZE / 2);
        const activeFrame = Math.min(radarFrameIndex, allFrames.length - 1);
        const windowStart = Math.max(0, activeFrame - halfWindow);
        const windowEnd = Math.min(allFrames.length, windowStart + WINDOW_SIZE + preloadAhead);

        for (const [offset, frame] of allFrames.slice(windowStart, windowEnd).entries()) {
          const i = windowStart + offset;
          const sourceId = `${RADAR_SOURCE_PREFIX}${i}`;
          const layerId = `${RADAR_LAYER_PREFIX}${i}`;
          mountedRadarFrames.current.set(i, frame.path);

          if (!map.getSource(sourceId)) {
            const proxyTileUrl = `${env.apiUrl}/api/integrations/overlay-weather/radar/tile/{z}/{x}/{y}?path=${encodeURIComponent(frame.path)}`;
            addAttributedRasterSource(
              map,
              sourceId,
              {
                type: "raster",
                tiles: [proxyTileUrl],
                tileSize: 256,
                maxzoom: 7,
              },
              resolveRef.current({ sourceIds: ["rainviewer"] }),
            );
          }

          const opacity = i === activeFrame ? 0.7 : 0;
          if (!map.getLayer(layerId)) {
            addLayerInSlot(
              map,
              {
                id: layerId,
                type: "raster",
                source: sourceId,
                paint: {
                  "raster-opacity": opacity,
                },
              },
              "raster-overlays",
              20,
            );
          } else if (map.getPaintProperty(layerId, "raster-opacity") !== opacity) {
            // Every styledata reruns this pass; an unconditional setter would
            // schedule a style update for each frame each time.
            map.setPaintProperty(layerId, "raster-opacity", opacity);
          }
        }

        // Remove sources outside the actual mounted window.
        for (const i of mountedRadarFrames.current.keys()) {
          if (i < windowStart || i >= windowEnd) removeFrame(i);
        }
      };

      return subscribeStyleLoaded(map, syncLayer);
    },
    {
      deps: [layerVisible, activeSubLayer, allFrames, radarFrameIndex, radarPlaying, env.apiUrl],
    },
  );

  // Manage OWM tile layer
  useMapStyleEffect(
    mapContext,
    (map) => {
      const owmLayerName = OWM_LAYER_MAP[activeSubLayer];
      let installedSource: ReturnType<typeof map.getSource> | undefined;

      const syncLayer = () => {
        if (!layerVisible || !owmLayerName) {
          removeSlottedLayers(map, [OWM_LAYER_ID], [OWM_SOURCE_ID]);
          return;
        }

        if (
          installedSource &&
          map.getSource(OWM_SOURCE_ID) === installedSource &&
          map.getLayer(OWM_LAYER_ID)
        )
          return;

        const tileUrl = `${env.apiUrl}/api/integrations/overlay-weather/tiles/${owmLayerName}/{z}/{x}/{y}.png`;

        // A source left by an earlier sub-layer or API URL has the wrong tiles.
        removeSlottedLayers(map, [OWM_LAYER_ID], [OWM_SOURCE_ID]);
        addAttributedRasterSource(
          map,
          OWM_SOURCE_ID,
          {
            type: "raster",
            tiles: [tileUrl],
            tileSize: 256,
          },
          resolveRef.current({ sourceIds: ["openweathermap"] }),
        );

        addLayerInSlot(
          map,
          {
            id: OWM_LAYER_ID,
            type: "raster",
            source: OWM_SOURCE_ID,
            paint: { "raster-opacity": 0.5 },
          },
          "raster-overlays",
          21,
        );
        installedSource = map.getSource(OWM_SOURCE_ID);
      };

      return subscribeStyleLoaded(map, syncLayer);
    },
    { deps: [layerVisible, activeSubLayer, env.apiUrl] },
  );

  // Fetch current weather + reverse geocode for viewport center (displayed in legend).
  // Only the latest viewport's answer may reach the legend: a newer move, or
  // the layer going away, aborts the request in flight, so a slow answer for
  // an earlier center never overwrites a newer one, and weather and place
  // name always describe the same point.
  const weatherRequestRef = useRef<AbortController | null>(null);
  const debouncedWeatherFetch = useDebouncedCallback(async () => {
    const map = mapRef.current;
    if (!map || !layerVisible) return;
    weatherRequestRef.current?.abort();
    const request = new AbortController();
    weatherRequestRef.current = request;
    const { signal } = request;
    const center = map.getCenter();
    const lat = center.lat.toFixed(2);
    const lng = center.lng.toFixed(2);
    const readJson = async <T,>(url: string): Promise<T | null> => {
      try {
        const res = await fetch(url, { signal });
        return res.ok ? ((await res.json()) as T) : null;
      } catch {
        return null;
      }
    };
    const [data, geo] = await Promise.all([
      readJson<CurrentWeatherAnswer>(
        `${env.apiUrl}/api/integrations/weather/current?lat=${lat}&lng=${lng}`,
      ),
      readJson<ReverseGeocodeAnswer>(
        `${env.apiUrl}/api/integrations/geocoding/geocode/reverse?lat=${lat}&lng=${lng}`,
      ),
    ]);
    if (signal.aborted) return;
    weatherRequestRef.current = null;
    const store = useWeatherStore.getState();
    useWeatherStore.setState({ currentWeatherFailed: !data?.current });
    // A failed half is cleared rather than kept: the previous center's weather
    // under this center's name (or the reverse) would describe neither.
    if (data?.current) {
      store.setCurrentWeather(
        data.current,
        resolve({
          contributors: data.contributors,
          sourceIds: typeof data.source === "string" ? [data.source] : [],
        }),
        [Number(lng), Number(lat)],
      );
    } else {
      store.setCurrentWeather(null);
    }
    if (geo) {
      const name = geo.city ?? geo.address?.split(",")[0] ?? "";
      store.setLocationName(
        name,
        resolve({
          contributors: geo.contributors,
          sourceIds:
            geo.sourceIds ??
            [geo.sourceId ?? geo.source].filter((id): id is string => typeof id === "string"),
        }),
      );
    } else {
      store.setLocationName("");
    }
  }, 1500);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !layerVisible) return;
    void debouncedWeatherFetch();
    map.on("moveend", debouncedWeatherFetch);
    return () => {
      map.off("moveend", debouncedWeatherFetch);
      weatherRequestRef.current?.abort();
      weatherRequestRef.current = null;
    };
  }, [mapReady, mapRef, layerVisible, debouncedWeatherFetch]);

  return null;
}
