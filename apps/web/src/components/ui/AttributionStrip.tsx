"use client";

import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import {
  type AttributionDetail,
  buildAttributionPresentation,
  buildRuntimeAttributionHtml,
  mergeAttributionDetails,
  projectAttributionPresentations,
  safeHref,
} from "@openmapx/core";
import type { AttributionLogoRef, VisibleAttribution } from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { contributorKey } from "@openmapx/mobility-core/contributors";
import type { AttributionSurface } from "@openmapx/mobility-core/licensing";
import { useTranslations } from "next-intl";
import { type JSX, useContext, useState } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";
import {
  creditHref,
  creditLabel,
  dedupeCreditsForDisplay,
  linkPlainNotice,
} from "@/lib/attributionCredits";
import { useAttributionLabels } from "@/lib/attributionLabels";
import { resolveAttributionLogos, useAttributionLogoAssets } from "@/lib/useAttributionLogoAssets";
import { AttributionDetails } from "./AttributionDetails";
import { AttributionNotices } from "./AttributionNotices";
import { AttributionRow } from "./AttributionRow";
import { AttributionGroupContext, useGroupedAttributionDetails } from "./attributionGroupContext";
import { canSharePlaceNotice } from "./placeListNotices";

/**
 * Visual variant for the AttributionStrip.
 *
 * - `inline`: small chips inline with surrounding text (~11px, muted).
 * - `panel-header`: top of a panel, with optional label and a divider underneath.
 * - `plain`: wrapping linked text for compact result headers.
 * - `widget`: in a two-column grid, put the details icon beside the reading and notices across the next row.
 */
export type AttributionStripVariant = "inline" | "panel-header" | "plain" | "widget";

export interface AttributionStripProps {
  /** Attributions to render, typically from MobilityResult.attributions. */
  attributions: Attribution[] | null | undefined;
  /** Visual variant. */
  variant?: AttributionStripVariant;
  /** Optional visible label for `panel-header` and accessible label for `plain`. */
  label?: string;
  /**
   * When true (default), each chip is a link:
   *   - Prefer the attribution's own `url` (canonical homepage / data portal)
   *   - Fall back to the in-app `/licenses` page anchored to this sourceId.
   */
  navigable?: boolean;
  /**
   * Limits eligible optional provenance chips; mandatory notices always render.
   * When the eligible list exceeds it, only this many optional chips render by
   * default, followed by a "+N more" toggle that reveals the rest. Keeps long
   * attribution lists (e.g. a transit hub served by many feeds) compact.
   */
  maxVisible?: number;
  /** Keep optional provenance in the one-action dialog; required notices remain visible. */
  provenanceDisplay?: "chips" | "details";
  /** The actual context of the contributed data; image policies remain image-bound. */
  surface?: AttributionSurface;
  /** Keep required notices beside a widget when its provider requires adjacency. */
  keepVisibleWithContent?: boolean;
  /** A place in a result list whose owner can display common database notices. */
  placeList?: boolean;
  /** Captured panel details retained independently of deduplicated visible notices. */
  additionalDetails?: readonly AttributionDetail[];
  /** Required branding retained by a grouped dialog when a widget stays adjacent. */
  additionalLogos?: readonly AttributionLogoRef[];
  /** Contextual contrast, for example white credits on an image. */
  color?: string;
  inset?: boolean;
  divider?: boolean;
}

/**
 * Canonical content/image credits. Mandatory notices and approved branding are
 * always adjacent; maxVisible limits only optional provenance chips. Complete
 * current wording, authors, grants and links are one keyboard/touch action away.
 */
