"use client";

import Box from "@mui/material/Box";
import { useMapStore, useNavigationStore } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { MyLocationCard } from "@/components/panels/MyLocationCard";
import { useMap } from "@/integration-api/map/MapContext";
import { bindMapMarkerActivation } from "@/integration-api/map/mapMarkerActivation";

export function UserLocationMarker() {
  const t = useTranslations("parking");
  const { mapReady, mapRef } = useMap();
  const lastKnownLocation = useMapStore((s) => s.userLocation);
  // Transit navigation draws no puck of its own: the dot follows its fixes,
  // which stay out of the map store so explore and search don't refetch per fix.
  const transitPosition = useNavigationStore((s) =>
    s.kind === "transit" && s.status !== "idle" && s.status !== "arrived"
      ? s.transitProgress?.position
      : undefined,
  );
  const userLocation = transitPosition ?? lastKnownLocation;
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const [cardOpen, setCardOpen] = useState(false);
  const locationLabel = t("yourLocation");

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      markerRef.current?.remove();
      markerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!userLocation || !mapReady) return;

    let destroyed = false;

    void import("maplibre-gl")
      .then((maplibregl) => {
        if (destroyed || !mapRef.current) return;

        if (markerRef.current) {
          markerRef.current.setLngLat(userLocation);
          return;
        }

        const wrapper = document.createElement("button");
        wrapper.type = "button";
        wrapper.setAttribute("aria-label", locationLabel);
        wrapper.style.cssText =
          "position:relative;width:16px;height:16px;padding:0;border:0;background:none;cursor:pointer;";
        bindMapMarkerActivation(wrapper, { onActivate: () => setCardOpen(true) });

        // Outer pulsing ring
        const pulse = document.createElement("div");
        pulse.className = "omx-location-halo";
        pulse.style.cssText = `
        position:absolute;
        inset:-4px;
        border-radius:50%;
        background:rgba(66,133,244,0.2);

      `;

        // Inner blue dot with white border
        const dot = document.createElement("div");
        dot.style.cssText = `
        position:absolute;
        inset:0;
        border-radius:50%;
        background:#4285F4;
        border:2px solid white;
        box-shadow:0 2px 6px rgba(0,0,0,0.35);
      `;

        wrapper.appendChild(pulse);
        wrapper.appendChild(dot);

        // Inject keyframes once
        if (!document.getElementById("loc-pulse-style")) {
          const style = document.createElement("style");
          style.id = "loc-pulse-style";
          style.textContent = `
          @media (prefers-reduced-motion: no-preference) { .omx-location-halo { animation:loc-pulse 2s ease-out infinite; } }
          @keyframes loc-pulse {
            0%   { transform:scale(0.5); opacity:1; }
            100% { transform:scale(2);   opacity:0; }
          }
        `;
          document.head.appendChild(style);
        }

        markerRef.current = new maplibregl.Marker({ element: wrapper, anchor: "center" })
          .setLngLat(userLocation)
          .addTo(mapRef.current);
      })
      .catch(() => undefined);

    return () => {
      destroyed = true;
    };
  }, [userLocation, mapReady, mapRef, locationLabel]);

  return userLocation && cardOpen ? (
    // The card and the legend use the same corner of the map, so the legend waits
    // until the card is closed.
    <Box sx={{ display: "contents", "& ~ [data-legend-anchor]": { visibility: "hidden" } }}>
      <MyLocationCard coords={userLocation} onClose={() => setCardOpen(false)} />
    </Box>
  ) : null;
}
