import { useImportedGeometryStore } from "@openmapx/core";
import { placesToGeoJson, placesToGpx, placesToKml } from "@openmapx/core/saved-place-export";
import { assert, expect, it } from "vitest";
import { nth } from "@/test";
import { importGeoFromFile, parseGeoFile } from "./importGeoFile";

const name = { sourceId: "names", name: "Name supplier", attributionText: "Name notice" };
const coordinates = {
  sourceId: "geometry",
  name: "Coordinate supplier",
  url: "https://geometry.example/rights",
  attributionText: 'Original <a href="https://geometry.example/license">notice</a>',
};
const place = {
  name: "A & B <Place>",
  address: "Original address",
  lat: 50,
  lng: 8,
  fieldContributors: { name: [name], address: [], lat: [coordinates], lng: [coordinates] },
};

it.each(["geojson", "gpx", "kml"] as const)(
  "round trips saved receipts through %s and projects only painted coordinates",
  (format) => {
    const text =
      format === "geojson"
        ? JSON.stringify(placesToGeoJson([place]))
        : format === "gpx"
          ? placesToGpx([place])
          : placesToKml([place]);
    const parsed = parseGeoFile(`trip.${format}`, text);
    expect(parsed?.features).toHaveLength(1);
    if (!parsed) throw new Error("File rejected");
    const feature = nth(parsed.features, 0);
    expect(feature.properties?.fieldContributors).toEqual(place.fieldContributors);
    expect(JSON.parse(feature.properties?._mapAttributions)).toEqual([coordinates]);
    expect(feature.geometry).toEqual({ type: "Point", coordinates: [8, 50] });
  },
);

it("does not trust imported map-owner metadata or malformed capture", () => {
  const features = parseGeoFile(
    "untrusted.geojson",
    JSON.stringify({
      type: "Feature",
      properties: {
        name: '<img src=x onerror="alert(1)">',
        _mapAttributions: JSON.stringify([name]),
        fieldContributors: { phone: [name] },
      },
      geometry: { type: "Point", coordinates: [8, 50] },
    }),
  )?.features;
  if (!features) throw new Error("File rejected");
  const { properties } = nth(features, 0);
  assert.exists(properties, "the imported feature has no properties");
  expect(properties._mapAttributions).toBe("[]");
  expect(properties.fieldContributors).toBeUndefined();
});

it("keeps duplicate waypoint receipts matched independently in GPX", () => {
  const second = { ...place, fieldContributors: { lat: [name], lng: [name] } };
  const parsed = parseGeoFile("duplicates.gpx", placesToGpx([place, second]));
  expect(parsed?.features.map((f) => JSON.parse(f.properties?._mapAttributions))).toEqual([
    [coordinates],
    [name],
  ]);
});

it.each([
  [" Viewpoint ", "Viewpoint"],
  [12, "12"],
  ["a".repeat(5000), "a".repeat(200)],
  [{ de: "Aussicht" }, ""],
  [null, ""],
  [undefined, ""],
])("keeps only a short plain name of a feature (%#)", (given, kept) => {
  const parsed = parseGeoFile(
    "names.geojson",
    JSON.stringify({
      type: "Feature",
      properties: { name: given },
      geometry: { type: "Point", coordinates: [8, 50] },
    }),
  );
  expect(parsed?.features[0]?.properties?.name).toBe(kept);
});

it("shows the names of a file that is not UTF-8", async () => {
  const gpx =
    '<?xml version="1.0" encoding="ISO-8859-1"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><wpt lat="50" lon="8"><name>Café Müller</name></wpt></gpx>';
  const bytes = Uint8Array.from(gpx, (char) => char.charCodeAt(0));
  expect(await importGeoFromFile(new File([bytes], "places.gpx"))).toBe(true);
  const { imported } = useImportedGeometryStore.getState();
  expect(imported?.geojson.features[0]?.properties?.name).toBe("Café Müller");
});
