"use client";

import Paper from "@mui/material/Paper";
import { useTheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import { PANEL, useNavigationStore, useSidebarStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { lazy, type ReactNode, Suspense, useState } from "react";
import { RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { NAV_CHROME_TOP, NAV_LANDSCAPE_PANEL_WIDTH, PANEL_WIDTH } from "@/lib/layout";
import { useMapObstruction } from "@/lib/mapObstructions";
import { useMobilePanelHeightTracker } from "@/lib/mobilePanelHeight";
import { PanelSlotContext } from "./detailViews";
import { PanelScrollContext, usePanelScroll } from "./panelScroll";
import { PLACE_DETENTS } from "./sheet/detents";
import { DetailChromeContext } from "./sheet/mobileSheetShared";
import { useDetailChrome } from "./useDetailChrome";
import { useSidebarFocus } from "./useSidebarFocus";

const MobileBottomSheet = lazy(() =>
  import("./sheet/MobileBottomSheet").then((m) => ({ default: m.MobileBottomSheet })),
);

const CARD_GAP = 24;
const NAV_OVERLAY_Z_INDEX = 1300;
const DETAIL_CARD_WIDTH = 376;

// Re-exported so existing imports of `DetailChromeContext` and `useDetailChrome`
// from this module (tests included) keep working.
export { DetailChromeContext, useDetailChrome };

export function DetailShell({
  children,
  onDismiss,
}: {
  children: ReactNode;
  /** Mobile: swiping the sheet down past its lowest detent closes the detail this way. */
  onDismiss?: () => void;
}) {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const t = useTranslations("common");
  const navigating = useNavigationStore((s) => s.status !== "idle");

  return (
    <PanelSlotContext.Provider value="detail">
      {isMobile ? (
        <Suspense fallback={null}>
          <MobileBottomSheet
            id="detail"
            // During navigation, join the nav overlay's layer (1300). PanelHost
            // renders after it, so the sheet covers the nav sheet, while dialogs
            // opened from the card portal to the end of <body> and stay on top.
            zIndex={navigating ? NAV_OVERLAY_Z_INDEX : 11}
            detents={PLACE_DETENTS}
            onDismiss={onDismiss}
            ariaLabel={t("detailsPanelAriaLabel")}
          >
            {children}
          </MobileBottomSheet>
        </Suspense>
      ) : (
        <DesktopDetail ariaLabel={t("detailsPanelAriaLabel")}>{children}</DesktopDetail>
      )}
    </PanelSlotContext.Provider>
  );
}

function DesktopDetail({ children, ariaLabel }: { children: ReactNode; ariaLabel: string }) {
  const activeSidebarId = useSidebarStore((s) => s.activeSidebarId);
  const collapsed = useSidebarStore((s) => s.collapsed);
  const navigating = useNavigationStore((s) => s.status !== "idle");
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useSidebarFocus(el, false, true);
  useMobilePanelHeightTracker("detail", el);
  const scroll = usePanelScroll(el);
  const contextRailVisible =
    Boolean(activeSidebarId && activeSidebarId !== PANEL.PLACE) && !collapsed;
  // While navigating the card sits beside the guidance column instead; the
  // nav camera keeps its own framing, so it claims no map obstruction.
  const left = navigating ? NAV_LANDSCAPE_PANEL_WIDTH + 2 * CARD_GAP : PANEL_WIDTH + CARD_GAP;
  const top = navigating ? NAV_CHROME_TOP : "66px";
  useMapObstruction(
    "detail",
    "left",
    contextRailVisible && !navigating ? left + DETAIL_CARD_WIDTH : null,
  );

  // The floating card belongs beside another visible rail. Collapsing that
  // rail hides its card temporarily; expanding restores both.
  if (!contextRailVisible && !navigating) return null;

  return (
    <Paper
      ref={setEl}
      role="region"
      aria-label={ariaLabel}
      tabIndex={-1}
      elevation={6}
      sx={(theme) => ({
        position: "absolute",
        top,
        left,
        width: DETAIL_CARD_WIDTH,
        maxHeight: `calc(100dvh - ${top} - 12px)`,
        overflowY: "auto",
        borderRadius: RADIUS.card,
        zIndex: 10,
        // The card takes focus only programmatically, as a landing point.
        "&:focus": { outline: "none" },
        transition: transitionFor("left", "panel"),
        // Match SidebarShell in dark mode (background.default, #1c1c1c) so
        // the floating card uses the same surface as the side rail. The
        // elevation={6} shadow still provides visual separation. Light
        // mode is unchanged — both surfaces are background.paper there.
        ...theme.applyStyles("dark", { bgcolor: "background.default" }),
      })}
    >
      <PanelScrollContext.Provider value={scroll}>{children}</PanelScrollContext.Provider>
    </Paper>
  );
}
