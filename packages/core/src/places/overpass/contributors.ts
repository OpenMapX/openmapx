import { type Attribution, OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { publicOverpassHost } from "./fallback";

const OSM_CREDIT =
  '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';

/**
 * The supplier of an answer, by the host that sent it: the two public
 * instances under the source IDs every integration that can reach them
 * declares (`overpass`, `overpass-kumi`), any self-hosted engine as
 * OpenStreetMap. Captured before the request, never read from upstream JSON.
 */
export function overpassContributors(url: string): readonly Attribution[] {
  const host = publicOverpassHost(url);
  if (host === "overpass-api.de") {
    return [
      {
        ...OPENSTREETMAP_ATTRIBUTION,
        sourceId: "overpass",
        name: "OpenStreetMap (Overpass)",
        url: "https://overpass-api.de/",
        attributionText: OSM_CREDIT,
      },
    ];
  }
  if (host === "overpass.kumi.systems") {
    return [
      {
        ...OPENSTREETMAP_ATTRIBUTION,
        sourceId: "overpass-kumi",
        name: "Overpass API (Kumi Systems mirror)",
        url: "https://kumi.systems/en/",
        attributionText: OSM_CREDIT,
      },
    ];
  }
  return [OPENSTREETMAP_ATTRIBUTION];
}
