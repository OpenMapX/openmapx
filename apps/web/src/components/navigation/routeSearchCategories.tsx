import { type CategoryId, poiCategoryIconPath, type TravelMode } from "@openmapx/core";
import { ROUTE_FUEL_CATEGORY } from "@/lib/fuel/fuelGrades";

// MUI PedalBike glyph for bicycle shops, searched as a preset like fuel.
const BICYCLE_ICON_PATH =
  "m18.18 10-1.7-4.68C16.19 4.53 15.44 4 14.6 4H12v2h2.6l1.46 4h-4.81l-.36-1H12V7H7v2h1.75l1.82 5H9.9c-.44-2.23-2.31-3.88-4.65-3.99C2.45 9.87 0 12.2 0 15s2.2 5 5 5c2.46 0 4.45-1.69 4.9-4h4.2c.44 2.23 2.31 3.88 4.65 3.99 2.8.13 5.25-2.19 5.25-5 0-2.8-2.2-5-5-5h-.82zM7.82 16c-.4 1.17-1.49 2-2.82 2-1.68 0-3-1.32-3-3s1.32-3 3-3c1.33 0 2.42.83 2.82 2H5v2zm6.28-2h-1.4l-.73-2H15c-.44.58-.76 1.25-.9 2m4.9 4c-1.68 0-3-1.32-3-3 0-.93.41-1.73 1.05-2.28l.96 2.64 1.88-.68-.97-2.67c.03 0 .06-.01.09-.01 1.68 0 3 1.32 3 3s-1.33 3-3.01 3";

/**
 * MUI Place glyph — the along-route pin icon for a brand search, which (unlike
 * a category) has no single glyph of its own.
 */
export const PLACE_ICON_PATH =
  "M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7m0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5";

export interface RouteSearchCategory {
  /** A `CategoryId`, or `preset:<id>`, as the category search accepts it. */
  key: string;
  /** Message key in the `navigation` namespace. */
  labelKey: string;
  iconPath: string;
}

const category = (key: CategoryId, labelKey: string): RouteSearchCategory => ({
  key,
  labelKey,
  iconPath: poiCategoryIconPath(key),
});

const RESTAURANTS = category("restaurants", "rsRestaurants");
const CAFES = category("cafes", "rsCafes");
const SUPERMARKETS = category("supermarkets", "rsSupermarkets");
const HOTELS = category("hotels", "rsHotels");

const MOTOR_CATEGORIES: readonly RouteSearchCategory[] = [
  // Not a chip category of the place search, so the server is asked for the preset.
  { key: ROUTE_FUEL_CATEGORY, labelKey: "rsFuel", iconPath: poiCategoryIconPath("fuel") },
  category("ev_charging", "rsCharging"),
  RESTAURANTS,
  CAFES,
  SUPERMARKETS,
  category("parking", "rsParking"),
  HOTELS,
];

const WALKING_CATEGORIES: readonly RouteSearchCategory[] = [
  category("drinking_water", "rsDrinkingWater"),
  category("toilets", "rsToilets"),
  CAFES,
  RESTAURANTS,
  SUPERMARKETS,
  HOTELS,
];

const CYCLING_CATEGORIES: readonly RouteSearchCategory[] = [
  ...WALKING_CATEGORIES,
  { key: "preset:shop/bicycle", labelKey: "rsBicycleShops", iconPath: BICYCLE_ICON_PATH },
];

/** The stop kinds both along-route searches offer on a trip by this mode, in display order. */
export function routeSearchCategories(mode: TravelMode): readonly RouteSearchCategory[] {
  if (mode === "walking") return WALKING_CATEGORIES;
  if (mode === "cycling") return CYCLING_CATEGORIES;
  return MOTOR_CATEGORIES;
}

export function RouteSearchGlyph({ path, size = 24 }: { path: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d={path} />
    </svg>
  );
}
