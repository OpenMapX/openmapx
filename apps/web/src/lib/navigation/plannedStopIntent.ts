import { normalizeSearchTerm } from "@openmapx/core";
import { ROUTE_FUEL_CATEGORY } from "@/lib/fuel/fuelGrades";

/** Whole phrases only. Never strip opening hours, detour limits or other constraints. */
export function plannedStopIntent(text: string): { category: string } | null {
  switch (normalizeSearchTerm(text)) {
    case "coffee on my route":
    case "coffee shop on my route":
    case "cafe an der route":
      return { category: "cafes" };
    case "tankstelle an der route":
      return { category: ROUTE_FUEL_CATEGORY };
    case "supermarket on my route":
    case "supermarche sur l itineraire":
      return { category: "supermarkets" };
    default:
      return null;
  }
}

/** A route modifier makes this a stop request even when its constraints are unsupported. */
export function hasRouteModifier(text: string): boolean {
  return /(?:^| )(?:(?:on|along) my route|an der route|sur l itineraire)(?: |$)/u.test(
    normalizeSearchTerm(text),
  );
}
