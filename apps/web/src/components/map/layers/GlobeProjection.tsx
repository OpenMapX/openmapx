"use client";

import { lerpHex, useLayerStore, useNavigationStore } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInterval } from "@/hooks/useTimers";
import { useDarkMap } from "@/integration-api/map/labelPaint";
import { addLayerInSlot, unregisterLayerSlot } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import { type SceneLight, useSceneLight } from "@/integration-api/map/sceneLight";
import { useReducedSceneDetail } from "@/integration-api/map/sceneQuality";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { applySecondaryLabels } from "../ambientPlaceStyle";
import { useTiltBand } from "../useTiltBand";
import { type GlobeSkyContent, GlobeSkyLayer, type GlobeSkyOptions } from "./globe/GlobeSkyLayer";
import { MILKY_WAY_ATTRIBUTION, NIGHT_LIGHTS_ATTRIBUTION } from "./globe/globeCredits";
import { useGlobeLightingActive } from "./globe/globeLighting";
import { MercatorHorizon } from "./globe/MercatorHorizon";

type SkySpecification = Parameters<maplibregl.Map["setSky"]>[0];

// MapLibre's own haze is off while the globe draws its own glow, and takes
// over in tilted views as that glow fades out between zoom 5 and 7.
const VECTOR_ATMOSPHERE: SkySpecification["atmosphere-blend"] = [
  "interpolate",
  ["linear"],
  ["zoom"],
  0,
  0,
  5,
  0,
  7,
  0.37,
  8,
  0.25,
  11,
  0,
];
const SATELLITE_ATMOSPHERE: SkySpecification["atmosphere-blend"] = [
  "interpolate",
  ["linear"],
  ["zoom"],
  0,
  0,
  5,
  0,
  7,
  0.32,
  8,
  0,
];

// Without the globe's own sky (a GPU that cannot run it), MapLibre's haze
// stays on at every globe zoom, as it did before the globe had a sky.
const FALLBACK_VECTOR_ATMOSPHERE: SkySpecification["atmosphere-blend"] = [
  "interpolate",
  ["linear"],
  ["zoom"],
  0,
  0.6,
  5,
  0.6,
  8,
  0.25,
  11,
  0,
];
const FALLBACK_SATELLITE_ATMOSPHERE: SkySpecification["atmosphere-blend"] = [
  "interpolate",
  ["linear"],
  ["zoom"],
  0,
  0.95,
  5,
  0.95,
  8,
  0,
];

// MapLibre draws its fog after every flat layer once the camera tilts past 60°,
// so it would wash out the far end of the route in 3D navigation. 1 turns it
// off. MercatorHorizon draws the haze beneath the route instead.
const NO_GROUND_FOG = 1;

// Vector bases take their sky colours from the scene light; the blends stay per theme.
const LIGHT_SKY_BLEND: SkySpecification = {
  "sky-horizon-blend": 0.5,
  "horizon-fog-blend": 0.4,
  "fog-ground-blend": NO_GROUND_FOG,
};

const DARK_SKY_BLEND: SkySpecification = {
  "sky-horizon-blend": 0.6,
  "horizon-fog-blend": 0.4,
  "fog-ground-blend": NO_GROUND_FOG,
};

const SATELLITE_SKY: SkySpecification = {
  "sky-color": "#0a0a2e",
  "horizon-color": "#1a3a5e",
  "fog-color": "#000000",
  "sky-horizon-blend": 0.7,
  "horizon-fog-blend": 0.3,
  "fog-ground-blend": NO_GROUND_FOG,
  "atmosphere-blend": SATELLITE_ATMOSPHERE,
};

const SATELLITE_BG = "#020306";

/** City lights and the rest of the lighting are gone from this zoom. */
const LIGHTING_MAX_ZOOM = 7;
/** Below this zoom the sky is mostly space, whatever the theme. */
const SPACE_MAX_ZOOM = 6.5;
/** The terminator moves a quarter of a degree a minute. */
const SUN_REFRESH_MS = 60_000;

const ZOOM_OUT_THRESHOLD = 11;
const ZOOM_OUT_TARGET = 3;
const ZOOM_OUT_DURATION = 1500;

function getSky(
  activeLayer: string,
  isDark: boolean,
  ownSky: boolean,
  sceneSky: SceneLight["sky"],
): SkySpecification {
  const satellite = activeLayer === "satellite";
  const sky: SkySpecification = satellite
    ? SATELLITE_SKY
    : {
        "sky-color": sceneSky.skyColor,
        "horizon-color": sceneSky.horizonColor,
        "fog-color": sceneSky.fogColor,
        ...(isDark ? DARK_SKY_BLEND : LIGHT_SKY_BLEND),
        "atmosphere-blend": VECTOR_ATMOSPHERE,
      };
  if (ownSky) return sky;
  return {
    ...sky,
    "atmosphere-blend": satellite ? FALLBACK_SATELLITE_ATMOSPHERE : FALLBACK_VECTOR_ATMOSPHERE,
  };
}

const NOTHING_DRAWN: GlobeSkyContent = { milkyWay: false, nightLights: false };

