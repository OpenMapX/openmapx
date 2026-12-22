import {
  buildAttributionPresentation,
  escapeHtml,
  projectAttributionPresentations,
  safeHref,
} from "@openmapx/core";
import { serializeAttributionDetail } from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { PopupCreditsOptions } from "@openmapx/web-sdk";
import {
  creditHref,
  creditLabel,
  dedupeCreditsForDisplay,
  linkPlainNotice,
} from "@/lib/attributionCredits";
import {
  type AttributionLogoAsset,
  hostAttributionLogo,
  resolveAttributionLogos,
} from "@/lib/useAttributionLogoAssets";

export type { PopupCreditsOptions };

const INFO_ICON =
  '<svg class="omx-credits__info" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><path fill="currentColor" d="M11 7h2v2h-2zm0 4h2v6h-2zm1-9C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2m0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8"/></svg>';

function link(href: { href: string; external: boolean }, inner: string): string {
  const target = href.external ? ' target="_blank" rel="noopener noreferrer"' : "";
  return `<a href="${escapeHtml(href.href)}"${target}>${inner}</a>`;
}

function logosHtml(logos: readonly { asset: AttributionLogoAsset }[], dark: boolean): string {
  return logos
    .map(({ asset: logo }) => {
      const src = dark ? (logo.darkSrc ?? logo.src) : logo.src;
      const href = safeHref(logo.href);
      const img = `<img class="omx-credits__logo" src="${escapeHtml(src)}" alt="${escapeHtml(logo.name)}">`;
      return href ? link({ href, external: true }, img) : img;
    })
    .join("");
}

/** One local disclosure per popup. Installed callers retain their optional links. */
export function buildPopupCreditsHtml(
  attributions: readonly Attribution[],
  options: PopupCreditsOptions = {},
): string {
  return renderPopupCredits(attributions, options, "details");
}
export function renderPopupCredits(
  attributions: readonly Attribution[],
  options: PopupCreditsOptions,
  mode: "chips" | "details",
): string {
  const { surface = "content", dark = false } = options;
  const items = dedupeCreditsForDisplay(attributions);
  if (items.length === 0) return "";
  const presentations = items.map((attr) => {
    const entry = buildAttributionPresentation(attr, surface, options.labels);
    return mode === "details" ? linkPlainNotice(entry) : entry;
  });
  const group = projectAttributionPresentations(presentations);
  // Without the viewer's resolver only the host's reviewed assets resolve.
  const resolve = options.logoAssets ?? hostAttributionLogo;
  const notices = group.visible.map((notice) => {
    const attr = items.find((_, index) => presentations[index]?.visibleHtml === notice.html);
    const logos = resolveAttributionLogos(notice.logos, resolve);
    // A notice that names its source without linking it links as a whole, as in panels.
    const html =
      mode === "chips" && attr && !notice.html.includes("<a ") && logos.length === 0
        ? link(creditHref(attr), notice.html)
        : notice.html;
    const prominent = notice.prominence === "normal" ? " omx-credits__notice--prominent" : "";
    return `<span class="omx-credits__notice${prominent}">${html}${logosHtml(logos, dark)}</span>`;
  });
  const optional = new Map<string, Attribution>();
  for (const [index, attr] of items.entries()) {
    if (mode === "details" || presentations[index]?.visibleHtml) continue;
    const key = JSON.stringify([creditLabel(attr), safeHref(attr.url)]);
    if (!optional.has(key)) optional.set(key, attr);
  }
  const sources = [...optional.values()].map((attr) =>
    link(creditHref(attr), escapeHtml(creditLabel(attr))),
  );
  const visible = [...notices, ...sources].join(
    '<span class="omx-credits__sep" aria-hidden="true"> | </span>',
  );
  const details =
    group.details.length > 0
      ? `<details class="omx-credits__details"><summary>${INFO_ICON}${escapeHtml(
          options.detailsLabel ?? "Credits",
        )}</summary><ul>${group.details
          .map(
            (entry) =>
              `<li>${serializeAttributionDetail(entry, { modified: "data modified", ...options.labels, source: options.sourceLinkLabel ?? "Source" }, "html")}</li>`,
          )
          .join("")}</ul></details>`
      : "";
  return `<div class="omx-credits">${visible}${details}</div>`;
}
