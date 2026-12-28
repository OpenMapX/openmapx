"use client";

import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import { useTheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useNavigationStore, useSidebarStore } from "@openmapx/core";
import NextLink from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AttributionDetails } from "@/components/ui/AttributionDetails";
import { AttributionRow } from "@/components/ui/AttributionRow";
import { useMapAttributionPresentation } from "@/integration-api/overlay/mapAttributionStore";
import { RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { isPanelShiftActive, PANEL_WIDTH } from "@/lib/layout";
import { coversFooterCenter, publishMapFooterCenterCovered } from "@/lib/mapFooterCenter";
import { planSheetFollow, sheetFollowSx, useSheetFollowTrack } from "@/lib/sheetFollow";
import { usePublishVisibleMapCredits } from "@/lib/visibleMapCredits";
import { CREDITS_SX } from "./MapCredits";
import { MapScaleBar } from "./MapScaleBar";
import { useMapFooterSurface } from "./useMapFooterSurface";

// Below this much free space between the two groups they stop reading as two
// separate bars, so they're painted as one instead.
const MERGE_GAP = 16;

/**
 * Required notices stay on the map. Phones put an information button beside
 * them. Desktop shows a labelled action and scale opposite the legal links.
 *
 * Three responsive stages: while there's room the two groups sit against
 * opposite edges as separate bars; once the space between them runs out they
 * are painted as one continuous bar; and if even that doesn't fit, the credits
 * wrap onto their own line(s) within that single bar (`marginLeft: auto` keeps
 * them right-aligned on whichever line they land on).
 *
 * Merging only moves which element paints the background — the layout is
 * identical in both stages — so measuring the gap can't feed back into the
 * measurement and oscillate.
 */
export function MapFooter() {
  const t = useTranslations("footer");
  const theme = useTheme();
  const mobile = useMediaQuery(theme.breakpoints.down("sm"));
  const sidebarOpen = useSidebarStore((s) => s.activeSidebarId !== null);
  const collapsed = useSidebarStore((s) => s.collapsed);
  const navigating = useNavigationStore((s) => s.status !== "idle");
  const shifted = isPanelShiftActive({ sidebarOpen, sidebarCollapsed: collapsed, navigating });
  const credits = useMapAttributionPresentation();
  const creditsHtml = JSON.stringify(credits);

  const containerRef = useRef<HTMLElement>(null);
  const [footerEl, setFooterEl] = useState<HTMLElement | null>(null);
  const setFooterRef = useCallback((element: HTMLElement | null) => {
    containerRef.current = element;
    setFooterEl(element);
  }, []);
  const linksRef = useRef<HTMLDivElement>(null);
  const creditsRef = useRef<HTMLDivElement>(null);
  const publish = usePublishVisibleMapCredits("main", credits);
  const setCreditsRef = useCallback(
    (element: HTMLDivElement | null) => {
      creditsRef.current = element;
      publish(element);
    },
    [publish],
  );
  // Read live, docking included: a footer docked into a sheet leaves the map
  // edge clear, whatever its own content does.
  const centerCovered = useCallback(() => {
    const container = containerRef.current;
    const links = linksRef.current;
    if (!container || !links || container.closest('[data-map-footer-surface="sheet"]'))
      return false;
    const credits = creditsRef.current?.getBoundingClientRect();
    const l = links.getBoundingClientRect();
    return coversFooterCenter(container.getBoundingClientRect(), credits ? [l, credits] : [l]);
  }, []);
  const {
    container: portalContainer,
    setHome,
    sheetHeight,
  } = useMapFooterSurface(footerEl, mobile, centerCovered);
  // On the map the footer rides the sheet's top edge, never below the visual
  // viewport; in the bottom outlet the sheet takes care of positioning it.
  const followTrack = useSheetFollowTrack();
  const follow = followTrack
    ? planSheetFollow(
        { ...followTrack, cap: sheetHeight || followTrack.cap },
        { offset: followTrack.lift, min: followTrack.floor },
      )
    : null;
  const [merged, setMerged] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: credit changes resize the strip and (re)mount the element the observer watches
  useEffect(() => {
    const container = footerEl;
    const links = linksRef.current;
    if (!container || !links) return;
    const measure = () => {
      const creditsEl = creditsRef.current;
      publishMapFooterCenterCovered(centerCovered());
      const l = links.getBoundingClientRect();
      const c = creditsEl?.getBoundingClientRect();
      // Without the links (hidden on phones) there is nothing to merge with.
      if (!c || l.width === 0) {
        setMerged(false);
        return;
      }
      // Bars stretch to the same height within each flex row. Different
      // bottom edges therefore indicate that the groups wrapped onto separate rows.
      const sameLine = Math.abs(l.bottom - c.bottom) < 1;
      setMerged(!sameLine || c.left - l.right < MERGE_GAP);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(container);
    observer?.observe(links);
    if (creditsRef.current) observer?.observe(creditsRef.current);
    return () => observer?.disconnect();
  }, [creditsHtml, centerCovered, footerEl]);
  useEffect(() => () => publishMapFooterCenterCovered(false), []);

  // Typography/colors come from the shared credits style so the footer and the
  // embedded maps' `<MapCredits>` can't drift apart. In merged mode the
  // container paints the background instead of the two bars, so they read as one.
  const { bgcolor: background, px, py, ...creditsTypography } = CREDITS_SX;
  const barSx = {
    maxWidth: "100%",
    bgcolor: merged ? "transparent" : background,
    px,
    py,
    pointerEvents: "auto",
  } as const;

  const footer = (
    <Box
      component="footer"
      ref={setFooterRef}
      sx={{
        bgcolor: merged ? background : "transparent",
        position: "absolute",
        bottom: {
          xs: follow ? `${follow.base}px` : "var(--omx-map-footer-bottom, var(--omx-safe-bottom))",
          sm: "var(--omx-safe-bottom)",
        },
        ...sheetFollowSx(follow),
        left: {
          xs: "var(--omx-safe-left)",
          sm: shifted ? `calc(${PANEL_WIDTH}px + var(--omx-safe-left))` : "var(--omx-safe-left)",
        },
        right: "var(--omx-safe-right)",
        zIndex: 5,
        display: "flex",
        flexWrap: "wrap",
        alignItems: "stretch",
        justifyContent: "flex-start",
        columnGap: 0,
        rowGap: 0,
        // Only the two bars take pointer events; the empty space between them
        // stays a draggable part of the map.
        pointerEvents: "none",
        ...creditsTypography,
        transition: transitionFor("left", "panel"),
        "@media (prefers-reduced-motion: reduce)": { transition: "none" },
        '[data-map-footer-surface="sheet"] > &': {
          position: "relative",
          bottom: "auto",
          left: "auto",
          right: "auto",
          marginLeft: "var(--omx-safe-left)",
          marginRight: "var(--omx-safe-right)",
          flexShrink: 0,
          transition: "none",
          animation: "none",
        },
      }}
    >
      {/* Phones keep only the credits on the map; the legal pages are in the menu. */}
      <Box
        ref={linksRef}
        sx={{
          ...barSx,
          display: { xs: "none", sm: "flex" },
          flexWrap: "wrap",
          alignItems: "center",
          alignContent: "center",
          columnGap: "0.6em",
        }}
      >
        <Link component={NextLink} href="/imprint">
          {t("legalNotice")}
        </Link>
        <Link component={NextLink} href="/privacy">
          {t("privacy")}
        </Link>
        <Link component={NextLink} href="/terms">
          {t("terms")}
        </Link>
        <Link component={NextLink} href="/licenses">
          {t("licenses")}
        </Link>
      </Box>
      {credits.fullHtml.length > 0 && (
        <Box
          ref={setCreditsRef}
          data-testid="map-attributions"
          sx={{
            ...barSx,
            marginLeft: "auto",
            ...(mobile && {
              marginRight: "auto",
              maxWidth: "calc(100% - 16px)",
              bgcolor: "background.paper",
              borderRadius: RADIUS.card,
              pl: "8px",
              pr: "2px",
              my: "4px",
              boxShadow: 1,
              '[data-map-footer-surface="sheet"] &': { bgcolor: "transparent", boxShadow: "none" },
            }),
            textAlign: mobile ? "center" : "right",
            overflowWrap: "anywhere",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "flex-end",
          }}
        >
          <AttributionRow
            notices={credits.visible}
            compact
            centered={mobile}
            color="inherit"
            sx={{ justifyContent: "flex-end" }}
            label={t("credits")}
            action={
              <AttributionDetails
                compact
                iconOnly={mobile}
                entries={credits.details}
                label={t("credits")}
                logos={credits.visible.flatMap((notice) => notice.logos)}
              />
            }
          />
          {!mobile && (
            <Box component="span" sx={{ ml: "1.2em", display: "inline-flex" }}>
              <MapScaleBar />
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
  return (
    <>
      <div ref={setHome} style={{ display: "contents" }} />
      {portalContainer && createPortal(footer, portalContainer)}
    </>
  );
}
