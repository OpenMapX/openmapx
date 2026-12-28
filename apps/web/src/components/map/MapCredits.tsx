"use client";

import Box from "@mui/material/Box";
import type { SxProps, Theme } from "@mui/material/styles";
import {
  buildAttributionPresentation,
  projectAttributionPresentations,
} from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import { AttributionDetails } from "@/components/ui/AttributionDetails";
import { AttributionRow } from "@/components/ui/AttributionRow";
import { useAttributionLabels } from "@/lib/attributionLabels";
import { usePublishVisibleMapCredits } from "@/lib/visibleMapCredits";

/**
 * Shared look of every credits strip in the app: 10px/13px, near-black on an
 * opaque bar — at this size, map imagery showing through the bar makes it
 * unreadable. Consumed by `<MapCredits>` for embedded maps and by
 * `<MapFooter>` for the main map, so the two can't drift apart.
 */
export const CREDITS_SX = {
  typography: "caption",
  lineHeight: "13px",
  color: "var(--omx-footer-text)",
  bgcolor: "var(--omx-footer-bg)",
  px: "5px",
  py: "2px",
  "& a": {
    color: "inherit",
    textDecoration: "underline",
    font: "inherit",
    "&:hover": { textDecoration: "underline" },
  },
} as const;

/** Separator between individual credits, matching MapLibre's own strip. */
export const CREDITS_SEPARATOR = " | ";

interface MapCreditsProps {
  attributions: readonly Attribution[];
  sx?: SxProps<Theme>;
  shareWithContent?: boolean;
}

/** Shared permanent map notices and complete one-action details, including minimaps. */
export function MapCredits({ attributions, sx, shareWithContent = false }: MapCreditsProps) {
  const t = useTranslations("footer");
  const labels = useAttributionLabels();
  const presentation = projectAttributionPresentations(
    attributions.map((attr) => buildAttributionPresentation(attr, "map", labels)),
  );
  const container = useRef<HTMLDivElement>(null);
  const populated = presentation.fullHtml.length > 0;
  const setStrip = usePublishVisibleMapCredits(shareWithContent ? "paired" : null, presentation);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const host = container.current?.parentElement;
    if (!populated || !host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width < 420);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [populated]);
  if (!populated) return null;
  return (
    // Keeps clicks on the credits from reaching the map or its click action below.
    // biome-ignore lint/plugin/noClickableLayoutElement: stops propagation, not an action
    <Box
      ref={container}
      onClick={(event) => event.stopPropagation()}
      sx={{ position: "absolute", right: 0, bottom: 0, maxWidth: "100%", zIndex: 1, ...sx }}
    >
      <Box
        ref={shareWithContent ? setStrip : undefined}
        data-testid="map-credits"
        sx={{ ...CREDITS_SX, textAlign: "right", overflowWrap: "anywhere" }}
      >
        <AttributionRow
          compact
          color="inherit"
          sx={{ justifyContent: "flex-end", ...(compact && { flexWrap: "nowrap" }) }}
          label={t("credits")}
          notices={presentation.visible}
          action={
            <AttributionDetails
              compact
              iconOnly={compact}
              entries={presentation.details}
              label={t("credits")}
              logos={presentation.visible.flatMap((notice) => notice.logos)}
            />
          }
        />
      </Box>
    </Box>
  );
}
