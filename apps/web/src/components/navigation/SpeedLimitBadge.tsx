"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { RADIUS, transitionFor } from "@/integration-api/runtime/theme";

const SIGN_WHITE = "#fff";
const SIGN_BLACK = "#000";
const SIGN_RED = "#d32f2f";
interface Props {
  speedLimit: number | null; // km/h
  units: "metric" | "imperial";
  /** Highlight as a warning when the driver is exceeding the limit. */
  over?: boolean;
  /** Diameter in CSS pixels; the car screen draws it larger than the phone. */
  size?: number;
}

export function SpeedLimitBadge({ speedLimit, units, over = false, size = 56 }: Props) {
  if (speedLimit === null) return null;
  const value = units === "imperial" ? Math.round(speedLimit / 1.609) : speedLimit;
  return (
    <Box
      aria-label={over ? "Over the speed limit" : undefined}
      sx={{
        width: size,
        height: size,
        borderRadius: RADIUS.full,
        bgcolor: over ? SIGN_RED : SIGN_WHITE,
        border: `${Math.round(size / 11)}px solid ${SIGN_RED}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        transition: transitionFor("background-color"),
      }}
    >
      <Typography
        sx={{
          color: over ? SIGN_WHITE : SIGN_BLACK,
          fontWeight: 700,
          fontSize: Math.round(size * 0.36),
        }}
      >
        {value}
      </Typography>
    </Box>
  );
}
