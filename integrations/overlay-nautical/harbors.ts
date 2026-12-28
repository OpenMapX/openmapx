import type { OverpassResponse } from "@openmapx/core";
import { serializeContributors } from "@openmapx/integration-framework";

export type HarborType = "marina" | "fishing" | "anchorage" | "harbour";

/** What a harbour is first of all. One with a marina beside its other uses is a marina. */
export function harborType(tags: Readonly<Record<string, string>>): HarborType {
  const categories = (tags["seamark:harbour:category"] ?? "").split(";").map((c) => c.trim());
  if (tags.leisure === "marina" || categories.some((c) => c.startsWith("marina"))) return "marina";
  if (tags["seamark:type"] === "anchorage") return "anchorage";
  if (categories.includes("fishing")) return "fishing";
  return "harbour";
}

interface HarborFeature {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: {
    /** The OpenStreetMap object, such as `way/123`. */
    id: string;
    type: HarborType;
    /** Many anchorages and small marinas have none. */
    name?: string;
    _mapAttributions: string;
  };
}

export interface HarborCollection {
  type: "FeatureCollection";
  features: HarborFeature[];
  /** Set when the engine's data ends within the area, so harbours beyond it are missing. */
  partial?: true;
}

export function harborCollection(answer: OverpassResponse): HarborCollection {
  const _mapAttributions = serializeContributors(answer.contributors ?? []);
  const features: HarborFeature[] = [];
  for (const element of answer.elements) {
    const position = element.type === "node" ? element : element.center;
    if (!position) continue;
    const tags = element.tags ?? {};
    const name = tags.name ?? tags["seamark:name"];
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [position.lon, position.lat] },
      properties: {
        id: `${element.type}/${element.id}`,
        type: harborType(tags),
        ...(name ? { name } : {}),
        _mapAttributions,
      },
    });
  }
  return {
    type: "FeatureCollection",
    features,
    ...(answer.partial ? { partial: true } : {}),
  };
}

const SMALL_CRAFT = "seamark:small_craft_facility:category";

/** The tags that tell a facility, in the order in which facilities are listed. */
const FACILITY_TAGS = {
  guestBerth: { [SMALL_CRAFT]: ["visitor_berth", "visitors_mooring"], mooring: ["guest"] },
  fuel: {
    [SMALL_CRAFT]: ["fuel_station"],
    "seamark:type": ["bunker_station"],
    waterway: ["fuel"],
  },
  water: { [SMALL_CRAFT]: ["water_tap"], drinking_water: ["yes"] },
  electricity: { [SMALL_CRAFT]: ["electricity"], power_supply: ["yes"] },
  toilets: { [SMALL_CRAFT]: ["toilets"], toilets: ["yes"] },
  showers: { [SMALL_CRAFT]: ["showers"], shower: ["yes", "hot"] },
  laundry: { [SMALL_CRAFT]: ["laundrette", "launderette"] },
  sewage: {
    [SMALL_CRAFT]: ["pump-out"],
    sanitary_dump_station: ["yes", "customers", "public"],
    waterway: ["sanitary_dump_station"],
  },
  slipway: { [SMALL_CRAFT]: ["slipway"], leisure: ["slipway"] },
  crane: { [SMALL_CRAFT]: ["boat_hoist"] },
  repair: {
    [SMALL_CRAFT]: ["boatyard", "mechanics_workshop"],
    craft: ["boatbuilder"],
    waterway: ["boatyard"],
  },
  sailmaker: { [SMALL_CRAFT]: ["sailmaker"], craft: ["sailmaker"] },
  supplies: { [SMALL_CRAFT]: ["chandler"], shop: ["boat", "ship_chandler"] },
} satisfies Record<string, Record<string, readonly string[]>>;

export type HarborFacility = keyof typeof FACILITY_TAGS;

/** What boats find at a harbour, each kind once. */
export function harborFacilities({ elements }: OverpassResponse): HarborFacility[] {
  const has = (key: string, values: readonly string[]) =>
    elements.some(({ tags }) =>
      tags?.[key]?.split(";").some((value) => values.includes(value.trim())),
    );
  return (Object.keys(FACILITY_TAGS) as HarborFacility[]).filter((facility) =>
    Object.entries(FACILITY_TAGS[facility]).some(([key, values]) => has(key, values)),
  );
}
