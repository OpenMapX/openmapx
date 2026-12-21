"use client";
import {
  type AttributionPresentation,
  buildAttributionPresentation,
  carCreditText,
} from "@openmapx/core/attribution";
import type {
  CarNativeToWebMessage,
  CarPreview,
  CarViewport,
  CarWebToNativeMessage,
} from "@openmapx/core/navigation";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { useLayoutEffect, useRef } from "react";
import { PUCK_PX } from "@/lib/navigation/navCameraMath";
import {
  resolveAttributionLogos,
  type useAttributionLogoAssets,
} from "@/lib/useAttributionLogoAssets";
import { carFitMargin } from "./carSurface";

type Resolver = ReturnType<typeof useAttributionLogoAssets>;
export type CreditProbe = Extract<CarNativeToWebMessage, { type: "car-credit-probe" }>;
export type CreditSender = (message: CarWebToNativeMessage) => void;
const MAP_CONTROLS_WIDTH = 88;
export const CLEARANCE = 12;
export const BADGE_PX = 40;

function project(entries: AttributionPresentation[], resolve: Resolver, dark: boolean) {
  const distinct = [...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values()];
  const refs = [...new Set(distinct.flatMap((entry) => entry.logos))];
  const unresolved = refs.some((ref) => !ref.startsWith("source:") && !resolve(ref));
  const logos = resolveAttributionLogos(refs, resolve).map(({ ref, asset }) => ({
    ref,
    name: asset.name,
    src: dark ? (asset.darkSrc ?? asset.src) : asset.src,
    href: asset.href,
  }));
  return {
    text: unresolved
      ? null
      : carCreditText(
          distinct,
          logos.map((logo) => logo.href),
        ),
    normal: entries.some((entry) => entry.prominence === "normal"),
    logos,
  };
}
type Band = ReturnType<typeof project>;

export function carCreditModel(
  layers: Record<string, AttributionPresentation[]>,
  preview: CarPreview | null,
  resolve: Resolver,
  dark: boolean,
  panned = false,
  speedSources: readonly Attribution[] = [],
) {
  const current = Object.entries(layers).filter(
    ([key]) => !key.startsWith("rendered:car-preview::"),
  );
  const active = current.flatMap(([, entries]) => entries);
  const base = project(
    [...active, ...speedSources.map((source) => buildAttributionPresentation(source, "map"))],
    resolve,
    dark,
  );
  if (!preview || !("selected" in preview)) return { base, preview: base, start: base };
  const planned = current
    .filter(
      ([key]) =>
        !key.startsWith("rendered:nav-route::") && !key.startsWith("rendered:route-flow::"),
    )
    .flatMap(([, entries]) => entries);
  const geometric = preview.routes.map((route) => {
    const receipts =
      route.geometryContributors?.flatMap((span) => span.contributors) ??
      route.fieldContributors?.geometry ??
      route.contributors ??
      [];
    return receipts.map((receipt) => buildAttributionPresentation(receipt, "map"));
  });
  // The overview frames all candidates. While a new source is being installed
  // the tracker can still own the old geometry. Keep both until the handoff.
  const labels = preview.routes.flatMap((route) =>
    (route.fieldContributors?.label ?? []).map((receipt) =>
      buildAttributionPresentation(receipt, "map"),
    ),
  );
  const selected = preview.routes[preview.selected];
  const limits = (selected?.fieldContributors?.segmentSpeedLimits ?? []).map((receipt) =>
    buildAttributionPresentation(receipt, "map"),
  );
  return {
    base,
    preview: project(
      panned
        ? Object.values(layers).flat()
        : [...Object.values(layers).flat(), ...geometric.flat(), ...labels],
      resolve,
      dark,
    ),
    start: project([...planned, ...(geometric[preview.selected] ?? []), ...limits], resolve, dark),
  };
}

export function carSafeArea({ stable: s, visible: v }: CarViewport) {
  return {
    left: Math.max(s.left, v.left),
    right: Math.max(s.right, v.right, MAP_CONTROLS_WIDTH),
    top: Math.max(s.top, v.top),
    bottom: Math.max(s.bottom, v.bottom),
  };
}
export type SpeedSize = { width: number; height: number };
export function carFrame(
  viewport: CarViewport,
  creditHeight: number | null,
  speed: SpeedSize | null,
  badges = 0,
) {
  if (creditHeight === null) return null;
  const safe = carSafeArea(viewport);
  const width = viewport.width - safe.left - safe.right;
  if (speed && (speed.width + CLEARANCE > width || speed.height <= 0 || speed.width <= 0))
    return null;
  const frame = {
    ...safe,
    bottom: safe.bottom + creditHeight + (speed ? speed.height + CLEARANCE : 0),
  };
  const margin = carFitMargin(viewport, frame);
  const innerWidth = width - 2 * margin;
  const innerHeight = viewport.height - frame.top - frame.bottom - 2 * margin;
  if (
    innerWidth < PUCK_PX ||
    innerHeight < PUCK_PX ||
    Math.floor(innerWidth / BADGE_PX) * Math.floor(innerHeight / BADGE_PX) < badges
  )
    return null;
  return frame;
}

