import type { Theme } from "@mui/material/styles";

/**
 * Custom properties handed to the sheet host. The chrome lives in a shadow
 * root, so theme values reach it through properties and ::part rules rather
 * than through Emotion. Slotted content stays in the light DOM and is styled
 * normally.
 *
 * `keyboardInset` shrinks `--sheet-max-height` by the same amount the host is
 * lifted inline, so the sheet's top edge never runs off the top of the
 * shrunken viewport while the keyboard is up.
 *
 * The library independently computes its own
 * `--sheet-safe-max-height: calc(var(--sheet-max-height) - env(keyboard-inset-height,
 * var(--sw-keyboard-height, 0px)))`, setting `--sw-keyboard-height` itself from
 * `visualViewport.offsetTop`. On every browser this has been tested against,
 * `env(keyboard-inset-height)` and the library's own inset both resolve to 0,
 * so this shrink and the library's are inert together — but they measure the
 * same thing. Do not add a third keyboard-height compensation here or in
 * MobileBottomSheet; if a browser ever makes the library's mechanism resolve
 * non-zero, this one needs to come out rather than gain a sibling.
 */
export function sheetChromeVars(maxHeight: string, keyboardInset = 0): Record<string, string> {
  return {
    "--sheet-max-height": keyboardInset > 0 ? `calc(${maxHeight} - ${keyboardInset}px)` : maxHeight,
    // MD3 bottom sheet: 28dp top corners (library default is 12px).
    "--sheet-border-radius": "28px",
  };
}

/**
 * The sheet's surface colour.
 *
 * This has to go through `sx` rather than the inline properties above, because
 * the palette slot differs per scheme and `theme.palette.mode` cannot tell us
 * which is active: under this app's CSS-variable theme it always reads
 * "light". `applyStyles` scopes the override to the `.dark` class instead, and
 * `theme.vars` resolves to the custom property that flips with it — an inline
 * value would also outrank whatever we set here.
 *
 * Dark deliberately takes `background.default` rather than `paper`, so sticky
 * children pinned to that surface stay flush and the desktop detail card still
 * reads as lifted off the rail.
 */
function sheetSurface(theme: Theme) {
  const paper = theme.vars?.palette.background.paper ?? theme.palette.background.paper;
  const base = theme.vars?.palette.background.default ?? theme.palette.background.default;
  return {
    "--sheet-background": paper,
    ...theme.applyStyles("dark", { "--sheet-background": base }),
  };
}

/**
 * Part styling for the shadow chrome. `content` ships an 8px side padding that
 * would gutter every panel, the handle is 40x5 where MD3 specifies 32x4, and
 * the home-indicator inset has to be re-applied because the host is anchored
 * to the very bottom of the viewport.
 */
export function SHEET_PART_STYLES(theme: Theme) {
  return {
    ...sheetSurface(theme),
    "&::part(content)": {
      padding: 0,
      paddingBottom: "var(--omx-safe-bottom)",
      // The library reserves a permanent scrollbar gutter here
      // (`scrollbar-gutter: stable`) while hiding the scrollbar on the host
      // only. Where scrollbars are classic rather than overlay — a desktop
      // window narrowed below the mobile breakpoint — that gutter is real
      // width, and full-bleed content like the photo hero stops short of the
      // right edge by exactly a scrollbar. Padded rows hide it; the photo does
      // not. A zero-width scrollbar reserves a zero-width gutter, which keeps
      // the library's no-reflow intent and matches how it treats the host.
      scrollbarWidth: "none",
    },
    "&::part(content)::-webkit-scrollbar": { display: "none" },
    // The host can rest one pixel short of its scroll timeline's end while the
    // library already reports "expanded". Its overflow toggle then remains at
    // the hidden keyframe, so unlock the content from that published state.
    "&[data-sheet-state='expanded']::part(content)": {
      animation: "none",
      overflowY: "auto",
    },
    // Above the labels of text fields, which are raised within the content that scrolls under it.
    "&::part(footer)": { paddingBottom: "var(--omx-safe-bottom)", zIndex: 1 },
    "&::part(handle)": { width: 32, height: 4 },
    // Separates the sheet from the map behind it, matching the elevation the
    // `Paper elevation={6}` this component replaced used to provide.
    "&::part(sheet)": { boxShadow: theme.shadows[6] },
    // In nested-scroll + expand-to-scroll mode the shadow CSS sets both
    // `.sheet` and `.sheet-wrapper` to `position: static`, so an absolutely
    // positioned header would otherwise resolve against the fixed, scrolling
    // host itself and land far off screen. Make the sheet part the positioning
    // context.
    "&[floating-handle]::part(sheet)": { position: "relative" },
    // Full-bleed hero photos need the pill to float over the content rather than
    // occupy a band above it.
    "&[floating-handle]::part(header)": {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      background: "transparent",
      zIndex: 1,
    },
  } as const;
}
