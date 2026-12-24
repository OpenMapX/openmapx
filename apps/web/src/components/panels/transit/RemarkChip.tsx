"use client";

import CancelOutlinedIcon from "@mui/icons-material/CancelOutlined";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import ReportProblemOutlinedIcon from "@mui/icons-material/ReportProblemOutlined";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { TripRemark } from "@openmapx/mobility-core/transit";
import { RADIUS } from "@/integration-api/runtime/theme";

const REMARK_CONFIG: Record<
  TripRemark["type"],
  { icon: typeof InfoOutlinedIcon; bg: string; border: string; color: string }
> = {
  info: {
    icon: InfoOutlinedIcon,
    bg: "var(--omx-hover-bg)",
    border: "var(--omx-border)",
    color: "var(--omx-overlay-text)",
  },
  warning: {
    icon: ReportProblemOutlinedIcon,
    bg: "warning.soft",
    border: "warning.main",
    color: "warning.main",
  },
  cancellation: {
    icon: CancelOutlinedIcon,
    bg: "error.soft",
    border: "error.main",
    color: "error.main",
  },
};

export const REMARK_PRIORITY: Record<TripRemark["type"], number> = {
  cancellation: 2,
  warning: 1,
  info: 0,
};

interface RemarkChipProps {
  remark: TripRemark;
  /** Inline mode: icon + text on a single line, no background. Used in departure list rows. */
  inline?: boolean;
}

export function RemarkChip({ remark, inline = false }: RemarkChipProps) {
  const config = REMARK_CONFIG[remark.type];
  const Icon = config.icon;
  const text = remark.text
    ? remark.text.charAt(0).toUpperCase() + remark.text.slice(1)
    : remark.text;

  if (inline) {
    return (
      <Box sx={{ display: "flex", alignItems: "flex-start", gap: 0.5 }}>
        <Icon fontSize="inline" sx={{ color: config.color, mt: "1px", flexShrink: 0 }} />
        <Typography variant="caption" sx={{ color: config.color }}>
          {text}
        </Typography>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "flex-start",
        gap: 0.75,
        px: 1,
        py: 0.5,
        bgcolor: config.bg,
        borderLeft: "3px solid",
        borderColor: config.border,
        borderRadius: `0 ${RADIUS.field} ${RADIUS.field} 0`,
      }}
    >
      <Icon fontSize="inline" sx={{ color: config.color, mt: 0.1, flexShrink: 0 }} />
      <Typography variant="caption" sx={{ color: config.color, lineHeight: 1.4 }}>
        {text}
      </Typography>
    </Box>
  );
}
