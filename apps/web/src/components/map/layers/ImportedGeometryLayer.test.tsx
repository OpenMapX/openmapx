import { useImportedGeometryStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import type { MapGeoJSONFeature } from "maplibre-gl";
import { afterEach, expect, it, vi } from "vitest";
import { layerRegistrations } from "@/integration-api/map/layerStack";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { parseGeoFile } from "@/lib/importGeoFile";
import { createFakeMap } from "@/test";
import { ImportedGeometryLayer } from "./ImportedGeometryLayer";

const fake = createFakeMap({ styleLoaded: true });
const mapRef = { current: fake.map };
const fitBounds = vi.fn();
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, fitBounds, mapReady: true, styleVersion: 0 }),
}));
it("does not republish or reframe an import on 100 style events and restores a replaced source", () => {
  const imported = {
    name: "line",
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [8, 50],
              [9, 51],
            ],
          },
        },
      ],
    },
  };
  useImportedGeometryStore.setState({ imported: imported as never });
  const view = render(<ImportedGeometryLayer />);
  act(() => {
    for (let i = 0; i < 100; i++) fake.emit("styledata");
  });
  expect(fake.state.counts.setData.get("imported-geometry-source") ?? 0).toBe(0);
  expect(fitBounds).toHaveBeenCalledTimes(1);
  act(() => {
    fake.map.setStyle({} as never);
  });
  expect(fake.state.sources.get("imported-geometry-source")?.data).toEqual(imported.geojson);
  expect(fitBounds).toHaveBeenCalledTimes(1);
  act(() => {
    useImportedGeometryStore.setState({ imported: null });
  });
  expect(fake.state.sources.has("imported-geometry-source")).toBe(false);
  view.unmount();
});

it("keeps a track and its waypoint together across the date line, including reversed arrows", () => {
  const geojson = parseGeoFile(
    "crossing.gpx",
    `<gpx xmlns="http://www.topografix.com/GPX/1/1">
      <wpt lat="51" lon="-179.75"><name>Finish</name></wpt>
      <trk><trkseg>
        <trkpt lat="50" lon="179.75"><ele>30</ele></trkpt>
        <trkpt lat="51" lon="-179.75"><ele>60</ele></trkpt>
      </trkseg></trk>
    </gpx>`,
  );
  const track = geojson?.features.find((f) => f.geometry.type === "LineString");
  if (!geojson || !track) throw new Error("Missing track");
  const { setImported, reverse } = useImportedGeometryStore.getState();
  setImported({ name: "crossing.gpx", geojson });
  fitBounds.mockClear();
  const view = render(<ImportedGeometryLayer />);
  const line = [
    [179.75, 50, 30],
    [180.25, 51, 60],
  ];
  expect(fitBounds).toHaveBeenCalledWith(
    [
      [179.75, 50],
      [180.25, 51],
    ],
    60,
  );
  expect(fake.state.sources.get("imported-geometry-source")?.data).toMatchObject({
    features: expect.arrayContaining([
      expect.objectContaining({ geometry: { type: "LineString", coordinates: line } }),
      expect.objectContaining({
        geometry: { type: "Point", coordinates: [180.25, 51] },
        properties: expect.objectContaining({ name: "Finish" }),
      }),
    ]),
  });
  const arrows = () => fake.state.sources.get("imported-geometry-track-source")?.data;
  expect(arrows()).toMatchObject({ features: [{ geometry: { coordinates: [line] } }] });
  act(() => reverse(track));
  expect(arrows()).toMatchObject({
    features: [{ geometry: { coordinates: [line.toReversed()] } }],
  });
  expect(fitBounds).toHaveBeenCalledTimes(1);
  expect(track.geometry).toMatchObject({
    coordinates: [
      [179.75, 50, 30],
      [-179.75, 51, 60],
    ],
  });
  view.unmount();
});

