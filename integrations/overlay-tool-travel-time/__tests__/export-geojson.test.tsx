import { expect, it } from "vitest";
import { transitIsochroneFile, transitIsochroneFilename } from "../export-geojson";

it("encodes the departure instant without characters that break filesystems", () => {
  const name = transitIsochroneFilename("2026-09-01T08:00:00.000Z");
  expect(name).toMatch(/^transit-isochrone-[\w-]+\.geojson$/);
  expect(name).not.toContain(":");
});

it("keeps the provenance in the file, so it stays self-describing", async () => {
  const collection = {
    type: "FeatureCollection",
    features: [],
    openmapx: { accuracy: "sampled", method: "motis-one-to-many-grid" },
  } as unknown as GeoJSON.FeatureCollection;

  const file = transitIsochroneFile(collection);

  expect(file.type).toBe("application/geo+json");
  expect(JSON.parse(await file.text())).toEqual(collection);
});
