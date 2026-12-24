import type { TransitStop } from "@openmapx/mobility-core/transit";
import { afterEach, expect, it, vi } from "vitest";
import { apiClient } from "../../api/client";
import { makeSyntheticStopPlace, resolveStopAsPlace } from "../geocodeStopAsPlace";

const a = { sourceId: "a", name: "Stop feed A" };
const b = { sourceId: "b", name: "Geocoder B" };
const stop: TransitStop = {
  id: "ms:stop",
  provider: "ms",
  name: "Central",
  lat: 50,
  lng: 8,
  modes: ["rail"],
  contributors: [a],
};
afterEach(() => vi.restoreAllMocks());
it("preserves stop data receipts on synthetic coordinates/name and identity", () => {
  const place = makeSyntheticStopPlace(stop);
  expect(place.contributors).toEqual([a]);
  expect(place.fieldContributors?.coordinates).toEqual([a]);
  expect(place.fieldContributors?.name).toEqual([a]);
  expect(place.fieldContributors?.ids).toEqual([a]);
});
it("keeps matched geocoder fields separate from retained stop IDs", async () => {
  vi.spyOn(apiClient, "get").mockResolvedValue([
    { id: "osm:node/1", label: "Central", coordinates: [8, 50], type: "poi", contributors: [b] },
  ]);
  const place = await resolveStopAsPlace(stop);
  expect(place.ids).toMatchObject({ ms: "stop", osm: "node/1" });
  expect(place.contributors).toEqual([a, b]);
  expect(place.fieldContributors?.coordinates).toEqual([b]);
  expect(place.fieldContributors?.name).toEqual([b]);
  expect(place.fieldContributors?.ids).toEqual([a, b]);
});

it("remembers the stop a place was opened for, also when the geocoder names it differently", async () => {
  expect(makeSyntheticStopPlace(stop).transitStop).toEqual({ id: "ms:stop", name: "Central" });
  vi.spyOn(apiClient, "get").mockResolvedValue([
    { id: "osm:node/1", label: "Central Station", coordinates: [8, 50], type: "poi" },
  ]);
  const place = await resolveStopAsPlace(stop);
  expect(place.name).toBe("Central Station");
  expect(place.transitStop).toEqual({ id: "ms:stop", name: "Central" });
});

it.each([
  // Alexanderplatz in Berlin: every stop around the station carries its name.
  [
    "S+U Alexanderplatz Bhf (Berlin)",
    [
      "S+U Alexanderplatz/Grunerstraße, Grunerstraße, Berlin, Germany",
      "S+U Alexanderplatz/Grunerstraße, Grunerstraße, Berlin",
      "Grunerstraße/Alexanderplatz, Grunerstraße, Berlin",
    ],
    undefined,
  ],
  [
    "S+U Alexanderplatz Bhf (Berlin) [U2]",
    [
      "S+U Alexanderplatz/Gontardstraße, Gontardstraße, Berlin, Germany",
      "Alexanderplatz, 10179, Berlin, Deutschland",
    ],
    1,
  ],
  ["Alexanderplatz/Grunerstr.", ["Alexanderplatz, Grunerstraße, Berlin, Germany"], undefined],
  // The town can lead either name.
  ["Memhardstr. (Berlin)", ["Memhardstraße, 10178, Berlin, Deutschland"], 0],
  ["S+U Hauptbahnhof (Berlin)", ["Berlin Hauptbahnhof, Europaplatz 1, Berlin, Germany"], 0],
  ["Hauptbahnhof", ["Berlin Hauptbahnhof, Europaplatz 1, 10557 Berlin, Germany"], 0],
  ["Potsdam, Brandenburger Str.", ["Brandenburger Straße, 14467, Potsdam, Germany"], 0],
  ["Geltow, Am Mühlenberg", ["Am Mühlenberg, Am Wasser, Schwielowsee, Germany"], 0],
  ["Potsdam, Bassinplatz", ["City Tour Potsdam, Bassinplatz, Potsdam, Germany"], undefined],
  [
    "Gare de Lyon",
    ["Paris Gare de Lyon, Place Louis-Armand, Quinze-Vingts, Paris, Île-de-France, France"],
    0,
  ],
  ["Zürich, Paradeplatz", ["Zürich, Paradeplatz, Bahnhofstrasse, Zürich, Switzerland"], 0],
  ["Paradeplatz", ["Zürich, Paradeplatz, Bahnhofstrasse, Zürich, Switzerland"], 0],
  // Station words and spelling differ, short identifiers do not.
  ["Köln Messe/Deutz Bf", ["Bahnhof Köln Messe/Deutz, Köln, Germany"], 0],
  ["Frankfurt(Main)Hbf", ["Frankfurt (Main) Hauptbahnhof, Am Hauptbahnhof, Frankfurt am Main"], 0],
  ["Frankfurt (Main) Süd", ["Frankfurt (Main), Frankfurt am Main, Germany"], undefined],
  ["Bahnhof", ["Berliner Straße, Berliner Straße, Werder", "Bahnhof, Werder, Germany"], 1],
  ["Terminal 1", ["Terminal 2, Frankfurt am Main", "Terminal 1, Frankfurt am Main"], 1],
  ["Oslo S", ["Oslo, Norway"], undefined],
  ["Oslo S Station", ["Oslo, Norway", "Oslo S, Norway"], 1],
  ["North Park", ["Park, North Road, Leeds"], undefined],
])("takes %s for the same stop among %j: %s", async (name, labels, expected) => {
  const get = vi.spyOn(apiClient, "get").mockResolvedValue(
    labels.map((label, index) => ({
      id: `osm:node/${index}`,
      label,
      coordinates: [8, 50],
      type: "poi",
      rawCategory: "highway/bus_stop",
    })),
  );
  const place = await resolveStopAsPlace({ ...stop, name });
  expect(place.ids?.osm).toBe(expected === undefined ? undefined : `node/${expected}`);
  expect(get.mock.calls[0]?.[1]).toEqual({ q: name, lat: "50", lng: "8" });
});

it("takes the nearest of several places with the stop's name", async () => {
  vi.spyOn(apiClient, "get").mockResolvedValue(
    [0.004, 0.0005, 0.002].map((offset, index) => ({
      id: `osm:node/${index}`,
      label: "Central",
      coordinates: [8 + offset, 50],
      type: "poi",
    })),
  );
  expect((await resolveStopAsPlace(stop)).ids?.osm).toBe("node/1");
});
