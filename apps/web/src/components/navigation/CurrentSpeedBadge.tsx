"use client";

import Box from "@mui/material/Box";
import { useTranslations } from "next-intl";
import { RADIUS } from "@/integration-api/runtime/theme";

interface Props {
  speedMps: number;
  units: "metric" | "imperial";
  /** Highlight as a warning when the driver is exceeding the limit. */
  over?: boolean;
  /** Diameter in CSS pixels; the car screen draws it larger than the phone. */
  size?: number;
}

export function CurrentSpeedBadge({ speedMps, units, over = false, size = 64 }: Props) {
  const t = useTranslations("navigation");
  const [factor, unit] = units === "imperial" ? [2.23694, "mph"] : [3.6, "km/h"];
  const speed = Math.round(speedMps * factor);
  return (
    <Box
      role="img"
      aria-label={t("currentSpeed", { speed, unit })}
      sx={{
        bgcolor: "background.paper",
        color: over ? "error.main" : "text.primary",
        borderRadius: RADIUS.full,
        width: size,
        height: size,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        boxShadow: 2,
      }}
    >
      <Box sx={{ fontSize: Math.round(size * 0.43), lineHeight: 1, fontWeight: 700 }}>{speed}</Box>
      <Box sx={{ fontSize: Math.round(size * 0.18) }}>{unit}</Box>
    </Box>
  );
}
