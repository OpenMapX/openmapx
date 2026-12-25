/**
 * Shared FPTF (Friendly Public Transport Format) normalization utilities.
 *
 * Shared by the FPTF-based transit providers, such as the HAFAS mgate adapter,
 * to avoid duplicating departure/remark normalization logic.
 */
import { hexColorDigits } from "@openmapx/mobility-core/hex-color";
import { type LineName, splitLineName } from "@openmapx/mobility-core/line-name";
import type {
  Departure,
  OccupancyLevel,
  TransportMode,
  TripRemark,
} from "@openmapx/mobility-core/transit";

/**
 * What HAFAS endpoints write before a line to say what runs on it: "Bus 132",
 * "Straßenbahn 62", "Tra 18", "Vienna Airport Bus VAB 1", "BusRE22X".
 */
const VEHICLE_WORDS =
  /^(?!flix)(?:(?:\p{L}+ ){0,2}[\p{L}-]*(?:bus|buss|tram|tra|str|stb|straßenbahn|metro) (?=\p{L}$|.*\d)|bus(?=\p{L}{0,3} ?\d))/iu;

/**
 * The line riders know and the train number from an FPTF line. HAFAS
 * endpoints write the number, the vehicle or their operator into the name ("DB
 * S11 (Zug-Nr. 33192)"); the operator is hafas-client's `productName`.
 */
// biome-ignore lint/suspicious/noExplicitAny: FPTF line shape varies by provider
export function fptfLineName(line: any): LineName {
  const parts = splitLineName(String(line?.name ?? line?.fahrtNr ?? ""), line?.productName);
  return { ...parts, name: parts.name.replace(VEHICLE_WORDS, "") };
}

/**
 * Maps FPTF product strings to internal TransportMode values.
 * Covers hafas-client and hafas-mgate product names.
 */
export const FPTF_PRODUCT_MODE: Readonly<Record<string, TransportMode>> = {
  nationalExpress: "rail",
  national: "rail",
  interregional: "rail",
  regionalExpress: "rail",
  regional: "rail",
  "express-train": "rail",
  "long-distance-train": "rail",
  "long-distance-train-1": "rail",
  "long-distance-train-2": "rail",
  "long-distance-train-3": "rail",
  "long-distance-train-4": "rail",
  "regional-train": "rail",
  suburban: "rail",
  "s-bahn": "rail",
  subway: "subway",
  "u-bahn": "subway",
  tram: "tram",
  bus: "bus",
  ferry: "ferry",
  onCall: "bus",
  "on-call": "bus",
  "on-demand": "bus",
  taxi: "bus",
  gondola: "gondola",
  funicular: "funicular",
  cableCar: "cable_car",
  // Service names that say nothing about the vehicle.
  ice: "rail",
  "ic-ec": "rail",
  "ir-d": "rail",
  "d-zug": "rail",
  "RE/RB": "rail",
  "re-rb": "rail",
  highspeed: "rail",
  fernverkehr: "rail",
  local: "rail",
  "rapid-transit": "rail",
  commuter: "rail",
  dart: "rail", // Dublin
  luas: "tram", // Dublin
  icl: "rail", // Denmark
  oe: "rail", // Øresund trains, Denmark
  "s-tog": "rail", // Copenhagen
  bart: "subway", // San Francisco Bay Area
  air: "other",
};

/**
 * The words in a product id that name its mode, for ids outside the
 * exact-match table. The vehicle comes before the service: a "regional-bus" is
 * a bus, and a "strassenbahn" is a tram although it ends in "bahn".
 */
const PRODUCT_WORDS: ReadonlyArray<readonly [RegExp, TransportMode]> = [
  [/bus/i, "bus"],
  [/subway|metro|underground|ubahn/i, "subway"],
  [/tram|streetcar|stra(?:ß|ss)enbahn|stadtbahn/i, "tram"],
  [/ferry|watercraft|f(?:ä|ae)hre|schiff/i, "ferry"],
  [/funicular/i, "funicular"],
  [/gondola|cable|aerial|seilbahn/i, "cable_car"],
  [/express|train|region|suburban|bahn|intercity/i, "rail"],
];

/** Infer TransportMode from a product string that isn't in the exact-match table. */
function inferModeFromProduct(product: string): TransportMode | null {
  return PRODUCT_WORDS.find(([words]) => words.test(product))?.[1] ?? null;
}

/**
 * Infer TransportMode from a route/line name when product info is missing or wrong.
 * Matches well-known European line name patterns.
 */
export function inferModeFromName(name: string): TransportMode | null {
  const trimmed = name.trim();
  if (/^(ICE|IC|EC|EN|TGV|THA|EIC|EX|CNL|NJ|RJ|RJX|EST|EUR|Thalys|Eurostar)\b/i.test(trimmed))
    return "rail";
  if (/^(RE|RB|IRE|MEX|FEX|HLB|AKN|ERB|WFB|NWB|RTB|VIA)\b/i.test(trimmed)) return "rail";
  if (/^S\d/i.test(trimmed)) return "rail";
  if (/^U\d/i.test(trimmed)) return "subway";
  if (/^STR\s?\d/i.test(trimmed)) return "tram";
  return null;
}

/** Resolve a single FPTF product string to a TransportMode. */
export function productToMode(product: string | undefined): TransportMode {
  if (!product) return "bus";
  return FPTF_PRODUCT_MODE[product] ?? inferModeFromProduct(product) ?? "bus";
}

