import {
  type AttributionDetail,
  type AttributionPresentation,
  type AttributionPresentationGroup,
  dedupeAttributionHtml,
} from "@openmapx/core/attribution";
import { contributorKey } from "@openmapx/mobility-core/contributors";
import { parseLicensing } from "@openmapx/mobility-core/licensing";

/**
 * A place panel or list can share plain supplier names and standard database
 * notices. An instruction to display a particular notice beside a result,
 * an unknown grant or a change notice always stays with its item.
 */
export function canSharePlaceNotice(entry: AttributionPresentation): boolean {
  const receipt = entry.detail;
  if (
    !receipt ||
    !entry.visibleHtml ||
    entry.prominence ||
    receipt.modified ||
    receipt.notes ||
    receipt.publisher
  )
    return false;
  if (!receipt.licensing) return !receipt.attributionText;
  const licensing = parseLicensing(receipt.licensing);
  if (!licensing?.bindings.some((binding) => binding.scope === "data")) return false;
  return licensing.bindings.every(({ scope, license, attribution, notice, conditions }) => {
    if (notice || conditions?.length) return false;
    if (scope === "software") return !attribution;
    return (
      scope === "data" &&
      license.kind === "spdx" &&
      license.expression === "ODbL-1.0" &&
      (!attribution ||
        (attribution.basis === "recommendation" &&
          !attribution.logo &&
          !attribution.includePublisher))
    );
  });
}

// A shared name or identical credit line does not imply the same underlying
// terms. contributorKey deliberately ignores timestamps, which the dialog shows.
function detailKey(entry: AttributionDetail) {
  // Combining the basemap and a pin can turn an omitted declarations array
  // into an empty one. Neither adds terms to the dialog.
  const attr = entry.attribution;
  const comparable =
    attr?.licensing?.declarations?.length === 0
      ? { ...attr, licensing: { ...attr.licensing, declarations: undefined } }
      : attr;
  return JSON.stringify([
    comparable && contributorKey(comparable),
    attr?.retrievedAt,
    entry.html,
    entry.supplements ?? [],
    entry.links ?? [],
  ]);
}

export function projectPlaceListCredits(
  listNotices: readonly string[],
  entries: readonly AttributionDetail[],
  mapEligible: boolean,
  map: AttributionPresentationGroup | null,
) {
  const onMap = map?.visible.map((notice) => notice.html) ?? [];
  // Put the actual map wording first: the existing matcher keeps it only
  // if it preserves the entire notice and each link's label and destination.
  const notices = dedupeAttributionHtml([...onMap, ...listNotices])
    .filter((html) => !onMap.includes(html))
    .map((html) => ({ html, logos: [] }));
  if (!map || !mapEligible || notices.length) return { notices, covered: false };
  const available = new Set(map.details.map(detailKey));
  return { notices, covered: entries.every((entry) => available.has(detailKey(entry))) };
}
