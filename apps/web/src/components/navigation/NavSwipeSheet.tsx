"use client";

import Box from "@mui/material/Box";
import { useTranslations } from "next-intl";
import {
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DetentConfig } from "@/components/panels/sheet/detents";
import { MobileBottomSheet } from "@/components/panels/sheet/MobileBottomSheet";
import { DetailChromeContext } from "@/components/panels/sheet/mobileSheetShared";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useWindowHeight } from "@/lib/mobilePanelHeight";

// Cap the expanded sheet so the maneuver banner up top stays visible.
const MAX_HEIGHT_FRACTION = 0.9;

/**
 * The navigation sheet: a bottom-anchored card with a pinned header (the summary
 * bar) that swipes up to reveal the menu below it. A thin adapter over the
 * shared mobile bottom sheet, configured with a two-snap detent (no mid) so the
 * two rest positions are exactly the header and the header-plus-menu, rather
 * than viewport fractions like every other sheet in the app. Controlled:
 * `expanded` drives which of the two snaps the sheet rests at, and a drag or a
 * tap on the handle reports back through `onExpandedChange`.
 *
 * The header and menu are measured with a `ResizeObserver` and fed to the
 * shared sheet as pixel peek/max-height detents, rather than using its
 * `content-height` mode — that mode is mutually exclusive with the
 * `nested-scroll` + `expand-to-scroll` mode this sheet (like every other one)
 * runs in. The measurement is seeded synchronously in a layout effect, so the
 * first paint already has the right numbers instead of momentarily collapsing
 * to a 0px sheet.
 *
 * Safe-area handling is a dedicated spacer that swaps position instead of
 * padding baked onto either measured box: it sits right after the header while
 * collapsed (so the summary bar lifts above the home indicator with nothing
 * else visible below it) and right after the menu while expanded (matching the
 * generic sheet's convention of landing the inset once, after the content).
 * Moving it keeps `headerPx`/`menuPx` themselves invariant across `expanded`
 * toggling — the inset is composed into the detent lengths as a CSS `calc()`
 * against `--omx-safe-bottom` instead, so there is nothing to re-measure or
 * resnap to when the swap happens.
 *
 * An optional `footer` stays pinned to the sheet's bottom edge, in the shared
 * sheet's footer slot, so the content revealed by a swipe opens between the
 * header and it rather than pushing it up the screen. It then carries the
 * safe-area inset itself.
 */
export function NavSwipeSheet({
  expanded,
  onExpandedChange,
  header,
  children,
  footer,
  topClearance = 0,
}: {
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  header: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Keep expanded content below the measured instruction banner. */
  topClearance?: number;
}) {
  const t = useTranslations("navigation");
  const headerRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [headerPx, setHeaderPx] = useState(0);
  const [menuPx, setMenuPx] = useState(0);
  const [footerEl, setFooterEl] = useState<HTMLDivElement | null>(null);
  const [footerPx, setFooterPx] = useState(0);
  const viewportH = useWindowHeight();

  // Layout effects so the first paint already has the right numbers: an
  // ordinary effect only fills these in after the browser has already painted
  // a 0px sheet, and the library's own IntersectionObserver bails on a
  // zero-height host (`if (!entries[0]?.rootBounds?.height) return`), so no
  // snap state would exist until a second pass.
  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    setHeaderPx(el.offsetHeight);
    const ro = new ResizeObserver(() => setHeaderPx(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    setMenuPx(el.offsetHeight);
    const ro = new ResizeObserver(() => setMenuPx(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!footerEl) {
      setFooterPx(0);
      return;
    }
    setFooterPx(footerEl.offsetHeight);
    const ro = new ResizeObserver(() => setFooterPx(footerEl.offsetHeight));
    ro.observe(footerEl);
    return () => ro.disconnect();
  }, [footerEl]);

  // `headerPx` and `menuPx` are pure content measurements — no safe-area inset
  // baked in — so this stays invariant across `expanded` toggling too.
  const peekPx = headerPx + footerPx;
  const cap = viewportH > 0 ? viewportH * MAX_HEIGHT_FRACTION : peekPx + menuPx;
  const expandedContentPx = Math.min(peekPx + menuPx, cap);

  // No mid: the shared sheet then falls back to the default follow-cap
  // fraction for the map chrome above it, instead of tracking this sheet.
  const detents = useMemo<DetentConfig>(
    () => ({
      peek: `calc(${Math.round(peekPx)}px + var(--omx-safe-bottom))`,
      maxHeight:
        topClearance > 0
          ? `min(calc(${Math.round(expandedContentPx)}px + var(--omx-safe-bottom)), calc(100dvh - ${Math.ceil(topClearance + 8)}px))`
          : `calc(${Math.round(expandedContentPx)}px + var(--omx-safe-bottom))`,
      initial: "peek",
    }),
    [peekPx, expandedContentPx, topClearance],
  );

  return (
    <MobileBottomSheet
      id="nav-sheet"
      zIndex={1}
      stackLevel={1300}
      detents={detents}
      detent={expanded ? "full" : "peek"}
      onDetentChange={(next) => onExpandedChange(next === "full")}
      hideHandle
      disableContentSafeArea
    >
      <Box ref={headerRef}>
        <Box
          component="button"
          type="button"
          onClick={() => onExpandedChange(!expanded)}
          aria-label={t("resizePanel")}
          aria-expanded={expanded}
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            minHeight: 44,
            border: 0,
            bgcolor: "transparent",
            color: "inherit",
            cursor: "pointer",
            p: 0,
            "&:focus-visible": {
              outline: "2px solid",
              outlineColor: "primary.main",
              outlineOffset: -2,
              borderRadius: RADIUS.card,
            },
          }}
        >
          <Box
            sx={{ width: 36, height: 4, borderRadius: RADIUS.full, bgcolor: "action.disabled" }}
          />
        </Box>
        {header}
      </Box>
      {!footer && !expanded && <SafeAreaSpacer />}
      <Box ref={menuRef}>{children}</Box>
      {!footer && expanded && <SafeAreaSpacer />}
      {footer && (
        <PinnedFooter>
          <Box ref={setFooterEl}>{footer}</Box>
          <SafeAreaSpacer />
        </PinnedFooter>
      )}
    </MobileBottomSheet>
  );
}

function SafeAreaSpacer() {
  return (
    <Box sx={{ height: "var(--omx-safe-bottom)", "[data-map-footer-owned] &": { height: 0 } }} />
  );
}

/** Hands its children to the surrounding sheet's footer slot. */
function PinnedFooter({ children }: { children: ReactNode }) {
  const chrome = useContext(DetailChromeContext);
  useEffect(() => {
    chrome?.setFooter(children);
    return () => chrome?.setFooter(null);
  }, [chrome, children]);
  return null;
}
