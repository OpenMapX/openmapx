"use client";

import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Tooltip from "@mui/material/Tooltip";
import type { ReactNode } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";

/**
 * An integration's button in the map controls stack, built like the stack's
 * own: the stack's styles then size it with its neighbours on touch screens
 * and turn it round while navigating. A `mapControl` component renders
 * exactly one of these, and portals any dialog it opens. `children` is the
 * icon, at `fontSize: 18` like the neighbouring controls' icons: an MUI icon
 * left at its default 24 px looks larger beside them.
 */
export function MapControlButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick(): void;
  children: ReactNode;
}): ReactNode {
  return (
    <Tooltip title={label} placement="left">
      <Paper elevation={2} sx={{ borderRadius: RADIUS.card, overflow: "hidden" }}>
        <IconButton
          size="small"
          onClick={() => onClick()}
          sx={{ width: 36, height: 36 }}
          aria-label={label}
        >
          {children}
        </IconButton>
      </Paper>
    </Tooltip>
  );
}
