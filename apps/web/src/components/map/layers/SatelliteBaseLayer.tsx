"use client";

import { useLayerStore, useMapStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { MAPTILER_ATTRIBUTION } from "@/lib/baseMapAttributions";
import { layerAvailable } from "@/lib/layerAvailable";
import { useOfflinePackageActive } from "@/lib/offlineAreas";
import { RasterBaseLayer } from "./RasterBaseLayer";

export function SatelliteBaseLayer() {
  const env = useEnv();
  const { imagery, apiUrl } = env;
  const active = useLayerStore((s) => s.activeLayer);
  const offline = useOfflinePackageActive();
  const denied = !layerAvailable(env, active) || (offline && active !== "default");
  const [notice, setNotice] = useState(false);
  const t = useTranslations("layers");
  useEffect(() => {
    // This also catches restored state and links that bypass the selector.
    if (!denied) return;
    useLayerStore.getState().setActiveLayer("default");
    setNotice(true);
  }, [denied]);
  const zoom = useMapStore((s) => s.zoom);
  const layer = useMemo(() => {
    if (!imagery?.available || offline) return null;
    const { endpoint, revision, tileSize, maxZoom, bounds } = imagery;
    const operator = endpoint === "operator";
    const path = operator
      ? `/api/tiles/imagery/${revision}/{z}/{x}/{y}.webp`
      : `/api/maptiler/tiles/satellite-v2/{z}/{x}/{y}.jpg?revision=${revision}`;
    return (
      <RasterBaseLayer
        sourceId={`openmapx-satellite-${endpoint}-${revision}`}
        layerId="openmapx-satellite-layer"
        tiles={[apiUrl + path]}
        tileSize={tileSize}
        maxzoom={maxZoom}
        bounds={bounds}
        activeWhen="satellite"
        receiptMode={operator ? "response" : "uniform"}
        attributions={operator ? [] : [MAPTILER_ATTRIBUTION]}
      />
    );
  }, [imagery, apiUrl, offline]);
  const message = notice
    ? "baseUnavailable"
    : !offline && env.basemapUnavailable && active === "default"
      ? "setupMap"
      : active === "satellite" && imagery?.available && zoom > imagery.maxZoom
        ? "imageryOverzoom"
        : null;
  return (
    <>
      {layer}
      <BottomNotice
        persistent={!notice}
        open={Boolean(message)}
        message={message ? t(message) : undefined}
        autoHideDuration={notice ? 4500 : null}
        onClose={() => setNotice(false)}
      />
    </>
  );
}
