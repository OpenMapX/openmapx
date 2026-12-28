import { creditLicensing, escapeHtml, safeHref } from "@openmapx/core";
import type { AttributionPresentation } from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { contributorKey } from "@openmapx/mobility-core/contributors";

import { DISPLAY_LICENSE_SCOPES, formatLicensing } from "@openmapx/mobility-core/licensing";

/**
 * How a credit reads and links wherever OpenMapX shows one: React credit
 * strips and the HTML of map popups share these rules, so a source looks and
 * behaves the same in a panel, a popup and the map credits.
 */

export { ATTRIBUTION_LOGO_ASSETS } from "./attributionLogoAssets";
/** Attach the captured destination before grouping so two sources with
 * identical wording cannot borrow each other's links. Leave authored links intact. */
export function linkPlainNotice(entry: AttributionPresentation): AttributionPresentation {
  const { visibleHtml, detail } = entry;
  if (!visibleHtml || visibleHtml.includes("<a ")) return entry;
  const href = safeHref(detail?.url);
  if (!href || !/^https?:\/\//i.test(href)) return entry;
  return {
    ...entry,
    visibleHtml: `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${visibleHtml}</a>`,
  };
}

/**
 * Longest license that still reads as a chip suffix. Identifiers and short
 * labels ("CC-BY-4.0", "NLOD 2.0", "U.S. Public Domain") fit; qualified
 * descriptions ("Mixed (per upstream GTFS/GBFS feed; mostly open data)") move
 * to the full credit instead of stretching the chip across the panel.
 */
const MAX_CHIP_LICENSE_LENGTH = 24;

/** A receipt's licence as a short label, or undefined without licensing. */
export function creditLicense(attr: Attribution): string | undefined {
  const licensing = attr.licensing && creditLicensing(attr.licensing);
  return licensing
    ? formatLicensing(licensing, { scopes: DISPLAY_LICENSE_SCOPES }) || undefined
    : undefined;
}

/** "Source, Licence" where the licence fits a chip, else the source alone. */
export function creditLabel(attr: Attribution): string {
  const text = creditLicense(attr);
  return text && text.length <= MAX_CHIP_LICENSE_LENGTH ? `${attr.name}, ${text}` : attr.name;
}

// Two renderings of the same datum (for example a mode's duration and
// its result) may credit it once, but only with the complete captured record.
export function receiptKey(receipt: Attribution) {
  return JSON.stringify([contributorKey(receipt), receipt.retrievedAt]);
}

export function additionalCredits(items: Attribution[], displayed: readonly Attribution[] = []) {
  if (!displayed.length) return items;
  const covered = new Set(displayed.map(receiptKey));
  return items.filter((item) => !covered.has(receiptKey(item)));
}

/** Collapse identical displayed receipts, preserving every distinct required notice. */
export function dedupeCreditsForDisplay(attributions: readonly Attribution[]): Attribution[] {
  const seen = new Set<string>();
  return attributions.filter((receipt) => {
    if (!receipt?.sourceId) return false;
    // Resolve every distinct supplier and timestamp before merging visible notices.
    const key = receiptKey(receipt);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
