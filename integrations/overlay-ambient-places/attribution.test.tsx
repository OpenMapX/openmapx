import {
  type AmbientPlace,
  ambientIdentityKeys,
  ambientPlaceContributors,
  ambientPlaceFromTile,
} from "@openmapx/core/ambient-places";
import { contributorsForRecordFields } from "@openmapx/mobility-core/contributors";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { MapGeoJSONFeature } from "maplibre-gl";
import { afterEach, expect, it, vi } from "vitest";
import { ambientBasemapKey } from "@/integration-api/map/ambientPlaces";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { createFakeMap, renderedFeature } from "@/test";
import {
  AMBIENT_LABEL_LAYER,
  AMBIENT_LANDMARK_LAYER,
  AmbientPlacesLayer,
  ambientFeatureContributorKey,
  resolveAmbientFeatureContributors,
} from "./map-layer";

const fake = createFakeMap({ zoom: 16, styleLoaded: true });
const mapRef = { current: fake.map };
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://fixture" }),
}));
vi.mock("@/lib/useExploreReachResults", () => {
  const result = { filtered: [] };
  return { useExploreReachResults: () => result };
});
vi.mock("next-intl", () => ({ useLocale: () => "de" }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fake.state.renderedFeatures.clear();
  fake.state.layers.clear();
  fake.state.sources.clear();
  fake.state.handlers.clear();
  fake.state.zoom = 16;
  useMapAttributionStore.setState({ byLayer: {} });
});
const credits = () =>
  Object.values(useMapAttributionStore.getState().byLayer)
    .flat()
    .map((entry) => entry.fullHtml)
    .join(" ");
const now = new Date().toISOString();
const publication = {
  version: 1 as const,
  policyVersion: 1,
  generation: "11111111-1111-4111-8111-111111111111",
  publishedAt: now,
  region: { name: "Neuss", bounds: [6.58, 50.89, 7.07, 51.31] as [number, number, number, number] },
  placeCount: 1,
  enabled: true,
  sources: {
    osm: { region: "germany", epoch: "one", publishedAt: now, count: 1 },
    overture: { region: "germany", release: "2026-10-01.0", publishedAt: now, count: 1 },
  },
};
function feature(): MapGeoJSONFeature {
  return renderedFeature({
    type: "Feature",
    source: "ambient-places-source",
    sourceLayer: "ambient_places",
    geometry: { type: "Point", coordinates: [6.7, 51.2] },
    properties: {
      id: "overture:fixture",
      gers_id: "fixture",
      name: "Cafe",
      name_de: "Kaffee",
      category: "cafe",
      min_zoom: 15,
      sources: "overture",
      format_version: 1,
      _mapAttributions: JSON.stringify([
        { sourceId: "meta-places", name: "Hidden name source" },
        { sourceId: "microsoft-places", name: "Captured German name" },
      ]),
      field_contributors: JSON.stringify({
        name: [{ sourceId: "meta-places", name: "Hidden name source" }],
        "names.de": [{ sourceId: "microsoft-places", name: "Captured German name" }],
        gersId: [{ sourceId: "overture", name: "Captured Overture" }],
      }),
    },
    layer: {
      id: AMBIENT_LABEL_LAYER,
      type: "symbol",
      layout: { "text-field": "Kaffee", "text-size": 12 },
      paint: { "text-opacity": 1 },
    },
  });
}
function start() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ manifest: publication }) })),
  );
  return render(<AmbientPlacesLayer />);
}
it("credits the actual placed locale, and removes credits for unrendered and hidden content", async () => {
  const view = start();
  await waitFor(() => expect(fake.map.getLayer(AMBIENT_LABEL_LAYER)).toBeTruthy());
  expect(credits()).toBe("");
  act(() => {
    fake.setRenderedFeatures(AMBIENT_LABEL_LAYER, [feature()]);
    fake.emit("render");
  });
  await waitFor(() => expect(credits()).toContain("Captured German name"));
  expect(credits()).not.toContain("Hidden name source");
  expect(credits()).not.toContain("Foursquare");
  act(() => {
    const transparent = feature();
    transparent.layer.paint = { "text-opacity": 0 };
    fake.setRenderedFeatures(AMBIENT_LABEL_LAYER, [transparent]);
    fake.emit("render");
  });
  await waitFor(() => expect(credits()).toBe(""));
  act(() => {
    fake.setRenderedFeatures(AMBIENT_LABEL_LAYER, []);
    fake.emit("render");
  });
  await waitFor(() => expect(credits()).toBe(""));
  act(() => {
    fake.setRenderedFeatures(AMBIENT_LABEL_LAYER, [feature()]);
    fake.emit("render");
  });
  await waitFor(() => expect(credits()).toContain("Captured German name"));
  act(() => {
    fake.state.zoom = 12;
    fake.emit("idle");
  });
  await waitFor(() => expect(credits()).toBe(""));
  act(() => {
    fake.state.zoom = 16;
    fake.emit("idle");
  });
  await waitFor(() => expect(credits()).toContain("Captured German name"));
  view.unmount();
  await waitFor(() => expect(credits()).toBe(""));
});
it("removes the credits of rendered places when a refreshed publication is disabled", async () => {
  vi.useFakeTimers();
  try {
    let next: unknown = publication;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest: next }) })),
    );
    render(<AmbientPlacesLayer />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fake.map.getLayer(AMBIENT_LABEL_LAYER)).toBeTruthy();
    act(() => {
      fake.setRenderedFeatures(AMBIENT_LABEL_LAYER, [feature()]);
      fake.emit("render");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(credits()).toContain("Captured German name");

    next = { ...publication, enabled: false };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_000);
    });
    expect(fake.map.getLayer(AMBIENT_LABEL_LAYER)).toBeUndefined();
    expect(credits()).toBe("");
  } finally {
    vi.useRealTimers();
  }
});
it("credits a suppressed duplicate only through the actual rendered matched basemap feature", async () => {
  fake.map.addLayer({
    id: "base-poi",
    type: "symbol",
    source: "basemap",
    "source-layer": "poi",
    layout: { "text-field": "Kaffee" },
  });
  const source = feature();
  vi.spyOn(fake.map, "querySourceFeatures").mockReturnValue([source]);
  const base = renderedFeature({
    ...source,
    source: "basemap",
    sourceLayer: "poi",
    id: 7,
    properties: { name: "Kaffee", class: "cafe" },
    layer: {
      id: "base-poi",
      type: "symbol",
      layout: { "text-field": "Kaffee" },
      paint: { "text-opacity": 1 },
    },
  });
  fake.setRenderedFeatures("base-poi", [base]);
  start();
  act(() => fake.emit("idle"));
  await waitFor(() => expect(credits()).toContain("Captured German name"));
  act(() => {
    fake.setRenderedFeatures("base-poi", []);
    fake.emit("render");
  });
  await waitFor(() => expect(credits()).toBe(""));
});

