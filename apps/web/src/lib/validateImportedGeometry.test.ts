import { assert, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { parseGeoFile } from "./importGeoFile";
import { ImportTooLargeError } from "./validateImportedGeometry";

describe("bounded geographic imports", () => {
  it.each([
    { type: "Bogus", coordinates: [8, 50] },
    { type: "Point", coordinates: [181, 50] },
    { type: "Point", coordinates: [8, 91] },
    { type: "Point", coordinates: [null, 50] },
    { type: "LineString", coordinates: [[8, 50]] },
  ])("rejects invalid geometry %j", (geometry) => {
    expect(parseGeoFile("shared.geojson", JSON.stringify(geometry))).toBeNull();
  });
  it("rejects deep collections and JSON nesting before parsing", () => {
    let geometry: unknown = { type: "Point", coordinates: [8, 50] };
    for (let i = 0; i < 10; i++) geometry = { type: "GeometryCollection", geometries: [geometry] };
    expect(parseGeoFile("shared.geojson", JSON.stringify(geometry))).toBeNull();
    const nested = (depth: number) =>
      `{"type":"Feature","geometry":{"type":"Point","coordinates":[8,50]},"properties":{"a":${"[".repeat(depth)}${"]".repeat(depth)}}}`;
    expect(parseGeoFile("shared.json", nested(60))?.features).toHaveLength(1);
    expect(parseGeoFile("shared.json", nested(1000))).toBeNull();
  });
  it("tells more than the map can show from a file it cannot read", () => {
    const parse = (geometry: GeoJSON.Geometry, count: number) =>
      parseGeoFile(
        "shared.json",
        JSON.stringify({
          type: "FeatureCollection",
          features: Array(count).fill({ type: "Feature", properties: {}, geometry }),
        }),
      );
    const point: GeoJSON.Point = { type: "Point", coordinates: [8, 50] };
    const track = (length: number): GeoJSON.LineString => ({
      type: "LineString",
      coordinates: Array.from({ length }, () => [8, 50]),
    });
    expect(parse(point, 10_000)?.features).toHaveLength(10_000);
    expect(() => parse(point, 10_001)).toThrow(ImportTooLargeError);
    expect(parse(track(50_000), 2)?.features).toHaveLength(2);
    expect(() => parse(track(50_001), 2)).toThrow(ImportTooLargeError);
  });
  it("rejects XML declarations before invoking DOMParser", () => {
    const parser = vi.spyOn(globalThis, "DOMParser");
    try {
      expect(
        parseGeoFile("route.gpx", '<!DOCTYPE gpx [<!ENTITY x "a">]><gpx>&x;</gpx>'),
      ).toBeNull();
      expect(parseGeoFile("route.kml", '<!ENTITY x SYSTEM "https://example.com/">')).toBeNull();
      expect(parser).not.toHaveBeenCalled();
    } finally {
      parser.mockRestore();
    }
  });
  it("keeps ordinary browser .json and drops remote/executable KML metadata", () => {
    const parsed = parseGeoFile(
      "shared.json",
      JSON.stringify({ type: "Point", coordinates: [8, 50] }),
    );
    expect(parsed?.features).toHaveLength(1);
    const kml =
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><description><![CDATA[<img src="https://tracking.example/">]]></description><Point><coordinates>8,50</coordinates></Point></Placemark></kml>';
    const features = parseGeoFile("shared.kml", kml)?.features;
    assert.isDefined(features, "the KML file was rejected");
    const { properties } = nth(features, 0);
    expect(properties).not.toHaveProperty("description");
  });
});
