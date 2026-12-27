"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import { useColorScheme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import type { LngLat } from "@openmapx/core";
import {
  isBuildingStyleLayer,
  readLastMapView,
  useMapStore,
  useNavigationStore,
  useSettingsStore,
  writeLastMapView,
} from "@openmapx/core";
import { MAP_LINK_PARAMS } from "@openmapx/core/map-link-params";
import type * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { showPackage } from "@/app/settings/offline/fitPackageBbox";
import { useMap } from "@/integration-api/map/MapContext";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import {
  installedNativeBasemap,
  type NativeBasemapCandidate,
} from "@/integration-api/overlay/nativeBasemap";
import { attributedRasterRequestTransform } from "@/integration-api/overlay/rasterResponseProtocol";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import type { BasemapEnv } from "@/integration-api/runtime/env";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useBasemapEnv } from "@/integration-api/runtime/useBasemapEnv";
import { createBasemapFallback } from "@/lib/basemapFallback";
import { clientLog } from "@/lib/clientLog";
import { loadMaptilerStyle, loadOpenMapXStyle } from "@/lib/map";
import { initializeMapClickModes } from "@/lib/mapClickModes";
import { loadMapLibreRuntime, type MapLibreRuntime } from "@/lib/maplibreRuntime";
import type { MapStyleVariant } from "@/lib/mapStyleAssets";
import { useForegroundLocation } from "@/lib/mobile/useForegroundLocation";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { captureNativeBasemapRequest } from "@/lib/nativeBasemapAcquisition";
import {
  ensureOfflinePackageRuntime,
  OFFLINE_PACKAGE_CHANGED_EVENT,
  offlineStartArea,
  registerOfflinePmtilesProtocol,
  selectOnlineFirstOpenMapXStyle,
  setOfflinePackageActive,
} from "@/lib/offlineAreas";
import { localizeMapLabels } from "./localizeTextField";

/** The main map uses its camera-aware 3D layer instead of basemap extrusions. */
function withoutNativeBuildingExtrusions(style: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(style.layers)) return style;
  const layers = style.layers.filter((layer) => {
    if (!layer || typeof layer !== "object") return true;
    return layer.type !== "fill-extrusion" || !isBuildingStyleLayer(layer);
  });
  return layers.length === style.layers.length ? style : { ...style, layers };
}

type BasemapFallback = ReturnType<typeof createBasemapFallback>;

/** What the operator's configuration and the viewer's colour scheme ask the map to draw. */
interface BasemapSelection {
  basemap: BasemapEnv;
  fallback: BasemapFallback;
  mapStyle: string;
  variant: MapStyleVariant;
}

async function loadStyleForViewport(
  { basemap, fallback, mapStyle, variant }: BasemapSelection,
  maplibre: MapLibreRuntime,
): Promise<NativeBasemapCandidate> {
  const acquisition = captureNativeBasemapRequest(basemap);
  const { env } = acquisition;
  if (env.styleProvider !== "openmapx") {
    return acquisition.bind(
      withoutNativeBuildingExtrusions(await loadMaptilerStyle(mapStyle, env)),
      false,
    );
  }

  const [configuredStyle, resolver] = await Promise.all([
    loadOpenMapXStyle(env, variant),
    ensureOfflinePackageRuntime(),
  ]);
  const packageRecords =
    resolver
      ?.compatiblePackageIds()
      .map((packageId) => resolver.get(packageId))
      .filter((record) => record !== undefined) ?? [];
  const selected = await selectOnlineFirstOpenMapXStyle(
    configuredStyle,
    packageRecords.map((record) => ({ packageId: record.id, manifest: record.manifest })),
    { apiBaseUrl: env.apiUrl },
  );
  if (selected.offline && resolver) registerOfflinePmtilesProtocol(maplibre, resolver);
  const candidate = acquisition.bind(
    withoutNativeBuildingExtrusions(selected.style),
    selected.offline,
    packageRecords,
  );
  fallback?.apply(candidate);
  return candidate;
}

