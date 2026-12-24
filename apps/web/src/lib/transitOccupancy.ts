import type { OccupancyLevel } from "@openmapx/mobility-core/transit";

export const OCCUPANCY_COLOR: Record<OccupancyLevel, string> = {
  low: "crowding.low",
  medium: "crowding.medium",
  high: "crowding.high",
  overcrowded: "crowding.overcrowded",
};

export const OCCUPANCY_KEY: Record<OccupancyLevel, string> = {
  low: "lowOccupancy",
  medium: "mediumOccupancy",
  high: "highOccupancy",
  overcrowded: "overcrowdedOccupancy",
};
