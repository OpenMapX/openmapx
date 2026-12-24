"use client";

import AddIcon from "@mui/icons-material/Add";
import ExploreIcon from "@mui/icons-material/Explore";
import MyLocationIcon from "@mui/icons-material/MyLocation";
import RemoveIcon from "@mui/icons-material/Remove";
import VolumeOffIcon from "@mui/icons-material/VolumeOff";
import VolumeUpIcon from "@mui/icons-material/VolumeUp";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Tooltip from "@mui/material/Tooltip";
import { numberAt, useMapStore, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useMyLocation } from "@/components/command-palette/useMyLocation";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useMap } from "@/integration-api/map/MapContext";
import { ICON_SIZE, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { clearAlignAnnouncement, useAlignAnnouncement } from "@/lib/alignAnnouncement";
import { MAP_FOOTER_OBSTRUCTION_ID, useMapFooterBox } from "@/lib/mapFooterCenter";
import { useMapObstructionExtent, useMapObstructionInsets } from "@/lib/mapObstructions";
import { useNavigationMutations } from "@/lib/mobile/useNavigationMutations";
import { useMobilePanelClearance, useWindowHeight } from "@/lib/mobilePanelHeight";
import {
  onSheetFooter,
  planSheetFollow,
  sheetFollowSx,
  useSheetFollowTrack,
} from "@/lib/sheetFollow";
import { useAlignToStreets } from "@/lib/useAlignToStreets";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { AlignToStreetsIcon, gridScreenTilt } from "./AlignToStreetsIcon";
import { gridCeiling, MAP_TOUCH_SIZE, resolveControlPlacement } from "./controlPlacement";
import { MapControlHost } from "./MapControlHost";
import { Pegman } from "./Pegman";

const BASE_BOTTOM = 48;
const PANEL_GAP = 12;

export function MapControls() {
  const t = useTranslations("map");
  const tNav = useTranslations("navigation");
  const { zoomIn, zoomOut, resetBearing } = useMap();
  const navigating = useNavigationStore((s) => s.status !== "idle");
  // On arrival a phone's sheet covers the bottom edge and voice and reporting
  // no longer apply, so the stack steps aside until the trip is closed.
  const arrived = useNavigationStore((s) => s.status === "arrived");
  const navKind = useNavigationStore((s) => s.kind);
  const navCameraMode = useNavigationStore((s) => s.cameraMode);
  const setCameraMode = useNavigationStore((s) => s.setCameraMode);
  // Voice guidance toggle rides this stack during navigation (both ground
  // maneuvers and transit board/alight/alert cues); its counterpart,
  // search-along-route, sits in the ground nav bottom bar.
  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const { toggleVoice } = useNavigationMutations();
  const showVoiceButton = navigating && (navKind === "ground" || navKind === "transit");
  const bearing = useMapStore((s) => s.bearing);
  const pitch = useMapStore((s) => s.pitch);
  const touchZoomButtons = useSettingsStore((s) => s.touchZoomButtons);
  const handleMyLocation = useMyLocation();
  const { axis: gridAxis, align } = useAlignToStreets();
  // The hook picks the words; this is simply the surface that shows them, for
  // every way of asking — the button below, or the command palette.
  const alignMessage = useAlignAnnouncement();
  const vh = useWindowHeight();
  const { top: topInset } = useMapObstructionInsets();
  // Cap how far the controls follow the sheet — when the user drags above the
  // medium snap, the sheet covers the controls anyway, so freezing the offset
  // here keeps them in their last reachable position rather than scrolling
  // them off the top of the visible map area.
  const followHeight = useMobilePanelClearance(vh);
  // On a phone the map credits ride the sheet's top edge below
  // this stack, so the stack stands on them rather than on the sheet.
  const footerExtent = useMapObstructionExtent(MAP_FOOTER_OBSTRUCTION_ID);
  const footerBox = useMapFooterBox();
  const stackRef = useRef<HTMLDivElement>(null);
  const safeAreaRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState({ column: 0, grid: 0, safeBottom: 0 });
  const desiredBottom =
    followHeight > 0 ? Math.max(followHeight, footerExtent) + PANEL_GAP : BASE_BOTTOM;
  const placement =
    vh > 0 && heights.column > 0
      ? resolveControlPlacement(
          vh,
          topInset,
          desiredBottom,
          heights.column,
          heights.grid,
          heights.safeBottom,
        )
      : { columns: 1 as const, bottom: desiredBottom };
  // While a sheet drives the follow, the controls ride its top edge on the
  // compositor (see lib/sheetFollow); the column choice above stays live.
  const followTrack = useSheetFollowTrack();
  const follow = followTrack
    ? planSheetFollow(followTrack, {
        ...(onSheetFooter(followTrack, footerBox, PANEL_GAP) ?? { offset: PANEL_GAP }),
        max:
          placement.columns === 2
            ? gridCeiling(vh, topInset, heights.grid, heights.safeBottom)
            : undefined,
      })
    : null;
  const bottom = follow ? follow.base : placement.bottom;

  useEffect(() => {
    const stack = stackRef.current;
    if (!stack) return;
    const measure = () => {
      // The zoom pair is hidden by a media query on touch screens, so it takes no space there.
      const zoomGroup = stack.querySelector<HTMLElement>("[data-map-zoom-group]");
      const zoomShown = !!zoomGroup && getComputedStyle(zoomGroup).display !== "none";
      const actions = Array.from(
        stack.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).filter((action) => zoomShown || !zoomGroup?.contains(action));
      const sizes = actions.map((action) => action.getBoundingClientRect().height);
      if (sizes.length === 0 || sizes.some((size) => size <= 0)) return;
      // The zoom pair shares one Paper and a 1px divider instead of an 8px gap.
      const column =
        sizes.reduce((sum, size) => sum + size, 0) + (sizes.length - 1) * 8 - (zoomShown ? 7 : 0);
      let grid = 0;
      for (let i = 0; i < sizes.length; i += 2) {
        grid += Math.max(numberAt(sizes, i), sizes[i + 1] ?? 0);
        if (i > 0) grid += 8;
      }
      const safeBottom = safeAreaRef.current?.getBoundingClientRect().height ?? 0;
      setHeights((previous) =>
        previous.column === column && previous.grid === grid && previous.safeBottom === safeBottom
          ? previous
          : { column, grid, safeBottom },
      );
    };
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const observeActions = () => {
      resizeObserver?.disconnect();
      resizeObserver?.observe(stack);
      if (safeAreaRef.current) resizeObserver?.observe(safeAreaRef.current);
      for (const action of stack.querySelectorAll<HTMLElement>("button, [role='button']")) {
        resizeObserver?.observe(action);
      }
      measure();
    };
    const mutationObserver = new MutationObserver(observeActions);
    mutationObserver.observe(stack, { childList: true, subtree: true });
    observeActions();
    window.addEventListener("resize", measure);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  return (
    <>
      <Box
        ref={stackRef}
        data-map-controls-columns={placement.columns}
        sx={{
          position: "absolute",
          // Bottom-anchored mobile sheets (browsing panels and the navigation
          // swipe sheet) register their live height in the shared registry, so
          // the controls always sit just above the tallest one — no hard-coded
          // per-context clearance.
          bottom: `calc(${bottom}px + var(--omx-safe-bottom))`,
          ...sheetFollowSx(follow),
          right: "calc(12px + var(--omx-safe-right))",
          display: placement.columns === 2 ? "grid" : "flex",
          flexDirection: "column",
          gridTemplateColumns: placement.columns === 2 ? "repeat(2, max-content)" : undefined,
          alignItems: "center",
          gap: 1,
          zIndex: 10,
          ...(arrived && { visibility: { xs: "hidden", sm: "visible" } }),
          // No `bottom` transition: the sheet republishes its height on every
          // frame it moves, and an eased transition restarted per frame would
          // trail the sheet by a few hundred pixels instead of riding on it.
          "@media (pointer: coarse)": {
            "& .MuiIconButton-root": { width: MAP_TOUCH_SIZE, height: MAP_TOUCH_SIZE },
          },
          "& .MuiPaper-root": { outline: "1px solid var(--omx-chip-border)" },
          "& .MuiIconButton-root.Mui-focusVisible": {
            outline: "3px solid",
            outlineColor: "primary.main",
            outlineOffset: -3,
          },
          // While navigating the few remaining controls are larger, round
          // buttons a driver can hit at a glance.
          ...(navigating && {
            gap: 1.5,
            "& .MuiPaper-root": { borderRadius: RADIUS.full },
            "&& .MuiIconButton-root": { width: 48, height: 48, borderRadius: RADIUS.full },
            "& .MuiIconButton-root svg": { fontSize: ICON_SIZE.header },
          }),
        }}
      >
        <Box
          ref={safeAreaRef}
          data-map-safe-area-probe
          aria-hidden="true"
          sx={{
            position: "absolute",
            width: 0,
            height: "var(--omx-safe-bottom)",
            pointerEvents: "none",
          }}
        />
        {/* Voice guidance toggle (ground navigation only) — top of the stack. */}
        {showVoiceButton && (
          <Tooltip title={tNav(voiceEnabled ? "muteVoice" : "unmuteVoice")} placement="left">
            <Paper elevation={2} sx={{ borderRadius: RADIUS.card, overflow: "hidden" }}>
              <IconButton
                size="small"
                onClick={() => void toggleVoice()}
                sx={{ width: 36, height: 36 }}
                aria-label={tNav(voiceEnabled ? "muteVoice" : "unmuteVoice")}
              >
                {voiceEnabled ? (
                  <VolumeUpIcon fontSize="small" sx={{ color: "primary.main" }} />
                ) : (
                  <VolumeOffIcon fontSize="small" sx={{ color: "primary.main" }} />
                )}
              </IconButton>
            </Paper>
          </Tooltip>
        )}

        {/* Integrations' own controls; a failed one leaves the stack, whose
          observer above re-measures it. */}
        <MapControlHost />

        {/* My location — redundant while navigating (the follow camera and the
          recenter compass already handle it); only useful for recentering while
          browsing the map. */}
        {!navigating && (
          <Tooltip title={t("myLocation")} placement="left">
            <Paper elevation={2} sx={{ borderRadius: RADIUS.card, overflow: "hidden" }}>
              <IconButton
                size="small"
                onClick={handleMyLocation}
                sx={{ width: 36, height: 36 }}
                aria-label={t("goToMyLocationAriaLabel")}
              >
                <MyLocationIcon fontSize="small" sx={{ color: "primary.main" }} />
              </IconButton>
            </Paper>
          </Tooltip>
        )}

        {/* Zoom in / zoom out. Touch screens pinch and double-tap to zoom, so
          there the pair is hidden unless the user asks for it in Settings. A
          media query rather than a render check, so the server-rendered page
          doesn't flash the buttons before hydration. */}
        <Paper
          data-map-zoom-group
          elevation={2}
          sx={{
            borderRadius: RADIUS.card,
            overflow: "hidden",
            ...(placement.columns === 2 && {
              display: "contents",
              "& .MuiIconButton-root": {
                bgcolor: "background.paper",
                boxShadow: 2,
                borderRadius: RADIUS.card,
              },
              "& > .MuiBox-root": { display: "none" },
            }),
            ...(!touchZoomButtons && { "@media (pointer: coarse)": { display: "none" } }),
          }}
        >
          <Tooltip title={t("zoomIn")} placement="left">
            <IconButton
              size="small"
              onClick={zoomIn}
              sx={{ width: 36, height: 36, borderRadius: 0 }}
              aria-label={t("zoomInAriaLabel")}
            >
              <AddIcon fontSize="small" />
            </IconButton>
          </Tooltip>
          <Box sx={{ height: "1px", bgcolor: "divider", mx: 1 }} />
          <Tooltip title={t("zoomOut")} placement="left">
            <IconButton
              size="small"
              onClick={zoomOut}
              sx={{ width: 36, height: 36, borderRadius: 0 }}
              aria-label={t("zoomOutAriaLabel")}
            >
              <RemoveIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </Paper>

        {/* Street-level imagery pegman is irrelevant during turn-by-turn navigation. */}
        {!navigating && <Pegman />}

        {/* Align to the local street grid — offered only where the hook can act
          on it (a live map, not navigating, zoomed in far enough). */}
        {gridAxis !== null && (
          <Tooltip title={t("alignToStreets")} placement="left">
            <Paper elevation={2} sx={{ borderRadius: RADIUS.card, overflow: "hidden" }}>
              <IconButton
                size="small"
                onClick={align}
                sx={{ width: 36, height: 36 }}
                aria-label={t("alignToStreetsAriaLabel")}
              >
                <AlignToStreetsIcon
                  tilt={gridScreenTilt(gridAxis, bearing)}
                  fontSize="small"
                  sx={{ color: "primary.main" }}
                />
              </IconButton>
            </Paper>
          </Tooltip>
        )}

        {/* Compass — while navigating it appears whenever the camera has left
          follow (a pan off-track, or the route overview) and recenters/resumes
          tracking; otherwise it resets bearing and is only visible when the map
          is rotated. */}
        {(navigating ? navCameraMode !== "follow" : Math.abs(bearing) > 0.5 || pitch > 0.5) && (
          <Tooltip title={navigating ? tNav("recenter") : t("resetBearing")} placement="left">
            <Paper elevation={2} sx={{ borderRadius: RADIUS.full, overflow: "hidden" }}>
              <IconButton
                size="medium"
                onClick={navigating ? () => setCameraMode("follow") : resetBearing}
                sx={{ width: 40, height: 40 }}
                aria-label={navigating ? tNav("recenter") : t("resetBearingAriaLabel")}
              >
                <ExploreIcon
                  sx={{
                    transform: `rotate(${-bearing}deg)`,
                    transition: transitionFor("transform"),
                    color: "error.main",
                  }}
                />
              </IconButton>
            </Paper>
          </Tooltip>
        )}
      </Box>

      {/* The snackbar carries the refusal to the eye; the live region below
        carries it to screen readers, so the snackbar itself stays silent. */}
      <BottomNotice
        key={alignMessage?.seq}
        open={alignMessage !== null}
        autoHideDuration={2500}
        onClose={clearAlignAnnouncement}
        message={alignMessage?.text}
        slotProps={{ content: { role: "presentation" } }}
      />
      {/* The region itself stays mounted — screen readers ignore one that
        appears with its text already in place — and only the child is swapped. */}
      <Box role="status" aria-live="polite" sx={VISUALLY_HIDDEN}>
        <span key={alignMessage?.seq}>{alignMessage?.text}</span>
      </Box>
    </>
  );
}
