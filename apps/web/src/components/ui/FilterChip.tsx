"use client";

import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import type { FilterChipProps } from "@openmapx/web-sdk";
import { RADIUS } from "@/integration-api/runtime/theme";

/** A colour of the map beside its name; the name itself stays in the text colour. */
export function ColorDot({ color, size = 10 }: { color: string; size?: number }) {
  return (
    <Box
      component="span"
      aria-hidden
      sx={{
        display: "inline-block",
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: RADIUS.full,
        bgcolor: color,
        // Keeps a pale colour visible on a light surface and a dark one on a dark surface.
        boxShadow: "0 0 0 1px var(--mui-palette-background-paper), 0 0 0 1.5px var(--omx-border)",
      }}
    />
  );
}

/** A chip that is on or off. Its state is announced, not only coloured. */
export function FilterChip({
  label,
  selected,
  onClick,
  icon,
  color,
  disabled,
  size = "medium",
}: FilterChipProps) {
  return (
    <Chip
      label={label}
      size={size}
      icon={
        icon ??
        (color ? (
          <Box component="span" sx={{ display: "inline-flex", pl: 0.5 }}>
            <ColorDot color={color} />
          </Box>
        ) : undefined)
      }
      disabled={disabled}
      onClick={onClick}
      aria-pressed={selected}
      color={selected ? "primary" : "default"}
      variant={selected ? "filled" : "outlined"}
    />
  );
}
