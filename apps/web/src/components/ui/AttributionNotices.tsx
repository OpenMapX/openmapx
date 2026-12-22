"use client";

import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import { useTheme } from "@mui/material/styles";
import { safeHref } from "@openmapx/core";
import type { AttributionLogoRef, VisibleAttribution } from "@openmapx/core/attribution";
import { resolveAttributionLogos, useAttributionLogoAssets } from "@/lib/useAttributionLogoAssets";
import { AttributionText } from "./AttributionText";

/**
 * Required branding comes from reviewed local assets or from the supplying
 * integration's own files, never provider image URLs; a reference that does
 * not resolve renders nothing.
 */
export function AttributionLogos({ logos }: { logos: readonly AttributionLogoRef[] }) {
  const theme = useTheme();
  const resolve = useAttributionLogoAssets();
  return resolveAttributionLogos(logos, resolve).map(({ ref, asset: logo }) => {
    return (
      <Link
        key={ref}
        onClick={(event) => event.stopPropagation()}
        href={safeHref(logo.href)}
        target="_blank"
        rel="noopener noreferrer"
        sx={{ display: "inline-flex", verticalAlign: "middle", mx: 0.5 }}
      >
        <Box
          component="img"
          src={theme.palette.mode === "dark" ? (logo.darkSrc ?? logo.src) : logo.src}
          alt={logo.name}
          sx={{ height: "18px", width: "auto", maxWidth: "100%", objectFit: "contain" }}
        />
      </Link>
    );
  });
}

/** Permanent notices never use ellipsis, clipping, or a hidden scrolling area. */
export function AttributionNotices({
  notices,
  separator = " | ",
}: {
  notices: readonly VisibleAttribution[];
  separator?: string;
}) {
  // Callers normally group identical notices. Still render duplicate inputs
  // faithfully, without orphaning DOM nodes when another credit is inserted.
  const occurrences = new Map<string, number>();
  return notices.map((notice, index) => {
    const occurrence = occurrences.get(notice.html) ?? 0;
    occurrences.set(notice.html, occurrence + 1);
    return (
      <Box
        key={JSON.stringify([notice.html, occurrence])}
        data-attribution-notice=""
        component="span"
        sx={{
          whiteSpace: "normal",
          overflowWrap: "anywhere",
          ...(notice.prominence === "normal"
            ? { fontSize: "1rem", lineHeight: 1.4, fontWeight: 400, color: "text.primary" }
            : {}),
        }}
      >
        {index > 0 && separator}
        <AttributionText html={notice.html} />
        <AttributionLogos logos={notice.logos} />
      </Box>
    );
  });
}
