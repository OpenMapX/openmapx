"use client";
import DirectionsBikeIcon from "@mui/icons-material/DirectionsBike";
import DirectionsCarIcon from "@mui/icons-material/DirectionsCar";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import type { TripLeg } from "@openmapx/mobility-core/transit";
import { RouteBadge } from "./RouteBadge";
import { transportMode } from "./transportMode";

export function LegBadge({ leg }: { leg: TripLeg }) {
  if (leg.mode === "walking") {
    return <DirectionsWalkIcon fontSize="inline" sx={{ color: "text.secondary" }} />;
  }
  if (leg.mode === "cycling") {
    return <DirectionsBikeIcon fontSize="inline" sx={{ color: "text.secondary" }} />;
  }
  if (leg.mode === "driving") {
    return <DirectionsCarIcon fontSize="inline" sx={{ color: "text.secondary" }} />;
  }
  if (leg.route) {
    return (
      <RouteBadge
        shortName={leg.route.shortName}
        color={leg.route.color}
        textColor={leg.route.textColor}
        mode={leg.mode}
        size="small"
      />
    );
  }
  const { Icon: ModeIcon } = transportMode(leg.mode);
  return <ModeIcon fontSize="inline" sx={{ color: "text.secondary" }} />;
}