/** One decision per host probe. Invalidating a decision permanently retires
 * that probe. Recovery asks the host for another, never revives a stale Start. */
export function createCreditReporter(send: CreditSender) {
  let revision = 1;
  let previous: CreditProbe | null = null;
  let fits = false;
  let changed = false;
  let refusedAt = 0;
  return {
    invalidate() {
      if (previous && fits)
        send({ ...previous, type: "car-credit-status", creditRevision: revision, fits: false });
      if (fits) refusedAt = revision;
      fits = false;
      changed = false;
      revision++;
    },
    update(probe: CreditProbe | null, preview: CarPreview | null, decision: boolean) {
      if (
        !probe ||
        !preview ||
        !("planId" in preview) ||
        preview.planId !== probe.planId ||
        preview.selected !== probe.selected
      )
        return;
      if (previous === probe) {
        if (!decision && fits) {
          fits = false;
          refusedAt = revision;
          send({ ...probe, type: "car-credit-status", creditRevision: revision, fits: false });
        }
        if (decision && !fits && !changed) {
          changed = true;
          if (revision === refusedAt) revision++;
          send({ ...probe, type: "car-credit-changed", creditRevision: revision });
        }
        return;
      }
      previous = probe;
      fits = decision;
      if (!fits) refusedAt = revision;
      changed = false;
      send({ ...probe, type: "car-credit-status", creditRevision: revision, fits });
    },
  };
}

export function CarCreditBand({
  band,
  viewport,
  visible,
  onMeasure,
}: {
  band: Band;
  viewport: CarViewport;
  visible: boolean;
  onMeasure: (height: number | null | undefined) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const area = carSafeArea(viewport);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || band.text === null) {
      onMeasure(null);
      return;
    }
    let generation = 0;
    let last: string | undefined;
    const images = Array.from(el.querySelectorAll("img"));
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const stamp = JSON.stringify([
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        el.scrollWidth,
        el.scrollHeight,
      ]);
      if (last === stamp) return;
      last = stamp;
      const request = ++generation;
      onMeasure(undefined);
      void Promise.all([
        document.fonts?.ready,
        ...images.map(async (image) => image.decode()),
      ]).then(
        () => {
          if (request !== generation) return;
          const box = el.getBoundingClientRect();
          const safe = carSafeArea(viewport);
          const valid =
            box.height > 0 &&
            box.width > 0 &&
            box.left >= safe.left &&
            box.top >= safe.top &&
            box.right <= Math.min(window.innerWidth, viewport.width) - safe.right &&
            box.bottom <= Math.min(window.innerHeight, viewport.height) - safe.bottom &&
            el.scrollWidth <= el.clientWidth &&
            el.scrollHeight <= el.clientHeight &&
            images.every((image) => {
              const bounds = image.getBoundingClientRect();
              return (
                image.naturalWidth > 0 &&
                bounds.width > 0 &&
                bounds.height > 0 &&
                bounds.top >= box.top &&
                bounds.left >= box.left &&
                bounds.right <= box.right &&
                bounds.bottom <= box.bottom
              );
            });
          onMeasure(valid ? Math.ceil(box.height) : null);
        },
        () => {
          if (request === generation) onMeasure(null);
        },
      );
    };
    const recheck = () => {
      last = undefined;
      measure();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", recheck);
    window.visualViewport?.addEventListener("resize", recheck);
    document.fonts?.addEventListener("loading", recheck);
    document.fonts?.addEventListener("loadingdone", recheck);
    for (const image of images) {
      image.addEventListener("load", recheck);
      image.addEventListener("error", recheck);
    }
    measure();
    return () => {
      generation++;
      observer.disconnect();
      window.removeEventListener("resize", recheck);
      window.visualViewport?.removeEventListener("resize", recheck);
      document.fonts?.removeEventListener("loading", recheck);
      document.fonts?.removeEventListener("loadingdone", recheck);
      for (const image of images) {
        image.removeEventListener("load", recheck);
        image.removeEventListener("error", recheck);
      }
    };
  }, [band, viewport, onMeasure]);
  return (
    <div
      data-car-credits=""
      ref={ref}
      aria-hidden={!visible}
      style={{
        position: "absolute",
        left: area.left,
        right: area.right,
        bottom: area.bottom,
        visibility: visible ? "visible" : "hidden",
        pointerEvents: "none",
        boxSizing: "border-box",
        color: viewport.dark ? "white" : "#151515",
        background: viewport.dark ? "#151515" : "white",
        textAlign: "right",
        padding: "4px 8px",
        fontSize: band.normal ? "1rem" : 12,
        lineHeight: band.normal ? 1.4 : "17px",
        fontWeight: 400,
        overflowWrap: "anywhere",
        whiteSpace: "normal",
      }}
    >
      {band.logos.map((logo) => (
        // biome-ignore lint/performance/noImgElement: this surface decodes the approved asset itself before paint
        <img
          key={logo.ref}
          alt={logo.name}
          src={logo.src}
          style={{ verticalAlign: "middle", height: 18, marginInline: 4, width: "auto" }}
        />
      ))}
      {band.text}
    </div>
  );
}
