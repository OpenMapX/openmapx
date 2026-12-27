"use client";

import Box from "@mui/material/Box";
import { isOverSpeed, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { MAP_FOOTER_OBSTRUCTION_ID, useMapFooterBox } from "@/lib/mapFooterCenter";
import { useMapObstructionExtent } from "@/lib/mapObstructions";
import { planAboveFooter, sheetFollowSx, useSheetFollowTrack } from "@/lib/sheetFollow";
import { useNow } from "@/lib/useNow";
import { CurrentSpeedBadge } from "./CurrentSpeedBadge";
import { SpeedLimitBadge } from "./SpeedLimitBadge";

/** How far (ms) the last reading's time may be from the clock to pass for the current speed. */
const READING_LASTS_MS = 10_000;

interface Props {
  isMobile: boolean;
  /** Live height of the fixed-position mobile sheet, to lift the badges above it. */
  sheetClearance: number;
}

/**
 * The speed limit and beside it the speed, as the receiver measured it. An
 * estimate along the route is not shown as the speed, nor compared with the limit.
 */
export function NavSpeedSlot({ isMobile, sheetClearance }: Props) {
  const currentSpeedLimit = useNavigationStore((s) => s.currentSpeedLimit);
  const measured = useNavigationStore((s) => (s.mode === "walking" ? null : s.measuredSpeed));
  const now = useNow();
  const current = measured && Math.abs(now - measured.atMs) <= READING_LASTS_MS;
  const speedMps = current ? measured.mps : null;
  const units = useSettingsStore((s) => s.units);
  const over = isOverSpeed(speedMps ?? 0, currentSpeedLimit);
  // On a phone the badges stand on the map credits, which ride the sheet's top
  // edge. While a sheet drives the follow, they move with it on the compositor
  // instead of by a margin rewritten every frame (see lib/sheetFollow).
  const footerExtent = useMapObstructionExtent(MAP_FOOTER_OBSTRUCTION_ID);
  const footerBox = useMapFooterBox();
  const followTrack = useSheetFollowTrack();
  const follow = isMobile && followTrack ? planAboveFooter(followTrack, footerBox, 0, 0) : null;

  return (
    <Box
      data-testid="nav-speed"
      sx={{
        display: currentSpeedLimit === null && speedMps === null ? "none" : "flex",
        alignItems: "center",
        gap: 1,
        pointerEvents: "auto",
        alignSelf: "flex-start",
        pl: 2,
        pb: 1,
        // Inert on desktop, where the panel stays in-flow below the badges.
        mb: isMobile ? `${follow ? follow.base : Math.max(sheetClearance, footerExtent)}px` : 0,
        ...sheetFollowSx(follow),
      }}
    >
      <SpeedLimitBadge speedLimit={currentSpeedLimit} units={units} over={over} />
      {speedMps !== null && <CurrentSpeedBadge speedMps={speedMps} units={units} over={over} />}
    </Box>
  );
}
