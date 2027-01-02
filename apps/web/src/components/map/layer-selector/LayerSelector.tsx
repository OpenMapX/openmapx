"use client";

import LayersIcon from "@mui/icons-material/Layers";
import Box from "@mui/material/Box";
import ButtonBase from "@mui/material/ButtonBase";
import Paper from "@mui/material/Paper";
import { useTheme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useLayerStore, useNavigationStore, usePlaceStore, useSidebarStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import type { FocusEvent } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LAYER_SELECTOR_OPEN_EVENT, SEARCH_INPUT_ID } from "@/components/command-palette/constants";
import Popover, { type PopoverActions } from "@/components/ui/Popover";
import { useManagedTimeout } from "@/hooks/useTimers";
import { RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { isPanelShiftActive, PANEL_WIDTH, shouldHideLayerSelector } from "@/lib/layout";
import { MAP_FOOTER_OBSTRUCTION_ID } from "@/lib/mapFooterCenter";
import { useMapObstructionExtent } from "@/lib/mapObstructions";
import { DesktopQuickSelector } from "./DesktopQuickSelector";
import { LayerDetailsPanel } from "./LayerDetailsPanel";
import { BASE_LAYER_OPTIONS } from "./layerSelectorConfig";
import { PhoneLayerSelector } from "./PhoneLayerSelector";

const PANEL_SHIFT_TRANSITION = transitionFor("left", "panel");
const PANEL_POPOVER_TRANSITION = `${transitionFor(["left", "opacity", "transform"], "panel")} !important`;

type LayerPopoverAnchor = {
  nodeType: 1;
  getBoundingClientRect: () => DOMRect;
};

export function LayerSelector() {
  const t = useTranslations("layers");
  const theme = useTheme();
  const desktopDock = useMediaQuery(theme.breakpoints.up("sm"));
  const [anchorEl, setAnchorEl] = useState<LayerPopoverAnchor | null>(null);
  const [desktopExpanded, setDesktopExpanded] = useState(false);
  const desktopAnchorRef = useRef<HTMLDivElement | null>(null);
  const openButtonRef = useRef<HTMLButtonElement | null>(null);
  const popoverActionRef = useRef<PopoverActions | null>(null);
  const closeTimer = useManagedTimeout();
  const activeSidebarId = useSidebarStore((s) => s.activeSidebarId);
  const activeDetailId = useSidebarStore((s) => s.activeDetailId);
  const collapsed = useSidebarStore((s) => s.collapsed);
  const hasSidePanel = !collapsed && activeSidebarId !== null;
  const selectedPlace = usePlaceStore((s) => s.selectedPlace);
  const navigating = useNavigationStore((s) => s.status !== "idle");
  const activeLayer = useLayerStore((s) => s.activeLayer);
  // The desktop dock stands on the map footer.
  const footerExtent = useMapObstructionExtent(MAP_FOOTER_OBSTRUCTION_ID);

  const panelShiftActive = isPanelShiftActive({
    sidebarOpen: activeSidebarId !== null,
    sidebarCollapsed: collapsed,
    navigating,
  });
  const desktopPopoverAnchor = useMemo<LayerPopoverAnchor>(
    () => ({
      nodeType: 1,
      getBoundingClientRect: () => {
        const anchor = desktopAnchorRef.current;
        if (!anchor) return new DOMRect();
        const rect = anchor.getBoundingClientRect();
        const offset = panelShiftActive ? PANEL_WIDTH : 0;
        return new DOMRect(rect.left + offset, rect.top, rect.width, rect.height);
      },
    }),
    [panelShiftActive],
  );
  const hiddenByFloatingCard = shouldHideLayerSelector({
    desktop: desktopDock,
    detailOpen: activeDetailId !== null,
    sidebarOpen: hasSidePanel,
    selectedPlace: selectedPlace !== null,
  });

  const activeBaseOption =
    BASE_LAYER_OPTIONS.find((option) => option.id === activeLayer) ?? BASE_LAYER_OPTIONS[0];

  const handleOpen = () => {
    // The "Map Details" panel supersedes the quick selector: collapse it right
    // away. It is usually opened from the quick selector's own "More" tile, so
    // the mouse-leave heuristic below does not fire on its own (the pointer
    // stays on the tile), and the blur one only after a delay.
    closeTimer.cancel();
    setDesktopExpanded(false);
    if (desktopAnchorRef.current) setAnchorEl(desktopPopoverAnchor);
  };

  const handleClose = () => {
    setAnchorEl(null);
    setDesktopExpanded(false);
  };

  const openDesktopSelector = () => {
    // Hovering or focusing the dock must not bring the quick selector back
    // underneath an open panel: the popover has no backdrop on desktop, so
    // pointer events still reach the dock behind it.
    if (anchorEl) return;
    closeTimer.cancel();
    setDesktopExpanded(true);
  };

  const scheduleDesktopClose = () => {
    closeTimer.schedule(() => {
      if (desktopAnchorRef.current?.querySelector(":focus-visible")) return;
      setDesktopExpanded(false);
    }, 130);
  };

  const handleDesktopBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    scheduleDesktopClose();
  };

  // Allow the command palette (and other callers) to open the layer selector
  // programmatically by dispatching `LAYER_SELECTOR_OPEN_EVENT`. We only open
  // the full "Map Details" popover, collapsing the desktop quick-selector dock
  // if it happened to be expanded (both showing at once is never wanted).
  useEffect(() => {
    const onOpen = () => {
      if (!desktopAnchorRef.current) return;
      closeTimer.cancel();
      setDesktopExpanded(false);
      setAnchorEl(desktopPopoverAnchor);
    };
    window.addEventListener(LAYER_SELECTOR_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(LAYER_SELECTOR_OPEN_EVENT, onOpen);
  }, [closeTimer, desktopPopoverAnchor]);

  useEffect(() => {
    if (!desktopDock) {
      setDesktopExpanded(false);
      closeTimer.cancel();
    }
  }, [closeTimer, desktopDock]);

  const open = Boolean(anchorEl);

  // The desktop panel has no backdrop and stacks above the map chrome, so it
  // would cover the search suggestions; starting a search puts it away.
  useEffect(() => {
    if (!open || !desktopDock) return;
    const onFocusIn = (event: globalThis.FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.id === SEARCH_INPUT_ID) {
        setAnchorEl(null);
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [open, desktopDock]);

  // MUI portals the Popover away from this map overlay, so it cannot follow a
  // CSS transition on a real anchor by itself. The virtual anchor reports the
  // final panel-aware coordinate, and this layout-time update lets MUI animate
  // its inline left value in the same commit as the visible dock.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the anchor changes with the panel offset, which is when MUI must re-measure
  useLayoutEffect(() => {
    if (!desktopDock || !open) return;
    popoverActionRef.current?.updatePosition();
  }, [desktopDock, open, desktopPopoverAnchor]);

  if (!desktopDock) return <PhoneLayerSelector hidden={hiddenByFloatingCard} />;

  return (
    <>
      <Box
        ref={desktopAnchorRef}
        sx={[
          {
            position: "absolute",
            bottom: Math.max(26, footerExtent + 8),
            left: 12,
            transition: transitionFor("opacity"),
            zIndex: 10,
          },
          hiddenByFloatingCard
            ? {
                width: 1,
                height: 1,
                opacity: 0,
                pointerEvents: "none",
              }
            : null,
        ]}
      >
        <Box
          sx={{
            position: "relative",
            left: { xs: 0, sm: panelShiftActive ? PANEL_WIDTH : 0 },
            transition: PANEL_SHIFT_TRANSITION,
          }}
        >
          {hiddenByFloatingCard ? null : (
            <Box sx={{ position: "relative" }}>
              <Box
                sx={{
                  opacity: desktopExpanded ? 0 : 1,
                  transform: desktopExpanded
                    ? "translateY(6px) scale(0.98)"
                    : "translateY(0) scale(1)",
                  transition: transitionFor(["opacity", "transform"]),
                  pointerEvents: desktopExpanded ? "none" : "auto",
                }}
              >
                <ButtonBase
                  ref={openButtonRef}
                  onMouseEnter={openDesktopSelector}
                  onMouseLeave={scheduleDesktopClose}
                  onFocus={openDesktopSelector}
                  onBlur={scheduleDesktopClose}
                  onClick={openDesktopSelector}
                  aria-label={t("openLayers")}
                  aria-expanded={desktopExpanded ? "true" : "false"}
                  sx={{ borderRadius: RADIUS.card, display: "block" }}
                >
                  <Paper
                    elevation={4}
                    sx={{
                      width: 64,
                      height: 64,
                      borderRadius: RADIUS.card,
                      overflow: "hidden",
                      position: "relative",
                      border: "2px solid var(--omx-overlay-bg)",
                    }}
                  >
                    <Box sx={{ width: "100%", height: "100%" }}>{activeBaseOption.preview}</Box>
                    <Box
                      sx={{
                        position: "absolute",
                        bottom: 0,
                        left: 0,
                        right: 0,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "1px",
                        py: 0.3,
                        background: "linear-gradient(transparent, var(--omx-overlay-bg) 30%)",
                      }}
                    >
                      {/* Drawn close to the word, which has little room in a longer language. */}
                      <LayersIcon fontSize="inline" sx={{ color: "text.secondary", ml: "-1px" }} />
                      <Typography
                        component="p"
                        variant="caption"
                        sx={{
                          lineHeight: 1,
                          fontWeight: 600,
                          color: "text.secondary",
                        }}
                      >
                        {t("layers")}
                      </Typography>
                    </Box>
                  </Paper>
                </ButtonBase>
              </Box>

              <Box
                id="map-layer-quick-selector"
                inert={!desktopExpanded}
                onMouseEnter={openDesktopSelector}
                onMouseLeave={scheduleDesktopClose}
                onFocusCapture={openDesktopSelector}
                onBlurCapture={handleDesktopBlur}
                sx={{
                  position: "absolute",
                  left: 0,
                  bottom: 0,
                  opacity: desktopExpanded ? 1 : 0,
                  transform: desktopExpanded
                    ? "translateY(0) scale(1)"
                    : "translateY(6px) scale(0.98)",
                  "div:has(> button:focus-visible) + &": {
                    outline: "2px solid",
                    outlineColor: "primary.main",
                    outlineOffset: 2,
                    borderRadius: RADIUS.card,
                  },
                  transformOrigin: "left bottom",
                  transition: transitionFor(["opacity", "transform"]),
                  pointerEvents: desktopExpanded ? "auto" : "none",
                }}
              >
                <DesktopQuickSelector onMoreClick={handleOpen} />
              </Box>
            </Box>
          )}
        </Box>
      </Box>

      <Popover
        id="map-layer-selector"
        open={open}
        anchorEl={open ? desktopPopoverAnchor : null}
        action={popoverActionRef}
        onClose={(_event, reason) => {
          handleClose();
          // Only the keyboard is led back: focusing the button after a click
          // would leave its focus ring behind.
          if (reason === "escapeKeyDown") openButtonRef.current?.focus();
        }}
        disableScrollLock
        // Focus moves in, so Escape closes this panel and not the one beside it,
        // but stays free to return to the map.
        disableEnforceFocus
        disableRestoreFocus
        hideBackdrop
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
        transformOrigin={{ vertical: "bottom", horizontal: "left" }}
        slotProps={{
          root: { sx: { pointerEvents: "none" } },
          paper: {
            sx: {
              pointerEvents: "auto",
              // Grow writes an inline transition on the paper; keep the
              // synchronized horizontal transition from being replaced.
              transition: PANEL_POPOVER_TRANSITION,
              "@media (prefers-reduced-motion: reduce)": { transition: "none !important" },
              borderRadius: RADIUS.surface,
              width: 336,
              minWidth: 0,
              maxWidth: "calc(100vw - 24px)",
              maxHeight: "min(76vh, 700px)",
              boxShadow: 4,
              bgcolor: "background.paper",
              overflowY: "auto",
            },
          },
        }}
      >
        <LayerDetailsPanel onClose={handleClose} />
      </Popover>
    </>
  );
}