/** Behind the globe: the scene's horizon colour, or deep space over imagery. */
function backgroundColor(activeLayer: string, sceneSky: SceneLight["sky"]): string {
  if (activeLayer === "satellite") return SATELLITE_BG;
  return sceneSky.horizonColor;
}

function rgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

interface SkyOverride {
  original: SkySpecification;
  applied: SkySpecification;
}

function restoreSky(map: maplibregl.Map, override: SkyOverride | null): void {
  // MapLibre 6 returns the stylesheet's sky by reference. A different one
  // belongs to a replacement style and must never receive the old palette.
  if (!override || !map.getStyle() || map.getSky() !== override.applied) return;
  // Clearing the stylesheet first forces even a partial or empty authored
  // spec to be reapplied. MapLibre's clear installs a transparent sky, not
  // the style-spec defaults. Reset every overridden property on Sky itself
  // before the final merge. Undefined tells PropertyValue to use its own
  // default and is internal to this reset, never part of the authored spec.
  if (override.original) map.style?.setSky();
  const defaults = Object.fromEntries(Object.keys(override.applied).map((key) => [key, undefined]));
  map.style?.sky.setSky(defaults, { validate: false });
  map.setSky(override.original);
}

export function GlobeProjection({ mountainous = false }: { mountainous?: boolean }) {
  const mapContext = useMap();
  const { mapRef, mapReady } = mapContext;
  const globeView = useLayerStore((s) => s.globeView);
  const globeCameraBehavior = useLayerStore((s) => s.globeCameraBehavior);
  const globeLighting = useGlobeLightingActive();
  const activeLayer = useLayerStore((s) => s.activeLayer);
  const isDark = useDarkMap();
  // Initialise to false so the zoom-out animation also triggers on page
  // reload when globeView was persisted — otherwise the map would start at
  // a high zoom (e.g. geolocation zoom 14) where the globe preset already
  // blends to flat mercator and the user wouldn't see the globe.
  const prevGlobeRef = useRef(false);
  const satellite = activeLayer === "satellite";
  const palette = useSceneLight((light) => light.sky);
  const sceneSky = useMemo(
    () =>
      mountainous
        ? { ...palette, horizonColor: lerpHex(palette.horizonColor, palette.skyColor, 0.35) }
        : palette,
    [palette, mountainous],
  );
  const background = backgroundColor(activeLayer, sceneSky);
  const tilt = useTiltBand(!globeView && (activeLayer === "default" || activeLayer === "terrain"));
  const reduced = useReducedSceneDetail();
  const tilted = tilt !== "flat";
  const browsing = useNavigationStore((s) => s.status === "idle");
  const horizon = useMemo(() => new MercatorHorizon(), []);
  const override = useRef<SkyOverride | null>(null);
  const skyZoom = useSkyZoom(globeView);
  const [skyUnavailable, setSkyUnavailable] = useState(false);
  const [drawn, setDrawn] = useState<GlobeSkyContent>(NOTHING_DRAWN);
  const ownSky = !skyUnavailable;
  // Shows only in frames without the sky layer, such as a style reload: keep
  // it dark where the sky would be space, so the globe does not flash light.
  const containerBackground = skyZoom.space && ownSky ? SATELLITE_BG : background;

  const options = useMemo<GlobeSkyOptions>(
    () => ({
      lighting: globeLighting,
      base: satellite ? "satellite" : "map",
      dark: isDark,
      themeSky: rgb(background),
    }),
    [globeLighting, satellite, isDark, background],
  );
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const skyLayerRef = useRef<GlobeSkyLayer | null>(null);

  useMapStyleEffect(
    mapContext,
    (map) => {
      const container = map.getContainer();
      const previousBackground = container.style.backgroundColor;
      if (globeView) container.style.backgroundColor = containerBackground;

      const apply = () => {
        const projection = globeView ? "globe" : "mercator";
        if ((map.getProjection()?.type ?? "mercator") !== projection) {
          map.setProjection({ type: projection });
        }
        if (!globeView && !tilted) {
          restoreSky(map, override.current);
          override.current = null;
          return;
        }
        const sky = getSky(activeLayer, isDark, ownSky, sceneSky);
        if (!globeView) sky["atmosphere-blend"] = 0;
        const currentSky = map.getSky();
        if (
          Object.entries(sky).some(
            ([key, value]) =>
              JSON.stringify(currentSky?.[key as keyof SkySpecification]) !== JSON.stringify(value),
          )
        ) {
          const original =
            override.current && override.current.applied === currentSky
              ? override.current.original
              : currentSky;
          map.setSky(sky);
          override.current = { original, applied: sky };
        }
      };

      const unsubscribe = subscribeStyleLoaded(map, apply);

      return () => {
        unsubscribe();
        container.style.backgroundColor = previousBackground;
      };
    },
    { deps: [globeView, tilted, activeLayer, isDark, ownSky, sceneSky, containerBackground] },
  );

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    return () => {
      restoreSky(map, override.current);
      override.current = null;
    };
  }, [mapReady, mapRef]);

  useEffect(() => {
    horizon.setColor(rgb(sceneSky.horizonColor));
  }, [horizon, sceneSky.horizonColor]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !tilted || reduced) return;
    const unsubscribe = subscribeStyleLoaded(map, () => {
      // Above the browsing scene, just below the time zone tint.
      if (!map.getLayer(horizon.id)) addLayerInSlot(map, horizon, "area-overlays", 19);
    });
    return () => {
      unsubscribe();
      if (map.getLayer(horizon.id)) map.removeLayer(horizon.id);
      horizon.onRemove();
      unregisterLayerSlot(horizon.id);
    };
  }, [horizon, tilted, reduced, mapReady, mapRef]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !browsing || tilt === "flat") return;
    return applySecondaryLabels(map, tilt === "steep");
  }, [mapReady, mapRef, browsing, tilt]);

  // One sky layer while the globe is on: theme, base map, lighting and style
  // reloads update or re-add it rather than reloading its textures.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !globeView) return;

    const sky = new GlobeSkyLayer(optionsRef.current, {
      onContent: setDrawn,
      onUnavailable: () => setSkyUnavailable(true),
    });
    skyLayerRef.current = sky;
    // Style reloads (including WebGL context restoration) drop custom layers.
    // Re-add with fresh GPU resources, below every overlay and label.
    const unsubscribe = subscribeStyleLoaded(map, () => {
      if (!map.getLayer(sky.id)) addLayerInSlot(map, sky, "base-raster", 900);
    });

    return () => {
      unsubscribe();
      if (map.getLayer(sky.id)) map.removeLayer(sky.id);
      // A replacement style may already have dropped the layer without its
      // onRemove callback. Disposal is idempotent and also covers that path.
      sky.dispose();
      unregisterLayerSlot(sky.id);
      if (skyLayerRef.current === sky) skyLayerRef.current = null;
    };
  }, [globeView, mapReady, mapRef]);

  useEffect(() => {
    skyLayerRef.current?.setOptions(options);
  }, [options]);

  // Move the terminator on without an animation loop: one repaint a minute
  // while the lighting is visible, and one when the page becomes visible again.
  const lightingVisible = globeLighting && skyZoom.lighting;
  const sunRefreshActive = Boolean(mapReady && mapRef.current && lightingVisible);
  const repaintIfVisible = useCallback(() => {
    const map = mapRef.current;
    if (map && document.visibilityState !== "hidden") map.triggerRepaint();
  }, [mapRef]);

  useInterval(repaintIfVisible, sunRefreshActive ? SUN_REFRESH_MS : null);

  useEffect(() => {
    if (!sunRefreshActive) return;
    document.addEventListener("visibilitychange", repaintIfVisible);
    return () => {
      document.removeEventListener("visibilitychange", repaintIfVisible);
    };
  }, [sunRefreshActive, repaintIfVisible]);

  // Credit what the layer actually drew, not what it was asked to draw.
  const credits = useMemo<Attribution[]>(() => {
    if (!globeView) return [];
    return [
      ...(drawn.milkyWay ? [MILKY_WAY_ATTRIBUTION] : []),
      ...(drawn.nightLights ? [NIGHT_LIGHTS_ATTRIBUTION] : []),
    ];
  }, [globeView, drawn]);
  useMapAttributions("globe-sky", credits);

  // Zoom out to showcase the globe when toggling on from a zoomed-in view
  useMapStyleEffect(
    mapContext,
    (map) => {
      const justEnabled = globeView && !prevGlobeRef.current;
      prevGlobeRef.current = globeView;

      if (!justEnabled || globeCameraBehavior === "preserve") return;
      if (map.getZoom() <= ZOOM_OUT_THRESHOLD) return;

      const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (prefersReducedMotion) {
        map.jumpTo({ zoom: ZOOM_OUT_TARGET }, { programmatic: true });
      } else {
        map.easeTo({ zoom: ZOOM_OUT_TARGET, duration: ZOOM_OUT_DURATION }, { programmatic: true });
      }
    },
    { deps: [globeView, globeCameraBehavior] },
  );

  return null;
}

interface SkyZoom {
  /** Day and night, city lights and the Sun draw. */
  lighting: boolean;
  /** The background is mostly space. */
  space: boolean;
}

const HIDDEN: SkyZoom = { lighting: false, space: false };

function skyZoomAt(zoom: number): SkyZoom {
  return {
    lighting: zoom < LIGHTING_MAX_ZOOM,
    space: zoom < SPACE_MAX_ZOOM,
  };
}

/** Which parts of the globe's sky the camera's zoom shows; changes only at the thresholds. */
function useSkyZoom(globeView: boolean): SkyZoom {
  const { mapRef, mapReady } = useMap();
  const [zoomState, setZoomState] = useState<SkyZoom>(HIDDEN);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !globeView) return;
    const update = () => {
      const next = skyZoomAt(map.getZoom());
      setZoomState((current) =>
        current.lighting === next.lighting && current.space === next.space ? current : next,
      );
    };
    update();
    map.on("zoom", update);
    return () => {
      map.off("zoom", update);
    };
  }, [globeView, mapReady, mapRef]);
  return globeView ? zoomState : HIDDEN;
}
