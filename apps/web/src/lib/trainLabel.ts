import type { TripLeg } from "@openmapx/mobility-core/transit";

/** Which train a ride is, such as "RE 10123", unless its line's name already says the number. */
export function trainLabel({ category, route, tripShortName }: TripLeg): string {
  const isNamed = !!tripShortName && route?.shortName.split(/\D+/).includes(tripShortName);
  return [category, isNamed ? "" : tripShortName].filter(Boolean).join(" ").trim();
}
