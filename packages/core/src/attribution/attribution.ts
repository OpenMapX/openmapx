import { resolveBindingPlacement } from "@openmapx/mobility-core/attribution-placement";
import {
  type AttributionLogo,
  type AttributionSurface,
  DISPLAY_LICENSE_SCOPES,
  type Licensing,
  licensingLinks,
  parseLicensing,
} from "@openmapx/mobility-core/licensing";
import escapeHtml from "escape-html";
import { type AttributionDetailLabels, serializeAttributionDetail } from "./attribution-detail";
import {
  isUnstatedLicence,
  parseAttributionHtml,
  safeExternalUrl,
  sanitizeAttributionHtml,
} from "./attribution-html";

export {
  isUnstatedLicence,
  parseAttributionHtml,
  sanitizeAttributionHtml,
} from "./attribution-html";

import type { Attribution } from "../types/dataSource";
import type { IntegrationDataSource } from "../types/integrationMeta";
import { requiresChangeNotice } from "../utils/changeNotice";

/**
 * Build an HTML attribution string for a single data source.
 *
 * If `ds.attribution` is set (custom HTML from the integration manifest),
 * returns it sanitized through the allowlist sanitizer — manifests may
 * embed publisher links, but community-installed extensions feed the same
 * field, so it is never trusted verbatim.
 * Otherwise generates `<a href="{url}">{name}</a> (<a href="{licenseUrl}">{license}</a>)`
 * with every field escaped and URLs validated, via buildRuntimeAttributionHtml.
 *
 * No `©` is prepended: copyright is automatic and licenses mandate the credit
 * (name + license + link), not the symbol, so a blanket `©` would be wrong for
 * the many public-domain / CC0 / rights-waived sources rendered this way. A
 * source that genuinely needs a `© Publisher` notice sets it explicitly in its
 * custom `attribution` string (e.g. OSM, MapTiler, TomTom).
 */
export function buildAttributionHtml(ds: {
  name: string;
  url: string;
  licensing?: Licensing;
  attribution?: string;
}): string {
  return buildRuntimeAttributionHtml({
    sourceId: "",
    name: ds.name,
    url: ds.url,
    licensing: ds.licensing,
    attributionText: ds.attribution,
  });
}

/**
 * The licensing a credit shows: without grants that name no licence. "Licence
 * not specified" beside a source tells a reader nothing, so the credit names
 * the source alone. With `keepLinked`, an unstated grant that links its source's
 * terms stays, for views that can label that link.
 */
export function creditLicensing(
  licensing: Licensing,
  options: { keepLinked?: boolean } = {},
): Licensing | undefined {
  const bindings = licensing.bindings.filter(
    (binding) =>
      !isUnstatedLicence(binding.license) ||
      Boolean(
        binding.notice || binding.conditions?.length || (options.keepLinked && binding.license.url),
      ),
  );
  return bindings.length > 0 ? { ...licensing, bindings } : undefined;
}

