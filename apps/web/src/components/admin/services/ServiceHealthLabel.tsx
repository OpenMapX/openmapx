"use client";

import Typography from "@mui/material/Typography";
import type { AdminServiceHealth } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";

const COLORS = {
  healthy: "success.main",
  unhealthy: "error.main",
  starting: "var(--mui-palette-Alert-warningColor)",
} as const;

/**
 * Docker's health word beside a service's status. A container without a
 * health check, or one whose health is unknown, shows nothing.
 */
export function ServiceHealthLabel({ health }: { health: AdminServiceHealth }) {
  const t = useTranslations("adminServices.health");
  if (health !== "healthy" && health !== "unhealthy" && health !== "starting") return null;
  return (
    <Typography
      component="span"
      variant="caption"
      data-health={health}
      sx={{ color: COLORS[health], ml: 1, fontWeight: 500 }}
    >
      {t(health)}
    </Typography>
  );
}
