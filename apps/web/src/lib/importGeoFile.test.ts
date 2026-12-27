import { useImportedGeometryStore } from "@openmapx/core";
import { placesToGeoJson, placesToGpx, placesToKml } from "@openmapx/core/saved-place-export";
import { gpx as toGeoJsonGpx } from "@tmcw/togeojson";
import { assert, describe, expect, it, vi } from "vitest";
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
  expect(await importGeoFromFile(new File([bytes], "places.gpx"))).toBeNull();
  const { imported } = useImportedGeometryStore.getState();
  expect(imported?.geojson.features[0]?.properties?.name).toBe("Café Müller");
});

it("opens a long recording without the readings of its points, and explains a refusal", async () => {
  const point =
    '<trkpt lat="50" lon="8"><ele>120</ele><time>2026-07-01T08:00:00Z</time><extensions><hr>128</hr></extensions></trkpt>';
  const recording = (points: number) =>
    new File(
      [
        `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Day</name><trkseg>${point.repeat(points)}</trkseg></trk></gpx>`,
      ],
      "day.gpx",
    );
  expect(await importGeoFromFile(recording(3))).toBeNull();
  const { imported } = useImportedGeometryStore.getState();
  expect(imported?.geojson.features).toMatchObject([
    { geometry: { coordinates: Array(3).fill([8, 50, 120]) } },
  ]);
  expect(imported?.geojson.features[0]?.properties).not.toHaveProperty("coordinateProperties");

  const file = recording(3);
  const size = vi.spyOn(file, "size", "get").mockReturnValue(50 * 1024 * 1024);
  expect(await importGeoFromFile(file)).toBeNull();
  size.mockReturnValue(50 * 1024 * 1024 + 1);
  expect(await importGeoFromFile(file)).toBe("importTooLarge");
  expect(await importGeoFromFile(new File(["{"], "broken.geojson"))).toBe("importFailed");
});