/** Render all applicable subjects and grants using the shared licence registry. */
export function buildLicensingHtml(
  licensing: Licensing,
  options: { includeSoftware?: boolean; fullNames?: boolean } = {},
): string {
  const parts = licensingLinks(licensing, {
    fullNames: options.fullNames,
    scopes: options.includeSoftware ? undefined : DISPLAY_LICENSE_SCOPES,
  });
  const link = (label: string, url?: string) => {
    const safe = safeExternalUrl(url);
    return safe
      ? `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
      : escapeHtml(label);
  };
  return parts
    .map((part) => {
      const label = link(
        part.label === "Licence not specified" ? (part.url ? "Terms" : part.subject) : part.label,
        part.url,
      );
      const atoms =
        part.licenses && part.licenses.length > 1
          ? ` [${part.licenses.map((atom) => link(atom.label, atom.url)).join(", ")}]`
          : "";
      return `${parts.length > 1 ? `${escapeHtml(part.subject)}: ` : ""}${label}${atoms}${part.notice ? ` — ${escapeHtml(part.notice)}` : ""}${part.conditions?.length ? ` — ${part.conditions.map(escapeHtml).join("; ")}` : ""}`;
    })
    .join("; ");
}

/** Safe HTML for the same captured receipt used by every runtime surface. */
export function buildRuntimeAttributionHtml(
  attribution: Attribution,
  options: { includeSoftware?: boolean } = {},
): string {
  const url = safeExternalUrl(attribution.url);
  const copyright = attribution.name.startsWith("© ");
  const name = escapeHtml(copyright ? attribution.name.slice(2) : attribution.name);
  const nameLink = `${copyright ? "© " : ""}${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name}`;
  const credit = attribution.attributionText
    ? sanitizeAttributionHtml(attribution.attributionText)
    : nameLink;
  const shown =
    attribution.licensing && creditLicensing(attribution.licensing, { keepLinked: true });
  // Don't append an anonymous "Terms" link already present in the credit.
  // Named grants, additional notices and conditions remain independent duties.
  const linked = new Set(parseAttributionHtml(credit).links.map(({ url }) => url));
  const licensing = shown
    ? buildLicensingHtml(
        {
          ...shown,
          bindings: shown.bindings.filter(
            (b) =>
              !isUnstatedLicence(b.license) ||
              !b.license.url ||
              !linked.has(b.license.url) ||
              b.notice ||
              b.conditions?.length,
          ),
        },
        options,
      )
    : "";
  return licensing ? `${credit} (${licensing})` : credit;
}

export interface AttributionDetail {
  html: string;
  /** Present on generated entries so independent wording survives a new projection. */
  supplements?: readonly string[];
  labels?: AttributionDetailLabels;
  links?: readonly { label: string; url: string }[];
  /** Captured identity and grants for a readable, structured credits view. */
  attribution?: Attribution;
}

/**
 * A logo a credit may show: a reviewed host asset, or `source:<sourceId>` for
 * the logo file the integration supplying that source ships under its own
 * `assets/`. The renderer resolves either kind and shows nothing for a
 * reference it cannot resolve.
 */
export type AttributionLogoRef = AttributionLogo | `source:${string}`;

export interface AttributionPresentation {
  detail?: Attribution;
  /** Complete captured receipt, including software subjects and supplied notices. */
  fullHtml: string;
  /** Empty only when every applicable obligation supports direct details. */
  visibleHtml: string;
  /**
   * Approved host assets and source references, never remote URLs supplied by
   * records or extensions.
   */
  logos: AttributionLogoRef[];
  prominence?: "normal";
}

/** Localised wording the presentation adds to a receipt's own. */
export interface AttributionLabels {
  /** Said beside the credit of data that was changed from its source (`Attribution.modified`). */
  modified: string;
}

const DEFAULT_LABELS: AttributionLabels = { modified: "data modified" };

/** Project one captured receipt without consulting mutable provider catalogues. */
export function buildAttributionPresentation(
  attribution: Attribution,
  surface: AttributionSurface,
  labels: AttributionLabels = DEFAULT_LABELS,
): AttributionPresentation {
  return localizedPresentation(attribution, surface, labels);
}

/** The host keeps its translated wording when combining receipts. Extensions
 * only need the portable rendered result and the original source. */
function localizedPresentation(
  attribution: Attribution,
  surface: AttributionSurface,
  labels: AttributionDetailLabels,
): AttributionPresentation & { labels: AttributionDetailLabels } {
  const detail = structuredClone(attribution);
  let publisherHtml = "";
  // A change notice belongs to the source note itself, wherever it is shown,
  // and is given where the source's licence asks for one.
  const modified =
    attribution.modified && requiresChangeNotice(attribution.licensing)
      ? escapeHtml(labels.modified)
      : "";
  const fullHtml = serializeAttributionDetail({ html: "", attribution }, labels, "html");
  if (attribution.publisher) {
    const publisherUrl = safeExternalUrl(attribution.publisher.url);
    const name = escapeHtml(attribution.publisher.name);
    publisherHtml = publisherUrl
      ? `<a href="${escapeHtml(publisherUrl)}" target="_blank" rel="noopener noreferrer">${name}</a>`
      : name;
  }
  const licensing =
    attribution.licensing === undefined ? undefined : parseLicensing(attribution.licensing);
  const noted = (html: string) => (html && modified ? `${html} — ${modified}` : html);
  // A credit shown beside the data may carry its source's own logo; a credit
  // kept in the details names none.
  const sourceLogo: AttributionLogoRef = `source:${attribution.sourceId}`;
  if (!licensing || licensing.bindings.length === 0) {
    const visibleHtml = noted(buildRuntimeAttributionHtml(attribution));
    return { detail, labels, fullHtml, visibleHtml, logos: visibleHtml ? [sourceLogo] : [] };
  }
  const visible = licensing.bindings
    .map((binding) => ({ binding, decision: resolveBindingPlacement(binding, surface) }))
    .filter(({ decision }) => decision.placement === "visible");
  const logos: AttributionLogoRef[] = [
    ...new Set(visible.flatMap(({ decision }) => (decision.logo ? [decision.logo] : []))),
  ];
  if (visible.length === 0) return { detail, labels, fullHtml, visibleHtml: "", logos };
  const prominence = visible.some(({ decision }) => decision.prominence === "normal")
    ? ("normal" as const)
    : undefined;
  const certified = visible.every(
    ({ decision }) =>
      decision.compactText !== undefined &&
      parseAttributionHtml(sanitizeAttributionHtml(decision.compactText)).text.trim().length > 0,
  );
  const visibleHtml = certified
    ? [
        ...new Set(
          visible.map(({ decision }) => sanitizeAttributionHtml(decision.compactText ?? "")),
        ),
      ].join(" | ")
    : buildRuntimeAttributionHtml({
        ...attribution,
        licensing: {
          ...licensing,
          bindings: visible
            .map(({ binding }) => binding)
            .filter((binding) => binding.license.kind !== "per-item"),
        },
      });
  // A partial compact override cannot replace another subject's unknown notice.
  // Its independently required links/wording nevertheless still need display.
  const publisher = visible.some(({ decision }) => decision.includePublisher) ? publisherHtml : "";
  const rendered = parseAttributionHtml(visibleHtml);
  const perItemNotices = visible.flatMap(({ binding }) => {
    if (binding.license.kind !== "per-item") return [];
    const items = [binding.notice, ...(binding.conditions ?? [])]
      .filter((notice): notice is string => Boolean(notice))
      .map(escapeHtml);
    const href = safeExternalUrl(binding.license.url);
    if (href && !rendered.links.some((link) => link.url === href))
      items.push(
        `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(labels.terms ?? "Terms")}</a>`,
      );
    return items;
  });
  const supplemental = certified
    ? []
    : visible.flatMap(({ decision }) =>
        decision.compactText ? [sanitizeAttributionHtml(decision.compactText)] : [],
      );
  // An embedded minimum covers only the identical labelled link, never a name prefix.
  const uncovered = supplemental.filter((html) => {
    const part = parseAttributionHtml(html);
    return (
      !part.links.length ||
      part.text !== part.links[0]?.label ||
      !part.links.every((link) =>
        rendered.links.some((other) => other.url === link.url && other.label === link.label),
      )
    );
  });
  const shownHtml = noted(
    [...new Set([visibleHtml, ...uncovered, ...perItemNotices, publisher])]
      .filter(Boolean)
      .join(" | "),
  );
  return {
    detail,
    labels,
    fullHtml,
    visibleHtml: shownHtml,
    logos: shownHtml ? [...logos, sourceLogo] : logos,
    ...(prominence ? { prominence } : {}),
  };
}

/**
 * From a set of integrations, pick the one whose `dataSources` cover the
 * most of `sources` (after prefix extraction), for translation metadata ownership.
 * This heuristic does not establish contributor receipts or display attribution.
 *
 * Several integrations declare the same generic `sourceId` (e.g. "osm" is
 * shared across parking, ev-charging, fuel, webcam). A naive `find(...some)`
 * picks the first integration that mentions any matching prefix, which can
 * select an unrelated integration when the detail's primary sources happen
 * to share only a generic prefix.
 */
export function pickIntegrationForSources<T extends { dataSources?: IntegrationDataSource[] }>(
  integrations: T[],
  sources: string[],
): T | null {
  const prefixes = new Set(sources.map(extractSourcePrefix));
  let best: T | null = null;
  let bestScore = 0;
  for (const integration of integrations) {
    let score = 0;
    for (const ds of integration.dataSources ?? []) {
      if (prefixes.has(ds.sourceId)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      best = integration;
    }
  }
  return best;
}

/**
 * Extract source prefix from a source string (before first "/" or ":").
 * Examples: "tankerkoenig/uuid" → "tankerkoenig", "ocm:123" → "ocm", "nextbike" → "nextbike"
 */
export function extractSourcePrefix(source: string): string {
  const slashIdx = source.indexOf("/");
  const colonIdx = source.indexOf(":");
  if (slashIdx < 0 && colonIdx < 0) return source;
  if (slashIdx < 0) return source.slice(0, colonIdx);
  if (colonIdx < 0) return source.slice(0, slashIdx);
  return source.slice(0, Math.min(slashIdx, colonIdx));
}
