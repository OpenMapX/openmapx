import { osmListValues, type StationPlug, stationPlugs } from "@openmapx/core";

export type ResultAttribute =
  | { kind: "plugs"; plugs: StationPlug[] }
  | ({
      /** The OSM tag it comes from. */
      tag: string;
    } & (
      | {
          kind: "cuisine" | "speciality" | "sport";
          /** The OSM values, as `osmListValues` gives them. */
          values: string[];
        }
      | { kind: "outdoor_seating" }
      | { kind: "wheelchair_yes" | "wheelchair_designated" | "wheelchair_limited" }
    ));

/** The tags that say what a place serves, treats or offers. */
const LIST_TAGS = [
  { kind: "cuisine", tag: "cuisine" },
  { kind: "speciality", tag: "healthcare:speciality" },
  { kind: "sport", tag: "sport" },
] as const;

export function selectResultAttributes(
  tags: Record<string, string> | undefined,
): ResultAttribute[] {
  if (!tags) return [];
  const attributes: ResultAttribute[] = [];
  const plugs = stationPlugs(tags);
  if (plugs.length > 0) attributes.push({ kind: "plugs", plugs });
  for (const { kind, tag } of LIST_TAGS) {
    const values = osmListValues(kind, tags[tag]);
    if (values.length > 0) attributes.push({ kind, tag, values });
  }
  // The value may name the kind of seating, such as "terrace".
  const seating = tags.outdoor_seating?.trim().toLowerCase();
  if (seating && seating !== "no" && seating !== "unknown")
    attributes.push({ kind: "outdoor_seating", tag: "outdoor_seating" });
  const wheelchair = tags.wheelchair?.trim().toLowerCase();
  if (wheelchair === "yes" || wheelchair === "designated" || wheelchair === "limited") {
    attributes.push({ kind: `wheelchair_${wheelchair}`, tag: "wheelchair" });
  }
  return attributes.slice(0, 2);
}
