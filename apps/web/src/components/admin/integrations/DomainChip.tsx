"use client";

import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useCallback } from "react";

const DOMAIN_LABEL_KEY: Record<string, string> = {
  geocoding: "domainGeocoding",
  routing: "domainRouting",
  transit: "domainTransit",
  "street-level-imagery": "domainStreetLevelImagery",
  "map-overlay": "domainMapOverlay",
  "poi-search": "domainPoiSearch",
  photos: "domainPhotos",
  knowledge: "domainKnowledge",
  "data-source": "domainDataSource",
  weather: "domainWeather",
  "road-conditions": "domainRoadConditions",
  "fuel-stations": "domainFuelStations",
  "parking-sites": "domainParkingSites",
  "charging-sites": "domainChargingSites",
  cameras: "domainCameras",
  "message-signs": "domainMessageSigns",
  "road-weather": "domainRoadWeather",
  "service-vehicles": "domainServiceVehicles",
  "border-crossings": "domainBorderCrossings",
  reviews: "domainReviews",
  "live-transit": "domainLiveTransit",
  "search-suggestions": "domainSearchSuggestions",
  "ride-hailing": "domainRideHailing",
  "air-quality": "domainAirQuality",
  "landmark-models": "domainLandmarkModels",
  hazards: "domainHazards",
  tides: "domainTides",
  "gtfs-catalog": "domainGtfsCatalog",
};

export function useDomainLabel() {
  const t = useTranslations("adminIntegrations");
  return useCallback(
    (domain: string) => {
      const key = DOMAIN_LABEL_KEY[domain];
      return typeof key === "string" ? t(key) : domain;
    },
    [t],
  );
}

interface DomainChipProps {
  domain: string;
  size?: "small" | "medium";
}

export function DomainChip({ domain, size = "small" }: DomainChipProps) {
  const domainLabel = useDomainLabel();

  return (
    <Typography
      component="span"
      variant={size === "small" ? "caption" : "body2"}
      sx={{
        color: "text.secondary",
        overflowWrap: "anywhere",
        "&:has(+ &)::after": { content: '","' },
      }}
    >
      {domainLabel(domain)}
    </Typography>
  );
}
