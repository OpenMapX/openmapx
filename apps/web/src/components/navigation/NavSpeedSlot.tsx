"use client";

import Box from "@mui/material/Box";
import { isOverSpeed, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { MAP_FOOTER_OBSTRUCTION_ID, useMapFooterBox } from "@/lib/mapFooterCenter";
import { useMapObstructionExtent } from "@/lib/mapObstructions";
import { useMeasuredSpeed } from "@/lib/navigation/useMeasuredSpeed";
import { planAboveFooter, sheetFollowSx, useSheetFollowTrack } from "@/lib/sheetFollow";
import { CurrentSpeedBadge } from "./CurrentSpeedBadge";
import { SpeedLimitBadge } from "./SpeedLimitBadge";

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
  const speedMps = useMeasuredSpeed();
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
