import { createTheme, type Shadows, type Theme } from "@mui/material/styles";
import {
  THEME_COLOR_ROLES,
  THEME_COLORS,
  THEME_CROWDING_COLORS,
  THEME_MOTION,
  THEME_RADIUS,
  THEME_SEVERITY_COLORS,
  THEME_TEXT_SIZES,
  type ThemeColorRole,
  type ThemeColorRoleName,
} from "@openmapx/core/theme";
import type { useTranslations } from "next-intl";

function muiRole(role: ThemeColorRole) {
  return {
    main: role.main,
    contrastText: role.onMain,
    soft: role.soft,
    onSoft: role.onSoft,
  };
}

/** Notices take the soft background of their severity; toasts its solid fill. */
function alertColors(roles: Record<ThemeColorRoleName, ThemeColorRole>) {
  return Object.fromEntries(
    (["success", "warning", "error", "info"] as const).flatMap((name) => [
      [`${name}Color`, roles[name].onSoft],
      [`${name}StandardBg`, roles[name].soft],
      [`${name}IconColor`, roles[name].main],
      [`${name}FilledBg`, roles[name].main],
      [`${name}FilledColor`, roles[name].onMain],
    ]),
  );
}

/** The shared OpenMapX colours, which the installed app's native screens use too. */
function muiPalette(scheme: "light" | "dark") {
  const colors = THEME_COLORS[scheme];
  const roles = THEME_COLOR_ROLES[scheme];
  return {
    primary: muiRole(roles.primary),
    secondary: { main: colors.secondary },
    success: muiRole(roles.success),
    warning: muiRole(roles.warning),
    error: muiRole(roles.error),
    info: muiRole(roles.info),
    background: { default: colors.background, paper: colors.surface },
    text: { primary: colors.text, secondary: colors.textSecondary },
    severity: THEME_SEVERITY_COLORS[scheme],
    crowding: THEME_CROWDING_COLORS[scheme],
    Alert: alertColors(roles),
  };
}

/** A text size in rem, so it follows the browser's own font size, with its line height. */
function textSize([size, line]: readonly [size: number, line: number]) {
  return { fontSize: `${size / 16}rem`, lineHeight: line / size, letterSpacing: 0 };
}

/**
 * Widens a small control's touch area to 44 px on touch screens without changing
 * how it looks or how much room it takes. A control that is 44 px or more, by
 * its own size or its layout, gets nothing. `square` widens it sideways too.
 */
function touchArea(square = false) {
  const inset = "min(0px, (100% - 44px) / 2)";
  return {
    "@media (pointer: coarse)": {
      "&::after": {
        content: '""',
        position: "absolute",
        insetBlock: inset,
        insetInline: square ? inset : 0,
      },
    },
  } as const;
}

const ICON_INLINE = "1rem";
const ICON_ROW = "1.25rem";
const BODY_SIZE = `${THEME_TEXT_SIZES.body[0] / 16}rem`;
const DETAIL_SIZE = `${THEME_TEXT_SIZES.detail[0] / 16}rem`;

const FOCUS_RING = "2px solid var(--mui-palette-primary-main)";
/** For a control that is itself filled with the ring's colour, or sits free of a clipping edge. */
const OUTER_FOCUS_RING = { outline: FOCUS_RING, outlineOffset: 2 } as const;

/**
 * Five soft, two-layer elevation levels (a tight key shadow under a wider
 * ambient one), spread over MUI's 25 elevation steps. They replace MUI's
 * default three-layer shadows, which read heavy and dated on floating map
 * chrome.
 */
function elevationShadows(): Shadows {
  const level = (keyY: number, keyBlur: number, y: number, blur: number, spread: number) =>
    `0 ${keyY}px ${keyBlur}px rgb(0 0 0 / 30%), 0 ${y}px ${blur}px ${spread}px rgb(0 0 0 / 15%)`;
  const levels = [
    level(1, 2, 1, 3, 1),
    level(1, 2, 2, 6, 2),
    level(1, 3, 4, 8, 3),
    level(2, 3, 6, 10, 4),
    level(4, 4, 8, 12, 6),
  ];
  // Steps 1–2 → level 1, 3–4 → 2, 5–8 → 3, 9–12 → 4, 13–24 → 5.
  const forStep = (step: number) =>
    levels[step <= 2 ? 0 : step <= 4 ? 1 : step <= 8 ? 2 : step <= 12 ? 3 : 4];
  return ["none", ...Array.from({ length: 24 }, (_, i) => forStep(i + 1))] as Shadows;
}

