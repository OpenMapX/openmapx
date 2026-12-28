import type { TripLeg } from "@openmapx/mobility-core/transit";

/** A through train may split, so the rider needs to check the destination of their carriage. */
export function needsTrainSectionCheck(leg: Pick<TripLeg, "intermodal">): boolean {
  return leg.intermodal?.transferType === "changeWithinVehicle";
}
