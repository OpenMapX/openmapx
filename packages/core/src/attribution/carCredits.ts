import { type Attribution, OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { contributorKey } from "@openmapx/mobility-core/contributors";
import { isSafeAttributionUrl } from "@openmapx/mobility-core/licensing";
import {
  type AttributionPresentation,
  buildAttributionPresentation,
  buildRuntimeAttributionHtml,
  parseAttributionHtml,
} from "./attribution";
import { serializeAttributionDetail } from "./attribution-detail";
import { staticAttributionText } from "./attribution-html";
import { projectAttributionPresentations } from "./attribution-presentation";

export const OPENMAPTILES_ATTRIBUTION: Attribution = {
  sourceId: "openmaptiles",
  name: "© OpenMapTiles",
  url: "https://openmaptiles.org/",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "style",
        subject: "OpenMapTiles schema and map design",
        license: { kind: "spdx", expression: "CC-BY-4.0" },
        attribution: {
          placement: "visible",
          surfaces: ["map", "image"],
          basis: "provider-terms",
          reviewedAt: "2026-10-14",
          evidenceUrls: ["https://github.com/openmaptiles/openmaptiles/blob/master/LICENSE.md"],
          reason: "Schema-derived maps require visible linked OpenMapTiles credit",
          compactText: '© <a href="https://openmaptiles.org/">OpenMapTiles</a>',
        },
      },
      {
        scope: "software",
        subject: "OpenMapTiles code",
        license: { kind: "spdx", expression: "BSD-3-Clause" },
      },
    ],
  },
};

export const OPENFREEMAP_ATTRIBUTION: Attribution = {
  sourceId: "openfreemap",
  name: "OpenFreeMap",
  url: "https://openfreemap.org/",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "service",
        subject: "OpenFreeMap",
        license: {
          kind: "custom",
          namespace: "publisher:openfreemap",
          id: "LicenseRef-OpenFreeMap-Terms",
          name: "OpenFreeMap Terms of Service",
          url: "https://openfreemap.org/tos/",
        },
        attribution: {
          placement: "details",
          surfaces: ["map", "content"],
          basis: "provider-terms",
          reviewedAt: "2026-12-28",
          evidenceUrls: ["https://openfreemap.org/#attribution", "https://openfreemap.org/tos/"],
          reason:
            "OpenFreeMap makes its own acknowledgement optional. Credit OpenMapTiles and OpenStreetMap separately.",
        },
      },
    ],
  },
};

/**
 * The reviewed OSM data credit already links the copyright/licence page.
 * Engine distribution terms stay in Licenses. Only accept those exact engine
 * declarations and data bindings, never infer permission from a source ID.
 */
export function osmRow(receipt: Attribution): string | undefined {
  const routing = receipt.sourceId === "valhalla";
  const photon = receipt.sourceId === "photon" || receipt.sourceId === "komoot";
  if (!routing && !photon) return;
  const engine = routing ? "Valhalla" : "Photon";
  const url = routing ? "https://github.com/valhalla/valhalla" : "https://github.com/komoot/photon";
  const komoot = receipt.sourceId === "komoot";
  if (
    receipt.name !== (komoot ? "Photon (Komoot)" : engine) ||
    receipt.url !== (komoot ? "https://photon.komoot.io/" : url) ||
    receipt.publisher ||
    receipt.notes ||
    receipt.retrievedAt ||
    receipt.modified
  )
    return;
  const declaration = routing
    ? "MIT (Valhalla routing engine); ODbL-1.0 (OSM data)"
    : "Apache-2.0 (software); ODbL-1.0 (OSM data)";
  const expected = {
    version: 1,
    bindings: [
      {
        scope: "software",
        subject: `${engine} engine`,
        license: { kind: "spdx", expression: routing ? "MIT" : "Apache-2.0" },
      },
      {
        scope: "data",
        subject: routing ? "OpenStreetMap routing data" : "OSM geocoding material",
        license: { kind: "spdx", expression: "ODbL-1.0" },
      },
    ],
    declarations: [
      { text: declaration, url: `${url}/blob/master/${routing ? "COPYING" : "LICENSE"}` },
    ],
  };
  if (JSON.stringify(receipt.licensing) !== JSON.stringify(expected)) return;
  const osm = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';
  const wording = routing
    ? `Routing: <a href="https://github.com/valhalla/valhalla">Valhalla</a>, ${osm}`
    : osm;
  if (receipt.attributionText !== wording) return;
  // OSMF accepts © OpenStreetMap. Its copyright page identifies the data
  // and ODbL. The Valhalla MIT distribution notice stays in Licenses.
  return routing
    ? "Valhalla, © OpenStreetMap | openstreetmap.org/copyright"
    : staticAttributionText(wording);
}

