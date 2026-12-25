import { type StationPlug, stationPlugs } from "@openmapx/core";

export type ResultAttribute =
  | { kind: "plugs"; plugs: StationPlug[] }
  /** The `;`-separated OSM values. */
  | { kind: "cuisine"; value: string }
  | { kind: "outdoor_seating" }
  | { kind: "wheelchair_yes" | "wheelchair_designated" | "wheelchair_limited" };

const CUISINE_PLACEHOLDERS = new Set([
  "?",
  "fixme",
  "n/a",
  "na",
  "no",
  "none",
  "not_applicable",
  "null",
  "tbd",
  "todo",
  "undefined",
  "unknown",
  "yes",
]);

export function selectResultAttributes(
  tags: Record<string, string> | undefined,
): ResultAttribute[] {
  if (!tags) return [];
  const attributes: ResultAttribute[] = [];
  const plugs = stationPlugs(tags);
  if (plugs.length > 0) attributes.push({ kind: "plugs", plugs });
  const cuisine = tags.cuisine
    ?.split(";")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && !CUISINE_PLACEHOLDERS.has(part));
  if (cuisine?.length) attributes.push({ kind: "cuisine", value: cuisine.join(";") });
  // The value may name the kind of seating, such as "terrace".
  const seating = tags.outdoor_seating?.trim().toLowerCase();
  if (seating && seating !== "no" && seating !== "unknown")
    attributes.push({ kind: "outdoor_seating" });
  const wheelchair = tags.wheelchair?.trim().toLowerCase();
  if (wheelchair === "yes" || wheelchair === "designated" || wheelchair === "limited") {
    attributes.push({ kind: `wheelchair_${wheelchair}` });
  }
  return attributes.slice(0, 2);
}
