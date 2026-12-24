"use client";

import Chip from "@mui/material/Chip";
import { routeColor } from "@openmapx/core";
import { cssHexColor } from "@openmapx/mobility-core/hex-color";
import type { TransportMode } from "@openmapx/mobility-core/transit";

/** Black or white text for a `#rrggbb` background. */
function contrastText(hex: string): string {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.5 ? "#000" : "#fff";
}

interface RouteBadgeProps {
  shortName: string;
  color?: string;
  textColor?: string;
  mode: TransportMode;
  size?: "small" | "medium";
  onClick?: () => void;
}

export function RouteBadge({
  shortName,
  color,
  textColor,
  mode,
  size = "small",
  onClick,
}: RouteBadgeProps) {
  const bg = routeColor({ color, mode });
  const fg = cssHexColor(textColor) ?? contrastText(bg);

  return (
    <Chip
      label={shortName}
      size={size}
      onClick={onClick}
      sx={{
        bgcolor: bg,
        color: fg,
        fontWeight: 700,
        fontSize: size === "small" ? "0.75rem" : "0.85rem",
        height: size === "small" ? 24 : 28,
        borderRadius: "4px",
        cursor: onClick ? "pointer" : "default",
        "&:hover": onClick ? { opacity: 0.85 } : {},
      }}
    />
  );
}