// Exact static products only. OpenMapTiles permits the literal site name.
// The car retains the optional OpenFreeMap acknowledgement without a dialog.
// Changes to these grants require review before using them on a head unit.
const staticProducts = new Set(
  [OPENSTREETMAP_ATTRIBUTION, OPENMAPTILES_ATTRIBUTION, OPENFREEMAP_ATTRIBUTION].map(
    contributorKey,
  ),
);

export function supportsStaticCarCredit(detail: AttributionPresentation["detail"]): boolean {
  if (!detail) return false;
  if (staticProducts.has(contributorKey(detail)) || osmRow(detail)) return true;
  // A standalone CC0 data grant carries no interactive obligations. Never
  // infer permission from a provider name or try to classify free-form terms.
  if (
    /^(maptiler|openweather(?:map)?|open-meteo(?:-.*)?|rainviewer|stadia-maps|stadia|openmaptiles|openfreemap|openstreetmap|photon|komoot|valhalla)$/i.test(
      detail.sourceId,
    )
  )
    return false;
  const grant = detail.licensing;
  if (
    !grant ||
    detail.notes ||
    detail.attributionText ||
    detail.publisher ||
    grant.declarations?.length ||
    grant.bindings.length !== 1
  )
    return false;
  const [binding] = grant.bindings;
  return (
    !!binding &&
    binding.scope === "data" &&
    binding.license.kind === "spdx" &&
    binding.license.expression === "CC0-1.0" &&
    !binding.license.url &&
    !binding.attribution &&
    !binding.notice &&
    !binding.conditions?.length
  );
}

/** The car has no details action. Keep output grants, including any independently
 * required visible minimum and branding destination, or refuse the projection. */
export function carCreditText(
  entries: readonly AttributionPresentation[],
  logoDestinations: readonly string[] = [],
): string | null {
  if (!entries.every(({ detail }) => supportsStaticCarCredit(detail))) return null;
  // Only the reviewed engine receipts authorize the same OSM data credit.
  // Show the copyright and ODbL destinations once across style and routes.
  // The MIT/Apache software declarations are retained in Licenses.
  const routes = new Set<string>();
  const projected = entries.map((entry) => {
    const source = entry.detail;
    if (!source || !osmRow(source)) return entry;
    if (source.sourceId === "valhalla")
      routes.add('Routing: <a href="https://github.com/valhalla/valhalla">Valhalla</a>');
    return buildAttributionPresentation(OPENSTREETMAP_ATTRIBUTION, "map");
  });
  const group = projectAttributionPresentations(projected);
  const fragments = group.details.map((entry) => {
    const source = entry.attribution;
    // Head units have no dialog. Keep the existing name and URL for this
    // exact static product without adding the optional service terms.
    if (source && contributorKey(source) === contributorKey(OPENFREEMAP_ATTRIBUTION)) {
      return buildRuntimeAttributionHtml({ ...source, licensing: undefined });
    }
    const grant = source?.licensing;
    if (!source || !grant) return entry.html;
    // Plain software distribution terms go in Licenses. A captured policy,
    // condition or explicit notice can impose independent display duties.
    const bindings = grant.bindings.filter(
      (b) => b.scope !== "software" || b.attribution || b.notice || b.conditions?.length,
    );
    if (!bindings.length || bindings.length === grant.bindings.length) return entry.html;
    return serializeAttributionDetail(
      { ...entry, attribution: { ...source, licensing: { ...grant, bindings } } },
      entry.labels ?? { modified: "data modified" },
      "html",
    );
  });
  const full = parseAttributionHtml(fragments.join(" | "));
  for (const minimum of group.visible) {
    const { text, links } = parseAttributionHtml(minimum.html);
    if (
      !full.text.includes(text) ||
      !links.every((link) => full.links.some((l) => l.url === link.url && l.label === link.label))
    )
      fragments.push(minimum.html);
  }
  const html = [...fragments, ...routes].join(" | ");
  const links = new Set(parseAttributionHtml(html).links.map((link) => link.url));
  const other = [...new Set(logoDestinations)].filter((url) => !links.has(url));
  if (!other.every(isSafeAttributionUrl)) return null;
  const text = [staticAttributionText(html), ...other].filter(Boolean).join(" | ");
  // Direction overrides and nonprinting controls could disguise a required destination.
  if (/\p{Cc}|\p{Bidi_Control}/u.test(text) || (entries.length && !text.trim())) return null;
  return text;
}
