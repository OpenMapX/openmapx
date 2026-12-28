import {
  type AttributionDetail,
  type AttributionPresentation,
  type AttributionPresentationGroup,
  dedupeAttributionHtml,
} from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { type LicenseBinding, parseLicensing } from "@openmapx/mobility-core/licensing";
import { receiptKey } from "@/lib/attributionCredits";

export type NoticeScope = "place" | "journey";

// Only these reviewed provider notices may follow a journey as a whole. A
// feed's own rules (including per-item conditions) remain independent.
// https://transitous.org/api/ and https://opentransportdata.swiss/en/terms-of-use/
function isJourneyNotice(
  { sourceId, attributionText }: Attribution,
  bindings: readonly LicenseBinding[],
) {
  if (bindings.some((b) => b.notice || b.conditions?.length)) return false;
  const [data, service] = bindings;
  if (data?.scope !== "data") return false;
  const policy = service?.attribution ?? data.attribution;
  if (
    policy?.basis !== "provider-terms" ||
    policy.placement !== "visible" ||
    !policy.surfaces.includes("content") ||
    policy.includePublisher ||
    policy.logo
  )
    return false;
  if (sourceId === "transitous") {
    return (
      attributionText ===
        'Public transport data via <a href="https://transitous.org/">Transitous</a> (see <a href="https://transitous.org/sources/">Transitous sources</a>)' &&
      bindings.length === 2 &&
      !data.attribution &&
      data.license.kind === "per-item" &&
      !data.license.url &&
      data.license.raw === "Determined by each contributing item or operator" &&
      service?.scope === "service" &&
      service.license.kind === "unknown" &&
      service.license.url === "https://transitous.org/sources/" &&
      policy.compactText === '<a href="https://transitous.org/sources/">Transitous sources</a>'
    );
  }
  return (
    bindings.length === 1 &&
    attributionText === "Source: opentransportdata.swiss" &&
    sourceId.startsWith("opentransportdata-ch-") &&
    data.license.kind === "custom" &&
    data.license.namespace === `publisher:${sourceId}` &&
    data.license.id === "LicenseRef-opentransportdata-swiss-ToU" &&
    data.license.url === "https://opentransportdata.swiss/en/terms-of-use/" &&
    policy.compactText === '<a href="https://opentransportdata.swiss/">opentransportdata.swiss</a>'
  );
}

/** Share only ordinary names, standard database credits and reviewed journey notices. */
export function canShareNotice(entry: AttributionPresentation, scope: NoticeScope): boolean {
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
  if (scope === "journey" && isJourneyNotice(receipt, licensing.bindings)) return true;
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
    comparable && receiptKey(comparable),
    entry.html,
    entry.supplements ?? [],
    entry.links ?? [],
  ]);
}

export function projectSharedCredits(
  sharedNotices: readonly string[],
  entries: readonly AttributionDetail[],
  mapEligible: boolean,
  map: AttributionPresentationGroup | null,
) {
  const onMap = map?.visible.map((notice) => notice.html) ?? [];
  // Put the actual map wording first: the existing matcher keeps it only
  // if it preserves the entire notice and each link's label and destination.
  const notices = dedupeAttributionHtml([...onMap, ...sharedNotices])
    .filter((html) => !onMap.includes(html))
    .map((html) => ({ html, logos: [] }));
  if (!map || !mapEligible || notices.length) return { notices, covered: false };
  const available = new Set(map.details.map(detailKey));
  return { notices, covered: entries.every((entry) => available.has(detailKey(entry))) };
}
