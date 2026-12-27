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
