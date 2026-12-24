"use client";

import ErrorOutlinedIcon from "@mui/icons-material/ErrorOutlined";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import RefreshIcon from "@mui/icons-material/Refresh";
import ZoomInIcon from "@mui/icons-material/ZoomIn";
import Box from "@mui/material/Box";
import CircularProgress from "@mui/material/CircularProgress";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { ReactNode } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";

/** A notice above a result list: an error, or a note that the results are incomplete. */
export function ResultNotice({
  tone,
  children,
  action,
  pending = false,
}: {
  tone: "error" | "info";
  children: ReactNode;
  action?: { label: string; kind: "retry" | "zoom"; onClick: () => void };
  pending?: boolean;
}) {
  const Icon = tone === "error" ? ErrorOutlinedIcon : InfoOutlinedIcon;
  const ActionIcon = action?.kind === "zoom" ? ZoomInIcon : RefreshIcon;

  return (
    <Box
      role={tone === "error" ? "alert" : "status"}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1,
        minHeight: 48,
        minWidth: 0,
        px: 1.5,
        py: 0.5,
        borderRadius: RADIUS.card,
        bgcolor: `${tone}.soft`,
      }}
    >
      {pending ? (
        <CircularProgress size={20} color="info" aria-hidden="true" sx={{ flexShrink: 0 }} />
      ) : (
        <Icon aria-hidden="true" fontSize="small" sx={{ color: `${tone}.main`, flexShrink: 0 }} />
      )}
      <Typography variant="body2" sx={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
        {children}
      </Typography>
      {action && (
        <Tooltip title={action.label}>
          <IconButton color={tone} aria-label={action.label} onClick={action.onClick}>
            <ActionIcon aria-hidden="true" fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  );
}
