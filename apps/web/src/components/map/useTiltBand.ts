"use client";

import { useEffect, useState } from "react";
import { useMap } from "@/integration-api/map/MapContext";

type TiltBand = "flat" | "tilted" | "steep";

export function useTiltBand(enabled: boolean): TiltBand {
  const { mapReady, mapRef } = useMap();
  const [band, setBand] = useState<TiltBand>("flat");
  useEffect(() => {
    const map = mapRef.current;
    if (!enabled || !mapReady || !map) return;
    let last: TiltBand | undefined;
    const update = () => {
      const pitch = map.getPitch();
      // Each change can relayout vector symbols. Leave a three-degree
      // margin on the way down so camera jitter cannot churn tile work.
      const steep = last === "steep" ? 52 : 55;
      const tilted = last === "tilted" || last === "steep" ? 37 : 40;
      const next = pitch >= steep ? "steep" : pitch >= tilted ? "tilted" : "flat";
      if (next === last) return;
      last = next;
      setBand(next);
    };
    update();
    map.on("pitch", update);
    map.on("moveend", update);
    return () => {
      map.off("pitch", update);
      map.off("moveend", update);
    };
  }, [enabled, mapReady, mapRef]);
  return enabled ? band : "flat";
}
