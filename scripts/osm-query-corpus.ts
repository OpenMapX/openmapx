import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildNeighborhoodsQuery } from "../apps/api/src/services/neighborhoods/query.ts";
import {
  buildWinterSportsAreaQuery,
  buildWinterSportsQuery,
} from "../apps/api/src/services/winter-sports/query.ts";
import { buildOsmFilterLookupQuery } from "../integrations/geocoding/place-lookup-query.ts";
import { buildRouteGeometryQuery } from "../integrations/overlay-hiking/query.ts";
import {
  buildHarborFacilitiesQuery,
  buildHarborsQuery,
} from "../integrations/overlay-nautical/query.ts";
import { buildJunctionsQuery } from "../integrations/routing/junctions-query.ts";
import { buildLandmarksQuery } from "../integrations/routing/landmarks-query.ts";
import { buildNavigationAlertsQuery } from "../integrations/routing/navigation-alerts.ts";
import { buildStopAreaQuery } from "../integrations/transit/stop-area-query.ts";
import { buildStopPositionQuery } from "../integrations/transit-overpass/query.ts";
import {
  buildCategoryQuery,
  buildCategoryWithAttributesQuery,
  buildPresetQuery,
  buildTextQuery,
} from "../packages/core/src/places/overpass.service.ts";
import { buildFilterQuery } from "../packages/core/src/places/overpassFilter.ts";

/** Fixed inputs in the Kaarst / Neuss fixture extract (6.60,51.16,6.80,51.24). */
export function buildOsmQueryCorpus(): Array<{ id: string; caller: string; ql: string }> {
  const bbox = { south: 51.16, west: 6.6, north: 51.24, east: 6.8 };
  const filters = [{ key: "amenity", value: "fuel" }];
  const bounds = [bbox.south, bbox.west, bbox.north, bbox.east] as const;
  return [
    {
      id: "poi-category",
      caller: "packages/core/src/places/overpass.service.ts",
      ql: buildCategoryQuery(filters, bbox),
    },
    {
      id: "poi-preset",
      caller: "packages/core/src/places/overpass.service.ts",
      ql: buildPresetQuery({ amenity: "fuel", brand: "*" }, bbox),
    },
    {
      id: "poi-preset-list",
      caller: "packages/core/src/places/overpass.service.ts",
      ql: buildPresetQuery({ amenity: "restaurant", cuisine: "italian" }, bbox),
    },
    {
      id: "poi-text",
      caller: "packages/core/src/places/overpass.service.ts",
      ql: buildTextQuery("Aral", bbox),
    },
    {
      id: "poi-text-punctuation",
      caller: "packages/core/src/places/overpass.service.ts",
      ql: buildTextQuery("Neuss (Hbf.)", bbox),
    },
    {
      id: "poi-attributes",
      caller: "packages/core/src/places/overpass.service.ts",
      ql: buildCategoryWithAttributesQuery(filters, { wheelchair: "yes" }, bbox),
    },
    {
      id: "poi-filter",
      caller: "packages/core/src/places/overpassFilter.ts",
      ql: buildFilterQuery(
        {
          selectors: [{ tags: [{ key: "amenity", value: "fuel" }] }],
          require: [
            { key: "brand", op: "exists" },
            { key: "name", op: "~", value: "Aral|Shell" },
          ],
          exclude: [
            { key: "disused", op: "exists" },
            { key: "access", op: "~", value: "private|no" },
            { key: "wheelchair", value: "no" },
          ],
          elementTypes: ["node", "way", "relation"],
        },
        bbox,
      ),
    },
    {
      id: "transit-overpass",
      caller: "integrations/transit-overpass/provider.ts",
      ql: buildStopPositionQuery([bbox.west, bbox.south, bbox.east, bbox.north]),
    },
    {
      id: "alerts",
      caller: "integrations/routing/navigation-alerts.ts",
      ql: buildNavigationAlertsQuery({ south: 51.168, west: 6.743, north: 51.1695, east: 6.745 }),
    },
    {
      id: "junctions",
      caller: "integrations/routing/junctions.ts",
      ql: buildJunctionsQuery([
        {
          // A57 ramp, OSM way 4644399 (destination Köln).
          lat: 51.1824885,
          lng: 6.7108419,
          bearing: 225,
          trace: [
            [6.7108419, 51.1824885],
            [6.7106545, 51.1823627],
            [6.710537, 51.1822608],
          ],
        },
      ]),
    },
    {
      id: "landmarks",
      caller: "integrations/routing/navigation-landmarks.ts",
      ql: buildLandmarksQuery([{ lat: 51.1985, lon: 6.6925 }]),
    },
    {
      id: "stop-area",
      caller: "integrations/transit/stop-area.ts",
      ql: buildStopAreaQuery({
        stopId: "fixture-stop",
        lat: 51.2,
        lng: 6.7,
        name: "Fixture stop",
        mode: "rail",
      }),
    },
    {
      id: "place-lookup",
      caller: "integrations/geocoding/place-lookup.ts",
      ql: buildOsmFilterLookupQuery(51.2009864, 6.7631954, filters),
    },
    // osmium getid area.osm.pbf r899188: route=hiking, Neusserfurth Rundweg A3.
    {
      id: "hiking",
      caller: "integrations/overlay-hiking/overpass-geometry.ts",
      ql: buildRouteGeometryQuery(899188),
    },
    {
      id: "nautical-harbours",
      caller: "integrations/overlay-nautical/index.ts",
      ql: buildHarborsQuery(bbox),
    },
    {
      id: "nautical",
      caller: "integrations/overlay-nautical/index.ts",
      ql: buildHarborFacilitiesQuery(51.2, 6.7),
    },
    {
      id: "neighborhoods",
      caller: "apps/api/src/services/neighborhoods/index.ts",
      ql: buildNeighborhoodsQuery(...bounds),
    },
    {
      id: "winter-sports",
      caller: "apps/api/src/services/winter-sports/overpass.ts",
      ql: buildWinterSportsQuery(...bounds),
    },
    // The fixture extract has no winter-sports areas: this entry proves parsing only.
    {
      id: "winter-sports-areas",
      caller: "apps/api/src/services/winter-sports/overpass.ts",
      ql: buildWinterSportsAreaQuery(...bounds),
    },
  ];
}

function main(): void {
  const path = new URL("./osm-query-corpus.json", import.meta.url);
  const corpus = buildOsmQueryCorpus();
  if (process.argv[2] === "--write") {
    writeFileSync(path, `${JSON.stringify(corpus, null, 2)}\n`);
  } else if (process.argv[2] === "--check") {
    if (!isDeepStrictEqual(JSON.parse(readFileSync(path, "utf8")), corpus)) {
      throw new Error(
        "OSM query corpus is stale; run pnpm -C scripts exec tsx osm-query-corpus.ts --write",
      );
    }
  } else {
    throw new Error("Usage: pnpm -C scripts exec tsx osm-query-corpus.ts --write | --check");
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
