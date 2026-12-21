import { buildAttributionPresentation, carCreditText, osmRow } from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";

/** Keep times as well as policy variants. Never union across fields during transport. */
export function distinctReceipts(receipts: readonly Attribution[]) {
  return [...new Map(receipts.map((receipt) => [JSON.stringify(receipt), receipt])).values()];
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