export function MapCanvas({
  carSurface = false,
  onSurfaceError,
}: {
  carSurface?: boolean;
  onSurfaceError?: (code: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const { mapRef, mapReady, notifyMapReady, notifyStyleReload } = useMap();
  const basemap = useBasemapEnv();
  const fallback = useMemo(() => createBasemapFallback(basemap), [basemap]);
  // Credits follow the tiles on the map, which can still be those of the
  // previous configuration while the style for a new one loads.
  const [installedFallback, setInstalledFallback] = useState<BasemapFallback>();
  useRenderedMapAttributions("basemap-fallback", [], Boolean(installedFallback), {
    resolveTileCoverageContributors: () => installedFallback?.contributors(mapRef.current) ?? [],
  });
  const locale = useLocale();
  const showLocalScript = useSettingsStore((s) => s.showLocalScript);
  const t = useTranslations("map");
  const tCommon = useTranslations("common");
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [retryKey, setRetryKey] = useState(0);
  const attemptRef = useRef(0);
  // The map the current attempt builds, for the first location fix to land on.
  const mapInitializationRef = useRef<Promise<maplibregl.Map | undefined> | null>(null);
  // Whether the camera belongs to someone other than the first fix: a view the
  // page opened on, the view the map was last left on, or a move the user made.
  const cameraTakenRef = useRef(false);
  const startedOfflineRef = useRef(false);
  // The attempt whose first location fix has been asked for.
  const initialFixAttemptRef = useRef<number | null>(null);
  const { mode, systemMode } = useColorScheme();
  const resolvedMode = mode === "system" ? systemMode : mode;
  const mapStyle = resolvedMode === "dark" ? "streets-v2-dark" : "bright-v2";
  const variant: MapStyleVariant = resolvedMode === "dark" ? "dark" : "light";
  const selection = useMemo<BasemapSelection>(
    () => ({ basemap, fallback, mapStyle, variant }),
    [basemap, fallback, mapStyle, variant],
  );
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  // The selection the latest style request was made for.
  const requestedSelectionRef = useRef(selection);
  const styleRequestRef = useRef(0);
  // Loads the current selection into the map. Only a ready map has one.
  const applySelectionRef = useRef<(() => void) | null>(null);
  const setCenter = useMapStore((s) => s.setCenter);
  const setZoom = useMapStore((s) => s.setZoom);
  const setBearing = useMapStore((s) => s.setBearing);
  const setPitch = useMapStore((s) => s.setPitch);
  const setUserLocation = useMapStore((s) => s.setUserLocation);
  const requestFix = useForegroundLocation();
  const { isInstalledShell, permission: nativePermission } = useMobileRuntime();
  useEffect(() => {
    if (!containerRef.current) return;
    if (!carSurface) initializeMapClickModes();

    // Read initial viewport values once at mount — not reactive dependencies.
    // Adding center/zoom/bearing/pitch to the dep array would cause the map to
    // be destroyed and re-created every time the user pans or zooms.
    const { bearing, pitch, ...storeView } = useMapStore.getState();
    // A view the page was opened on (a shared link, a reload) wins; otherwise
    // reopen where the map was last left, unless the user switched that off.
    const linkedView = new URLSearchParams(window.location.search).has(MAP_LINK_PARAMS.camera);
    const lastView = carSurface || linkedView ? null : readLastMapView();
    const { center, zoom } = lastView ?? storeView;

    const attempt = retryKey;
    let destroyed = false;
    let attemptFailed = false;
    let activeMap: maplibregl.Map | undefined;
    let activeFallback: { fallback?: BasemapFallback; unregister?: () => void } = {};
    let cleanupConnectivity: (() => void) | undefined;
    let cleanupContextLost: (() => void) | undefined;
    const isActive = () => !destroyed && attempt === attemptRef.current;
    // A style's tiles need its fallback from before the style is installed
    // until the style that replaces it is.
    const installWithFallback = <T,>(
      next: BasemapFallback,
      maplibre: MapLibreRuntime,
      install: () => T,
    ): T => {
      const previous = activeFallback;
      if (next === previous.fallback) return install();
      const unregister = next?.register(maplibre);
      let result: T;
      try {
        result = install();
      } catch (error) {
        unregister?.();
        throw error;
      }
      activeFallback = { fallback: next, unregister };
      setInstalledFallback(next);
      previous.unregister?.();
      return result;
    };
    const dispose = () => {
      styleRequestRef.current++;
      applySelectionRef.current = null;
      cleanupConnectivity?.();
      cleanupConnectivity = undefined;
      // Before remove(): MapLibre loses the WebGL context itself while tearing down,
      // which must not be reported to the car host as a renderer failure.
      cleanupContextLost?.();
      cleanupContextLost = undefined;
      if (activeMap) {
        if (mapRef.current === activeMap) mapRef.current = null;
        activeMap.remove();
        activeMap = undefined;
      }
      activeFallback.unregister?.();
      activeFallback = {};
      setInstalledFallback(undefined);
      setOfflinePackageActive(false);
    };
    requestedSelectionRef.current = selectionRef.current;
    setStatus("loading");

    const initMap = async (initialCenter: LngLat, initialZoom: number) => {
      setCenter(initialCenter);
      setZoom(initialZoom);
      // Keep the dynamically loaded module as a namespace: MapLibre 6 no longer
      // exposes a synthetic default export.
      const request = ++styleRequestRef.current;
      const maplibreRuntime = await loadMapLibreRuntime();
      if (!isActive() || !containerRef.current) return;
      const initial = selectionRef.current;
      requestedSelectionRef.current = initial;
      const viewportStyle = await loadStyleForViewport(initial, maplibreRuntime);
      const maplibregl = maplibreRuntime as unknown as typeof import("maplibre-gl");

      const container = containerRef.current;
      if (!isActive() || !container) return;
      if (request !== styleRequestRef.current) return;

      // MapLibre's built-in AttributionControl is disabled: it collapses to a
      // ⓘ toggle on narrow viewports and lives in its own DOM subtree, so it
      // can't share a bar with the legal links. The credits are rendered by
      // `<MapFooter>` instead, fed by captured rendered contributions and exact
      // popup/custom owners through integration-api/overlay/mapAttributionStore.
      // Every style we load has its source-level `attribution` stripped (see
      // lib/map.ts), so no credit is lost by turning the control off.
      const map = installWithFallback(
        initial.fallback,
        maplibregl,
        () =>
          new maplibregl.Map({
            container,
            style: viewportStyle.style,
            center: initialCenter,
            zoom: initialZoom,
            bearing,
            pitch,
            attributionControl: false,
            transformRequest: attributedRasterRequestTransform(),
            canvasContextAttributes: { antialias: true },
          }),
      );
      activeMap = map;
      installedNativeBasemap(map).install(viewportStyle, setOfflinePackageActive, true);

      const applyStyleForViewport = (reason: string) => {
        const request = ++styleRequestRef.current;
        const requested = selectionRef.current;
        requestedSelectionRef.current = requested;
        void loadStyleForViewport(requested, maplibregl)
          .then((next) => {
            if (!isActive() || request !== styleRequestRef.current) return;
            installWithFallback(requested.fallback, maplibregl, () =>
              installedNativeBasemap(map).install(next, setOfflinePackageActive),
            );
          })
          .catch((err) => {
            if (!isActive() || request !== styleRequestRef.current) return;
            clientLog.warn(`Unable to switch map style for ${reason}`, err);
          });
      };

      map.on("moveend", (e) => {
        if (!isActive() || attemptFailed) return;
        // The navigation follow camera drives the map with a programmatic
        // jumpTo every animation frame; skip those so we don't write to the
        // store 60×/s while navigating. Bail before reading the camera at all:
        // getCenter() allocates, and this is the hottest listener on the map
        // during a trip. User gestures and other programmatic moves (flyTo,
        // deep links) still persist as before.
        if (
          (e as { programmatic?: boolean })?.programmatic &&
          useNavigationStore.getState().status !== "idle"
        ) {
          return;
        }
        const c = map.getCenter();
        const center: LngLat = [c.lng, c.lat];
        setCenter(center);
        setZoom(map.getZoom());
        setBearing(map.getBearing());
        setPitch(map.getPitch());
        if (!carSurface) writeLastMapView({ center, zoom: map.getZoom() });
      });

      mapRef.current = map;
      startedOfflineRef.current = viewportStyle.offline;
      if (!carSurface && !linkedView && viewportStyle.offline) {
        const area = offlineStartArea({ center: initialCenter, zoom: initialZoom });
        if (area) showPackage(map, area);
      }
      if (carSurface) {
        const canvas = map.getCanvas();
        const onContextLost = () => onSurfaceError?.("webgl-lost");
        canvas.addEventListener("webglcontextlost", onContextLost);
        cleanupContextLost = () => canvas.removeEventListener("webglcontextlost", onContextLost);
      }

      // Every later style load — a dark/light swap, a basemap switch — bumps the
      // counter layers rebuild on. Registering it once here rather than per swap
      // is what makes that unconditional: a `once` attached after `setStyle` is
      // called can miss a style that resolves from cache, and the counter then
      // never moves for the rest of the session.
      map.on("style.load", () => {
        if (isActive()) notifyStyleReload();
      });

      const reloadForConnectivity = () => {
        if (!isActive()) return;
        applyStyleForViewport("connectivity change");
      };
      const reloadForPackages = () => {
        void ensureOfflinePackageRuntime().then(async (resolver) => {
          await resolver?.refresh();
          reloadForConnectivity();
        });
      };
      window.addEventListener("online", reloadForConnectivity);
      window.addEventListener("offline", reloadForConnectivity);
      window.addEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, reloadForPackages);
      cleanupConnectivity = () => {
        window.removeEventListener("online", reloadForConnectivity);
        window.removeEventListener("offline", reloadForConnectivity);
        window.removeEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, reloadForPackages);
      };

      // Publish readiness only after every synchronous setup step succeeds.
      // Otherwise a later setup exception can leave consumers observing a
      // "ready" context whose map has already been removed.
      let initialStyleFailed = false;
      const handleInitialStyleError = (event: maplibregl.ErrorEvent) => {
        if (!isActive() || initialStyleFailed) return;
        const eventStyle = (event as maplibregl.ErrorEvent & { style?: maplibregl.Style }).style;
        // MapLibre sets Style._loaded only after root-style validation succeeds.
        // Source/tile errors happen later and must not dispose a usable map.
        if (
          eventStyle !== map.style ||
          map.style._loaded ||
          "sourceId" in event ||
          "tile" in event
        ) {
          clientLog.error(event.error);
          return;
        }
        attemptFailed = true;
        initialStyleFailed = true;
        map.off("error", handleInitialStyleError);
        // MapLibre may still be dispatching the validation event. Dispose after
        // that dispatch finishes, so it cannot continue into a removed style.
        queueMicrotask(() => {
          if (!isActive()) return;
          dispose();
          containerRef.current?.replaceChildren();
          clientLog.error("Failed to initialize map", event.error);
          setStatus("error");
          onSurfaceError?.("style-load-failed");
        });
      };
      const markReady = () => {
        if (!isActive() || initialStyleFailed || mapRef.current !== map) return;
        map.off("error", handleInitialStyleError);
        applySelectionRef.current = () => applyStyleForViewport("a new selection");
        notifyMapReady();
        setStatus("ready");
        // The selection can have changed while the first style was loading.
        if (requestedSelectionRef.current !== selectionRef.current) applySelectionRef.current();
      };
      // Parsed styles are usable while tiles are pending; style.load may
      // already have fired when a cached style finished during construction.
      if (map.getStyle()) {
        markReady();
      } else {
        map.on("error", handleInitialStyleError);
        map.once("style.load", markReady);
      }
      return map;
    };

    // Render the saved viewport immediately. A granted geolocation permission
    // must not become a startup dependency: browsers are allowed to leave
    // getCurrentPosition pending indefinitely while a provider is unavailable.
    const mapInitialization = initMap(center, zoom).catch((err) => {
      if (!isActive()) return undefined;
      attemptFailed = true;
      dispose();
      // A constructor may append DOM before throwing without returning an instance.
      containerRef.current?.replaceChildren();
      clientLog.error("Failed to initialize map", err);
      setStatus("error");
      onSurfaceError?.("style-load-failed");
      return undefined;
    });

    // A view the page opened on (a shared link, a reload, the view the map was
    // last left on) or a move the user made while the first fix was on its way
    // wins: the fix then only places the marker. A slow fix used to pull a
    // linked view, and what was being searched there, over to the user's town.
    cameraTakenRef.current = linkedView || lastView !== null;
    mapInitializationRef.current = mapInitialization.then((map) => {
      if (!map) return undefined;
      map.on("movestart", (event: { originalEvent?: unknown }) => {
        if (event.originalEvent) cameraTakenRef.current = true;
      });
      return map;
    });

    return () => {
      destroyed = true;
      dispose();
    };
  }, [
    carSurface,
    onSurfaceError,
    mapRef,
    notifyMapReady,
    notifyStyleReload,
    retryKey,
    setBearing,
    setCenter,
    setPitch,
    setZoom,
  ]);

  // If location permission is already granted, move to the user's location
  // (zoom 14) and show the marker when it arrives, once per map attempt and
  // without prompting: opening the map is not a moment to spend somebody's one
  // permission prompt. This is kept apart from building the map: the installed
  // app learns its permission after the page starts, and a later grant must
  // place the marker rather than rebuild a map every layer and listener is
  // bound to. The fix is asked for at once; it lands when the map exists.
  // biome-ignore lint/correctness/useExhaustiveDependencies: retryKey starts a new attempt, which asks again; the body reads the attempt from its ref.
  useEffect(() => {
    // The car is a read-only renderer; never acquire a location fix here.
    if (carSurface) return;
    const attempt = attemptRef.current;
    if (initialFixAttemptRef.current === attempt) return;
    let disposed = false;
    const current = () => attempt === attemptRef.current;
    const takeFix = () => {
      initialFixAttemptRef.current = attempt;
      void requestFix().then((result) => {
        if (!current() || result.status !== "ok") return;
        const lngLat: LngLat = [result.fix.lng, result.fix.lat];
        void mapInitializationRef.current?.then((map) => {
          if (!current() || !map || mapRef.current !== map) return;
          setUserLocation(lngLat);
          if (cameraTakenRef.current) return;
          // Without a connection the map is empty outside the downloaded areas.
          if (startedOfflineRef.current && offlineStartArea({ center: lngLat, zoom: 14 })) return;
          map.jumpTo({ center: lngLat, zoom: 14 }, { programmatic: true });
        });
      });
    };
    if (isInstalledShell) {
      // The shell already told us what the OS granted it, so no query is needed
      // and none would be meaningful inside a WebView anyway.
      if (nativePermission === "foreground" || nativePermission === "background") takeFix();
    } else if (navigator.permissions && navigator.geolocation) {
      navigator.permissions
        .query({ name: "geolocation" })
        .then((result) => {
          if (disposed || !current() || initialFixAttemptRef.current === attempt) return;
          if (result.state === "granted") takeFix();
        })
        .catch(() => undefined);
    }
    return () => {
      disposed = true;
    };
  }, [
    carSurface,
    isInstalledShell,
    mapRef,
    nativePermission,
    requestFix,
    retryKey,
    setUserLocation,
  ]);

  const retry = useCallback(() => {
    attemptRef.current++;
    setStatus("loading");
    setRetryKey((key) => key + 1);
  }, []);

  // A new colour scheme or basemap configuration restyles the map in place.
  // Rebuilding it would drop its tiles and detach everything bound to it. A
  // map that could not start may be able to now.
  useEffect(() => {
    if (requestedSelectionRef.current === selection) return;
    if (applySelectionRef.current) applySelectionRef.current();
    else if (status === "error") retry();
  }, [retry, selection, status]);

  // Update map label language and local-script display when locale or settings change
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const bilingual = !carSurface && showLocalScript;
    return subscribeStyleLoaded(map, () =>
      localizeMapLabels(map, locale, { showLocalScript: bilingual }),
    );
  }, [carSurface, locale, mapReady, mapRef, showLocalScript]);

  // Outer div owns the absolute positioning.
  // MapLibre gets the inner div so its .maplibregl-map class (position: relative)
  // doesn't clobber the inset, which only works on absolutely-positioned elements.
  return (
    <Box sx={{ position: "absolute", inset: 0 }}>
      <Box
        ref={containerRef}
        sx={{
          width: "100%",
          height: "100%",
        }}
      />
      {!carSurface && status !== "ready" && (
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            pointerEvents: "none",
          }}
        >
          <Box
            role={status === "error" ? "alert" : "status"}
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 1.5,
              maxWidth: "min(320px, calc(100% - 32px))",
              p: 2,
              borderRadius: RADIUS.card,
              bgcolor: "background.paper",
              boxShadow: 3,
              pointerEvents: "auto",
            }}
          >
            {status === "loading" ? (
              <>
                <CircularProgress size={20} aria-hidden="true" />
                <Typography variant="body2">{t("loading")}</Typography>
              </>
            ) : (
              <Box>
                <Typography variant="body2" sx={{ mb: 1 }}>
                  {t("loadError")}
                </Typography>
                <Button variant="contained" size="small" onClick={retry}>
                  {tCommon("retry")}
                </Button>
              </Box>
            )}
          </Box>
        </Box>
      )}
    </Box>
  );
}