describe("GPX waypoint capture matching parity and edge cases", () => {
  const xmlEscape = (text: string) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const capA = JSON.stringify({ lat: [coordinates], lng: [coordinates] });
  const capB = JSON.stringify({ lat: [name], lng: [name] });
  const capAXml = xmlEscape(capA);
  const capBXml = xmlEscape(capB);

  it("fast-skips standard GPX files without OpenMapX fieldContributors", () => {
    const gpx =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">' +
      '<wpt lat="50.1" lon="8.1"><name>Alpha</name></wpt>' +
      '<wpt lat="50.2" lon="8.2"></wpt>' +
      '<trk><name>Run</name><trkseg><trkpt lat="50.1" lon="8.1"/><trkpt lat="50.2" lon="8.2"/></trkseg></trk>' +
      "</gpx>";
    const parsed = parseGeoFile("standard.gpx", gpx);
    expect(parsed?.features).toHaveLength(3);
    expect(parsed?.features.every((f) => f.properties?.fieldContributors === undefined)).toBe(true);
  });

  it("ignores fieldContributors elements outside wpt elements", () => {
    const gpx =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:omx="https://openmapx.org/ns/saved-place/1">' +
      `<metadata><extensions><omx:fieldContributors>${capAXml}</omx:fieldContributors></extensions></metadata>` +
      '<wpt lat="50" lon="8"><name>Spot</name></wpt>' +
      "</gpx>";
    const parsed = parseGeoFile("meta-only.gpx", gpx);
    expect(parsed?.features).toHaveLength(1);
    expect(parsed?.features[0]?.properties?.fieldContributors).toBeUndefined();
  });

  it("preserves FIFO matching for duplicate (lng, lat, name) waypoints with mixed captures", () => {
    const gpx =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:omx="https://openmapx.org/ns/saved-place/1">' +
      '<wpt lat="50" lon="8"><name>Same</name></wpt>' +
      `<wpt lat="50" lon="8"><name>Same</name><extensions><omx:fieldContributors>${capAXml}</omx:fieldContributors></extensions></wpt>` +
      '<wpt lat="50" lon="8"><name>Same</name></wpt>' +
      `<wpt lat="50" lon="8"><name>Same</name><extensions><omx:fieldContributors>${capBXml}</omx:fieldContributors></extensions></wpt>` +
      "</gpx>";
    const parsed = parseGeoFile("mixed-dups.gpx", gpx);
    expect(parsed?.features.map((f) => JSON.parse(f.properties?._mapAttributions))).toEqual([
      [],
      [coordinates],
      [],
      [name],
    ]);
  });

  it("handles negative zero, missing/empty names, NaN wpt coords, and duplicate tags inside a wpt", () => {
    const gpx =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:omx="https://openmapx.org/ns/saved-place/1">' +
      '<wpt lat="not-a-number" lon="8"><name>Broken</name></wpt>' +
      `<wpt lat="-0" lon="-0"><extensions><omx:fieldContributors>${capAXml}</omx:fieldContributors><omx:fieldContributors>${capBXml}</omx:fieldContributors></extensions></wpt>` +
      `<wpt lat="50" lon="8"><name></name><extensions><omx:fieldContributors>${capBXml}</omx:fieldContributors></extensions></wpt>` +
      `<wpt lat="51" lon="9"><name>First</name><name>Second</name><extensions><omx:fieldContributors>${capAXml}</omx:fieldContributors></extensions></wpt>` +
      "</gpx>";
    const parsed = parseGeoFile("edge-cases.gpx", gpx);
    expect(parsed?.features).toHaveLength(3);
    expect(parsed?.features.map((f) => JSON.parse(f.properties?._mapAttributions))).toEqual([
      [coordinates],
      [name],
      [coordinates],
    ]);
  });

  it("matches the original linear findIndex+splice algorithm across randomized multi-seed GPX files", () => {
    /** Reference matching using the original O(W^2) findIndex + splice logic. */
    function referenceMatchCaptures(xml: string): (string | null | undefined)[] {
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      const features = toGeoJsonGpx(doc).features.filter(
        (f): f is GeoJSON.Feature => f.geometry != null,
      );
      const waypoints = Array.from(
        doc.getElementsByTagNameNS("http://www.topografix.com/GPX/1/1", "wpt"),
      );
      const candidates = waypoints.map((wpt) => ({
        lat: Number(wpt.getAttribute("lat")),
        lng: Number(wpt.getAttribute("lon")),
        name: wpt.getElementsByTagNameNS("http://www.topografix.com/GPX/1/1", "name")[0]
          ?.textContent,
        capture: wpt.getElementsByTagNameNS(
          "https://openmapx.org/ns/saved-place/1",
          "fieldContributors",
        )[0]?.textContent,
      }));
      const out: (string | null | undefined)[] = [];
      for (const feature of features) {
        if (feature.geometry.type !== "Point") {
          out.push(undefined);
          continue;
        }
        const index = candidates.findIndex(
          (wpt) =>
            wpt.lng === (feature.geometry as GeoJSON.Point).coordinates[0] &&
            wpt.lat === (feature.geometry as GeoJSON.Point).coordinates[1] &&
            (wpt.name ?? "") === (feature.properties?.name ?? ""),
        );
        if (index < 0) {
          out.push(undefined);
          continue;
        }
        const [wpt] = candidates.splice(index, 1);
        out.push(wpt?.capture);
      }
      return out;
    }

    function prng(seed: number): () => number {
      let a = seed;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    const capturesXml = [capAXml, capBXml];
    for (const seed of [17, 42, 99, 256, 777]) {
      const rand = prng(seed);
      const count = 40 + Math.floor(rand() * 40);
      const parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:omx="https://openmapx.org/ns/saved-place/1">',
      ];
      for (let i = 0; i < count; i++) {
        // Concentrate coordinates into a small pool to force many duplicate clusters.
        const bucket = Math.floor(rand() * 8);
        const lat = bucket === 0 ? "-0" : (50 + bucket * 0.01).toFixed(2);
        const lon = bucket === 0 ? "-0" : (8 + (bucket % 3) * 0.01).toFixed(2);
        const nameRoll = rand();
        const nameXml =
          nameRoll < 0.25
            ? ""
            : nameRoll < 0.4
              ? "<name></name>"
              : nameRoll < 0.55
                ? `<name xmlns="">UnNs ${bucket}</name>`
                : `<name>Place ${bucket}</name>`;
        const capRoll = rand();
        const extXml =
          capRoll < 0.5
            ? ""
            : `<extensions><omx:fieldContributors>${nth(capturesXml, capRoll < 0.75 ? 0 : 1)}</omx:fieldContributors></extensions>`;
        parts.push(`<wpt lat="${lat}" lon="${lon}">${nameXml}${extXml}</wpt>`);
      }
      parts.push(
        '<trk><name>Track</name><trkseg><trkpt lat="50" lon="8"/><trkpt lat="50.1" lon="8.1"/></trkseg></trk>',
        "</gpx>",
      );
      const xml = parts.join("");
      const parsed = parseGeoFile(`seed-${seed}.gpx`, xml);
      expect(parsed).not.toBeNull();
      if (!parsed) continue;
      const expectedRaw = referenceMatchCaptures(xml);
      expect(parsed.features).toHaveLength(expectedRaw.length);
      parsed.features.forEach((feature, idx) => {
        const expected = expectedRaw[idx];
        const actual = feature.properties?.fieldContributors;
        if (expected === undefined) {
          expect(actual).toBeUndefined();
        } else {
          expect(JSON.stringify(actual)).toBe(expected);
        }
      });
    }
  });
});
