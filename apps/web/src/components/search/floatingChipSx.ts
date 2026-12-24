import { BRAND } from "@/integration-api/runtime/theme";
import { SEARCH_BAR_HEIGHT, SEARCH_BAR_INSET, topInset } from "@/lib/layout";

/** Height of a floating chip on wider screens; controls placed beside chips match it. */
export const FLOATING_CHIP_HEIGHT = 32;
/** A phone's chips are taller, for the touch target. */
const PHONE_CHIP_HEIGHT = 36;

/** Floating chips need an opaque hover background over the map in both schemes. */
export function floatingChipSx(active: boolean, variant: "category" | "toggle" | "action") {
  const base = {
    height: { xs: PHONE_CHIP_HEIGHT, sm: FLOATING_CHIP_HEIGHT },
    bgcolor: active ? BRAND : "background.paper",
    color: active ? "primary.contrastText" : "text.primary",
    borderColor: active ? BRAND : "var(--omx-chip-border)",
    boxShadow: 1,
    cursor: "pointer",
    userSelect: "none",
    "&&:hover": { bgcolor: active ? "var(--omx-brand-hover)" : "var(--omx-chip-hover)" },
    "& .MuiChip-deleteIcon": { color: "inherit" },
    "& .MuiChip-icon": { color: "inherit", ml: "10px", mr: "-4px" },
  } as const;

  if (variant === "action") return { ...base, color: "primary.main" };
  if (variant === "category") return { ...base, flexShrink: 0 };
  return { ...base, pointerEvents: "auto", "& .MuiChip-label": { pr: "10px" } } as const;
}

/**
 * Where the floating chip row ends, measured from the search bar's top: below
 * the bar on a phone, beside it on desktop. Chrome stacked under the chips
 * starts from here.
 */
export const CHIP_ROW_END = {
  xs: SEARCH_BAR_HEIGHT + 8 + PHONE_CHIP_HEIGHT,
  sm: (SEARCH_BAR_HEIGHT + FLOATING_CHIP_HEIGHT) / 2,
} as const;

/** Vertical padding of a floating toolbar row, enough for its chips' shadows. */
const TOOLBAR_PADDING_Y = 4;

/**
 * Shared positioning core for the floating toolbar rows that sit over the map
 * (top-anchored, offset for the desktop sidebar). Spread into the row's `sx`
 * and add per-row extras (gap, flexWrap, pointerEvents, mask, etc.).
 */
export const floatingToolbarSx = {
  position: "absolute",
  top: {
    // 8px below the search bar on a phone; level with its centre beside it.
    // The row's vertical padding leaves room for the chips' shadows.
    xs: topInset(SEARCH_BAR_INSET, SEARCH_BAR_HEIGHT + 8 - TOOLBAR_PADDING_Y),
    sm: topInset(
      SEARCH_BAR_INSET,
      (SEARCH_BAR_HEIGHT - FLOATING_CHIP_HEIGHT) / 2 - TOOLBAR_PADDING_Y,
    ),
  },
  left: { xs: "var(--omx-safe-left)", sm: "calc(420px + var(--omx-safe-left))" },
  right: { xs: "var(--omx-safe-right)", sm: "calc(108px + var(--omx-safe-right))" },
  zIndex: 10,
  display: "flex",
  alignItems: "center",
  px: { xs: 1, sm: 0 },
  py: `${TOOLBAR_PADDING_Y}px`,
} as const;