/** Reuse in visual previews so their typography, palette and overrides match production. */
export const appTheme = createTheme({
  cssVariables: {
    colorSchemeSelector: "class",
    disableCssColorScheme: true,
  },
  colorSchemes: {
    light: { palette: muiPalette("light") },
    dark: { palette: muiPalette("dark") },
  },
  defaultColorScheme: "light",
  motion: { reducedMotion: "system" },
  // Six text sizes (THEME_TEXT_SIZES) on MUI's own variant names. h1 to h4 are
  // the larger figures of turn-by-turn guidance and are not used elsewhere.
  typography: {
    fontFamily: '"Plus Jakarta Sans Variable", Arial, sans-serif',
    fontSize: 14,
    h3: { ...textSize([36, 44]), fontWeight: 600 },
    h4: { ...textSize([28, 36]), fontWeight: 600 },
    h5: { ...textSize(THEME_TEXT_SIZES.page), fontWeight: 600 },
    h6: { ...textSize(THEME_TEXT_SIZES.title), fontWeight: 600 },
    subtitle1: { ...textSize(THEME_TEXT_SIZES.heading), fontWeight: 600 },
    subtitle2: { ...textSize(THEME_TEXT_SIZES.body), fontWeight: 600 },
    body1: textSize(THEME_TEXT_SIZES.heading),
    body2: textSize(THEME_TEXT_SIZES.body),
    button: { ...textSize(THEME_TEXT_SIZES.body), textTransform: "none", fontWeight: 500 },
    caption: textSize(THEME_TEXT_SIZES.detail),
    overline: { ...textSize(THEME_TEXT_SIZES.tick), textTransform: "none", fontWeight: 400 },
  },
  shape: {
    borderRadius: THEME_RADIUS.field,
  },
  transitions: {
    easing: {
      easeInOut: THEME_MOTION.easing,
      easeOut: THEME_MOTION.easing,
      easeIn: THEME_MOTION.easing,
      sharp: THEME_MOTION.easing,
    },
    duration: {
      shortest: THEME_MOTION.feedback,
      shorter: THEME_MOTION.feedback,
      short: THEME_MOTION.panel,
      standard: THEME_MOTION.panel,
      complex: THEME_MOTION.panel,
      enteringScreen: THEME_MOTION.panel,
      leavingScreen: THEME_MOTION.feedback,
    },
  },
  shadows: elevationShadows(),
  components: {
    MuiPaper: {
      defaultProps: { elevation: 0 },
      styleOverrides: {
        // Raised surfaces keep the palette's surface colour in dark mode; MUI's
        // elevation overlay would lift each one to its own lighter grey.
        root: { backgroundImage: "none" },
        rounded: { borderRadius: THEME_RADIUS.card },
      },
    },
    MuiButtonBase: {
      styleOverrides: {
        // Inside the control, so a list or a menu with clipped edges still shows it whole.
        root: { "&.Mui-focusVisible": { outline: FOCUS_RING, outlineOffset: -2 } },
      },
    },
    MuiButton: {
      // Flat filled buttons; elevation belongs to floating surfaces, not actions.
      defaultProps: { disableElevation: true },
      // Sizes are set per size rather than through nested selectors, so a local
      // `sx` still wins.
      styleOverrides: {
        // Pill-shaped buttons; fields and cards keep their own corners.
        root: { borderRadius: THEME_RADIUS.full, "&.Mui-focusVisible": OUTER_FOCUS_RING },
        sizeSmall: { minHeight: 32, padding: "4px 12px", fontSize: BODY_SIZE, ...touchArea() },
        sizeMedium: { minHeight: 36, padding: "6px 16px", ...touchArea() },
        sizeLarge: { minHeight: 44, padding: "10px 24px", fontSize: BODY_SIZE },
        startIcon: { "& > *:nth-of-type(1)": { fontSize: ICON_ROW } },
        endIcon: { "& > *:nth-of-type(1)": { fontSize: ICON_ROW } },
      },
      variants: [
        {
          // A secondary action on a light brand tint, quieter than `contained`
          // and more present than `text`.
          props: { variant: "tonal" },
          style: {
            backgroundColor: "var(--mui-palette-primary-soft)",
            color: "var(--mui-palette-primary-onSoft)",
            "&:hover": {
              backgroundColor:
                "color-mix(in srgb, var(--mui-palette-primary-soft) 85%, var(--mui-palette-primary-main))",
            },
          },
        },
      ],
    },
    MuiIconButton: {
      styleOverrides: {
        // Round, like the buttons.
        root: { borderRadius: THEME_RADIUS.full },
        sizeSmall: {
          minWidth: 32,
          minHeight: 32,
          padding: 6,
          "--omx-icon-size": ICON_ROW,
          ...touchArea(true),
        },
        sizeMedium: { minWidth: 40, minHeight: 40, padding: 8, ...touchArea(true) },
        sizeLarge: { minWidth: 48, minHeight: 48, padding: 12 },
      },
    },
    MuiSvgIcon: {
      // Three sizes: `inline` (16 px) beside text of the same line, `small` (20 px)
      // in buttons and rows, and the default (24 px) in headers.
      styleOverrides: { fontSizeMedium: { fontSize: "var(--omx-icon-size, 1.5rem)" } },
      variants: [{ props: { fontSize: "inline" }, style: { fontSize: ICON_INLINE } }],
    },
    MuiChip: {
      styleOverrides: {
        root: {
          borderRadius: THEME_RADIUS.full,
          fontWeight: 500,
          "&.Mui-focusVisible": OUTER_FOCUS_RING,
        },
        sizeMedium: { height: 32, fontSize: BODY_SIZE },
        sizeSmall: { height: 24, fontSize: DETAIL_SIZE },
        clickable: touchArea(),
      },
    },
    MuiToggleButton: {
      styleOverrides: {
        root: {
          minHeight: 36,
          padding: "4px 14px",
          borderRadius: THEME_RADIUS.full,
          color: "var(--mui-palette-text-primary)",
          "&.Mui-selected, &.Mui-selected:hover": {
            backgroundColor: "var(--mui-palette-primary-soft)",
            color: "var(--mui-palette-primary-onSoft)",
          },
        },
        sizeSmall: { minHeight: 32, padding: "4px 12px", fontSize: BODY_SIZE, ...touchArea() },
      },
    },
    MuiTab: {
      styleOverrides: {
        root: { minHeight: 48, minWidth: 0, padding: "8px 16px", fontWeight: 600 },
      },
    },
    MuiTabs: {
      styleOverrides: { indicator: { height: 3, borderRadius: "3px 3px 0 0" } },
    },
    MuiInputBase: {
      styleOverrides: {
        // MUI fades a placeholder until it is hard to read.
        input: {
          "&::placeholder": { color: "var(--mui-palette-text-secondary)", opacity: 1 },
        },
      },
    },
    MuiTextField: { defaultProps: { size: "small" } },
    MuiFormControl: { defaultProps: { size: "small" } },
    MuiAutocomplete: {
      defaultProps: { size: "small" },
      // The suggestions float over the form, raised like a menu.
      styleOverrides: { paper: { boxShadow: "var(--mui-shadows-8)" } },
    },
    MuiMenuItem: {
      styleOverrides: {
        root: {
          ...textSize(THEME_TEXT_SIZES.body),
          minHeight: 40,
          "@media (pointer: coarse)": { minHeight: 48 },
        },
      },
    },
    MuiTooltip: {
      styleOverrides: {
        tooltip: {
          ...textSize(THEME_TEXT_SIZES.detail),
          borderRadius: THEME_RADIUS.field,
          fontWeight: 500,
        },
      },
    },
    MuiLinearProgress: { styleOverrides: { root: { borderRadius: THEME_RADIUS.full } } },
    // A quiet tint of the severity with ordinary text on it; the icon carries the colour.
    MuiAlert: {
      styleOverrides: {
        root: {
          alignItems: "flex-start",
          columnGap: 9,
          padding: "4px 12px",
          "&.MuiAlert-colorError": { "--alert-accent": "var(--mui-palette-error-main)" },
          "&.MuiAlert-colorWarning": { "--alert-accent": "var(--mui-palette-warning-main)" },
          "&.MuiAlert-colorSuccess": { "--alert-accent": "var(--mui-palette-success-main)" },
          "&.MuiAlert-colorInfo": { "--alert-accent": "var(--mui-palette-info-main)" },
        },
        standard: { color: "var(--mui-palette-text-primary)" },
        outlined: {
          backgroundColor: "color-mix(in srgb, var(--alert-accent) 8%, transparent)",
          borderColor: "color-mix(in srgb, var(--alert-accent) 32%, transparent)",
          color: "var(--mui-palette-text-primary)",
        },
        icon: { marginRight: 0, fontSize: ICON_ROW, paddingBlock: 6 },
        message: {
          ...textSize(THEME_TEXT_SIZES.body),
          flex: 1,
          paddingBlock: 6,
          minWidth: 0,
          overflowWrap: "anywhere",
        },
        action: { marginLeft: "auto", marginRight: 0, padding: 0, alignSelf: "center" },
      },
    },
    MuiAccordion: {
      styleOverrides: {
        // MUI draws a top divider via an ::before pseudo-element intended for
        // flush-stacked accordions. Every accordion in this app is a spaced,
        // outlined/bordered card where it just floats as a stray line above
        // each one — disable it globally so panels don't need to fix it locally.
        root: {
          "&::before": { display: "none" },
        },
      },
    },
    // The installed app draws the page under the status and navigation bars
    // (`viewport-fit=cover`), so every dialog and drawer keeps its content out
    // of them. In a plain browser tab the insets are 0.
    MuiDialog: {
      styleOverrides: {
        // A floating dialog is centred and sized within the safe area.
        container: ({ ownerState }) =>
          ownerState.fullScreen
            ? {}
            : {
                boxSizing: "border-box",
                paddingTop: "var(--omx-safe-top)",
                paddingBottom: "var(--omx-safe-bottom)",
                paddingLeft: "var(--omx-safe-left)",
                paddingRight: "var(--omx-safe-right)",
              },
        paper: { borderRadius: THEME_RADIUS.surface },
        // A full-screen dialog still covers the bars, with its content inset.
        paperFullScreen: {
          borderRadius: 0,
          boxSizing: "border-box",
          paddingTop: "var(--omx-safe-top)",
          paddingBottom: "var(--omx-safe-bottom)",
          paddingLeft: "var(--omx-safe-left)",
          paddingRight: "var(--omx-safe-right)",
        },
      },
    },
    MuiDialogTitle: { styleOverrides: { root: { padding: "20px 24px 12px" } } },
    MuiDialogContent: { styleOverrides: { root: { padding: "12px 24px" } } },
    MuiDialogActions: { styleOverrides: { root: { padding: "12px 24px 20px" } } },
    MuiDrawer: {
      styleOverrides: {
        // The screen edge the drawer is attached to and the two beside it;
        // its open side faces the page, not a system bar.
        paper: ({ ownerState }) => ({
          ...(ownerState.anchor !== "bottom" && { paddingTop: "var(--omx-safe-top)" }),
          ...(ownerState.anchor !== "top" && { paddingBottom: "var(--omx-safe-bottom)" }),
          ...(ownerState.anchor !== "right" && { paddingLeft: "var(--omx-safe-left)" }),
          ...(ownerState.anchor !== "left" && { paddingRight: "var(--omx-safe-right)" }),
        }),
      },
    },
  },
});

