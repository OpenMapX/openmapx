import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractSearchPlaces,
  featureToSearchPlace,
  type SearchPlaceRecord,
} from "../../src/jobs/search-index/extract.js";
import { stubCommands } from "../helpers/stub-commands.js";

describe("featureToSearchPlace", () => {
  it("maps an eligible point and its terms", () => {
    const place = featureToSearchPlace({
      type: "Feature",
      id: "n42",
      geometry: { type: "Point", coordinates: [13.4, 52.5] },
      properties: { name: "Berlin Brandenburg Airport", aeroway: "aerodrome", iata: "BER" },
    });
    expect(place).toEqual(
      expect.objectContaining({ osmType: "node", osmId: "42", lat: 52.5, lng: 13.4 }),
    );
    expect(place?.terms).toContainEqual(
      expect.objectContaining({ displayValue: "BER", kind: "authoritative_code" }),
    );
  });

  it("rejects invalid coordinates and ineligible features", () => {
    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n1",
        geometry: { type: "Point", coordinates: [181, 52] },
        properties: { name: "Invalid", place: "city" },
      }),
    ).toBeNull();
    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "w2",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: { name: "House", building: "yes" },
      }),
    ).toBeNull();
  });

  it("preserves exact parity for non-string properties, null properties, polygons, and @-tags", () => {
    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n1",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: { name: 123, place: "city" },
      }),
    ).toBeNull();

    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n2",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: { name: "Numeric Place", place: 42 },
      }),
    ).toBeNull();

    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n3",
        geometry: { type: "Point", coordinates: [13, 52] },
      }),
    ).toBeNull();

    const poly = featureToSearchPlace({
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [13.4, 52.5],
            [13.41, 52.5],
            [13.41, 52.51],
            [13.4, 52.51],
          ],
        ],
      },
      properties: {
        "@type": "way",
        "@id": -77,
        name: "  Central Park  ",
        leisure: "park",
        levels: 3,
        flag: true,
        empty: null,
      },
    });
    expect(poly).toMatchObject({
      osmType: "way",
      osmId: "-77",
      name: "Central Park",
      category: "leisure/park",
      tags: { name: "  Central Park  ", leisure: "park" },
    });
    expect(poly?.lat).toBeCloseTo(52.505, 6);
    expect(poly?.lng).toBeCloseTo(13.405, 6);
  });

  it("ignores inherited prototype and non-enumerable properties", () => {
    const proto = { name: "Inherited Name", place: "city", short_name: "IN" };
    const inheritedName = Object.assign(Object.create(proto) as Record<string, unknown>, {
      place: "city",
    });
    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n10",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: inheritedName,
      }),
    ).toBeNull();

    const inheritedCategory = Object.assign(Object.create(proto) as Record<string, unknown>, {
      name: "Own Name Only",
      building: "yes",
    });
    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n11",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: inheritedCategory,
      }),
    ).toBeNull();

    const nonEnumerableName: Record<string, unknown> = { place: "city" };
    Object.defineProperty(nonEnumerableName, "name", {
      value: "Hidden Name",
      enumerable: false,
    });
    expect(
      featureToSearchPlace({
        type: "Feature",
        id: "n12",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: nonEnumerableName,
      }),
    ).toBeNull();
  });
});

it("retains named cafes without inventing alias terms", () => {
  expect(
    featureToSearchPlace({
      type: "Feature",
      id: "n999",
      geometry: { type: "Point", coordinates: [139.7, 35.7] },
      properties: { name: "喫茶店", amenity: "cafe" },
    }),
  ).toMatchObject({ osmId: "999", name: "喫茶店", terms: [] });
});

describe("extractSearchPlaces", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function extract(exportScript: string, batches: SearchPlaceRecord[][]) {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-search-extract-"));
    dirs.push(dataDir);
    stubCommands(dataDir, { osmium: `[ "$1" = export ] || exit 0\n${exportScript}` });
    return extractSearchPlaces({
      dataDir,
      region: "europe/monaco",
      onBatch: async (records) => {
        batches.push(records);
      },
    });
  }
  const city = JSON.stringify({
    type: "Feature",
    id: "n1",
    geometry: { type: "Point", coordinates: [7.42, 43.73] },
    properties: { name: "Monaco", place: "city" },
  });

  it("passes on the searchable features of an export", async () => {
    const batches: SearchPlaceRecord[][] = [];
    await expect(extract(`printf '%s\\n' '${city}' '{}'`, batches)).resolves.toEqual({
      emitted: 2,
      extracted: 1,
    });
    expect(batches.flat().map((record) => record.name)).toEqual(["Monaco"]);
  });

  it("fails when the export fails part way", async () => {
    await expect(extract(`printf '%s\\n' '${city}'; exit 1`, [])).rejects.toThrow(/exit code 1/);
  });
});
