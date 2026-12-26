"use client";

import type { FixInput } from "@openmapx/core";
import { useEffect, useRef, useState } from "react";
import { hasCapability } from "./platformCapabilities";

/**
 * Subscribe to high-accuracy geolocation while `active`. Calls `onFix` per
 * update. Clears the watch on deactivate/unmount. No-op without geolocation.
 *
 * Tells whether the browser refuses the position. Any other error, such as a
 * timeout, can still be followed by a fix.
 */
export function useWatchPosition(active: boolean, onFix: (fix: FixInput) => void): boolean {
  const [denied, setDenied] = useState(false);
  const onFixRef = useRef(onFix);
  onFixRef.current = onFix;

  useEffect(() => {
    if (!active || !hasCapability("geolocation")) return;
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        setDenied(false);
        onFixRef.current({
          coords: [pos.coords.longitude, pos.coords.latitude],
          accuracy: pos.coords.accuracy,
          heading: pos.coords.heading,
          speed: pos.coords.speed,
          timestampMs: pos.timestamp,
        });
      },
      (error) => {
        // 1 is PERMISSION_DENIED.
        if (error.code === 1) setDenied(true);
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15_000 },
    );
    return () => {
      navigator.geolocation?.clearWatch(id);
      setDenied(false);
    };
  }, [active]);

  return denied;
}