declare module "@mui/material/Button" {
  interface ButtonPropsVariantOverrides {
    tonal: true;
  }
}

declare module "@mui/material/SvgIcon" {
  interface SvgIconPropsSizeOverrides {
    inline: true;
  }
}

declare module "@mui/material/styles" {
  interface PaletteColor {
    soft?: string;
    onSoft?: string;
  }
  interface SimplePaletteColorOptions {
    soft?: string;
    onSoft?: string;
  }
  interface Palette {
    severity: (typeof THEME_SEVERITY_COLORS)["light"];
    crowding: (typeof THEME_CROWDING_COLORS)["light"];
  }
  interface PaletteOptions {
    severity?: (typeof THEME_SEVERITY_COLORS)["light"];
    crowding?: (typeof THEME_CROWDING_COLORS)["light"];
  }
}

/**
 * The same theme with the words Material UI adds to its own controls in the
 * app's language: a spinner's name, the buttons of a field with suggestions,
 * the one that closes a notice, and what a row of stars reads out.
 */
export function localizedAppTheme(t: ReturnType<typeof useTranslations<"common">>): Theme {
  const components = appTheme.components;
  return {
    ...appTheme,
    components: {
      ...components,
      MuiAlert: { ...components?.MuiAlert, defaultProps: { closeText: t("close") } },
      MuiAutocomplete: {
        ...components?.MuiAutocomplete,
        defaultProps: {
          ...components?.MuiAutocomplete?.defaultProps,
          clearText: t("clearField"),
          closeText: t("close"),
          openText: t("showOptions"),
          loadingText: t("loading"),
          noOptionsText: t("noOptions"),
        },
      },
      MuiCircularProgress: { defaultProps: { "aria-label": t("loading") } },
      MuiRating: {
        defaultProps: {
          emptyLabelText: t("noStars"),
          getLabelText: (value) => t("stars", { count: value }),
        },
      },
    },
  };
}
