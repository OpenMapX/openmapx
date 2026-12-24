import type { DelayBand } from "@openmapx/core";
import { THEME_MOTION, THEME_RADIUS } from "@openmapx/core/theme";

/**
 * Brand colour palette — matches MUI `primary.main` and the landing page's brand
 * green. Uses CSS custom properties for automatic light/dark switching.
 */
export const BRAND = "var(--omx-brand)";
export const BRAND_LIGHT = "var(--omx-brand-light)";

/**
 * The corner shapes, as values for `borderRadius`: `small` for swatches and
 * badges, `field` for inputs, tiles and photos, `card` for popups, menus and
 * notices, `surface` for dialogs and sheets, `full` for buttons, chips and
 * search. A number in `sx` would be multiplied by the theme's base radius.
 */
export const RADIUS = {
  small: `${THEME_RADIUS.small}px`,
  field: `${THEME_RADIUS.field}px`,
  card: `${THEME_RADIUS.card}px`,
  surface: `${THEME_RADIUS.surface}px`,
  full: `${THEME_RADIUS.full}px`,
} as const;

/**
 * Colours on top of a photo, a video or a dark scrim. They are the same in both
 * colour schemes, because the picture does not change with the scheme.
 */
export const OVER_PHOTO = {
  text: "#fff",
  textSecondary: "rgb(255 255 255 / 70%)",
  /** Borders, dividers and quiet fills. */
  line: "rgb(255 255 255 / 20%)",
  scrim: "rgb(0 0 0 / 65%)",
  scrimStrong: "rgb(0 0 0 / 85%)",
} as const;

/**
 * Icon sizes for a rule that reaches icons it does not render itself, such as
 * `"& .MuiSvgIcon-root"`. On an icon, use its `fontSize` prop instead: `inline`,
 * `small` or none.
 */
export const ICON_SIZE = { inline: "1rem", row: "1.25rem", header: "1.5rem" } as const;

/**
 * A CSS `transition` for the named properties: `feedback` for a control
 * answering the pointer, `panel` for something that moves or opens.
 */
export function transitionFor(
  properties: string | readonly string[],
  kind: "feedback" | "panel" = "feedback",
): string {
  return [properties]
    .flat()
    .map((property) => `${property} ${THEME_MOTION[kind]}ms ${THEME_MOTION.easing}`)
    .join(", ");
}

/** Route/navigation blue. Uses CSS variable for dark mode. */
export const PRIMARY_BLUE = "var(--omx-primary-blue)";

/** Raw hex values for contexts that don't support CSS variables (e.g. MapLibre paint). */
export const PRIMARY_BLUE_HEX = "#1A73E8";
export const BRAND_HEX = "#207E23";

/**
 * Traffic-delay text colours, keyed by the shared `TrafficBand` names. CSS
 * variables rather than hexes so light/dark switching stays in CSS, matching
 * BRAND above. Green ETAs use BRAND separately and require complete, fresh
 * congestion coverage; a small recosting difference alone is insufficient.
 */
export const TRAFFIC_TEXT_COLOR: Record<DelayBand, string> = {
  light: "var(--omx-traffic-light)",
  moderate: "var(--omx-traffic-moderate)",
  heavy: "var(--omx-traffic-heavy)",
  severe: "var(--omx-traffic-severe)",
};