/** Derive the modes served by a stop from its FPTF products bitmask map. */
export function mapProducts(products: Record<string, boolean> | undefined): TransportMode[] {
  if (!products) return ["bus"];
  const modes: TransportMode[] = [];
  for (const [key, enabled] of Object.entries(products)) {
    if (enabled) {
      const mode = FPTF_PRODUCT_MODE[key] ?? inferModeFromProduct(key) ?? "bus";
      if (!modes.includes(mode)) modes.push(mode);
    }
  }
  return modes.length ? modes : ["bus"];
}

/**
 * Phrases that announce a cancelled trip or stop: "fällt aus", "Ausfall"
 * (also "Teilausfall", "Zugausfall"), "entfällt", "fährt nicht", and
 * "cancelled"/"canceled". A bare "nicht" is not one: hints such as
 * "Fahrradmitnahme nicht möglich" use it too.
 */
const CANCELLATION_TEXT = /cancel(?:l)?ed|ausfall|fällt\s+aus|entfällt|fährt\s+nicht/i;

/** Normalize FPTF remarks array with deduplication. */
export function normalizeRemarks(raw: unknown[] | undefined): TripRemark[] | undefined {
  if (!raw?.length) return undefined;
  const seen = new Set<string>();
  const result: TripRemark[] = [];
  for (const r of raw as Array<{ type?: string; code?: string; summary?: string; text?: string }>) {
    const text = r.summary ?? r.text ?? "";
    if (!text || seen.has(text)) continue;
    seen.add(text);
    let type: TripRemark["type"] = "info";
    if (r.type === "warning") type = "warning";
    // hafas-client sets `code` to "cancelled" for HAFAS cancel icons and keeps
    // endpoint codes such as "text.realtime.journey.cancelled".
    else if (typeof r.code === "string" && /cancel/i.test(r.code)) type = "cancellation";
    else if (CANCELLATION_TEXT.test(text)) type = "cancellation";
    result.push({ text, type });
  }
  return result.length ? result : undefined;
}

/**
 * Map an FPTF `loadFactor` (hafas-client occupancy, derived
 * from DB `auslastungsmeldungen` stufe 1–4) to our `OccupancyLevel`:
 * low-to-medium → low · high → medium · very-high → high · exceptionally-high → overcrowded.
 */
export function mapFptfLoadFactor(loadFactor: string | undefined): OccupancyLevel | undefined {
  switch (loadFactor) {
    case "low-to-medium":
      return "low";
    case "high":
      return "medium";
    case "very-high":
      return "high";
    case "exceptionally-high":
      return "overcrowded";
    default:
      return undefined;
  }
}

/**
 * Normalize a raw FPTF departure object into the internal Departure type.
 *
 * @param d     Raw FPTF departure (from hafas-client or hafas-mgate)
 * @param prefix  ID prefix for this provider (e.g. "db:", "tfl:")
 */
// biome-ignore lint/suspicious/noExplicitAny: FPTF departure shape varies by provider
export function normalizeFptfDeparture(d: any, prefix: string): Departure {
  const line = d.line ?? {};
  // An operator can file a rail replacement bus under the train it stands in for;
  // its own category for the line (hafas-client's `productName`) still says "Bus".
  const isBus = inferModeFromProduct(line.productName ?? "") === "bus";
  let mode = isBus ? "bus" : productToMode(line.product);
  // Safety net: if product mapping fell through to "bus" but the line name
  // is clearly a train/subway/tram, override with the inferred mode.
  if (mode === "bus" && !isBus) {
    const nameMode = inferModeFromName(line.name ?? "");
    if (nameMode) mode = nameMode;
  }
  const scheduledAt = d.plannedWhen ?? d.when ?? new Date().toISOString();
  const delaySeconds: number | undefined = typeof d.delay === "number" ? d.delay : undefined;
  const expectedAt =
    delaySeconds !== undefined
      ? new Date(new Date(scheduledAt).getTime() + delaySeconds * 1000).toISOString()
      : undefined;
  const lineName = fptfLineName(line);
  return {
    tripId: d.tripId ? `${prefix}${d.tripId}` : "",
    route: {
      id: `${prefix}${line.id ?? line.fahrtNr ?? ""}`,
      shortName: lineName.name,
      longName: line.productName ?? line.name ?? "",
      mode,
      color: hexColorDigits(line.color?.bg),
    },
    headsign: d.direction ?? "",
    scheduledAt,
    expectedAt,
    delaySeconds,
    // hafas-client's `platform` is the current platform: the changed one when
    // the source reports a change, else the planned one.
    platform: d.platform ?? d.plannedPlatform ?? undefined,
    scheduledPlatform: d.plannedPlatform ?? undefined,
    canceled: d.cancelled ?? false,
    occupancy: mapFptfLoadFactor(d.loadFactor),
    remarks: normalizeRemarks(d.remarks),
    ...(lineName.trainNumber ? { serviceInfo: { trainNumber: lineName.trainNumber } } : {}),
    // HAFAS boards include related stops' departures, each naming its own stop.
    ...(d.stop?.id && d.stop?.name
      ? { stop: { id: `${prefix}${d.stop.id}`, name: String(d.stop.name) } }
      : {}),
  };
}