it("turns the arrows of a reversed track round without moving the map", () => {
  const coordinates = [
    [8, 50],
    [9, 51],
  ];
  const feature: GeoJSON.Feature = {
    type: "Feature",
    properties: {},
    geometry: { type: "LineString", coordinates },
  };
  const { setImported, reverse } = useImportedGeometryStore.getState();
  setImported({ name: "line", geojson: { type: "FeatureCollection", features: [feature] } });
  const view = render(<ImportedGeometryLayer />);
  fitBounds.mockClear();
  const arrows = () => fake.state.sources.get("imported-geometry-track-source")?.data;
  expect(arrows()).toMatchObject({ features: [{ geometry: { coordinates: [coordinates] } }] });
  act(() => reverse(feature));
  const isDrawnTurned = () => {
    expect(arrows()).toMatchObject({
      features: [{ geometry: { coordinates: [coordinates.toReversed()] } }],
    });
    expect(fake.map.getLayer("imported-geometry-arrow")).toMatchObject({
      source: "imported-geometry-track-source",
      // Turned upright like a name, the arrows would point the other way on half the tracks.
      layout: { "symbol-placement": "line", "text-keep-upright": false },
    });
  };
  isDrawnTurned();
  act(() => {
    fake.map.setStyle({} as never);
  });
  isDrawnTurned();
  expect(fitBounds).not.toHaveBeenCalled();
  view.unmount();
});

afterEach(() => vi.useRealTimers());
it("credits imported coordinates and names only while they are painted", () => {
  vi.useFakeTimers();
  useMapAttributionStore.setState({ byLayer: {} });
  const receipt = { sourceId: "import", name: "Original imported geometry" };
  const name = { sourceId: "name", name: "Supplied name" };
  const geojson = parseGeoFile(
    "saved.geojson",
    JSON.stringify({
      type: "Feature",
      properties: { name: "Place", fieldContributors: { name: [name], lat: [receipt], lng: [] } },
      geometry: { type: "Point", coordinates: [8, 50] },
    }),
  );
  if (!geojson) throw new Error("Import rejected");
  useImportedGeometryStore.setState({ imported: { name: "saved.geojson", geojson } });
  const view = render(<ImportedGeometryLayer />);
  fake.setRenderedFeatures("imported-geometry-point", geojson.features as MapGeoJSONFeature[]);
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  const html = () =>
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .join(" ");
  expect(html()).toContain("Original imported geometry");
  expect(html()).not.toContain("Supplied name");
  fake.setRenderedFeatures(
    "imported-geometry-label",
    geojson.features.map((feature) => ({
      ...feature,
      layer: { id: "imported-geometry-label", type: "symbol", layout: { "text-field": "Place" } },
    })) as MapGeoJSONFeature[],
  );
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(html()).toContain("Supplied name");
  view.unmount();
  expect(html()).toBe("");
  expect(fake.state.sources.has("imported-geometry-source")).toBe(false);
  useImportedGeometryStore.setState({ imported: null });
});

it("names imported points above the basemap's own icons and labels", () => {
  const geojson = parseGeoFile(
    "hike.gpx",
    `<gpx xmlns="http://www.topografix.com/GPX/1/1"><wpt lat="50" lon="8"><name>Viewpoint</name></wpt></gpx>`,
  );
  if (!geojson) throw new Error("Import rejected");
  useImportedGeometryStore.setState({ imported: { name: "hike.gpx", geojson } });
  const view = render(<ImportedGeometryLayer />);
  expect(geojson.features[0]?.properties?.name).toBe("Viewpoint");
  expect(fake.map.getLayer("imported-geometry-label")).toMatchObject({
    layout: { "text-field": ["get", "name"] },
  });
  for (const id of ["imported-geometry-point", "imported-geometry-label"])
    expect(layerRegistrations().find((layer) => layer.id === id)?.slot).toBe("route-markers");
  view.unmount();
  useImportedGeometryStore.setState({ imported: null });
});
