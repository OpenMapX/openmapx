/**
 * The OpenMapX colour scheme, shared by the web UI and the installed app's
 * native screens so both draw the same product.
 *
 * Plain data with no runtime imports: the web feeds it to its MUI theme, and
 * the mobile shell, which has no MUI, derives its few native screens from it.
 */

export interface ThemeColors {
  primary: string;
  /** Text and icons drawn on `primary`. */
  onPrimary: string;
  secondary: string;
  /** The page behind everything. */
  background: string;
  /** Sheets, dialogs and other raised surfaces. */
  surface: string;
  text: string;
  textSecondary: string;
  error: string;
}

export const THEME_COLORS: Record<"light" | "dark", ThemeColors> = {
  light: {
    primary: "#207E23",
    onPrimary: "#ffffff",
    secondary: "#34A853",
    background: "#f5f5f5",
    surface: "#ffffff",
    text: "#202124",
    textSecondary: "#5f6368",
    error: "#d32f2f",
  },
  dark: {
    primary: "#71D674",
    onPrimary: "#000000",
    secondary: "#81C995",
    background: "#1C1C1C",
    surface: "#2D2D2D",
    text: "#E8EAED",
    textSecondary: "#9AA0A6",
    error: "#F28B82",
  },
};

/** A colour with a meaning: a solid fill, a soft background, and what is drawn on each. */
export interface ThemeColorRole {
  /** The solid fill, also readable as text on `background` and `surface`. */
  main: string;
  /** Text and icons drawn on `main`. */
  onMain: string;
  /** A quiet background, for a selected row, a tag or a tinted button. */
  soft: string;
  /** Text and icons drawn on `soft`. */
  onSoft: string;
}

export type ThemeColorRoleName = "primary" | "success" | "warning" | "error" | "info";

/** The colours that carry a meaning in controls, notices and tags. */
export const THEME_COLOR_ROLES: Record<
  "light" | "dark",
  Record<ThemeColorRoleName, ThemeColorRole>
> = {
  light: {
    primary: {
      main: THEME_COLORS.light.primary,
      onMain: THEME_COLORS.light.onPrimary,
      soft: "#E8F5E9",
      onSoft: THEME_COLORS.light.primary,
    },
    success: { main: "#1E7B45", onMain: "#ffffff", soft: "#E3F4E8", onSoft: "#1B6E3C" },
    warning: { main: "#9A5B00", onMain: "#ffffff", soft: "#FFF0DA", onSoft: "#7A4500" },
    error: {
      main: THEME_COLORS.light.error,
      onMain: "#ffffff",
      soft: "#FCE8E6",
      onSoft: "#A61B17",
    },
    info: { main: "#1967D2", onMain: "#ffffff", soft: "#E8F0FE", onSoft: "#1557B0" },
  },
  dark: {
    primary: {
      main: THEME_COLORS.dark.primary,
      onMain: THEME_COLORS.dark.onPrimary,
      soft: "#114513",
      onSoft: THEME_COLORS.dark.primary,
    },
    success: { main: "#81C995", onMain: "#000000", soft: "#1B4027", onSoft: "#A8DAB5" },
    warning: { main: "#FDBA5C", onMain: "#000000", soft: "#4D3410", onSoft: "#FDCF8E" },
    error: {
      main: THEME_COLORS.dark.error,
      onMain: "#000000",
      soft: "#5A2320",
      onSoft: "#F6AEA9",
    },
    info: { main: "#8AB4F8", onMain: "#000000", soft: "#1D3A66", onSoft: "#AECBFA" },
  },
};

export type ThemeSeverity = "minor" | "moderate" | "major" | "critical";

/** How bad something is, as a tag: `text` on its own `soft` background or on a surface. */
export const THEME_SEVERITY_COLORS: Record<
  "light" | "dark",
  Record<ThemeSeverity, { text: string; soft: string }>
> = {
  light: {
    minor: { text: "#5C4A00", soft: "#FFF6C7" },
    moderate: { text: "#8A4A00", soft: "#FFEBD6" },
    major: { text: "#B00029", soft: "#FBE0E6" },
    critical: { text: "#7E0023", soft: "#F6D5DF" },
  },
  dark: {
    minor: { text: "#FFE680", soft: "#4A4116" },
    moderate: { text: "#FFB766", soft: "#4F3514" },
    major: { text: "#FF8A9E", soft: "#54202B" },
    critical: { text: "#FFB3C7", soft: "#6B1230" },
  },
};

/** How full a vehicle is. Always shown with its words or its symbol, never by colour alone. */
export const THEME_CROWDING_COLORS: Record<
  "light" | "dark",
  Record<"low" | "medium" | "high" | "overcrowded", string>
> = {
  light: { low: "#2E7D32", medium: "#8A5A00", high: "#B3261E", overcrowded: "#6A1B1B" },
  dark: { low: "#81C995", medium: "#FDBA5C", high: "#F28B82", overcrowded: "#FF8FA3" },
};

/**
 * The text sizes of the interface in CSS pixels, as size and line height. Turn-by-turn
 * guidance alone goes larger, because it is read at a glance while moving.
 */
export const THEME_TEXT_SIZES = {
  /** The title of a page. */
  page: [24, 32],
  /** The title of a panel or dialog. */
  title: [22, 28],
  /** A section heading and the first line of a row. */
  heading: [16, 24],
  /** Default text and every control. */
  body: [14, 20],
  /** Secondary detail. */
  detail: [12, 16],
  /** Scale ticks and map credits; nothing is smaller. */
  tick: [11, 16],
} as const;

/** The corner shapes of the interface, in CSS pixels. */
export const THEME_RADIUS = {
  /** Swatches, line badges and thumbnails in a row. */
  small: 4,
  /** Inputs, tiles, photos and other blocks inside a surface. */
  field: 8,
  /** Cards, popups, menus, notices and map buttons. */
  card: 12,
  /** Dialogs, sheets and the legend. */
  surface: 16,
  /** Buttons, chips and search. */
  full: 999,
} as const;

/** How long a change takes: `feedback` on a control, `panel` for something that moves or opens. */
export const THEME_MOTION = {
  feedback: 150,
  panel: 250,
  easing: "cubic-bezier(0.2, 0, 0, 1)",
} as const;

/** Corner radius of fields and of the installed app's native controls, in CSS pixels. */
export const THEME_CORNER_RADIUS = THEME_RADIUS.field;

/**
 * The browser and system chrome colour (Android's status bar, an installed
 * web app's title bar) for each colour scheme.
 */
export const THEME_CHROME_COLOR = {
  light: THEME_COLORS.light.primary,
  dark: THEME_COLORS.dark.background,
} as const;

/** The relative luminance of a `#rrggbb` colour, as WCAG defines it. */
function relativeLuminance(hex: string): number {
  const channel = (start: number) => {
    const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** The contrast ratio of two `#rrggbb` colours, from 1 to 21. */
export function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * Black or white, whichever reads better on a colour that comes from data, such
 * as a transit line's or an earthquake's. Anything but `#rgb` or `#rrggbb` gets black.
 */
export function readableTextOn(color: string): "#000000" | "#ffffff" {
  const short = /^#?([\da-f])([\da-f])([\da-f])$/i.exec(color);
  const full = short ? short.slice(1).flatMap((digit) => [digit, digit]) : null;
  const hex = full ? `#${full.join("")}` : `#${color.replace(/^#/, "")}`;
  if (!/^#[\da-f]{6}$/i.test(hex)) return "#000000";
  return contrastRatio(hex, "#ffffff") >= contrastRatio(hex, "#000000") ? "#ffffff" : "#000000";
}
