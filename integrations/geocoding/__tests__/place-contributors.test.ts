import { fetchFixtureHttpClient } from "@openmapx/integration-framework/testing";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { afterEach, expect, it, vi } from "vitest";
import { fetchOsmBoundary, lookupByOsmRef, setPlaceLookupNominatimUrl } from "../place-lookup";

setPlaceLookupNominatimUrl(
  "https://detail.test",
  fetchFixtureHttpClient((url, init) => fetch(url, init)),
);
afterEach(() => vi.unstubAllGlobals());

it("preserves the proven underlying OSM receipt when a detail lookup produces a place", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            {
              osm_type: "node",
              osm_id: 42,
              name: "Station",
              lat: "50",
              lon: "6",
              display_name: "Station",
              address: {},
              extratags: { phone: "+49" },
            },
          ]),
        ),
    ),
  );
  const place = await lookupByOsmRef("node", "42", "osm:node/42");
  if (!place) throw new Error("no place");
  expect(place.contributors).toEqual([OPENSTREETMAP_ATTRIBUTION]);
  expect(place.contributors?.[0]).not.toBe(OPENSTREETMAP_ATTRIBUTION);
  expect(place.phone).toBe("+49");
});

it("credits the entire OSM boundary and includes remote islands in its geographic box", async () => {
  const boundary = {
    type: "MultiPolygon",
    coordinates: [
      [
        [
          [6, 50],
          [7, 50],
          [7, 51],
          [6, 50],
        ],
      ],
      [
        [
          [-68, 12],
          [-67.9, 12],
          [-68, 12.1],
          [-68, 12],
        ],
      ],
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            {
              osm_type: "relation",
              osm_id: 42,
              geojson: boundary,
            },
          ]),
        ),
    ),
  );
  const result = await fetchOsmBoundary({ ids: { osm: "relation/42" } });
  expect(result).toMatchObject({
    boundary,
    boundingBox: [-68, 12, 7, 51],
    contributors: [OPENSTREETMAP_ATTRIBUTION],
  });
  expect(result?.contributors?.[0]).not.toBe(OPENSTREETMAP_ATTRIBUTION);
});