export function AttributionStrip({
  attributions,
  variant = "inline",
  label,
  navigable = true,
  maxVisible,
  provenanceDisplay = "details",
  surface = "content",
  keepVisibleWithContent = false,
  placeList = false,
  inset,
  divider,
  additionalDetails = [],
  additionalLogos = [],
  color,
}: AttributionStripProps): JSX.Element | null {
  const tc = useTranslations("common");
  const labels = useAttributionLabels();
  const resolveLogo = useAttributionLogoAssets();
  const [expanded, setExpanded] = useState(false);
  const items = dedupeCreditsForDisplay(attributions ?? []);

  const isPanelHeader = variant === "panel-header";
  const isPlain = variant === "plain";
  const presentations = items.map((attr) => {
    const entry = buildAttributionPresentation(attr, surface, labels);
    return navigable && provenanceDisplay === "details" ? linkPlainNotice(entry) : entry;
  });
  const group = presentations.length
    ? projectAttributionPresentations(presentations)
    : { details: [], visible: [] };
  const logos = group.visible.flatMap((notice) => notice.logos);
  const entries = additionalDetails.length
    ? mergeAttributionDetails([...group.details, ...additionalDetails])
    : group.details;
  const allLogos = [...logos, ...additionalLogos];
  const owner = useContext(AttributionGroupContext);
  const contentGroup = surface === "content" ? owner : null;
  // Offline places can also credit the map style in details only. Compare the
  // visible notices here. The footer checks every entry against the map dialog.
  const candidates = contentGroup?.sharePlaceNotices
    ? presentations.filter((entry) => entry.visibleHtml)
    : presentations;
  const shared =
    contentGroup &&
    (placeList || contentGroup.sharePlaceNotices) &&
    provenanceDisplay === "details" &&
    !keepVisibleWithContent
      ? candidates.filter(
          (entry) =>
            canSharePlaceNotice(entry) && !resolveAttributionLogos(entry.logos, resolveLogo).length,
        )
      : [];
  const { grouped } = useGroupedAttributionDetails(
    {
      entries,
      logos: allLogos,
      ...(shared.length && {
        listNotices: shared.map((entry) => entry.visibleHtml),
        mapEligible:
          shared.length === candidates.length &&
          !additionalDetails.length &&
          !additionalLogos.length,
      }),
    },
    contentGroup,
  );
  if (!entries.length && !resolveAttributionLogos(allLogos, resolveLogo).length) return null;
  if (provenanceDisplay === "details") {
    const delegated = grouped && shared.length > 0;
    if (delegated && shared.length === candidates.length) return null;
    const notices = delegated
      ? projectAttributionPresentations(presentations.filter((entry) => !shared.includes(entry)))
          .visible
      : group.visible;
    const widget = variant === "widget";
    const action = grouped ? null : (
      <AttributionDetails entries={entries} logos={allLogos} iconOnly={widget} />
    );
    return (
      <>
        {widget && action}
        <AttributionRow
          notices={notices}
          color={color}
          label={label}
          inset={inset ?? isPanelHeader}
          divider={divider}
          action={widget ? null : action}
          sx={widget ? { gridColumn: "1 / -1", typography: "overline", py: 0 } : undefined}
        />
      </>
    );
  }

  const optional = new Map<string, Attribution>();
  for (const [index, attr] of items.entries()) {
    if (presentations[index]?.visibleHtml) continue;
    // Full receipts remain in group.details; identical optional source labels
    // need only one link even when their software grants or capture notes differ.
    const key = JSON.stringify([creditLabel(attr), safeHref(attr.url)]);
    if (!optional.has(key)) optional.set(key, attr);
  }
  const eligible = [...optional.values()];
  const collapsible = typeof maxVisible === "number" && eligible.length > maxVisible;
  const selected = new Set(
    collapsible && !expanded ? eligible.slice(0, Math.max(0, maxVisible)) : eligible,
  );
  const visibleItems: { attr?: Attribution; notice?: VisibleAttribution; key: string }[] = [
    ...group.visible.map((notice) => ({
      notice,
      attr: items.find((_, index) => presentations[index]?.visibleHtml === notice.html),
      key: `notice:${notice.html}`,
    })),
    ...eligible
      .filter((attr) => selected.has(attr))
      .map((attr) => ({
        attr,
        key: `source:${contributorKey(attr)}`,
      })),
  ];
  const hiddenCount = eligible.length - selected.size;

  const containerSx = {
    display: "flex",
    flexWrap: "wrap" as const,
    alignItems: "center",
    gap: isPlain ? 0.5 : 0.75,
    minWidth: 0,
    typography: isPanelHeader ? "caption" : "overline",
    color: color ?? "text.secondary",
    ...(isPanelHeader
      ? {
          px: 2,
          py: 1,
          borderBottom: "1px solid",
          borderColor: "divider",
        }
      : {}),
  };

  const typography = isPanelHeader ? "caption" : "overline";

  return (
    <Box
      sx={containerSx}
      role="group"
      aria-label={isPlain ? (label ?? tc("dataSources")) : tc("dataSources")}
    >
      {label && isPanelHeader && (
        <Typography
          variant="caption"
          sx={{
            color: color ?? "text.secondary",
            typography,
            fontWeight: 500,
            mr: 0.5,
          }}
        >
          {label}
        </Typography>
      )}
      {visibleItems.map(({ attr, notice, key }, idx) => {
        const mandatory = notice !== undefined;
        const labelText = attr ? creditLabel(attr) : "";
        const link = attr ? creditHref(attr) : undefined;
        const tooltip = (
          <Box
            component="span"
            sx={{ "& a": { color: "inherit" } }}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: shared attribution sanitizer escapes captured metadata
            dangerouslySetInnerHTML={{
              __html: attr ? buildRuntimeAttributionHtml(attr) : (notice?.html ?? ""),
            }}
          />
        );
        // Every box from the strip down to the chip is capped at the strip's
        // width, so a chip too long for the panel ends in an ellipsis instead
        // of running past the panel edge.
        const fitSx = isPlain ? {} : { display: "flex", minWidth: 0, maxWidth: "100%" };
        const chipSx = {
          display: isPlain ? "inline" : "block",
          typography,
          lineHeight: 1.4,
          color: color ?? "text.secondary",
          ...(!isPlain && {
            backgroundColor: "action.hover",
            px: 0.75,
            py: 0.25,
            borderRadius: RADIUS.field,
          }),
          maxWidth: "100%",
          whiteSpace: isPlain || mandatory ? ("normal" as const) : ("nowrap" as const),
          overflowWrap: isPlain || mandatory ? ("anywhere" as const) : undefined,
          ...(!isPlain && !mandatory && { overflow: "hidden", textOverflow: "ellipsis" }),
        };
        const chipContent = (
          <Box component="span" sx={chipSx} data-source-id={attr?.sourceId}>
            {mandatory ? <AttributionNotices notices={notice ? [notice] : []} /> : labelText}
          </Box>
        );
        const node =
          navigable &&
          link &&
          (!notice ||
            (!notice.html.includes("<a ") &&
              resolveAttributionLogos(notice.logos, resolveLogo).length === 0)) ? (
            <Link
              key={key}
              onClick={(event) => event.stopPropagation()}
              href={link.href}
              target={link.external ? "_blank" : undefined}
              rel={link.external ? "noopener noreferrer" : undefined}
              underline="always"
              sx={{
                color: "inherit",
                textUnderlineOffset: "2px",
                overflowWrap: isPlain ? "anywhere" : undefined,
                ...fitSx,
              }}
            >
              {chipContent}
            </Link>
          ) : (
            <Box key={key} component="span" sx={fitSx}>
              {chipContent}
            </Box>
          );
        return (
          <Box key={key} component="span" sx={{ minWidth: 0, overflowWrap: "anywhere", ...fitSx }}>
            <Tooltip title={tooltip} placement="top" arrow>
              <Box
                component="span"
                sx={{ display: isPlain ? "inline" : "inline-flex", ...fitSx }}
                data-idx={idx}
              >
                {node}
              </Box>
            </Tooltip>
            {isPlain && idx < visibleItems.length - 1 && (
              <Box component="span" aria-hidden sx={{ color: "text.disabled", ml: 0.5 }}>
                |
              </Box>
            )}
          </Box>
        );
      })}
      {collapsible && (
        <Typography
          component="button"
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((v) => !v);
          }}
          sx={{
            border: 0,
            background: "none",
            cursor: "pointer",
            p: 0,
            fontFamily: "inherit",
            typography,
            lineHeight: 1.4,
            fontWeight: 500,
            color: color ?? "text.secondary",
            "&:hover": { textDecoration: "underline" },
          }}
        >
          {expanded ? tc("showLess") : tc("showMore", { count: hiddenCount })}
        </Typography>
      )}
      {!grouped && <AttributionDetails entries={entries} logos={[...logos, ...additionalLogos]} />}
    </Box>
  );
}
