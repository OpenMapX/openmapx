import {
  buildAttributionPresentation,
  carCreditText,
  staticAttributionText,
} from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";

/** Keep times as well as policy variants. Never union across fields during transport. */
export function distinctReceipts(receipts: readonly Attribution[]) {
  return [...new Map(receipts.map((receipt) => [JSON.stringify(receipt), receipt])).values()];
}

/**
 * The reviewed OSM data credit already links the copyright/licence page.
 * Engine distribution terms stay in Licenses. Only accept those exact engine
 * declarations and data bindings, never infer permission from a source ID.
 */
function osmRow(receipt: Attribution): string | undefined {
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
    receipt.retrievedAt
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
  if (receipt.attributionText === wording) return staticAttributionText(receipt.attributionText);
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
