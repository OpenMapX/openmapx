import { buildAttributionPresentation, carCreditText, osmRow } from "@openmapx/core/attribution";
import type { GroundNavigationStartPackage } from "@openmapx/core/navigation";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";

/** Keep times as well as policy variants. Never union across fields during transport. */
export function distinctReceipts(receipts: readonly Attribution[]) {
  return [...new Map(receipts.map((receipt) => [JSON.stringify(receipt), receipt])).values()];
}

type GroundRoute = GroundNavigationStartPackage["route"];

// Missing entries in a partial map cannot authorize a badge. A live limit
// belongs to a separately captured layer, never to the generic route receipt.
function indexedLimit(
  route: GroundRoute,
  field: "segmentSpeedLimits" | "capturedLiveSpeedLimits",
  i: number,
) {
  return (
    route.fieldContributors?.[`${field}.${i}`] ??
    route.fieldContributors?.[field] ??
    (field === "segmentSpeedLimits" && !route.fieldContributors ? route.contributors : undefined)
  );
}

function stepLimit(route: GroundRoute, i: number) {
  const step = route.steps[i];
  if (!step) return;
  if (step.fieldContributors) return step.fieldContributors.speedLimit;
  if (step.contributors) return step.contributors;
  const fields = route.fieldContributors;
  return fields
    ? (fields[`steps.${i}.speedLimit`] ?? fields[`steps.${i}`] ?? fields.steps)
    : route.contributors;
}

/** Mirror groundSpeedLimit's precedence, including ties. */
export function activeLimitCredit(
  pkg: GroundNavigationStartPackage,
  progress: Record<string, unknown> | null,
  limit: number | null,
) {
  if (!limit || typeof progress?.segmentIndex !== "number") return;
  const { route } = pkg;
  const i = progress.segmentIndex;
  if (route.segmentSpeedLimits?.[i] === limit) return indexedLimit(route, "segmentSpeedLimits", i);
  if (pkg.capturedLiveSpeedLimits?.[i] === limit) {
    // A matched limit names no supplier; the step's own may state the same one.
    const live = indexedLimit(route, "capturedLiveSpeedLimits", i);
    if (live) return live;
  }
  const step = progress.currentStepIndex;
  if (typeof step === "number" && route.steps[step]?.speedLimit === limit)
    return stepLimit(route, step);
  return undefined;
}

/** Reserve space for every possible supplier before Start. Repeated segments
 * normally share the very same receipt list. */
export function plannedLimitCredits(pkg: GroundNavigationStartPackage) {
  const lists = new Set<readonly Attribution[]>();
  for (const key of ["segmentSpeedLimits", "capturedLiveSpeedLimits"] as const) {
    const values =
      key === "segmentSpeedLimits" ? pkg.route.segmentSpeedLimits : pkg.capturedLiveSpeedLimits;
    values?.forEach((value, i) => {
      if (!value || value <= 0) return;
      const list = indexedLimit(pkg.route, key, i);
      if (list) lists.add(list);
    });
  }
  pkg.route.steps.forEach((step, i) => {
    if (typeof step.speedLimit !== "number" || step.speedLimit <= 0) return;
    const list = stepLimit(pkg.route, i);
    if (list) lists.add(list);
  });
  return distinctReceipts([...lists].flat());
}

/** null makes the row unavailable. An empty string is an authoritative empty receipt. */
export function carRowCredit(
  record: ContributingRecord & { fieldContributors?: FieldContributors },
  fields: string[],
  locale: "en" | "de",
): string | null {
  const receipts: Attribution[] = [];
  for (const field of fields) {
    // A partial map is authoritative. A missing field is not an explicit
    // empty receipt and cannot inherit an unrelated record-level supplier.
    const value =
      record.fieldContributors === undefined
        ? record.contributors
        : record.fieldContributors[field];
    if (value === undefined) return null;
    receipts.push(...value);
  }
  const distinct = distinctReceipts(receipts);
  if (distinct.length === 1 && distinct[0]) {
    const minimum = osmRow(distinct[0]);
    if (minimum) return minimum;
  }
  const entries = distinct.map((receipt) =>
    buildAttributionPresentation(receipt, "content", {
      modified: locale === "de" ? "Daten verändert" : "data modified",
    }),
  );
  if (entries.some((entry) => entry.logos.some((ref) => !ref.startsWith("source:")))) return null;
  const text = carCreditText(entries);
  return text !== null && text.length <= 1024 ? text : null;
}
