"use client";
import Box from "@mui/material/Box";
import type { SxProps, Theme } from "@mui/material/styles";
import type { VisibleAttribution } from "@openmapx/core/attribution";
import { useTranslations } from "next-intl";
import type { ReactNode, Ref } from "react";
import { AttributionNotices } from "./AttributionNotices";

/** Notices and their disclosure wrap independently, without a dangling separator. */
export function AttributionRow({
  notices = [],
  action,
  label,
  inset = false,
  divider = false,
  compact = false,
  mandatoryRef,
  color,
  sx,
}: {
  notices?: readonly VisibleAttribution[];
  action?: ReactNode;
  label?: string;
  color?: string;
  inset?: boolean;
  divider?: boolean;
  compact?: boolean;
  mandatoryRef?: Ref<HTMLSpanElement>;
  sx?: SxProps<Theme>;
}) {
  const t = useTranslations("footer");
  if (!notices.length && !action) return null;
  return (
    <Box
      role="group"
      aria-label={label ?? t("attributions")}
      data-attribution-row=""
      sx={[
        {
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          columnGap: 1,
          rowGap: 0.5,
          minWidth: 0,
          maxWidth: "100%",
          overflowWrap: "anywhere",
          px: inset ? 2 : 0,
          py: compact ? 0 : 0.5,
          color: color ?? "text.secondary",
          fontSize: compact ? "0.625rem" : "0.75rem",
          lineHeight: compact ? 1.3 : 17 / 12,
          ...(divider && { borderTop: "1px solid", borderColor: "divider" }),
          ...(!compact && { "& > button": { marginInlineStart: "auto" } }),
          "& a:focus-visible": { outline: "2px solid currentColor", outlineOffset: 2 },
        },
        ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
      ]}
    >
      {notices.length > 0 && (
        <Box
          component="span"
          ref={mandatoryRef}
          data-testid={mandatoryRef ? "mandatory-map-attributions" : undefined}
          sx={{ minWidth: 0 }}
        >
          <AttributionNotices notices={notices} />
        </Box>
      )}
      {action}
    </Box>
  );
}
