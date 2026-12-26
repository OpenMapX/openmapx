"use client";

import ErrorOutlineIcon from "@mui/icons-material/ErrorOutlined";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import ReportProblemOutlinedIcon from "@mui/icons-material/ReportProblemOutlined";
import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import type { AlertSeverity, ServiceAlert } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { RADIUS } from "@/integration-api/runtime/theme";

const SEVERITY_CONFIG: Record<
  AlertSeverity,
  {
    icon: typeof InfoOutlinedIcon;
    bg: string;
    border: string;
    color: string;
    labelKey: string;
  }
> = {
  info: {
    icon: InfoOutlinedIcon,
    bg: "info.soft",
    border: "info.main",
    color: "info.onSoft",
    labelKey: "alertInfo",
  },
  warning: {
    icon: ReportProblemOutlinedIcon,
    bg: "warning.soft",
    border: "warning.main",
    color: "warning.onSoft",
    labelKey: "alertWarning",
  },
  severe: {
    icon: ErrorOutlineIcon,
    bg: "error.soft",
    border: "error.main",
    color: "error.onSoft",
    labelKey: "alertSevere",
  },
  critical: {
    icon: ErrorOutlineIcon,
    bg: "error.soft",
    border: "error.main",
    color: "error.onSoft",
    labelKey: "alertCritical",
  },
};

export { SEVERITY_CONFIG };

export const SEVERITY_PRIORITY: Record<AlertSeverity, number> = {
  critical: 4,
  severe: 3,
  warning: 2,
  info: 1,
};

/** Board rows flag only the strongest severe or critical alert for a line. */
export function boardAlertSeverities(alerts: readonly ServiceAlert[] = []) {
  const byRoute = new Map<string, AlertSeverity>();
  for (const { severity, affectedRouteIds } of alerts) {
    if (severity !== "severe" && severity !== "critical") continue;
    for (const id of affectedRouteIds) {
      if (byRoute.get(id) !== "critical") byRoute.set(id, severity);
    }
  }
  return byRoute;
}

interface AlertCardProps {
  alert: ServiceAlert;
  /** Smaller, for the alerts of a leg. */
  compact?: boolean;
  /** Whether the description is expandable (default true). */
  expandable?: boolean;
}

export function AlertCard({ alert, compact = false, expandable = true }: AlertCardProps) {
  const t = useTranslations("transit");
  const [descExpanded, setDescExpanded] = useState(false);
  const config = SEVERITY_CONFIG[alert.severity];
  const Icon = config.icon;
  const href = safeHref(alert.url);

  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "flex-start",
        gap: compact ? 0.75 : 1,
        p: compact ? 0.75 : 1.25,
        bgcolor: config.bg,
        borderLeft: "3px solid",
        borderColor: config.border,
        borderRadius: `0 ${RADIUS.field} ${RADIUS.field} 0`,
      }}
    >
      <Icon
        sx={{
          color: config.color,
          fontSize: compact ? 16 : 18,
          mt: compact ? 0.1 : 0.15,
          flexShrink: 0,
        }}
      />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          variant={compact ? "caption" : "body2"}
          sx={{
            fontWeight: 600,
            color: config.color,
            lineHeight: 1.4,
          }}
        >
          {alert.title}
        </Typography>
        {alert.description &&
          (() => {
            const description = (
              <Typography
                variant="caption"
                sx={{
                  color: "text.primary",
                  display: "block",
                  mt: 0.25,
                  lineHeight: 1.4,
                  ...(!descExpanded && expandable
                    ? {
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                      }
                    : { whiteSpace: "pre-line" }),
                }}
              >
                {alert.description}
              </Typography>
            );
            return expandable ? (
              <ClickableRow
                aria-expanded={descExpanded}
                onClick={() => setDescExpanded((e) => !e)}
                sx={{ display: "block" }}
              >
                {description}
              </ClickableRow>
            ) : (
              description
            );
          })()}
        {href && (
          <Link
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            variant="caption"
            sx={{ display: "inline-block", mt: 0.5 }}
          >
            {t("alertMoreInfo")}
          </Link>
        )}
      </Box>
    </Box>
  );
}
