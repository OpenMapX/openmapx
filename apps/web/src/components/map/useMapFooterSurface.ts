"use client";

import { useLayoutEffect, useState } from "react";
import {
  MAP_FOOTER_OBSTRUCTION_ID,
  publishMapFooterBox,
  publishMapFooterCenterCovered,
} from "@/lib/mapFooterCenter";
import {
  getMapObstructionInsets,
  publishMapObstruction,
  subscribeMapObstructions,
} from "@/lib/mapObstructions";
import { subscribeMobileFooterSurfaces, topMobileFooterSurface } from "@/lib/mobileFooterSurface";
import { createManagedAnimationFrame } from "@/lib/timers";

/** Viewport top of `element`'s layout box, ignoring its own transforms and animations. */
function layoutTop(element: HTMLElement): number {
  const parent = element.offsetParent;
  if (!parent) return element.getBoundingClientRect().top;
  return parent.getBoundingClientRect().top + element.offsetTop;
}

/**
 * One portal target for the controller's whole lifetime. Only its physical parent changes.
 * `centerCovered` reports whether footer content runs under the legend tab; it
 * is republished with every move, so a footer leaving the sheet is not left
 * reporting the "clear" state it had inside it until React next renders.
 */
export function useMapFooterSurface(
  footer: HTMLElement | null,
  mobile: boolean,
  centerCovered: () => boolean,
) {
  const [home, setHome] = useState<HTMLDivElement | null>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [sheetHeight, setSheetHeight] = useState(0);
  useLayoutEffect(() => {
    const node = document.createElement("div");
    node.dataset.mapFooterSurface = "map";
    node.style.display = "contents";
    setContainer(node);
    return () => node.remove();
  }, []);

  useLayoutEffect(() => {
    if (!container || !home) return;
    let owner: HTMLElement | null = null;
    const clearanceFrame = createManagedAnimationFrame();
    let clearance = "";
    const release = () => {
      clearanceFrame.cancel();
      clearance = "";
      owner?.removeAttribute("data-map-footer-owned");
      owner?.style.removeProperty("--omx-footer-keyboard-avoidance");
      owner?.style.removeProperty("--omx-map-footer-clearance");
    };
    let updating = false;
    const update = () => {
      if (updating) return;
      updating = true;
      const surface = mobile ? topMobileFooterSurface() : null;
      const vv = window.visualViewport;
      const viewportTop = vv?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (vv?.height ?? window.innerHeight);
      const top = Math.max(viewportTop, getMapObstructionInsets().top);
      const mapBottom = surface
        ? Math.min(viewportBottom, surface.bottom - surface.visibleHeight)
        : viewportBottom;
      const mapBudget = Math.max(0, mapBottom - top);
      // One pixel tolerates the engine's fractional snap-marker boundary. The
      // hypothetical rectangle is independent of the current physical parent.
      const footerHeight = footer?.getBoundingClientRect().height ?? 0;
      const docked = !!surface && (mapBudget === 0 || footerHeight > mapBudget + 1);
      const nextOwner = surface?.host ?? null;
      if (owner !== nextOwner) {
        release();
        owner = nextOwner;
      }
      if (owner && surface) {
        // Use the full measured strip, including its air above and below,
        // independently of the current snap. The reservation stays the same
        // while dragging and while the footer is in the fallback slot.
        const nextClearance = footerHeight
          ? `calc(max(var(--omx-safe-top), ${top}px) + ${Math.ceil(footerHeight)}px)`
          : "0px";
        // A wrap can be reported by ResizeObserver while the sheet itself is
        // being measured. Apply only the latest height outside that delivery.
        if (clearance !== nextClearance) {
          clearance = nextClearance;
          clearanceFrame.scheduleIfIdle(() =>
            owner?.style.setProperty("--omx-map-footer-clearance", clearance),
          );
        }
        owner.toggleAttribute("data-map-footer-owned", docked);
        if (docked) {
          owner.style.setProperty(
            "--omx-footer-keyboard-avoidance",
            `${Math.max(0, surface.bottom - viewportBottom)}px`,
          );
        } else owner.style.removeProperty("--omx-footer-keyboard-avoidance");
      }
      container.dataset.mapFooterSurface = docked ? "sheet" : "map";
      // With no sheet retain the established safe-area inset; the keyboard
      // offset replaces it only while the visual viewport is actually smaller.
      const bottom = window.innerHeight - mapBottom;
      container.style.setProperty(
        "--omx-map-footer-bottom",
        surface || bottom > 0 ? `${bottom}px` : "var(--omx-safe-bottom)",
      );
      const target = docked && surface ? surface.outlet : home;
      if (container.parentElement !== target) {
        const focused = document.activeElement;
        const restore = focused instanceof HTMLElement && container.contains(focused);
        target.appendChild(container);
        if (restore && focused.isConnected && document.activeElement !== focused)
          focused.focus({ preventScroll: true });
      }
      publishMapFooterCenterCovered(centerCovered());
      publishMapFooterBox({ docked, height: footerHeight });
      // The only publisher of the footer's extent. On the map it must not be
      // the footer's rendered box: while the footer follows the sheet by a
      // scroll-driven animation (lib/sheetFollow), a scroll listener reads that
      // box as of the previous frame, and a sheet hiding leaves the last such
      // reading in place. Over a sheet the top is known exactly; without one
      // the untransformed layout box is current. Docked, the footer scrolls
      // with the sheet natively and never animates, so its box is.
      if (footer) {
        const footerTop = docked
          ? footer.getBoundingClientRect().top
          : surface
            ? mapBottom - footerHeight
            : layoutTop(footer);
        publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", window.innerHeight - footerTop);
      }
      setSheetHeight(owner?.clientHeight ?? 0);
      updating = false;
    };
    update();
    const unsubscribe = subscribeMobileFooterSurfaces(update);
    const unsubscribeObstructions = subscribeMapObstructions(update);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (footer) observer?.observe(footer);
    // The footer's sidebar shift is a `left` transition; re-measure where it lands.
    footer?.addEventListener("transitionend", update);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      unsubscribe();
      unsubscribeObstructions();
      observer?.disconnect();
      footer?.removeEventListener("transitionend", update);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
      release();
      publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", null);
    };
  }, [container, home, footer, mobile, centerCovered]);
  return { container, setHome, sheetHeight };
}