it("matches ambientPlaceFromTile attribution parity across all tile formats and edge cases without cloning lineage", () => {
  const lineage = JSON.stringify({
    release: "2026-10-01.0",
    sources: [{ property: "/names/primary", dataset: "meta", record_id: "1" }],
  });
  const fc = JSON.stringify({
    name: [{ sourceId: "meta-places", name: "Meta Places" }],
    "names.de": [{ sourceId: "microsoft-places", name: "Microsoft Places" }],
    "names.en": [{ sourceId: "foursquare", name: "Foursquare" }],
    coordinates: [{ sourceId: "overture", name: "Overture Maps" }],
    category: [{ sourceId: "overture", name: "Overture Maps" }],
    id: [{ sourceId: "overture", name: "Overture Maps" }],
    gersId: [{ sourceId: "overture", name: "Overture Maps" }],
  });
  const ma = JSON.stringify([
    { sourceId: "meta-places", name: "Meta Places" },
    { sourceId: "overture", name: "Overture Maps" },
  ]);

  const makeHit = (
    layerId: string,
    props: Record<string, unknown>,
    coords: number[] = [6.7, 51.2],
    geomType: "Point" | "LineString" = "Point",
  ): MapGeoJSONFeature =>
    renderedFeature({
      type: "Feature",
      source: "ambient-places-source",
      sourceLayer: "ambient_places",
      geometry: { type: geomType, coordinates: coords } as never,
      properties: props,
      layer: { id: layerId, type: "symbol", paint: { "text-opacity": 1 } },
    });

  const matchedPlace = ambientPlaceFromTile(
    {
      id: "overture:matched-1",
      gers_id: "matched-1",
      name: "Museum",
      name_de: "Museum DE",
      category: "museum",
      rank: 2550,
      min_zoom: 14,
      sources: "overture",
      format_version: 1,
      _mapAttributions: ma,
      field_contributors: fc,
    },
    [6.7, 51.2],
  );
  if (!matchedPlace) throw new Error("Expected valid matched fixture place");
  const baseMatched = makeHit("base-poi", { name: "Museum DE", class: "museum" });
  const baseUnmatched = makeHit("base-poi", { name: "Other", class: "cafe" });
  const matchedMap = new Map<string, AmbientPlace>([
    [ambientBasemapKey(baseMatched), matchedPlace],
  ]);
  const occupied = new Set(["osm:node/999", "overture:occupied-gers"]);

  const cases: MapGeoJSONFeature[] = [
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "overture:p1",
      gers_id: "p1",
      name: "Cafe",
      name_de: "Kaffee",
      min_zoom: 15,
      sources: "overture",
      format_version: 1,
      _mapAttributions: ma,
      field_contributors: fc,
      source_lineage: lineage,
    }),
    makeHit(AMBIENT_LANDMARK_LAYER, {
      id: "overture:p2",
      gers_id: "p2",
      name: "Cafe",
      name_en: "Coffee",
      min_zoom: 15,
      sources: "overture",
      format_version: 1,
      _mapAttributions: ma,
      field_contributors: fc,
      source_lineage: lineage,
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "overture:p3",
      name: "NoFieldMap",
      min_zoom: 15,
      sources: "overture",
      format_version: 1,
      _mapAttributions: ma,
      source_lineage: lineage,
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "overture:p4",
      name: "MalformedFieldMap",
      min_zoom: 15,
      sources: "overture",
      format_version: 1,
      _mapAttributions: ma,
      field_contributors: "{broken",
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "osm:node/123",
      name: "LegacyOSM",
      min_zoom: 14,
      sources: "osm",
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "osm:node/124",
      name: "LegacyBoth",
      min_zoom: 14,
      sources: "osm,overture",
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "osm:node/999",
      name: "OccupiedById",
      min_zoom: 14,
      sources: "osm",
      format_version: 1,
      _mapAttributions: ma,
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "osm:node/555",
      gers_id: "occupied-gers",
      name: "OccupiedByGers",
      min_zoom: 14,
      sources: "osm,overture",
      format_version: 1,
      _mapAttributions: ma,
    }),
    makeHit(AMBIENT_LABEL_LAYER, {
      id: "osm:node/556",
      name: "TooZoomedOut",
      min_zoom: 17,
      sources: "osm",
      format_version: 1,
      _mapAttributions: ma,
    }),
    makeHit(
      AMBIENT_LABEL_LAYER,
      {
        id: "osm:node/557",
        name: "WrappedAntimeridian",
        min_zoom: 15,
        sources: "osm",
        format_version: 1,
        _mapAttributions: ma,
      },
      [181.5, 51.2],
    ),
    makeHit(
      AMBIENT_LABEL_LAYER,
      { id: "bad-id", name: "InvalidId", min_zoom: 15, sources: "osm" },
      [6.7, 51.2],
    ),
    makeHit(
      AMBIENT_LABEL_LAYER,
      { id: "osm:node/558", name: "NonPoint", min_zoom: 15, sources: "osm" },
      [[6.7, 51.2]] as never,
      "LineString",
    ),
    baseMatched,
    baseUnmatched,
  ];

  const referenceResolve = (hit: MapGeoJSONFeature, floorZoom: number, loc: string) => {
    const own = hit.layer.id === AMBIENT_LABEL_LAYER || hit.layer.id === AMBIENT_LANDMARK_LAYER;
    const place = own
      ? hit.geometry.type === "Point"
        ? ambientPlaceFromTile(hit.properties ?? {}, hit.geometry.coordinates)
        : null
      : matchedMap.get(ambientBasemapKey(hit));
    if (
      !place ||
      place.minZoom > floorZoom ||
      ambientIdentityKeys(place).some((id) => occupied.has(id))
    )
      return [];
    if (own) return ambientPlaceContributors(place, loc);
    return place.fieldContributors === undefined
      ? ambientPlaceContributors(place, loc)
      : contributorsForRecordFields(place, [
          place.names[loc.replace(/-.*/s, "")] ? `names.${loc.replace(/-.*/s, "")}` : "name",
          "gersId",
        ]);
  };

  let mismatches = 0;
  for (const loc of ["de", "en", "de-CH", "fr"]) {
    for (const floorZoom of [13, 15, 16]) {
      const byKey = new Map<string, string>();
      for (const hit of cases) {
        const expected = referenceResolve(hit, floorZoom, loc);
        const cloneSpy = vi.spyOn(globalThis, "structuredClone");
        const key = ambientFeatureContributorKey(hit, floorZoom, loc, occupied, matchedMap);
        const actual = resolveAmbientFeatureContributors(hit, floorZoom, loc, occupied, matchedMap);
        expect(cloneSpy).not.toHaveBeenCalled();
        cloneSpy.mockRestore();

        const serializedActual = JSON.stringify(actual);
        if (serializedActual !== JSON.stringify(expected)) mismatches++;
        const prevForKey = byKey.get(key);
        if (prevForKey !== undefined && prevForKey !== serializedActual) mismatches++;
        byKey.set(key, serializedActual);
      }
    }
  }
  expect(mismatches).toBe(0);
});
