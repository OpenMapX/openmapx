"use client";

import Box from "@mui/material/Box";
import type { SxProps, Theme } from "@mui/material/styles";
import type { VisibleAttribution } from "@openmapx/core/attribution";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { AttributionNotices } from "./AttributionNotices";

/** The credits on the map itself, smaller than any other text so that they stay on one line. */
const MAP_CREDIT_SIZE = "0.625rem";

/** Notices and their disclosure wrap independently, without a dangling separator. */
export function AttributionRow({
  notices = [],
  action,
  label,
  inset = false,
  divider = false,
  compact = false,
  centered = false,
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
  centered?: boolean;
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
          flexWrap: centered ? "nowrap" : "wrap",
          alignItems: "center",
          columnGap: centered ? 0.5 : 1,
          rowGap: 0.5,
          minWidth: 0,
          maxWidth: "100%",
          overflowWrap: "anywhere",
          px: inset ? 2 : 0,
          py: compact ? 0 : 0.5,
          color: color ?? "text.secondary",
          ...(compact ? { fontSize: MAP_CREDIT_SIZE } : { typography: "caption" }),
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
          data-testid={compact ? "mandatory-map-attributions" : undefined}
          sx={{
            minWidth: 0,
            ...(centered && {
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "center",
              columnGap: "0.8em",
            }),
          }}
        >
          <AttributionNotices notices={notices} separator={centered ? "" : undefined} />
        </Box>
      )}
      {action}
    </Box>
  );
}
