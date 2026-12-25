import "fake-indexeddb/auto";
import type { LngLat } from "@openmapx/core";
import { beforeAll, describe, expect, it } from "vitest";
import { downloadedAreas, type MapLayers } from "./mapTile.fixtures";
import { OfflineNameIndex } from "./nameIndex";
import { type NameQuery, searchNames } from "./searchNames";

const MITTE: LngLat = [13.4, 52.52];
/** A position some metres east and north of the middle of Berlin. */
const at = (east: number, north: number): LngLat => [
  MITTE[0] + east / 67_700,
  MITTE[1] + north / 111_300,
];
const street = (name: string, from: LngLat, to: LngLat) => ({
  tags: { name, class: "minor" },
  at: [from, to],
});
const place = (id: number, name: string, kind: string, position: LngLat, names = {}) => ({
  id: id * 10 + 1,
  tags: { name, class: kind, ...names },
  at: position,
});
const shop = (id: number, name: string, position: LngLat, names = {}) => ({
  id: id * 10 + 1,
  tags: { name, class: "shop", subclass: "books", ...names },
  at: position,
});
const stop = (id: number, name: string, position: LngLat) => ({
  id: id * 10 + 1,
  tags: { name, class: "bus", subclass: "bus_stop" },
  at: position,
});
const namesInLanguages = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`name:x${i}`, `Name ${i}`]));

const POTSDAM: LngLat = [13.06, 52.4];
const near = ([lng, lat]: LngLat, east: number): LngLat => [lng + east / 67_700, lat];

const layers: MapLayers = {
  place: [
    place(1, "Berlin", "city", at(0, 0)),
    place(2, "Mitte", "suburb", at(100, 200)),
    place(3, "Potsdam", "town", POTSDAM),
    place(4, "Siedlung am Hauptbahnhof", "neighbourhood", at(300, -1_000)),
  ],
  poi: [
    shop(10, "Brandenburger Tor", at(-1_500, 0), { "name:en": "Brandenburg Gate" }),
    shop(11, "Buchhandlung am Tor", at(500, 100)),
    shop(12, "Café Größenwahn", at(700, 100)),
    stop(13, "U Rosenthaler Platz", at(900, 300)),
    stop(14, "U Rosenthaler Platz", at(1_050, 320)),
    shop(15, "Bäckerei Schmidt", at(1_000, 0)),
    shop(16, "Bäckerei Schmidt", at(1_200, 0)),
    shop(17, "Schlosserei Meier", at(100, 0)),
    shop(18, "Schloss Charlottenburg", at(-3_000, 0), namesInLanguages(40)),
  ],
  transportation_name: [
    street("Torstraße", at(-200, 700), at(200, 700)),
    street("Torstraße", at(1_400, 700), at(1_800, 700)),
    street("Ackerstraße", at(0, 710), at(0, 1_000)),
    street("Hauptstraße", at(-900, -900), at(-700, -900)),
    street("Hauptstraße", near(POTSDAM, -100), near(POTSDAM, 100)),
    street("Straße des 17. Juni", at(-2_500, 0), at(-1_900, 0)),
  ],
  housenumber: [
    { id: 992, tags: { housenumber: "125" }, at: at(150, 715) },
    { id: 982, tags: { housenumber: "12a" }, at: at(-150, 715) },
  ],
};

let index: OfflineNameIndex;
beforeAll(async () => {
  const { resolver } = downloadedAreas([
    { id: "berlin", bbox: { west: 13, south: 52.38, east: 13.5, north: 52.55 }, layers },
  ]);
  index = new OfflineNameIndex(resolver);
  await index.prepare(null);
});

const search = async (query: string, options: Partial<NameQuery> = {}) =>
  (await searchNames(index, { query, locale: "de", proximity: MITTE, zoom: 13, ...options })).rows;
const labels = async (query: string, options?: Partial<NameQuery>) =>
  (await search(query, options)).map(({ label }) => label);

/** An index whose map files can no longer be read, with only the names of `stored` left. */
async function damagedIndex(...stored: string[]): Promise<OfflineNameIndex> {
  const bbox = { west: 13.39, south: 52.51, east: 13.41, north: 52.53 };
  const { resolver } = downloadedAreas(["one", "two"].map((id) => ({ id, bbox, layers })));
  const damaged = new OfflineNameIndex(resolver);
  await damaged.prepare(null);
  resolver.openReader = async () => {
    throw new Error("archive is damaged");
  };
  const { names } = damaged;
  damaged.names = async (block) => {
    if (!stored.includes(block.packageId)) throw new Error("archive is damaged");
    return names.call(damaged, block);
  };
  return damaged;
}

describe("searchNames", () => {
  it("finds a place by the start of any of its words", async () => {
    expect(await labels("tor")).toEqual(
      expect.arrayContaining(["Torstraße", "Brandenburger Tor", "Buchhandlung am Tor"]),
    );
    expect(await labels("handlung")).toEqual([]);
  });

  it("reads accents, ß and case as the reader may type them", async () => {
    expect(await labels("cafe grossen")).toEqual(["Café Größenwahn"]);
    expect(await labels("backerei")).toEqual(["Bäckerei Schmidt", "Bäckerei Schmidt"]);
  });

  it("describes a result by its district and town", async () => {
    const [row] = await search("Buchhandlung");
    expect(row).toMatchObject({
      id: "osm:node/11",
      type: "poi",
      rawCategory: "shop/books",
      sublabel: "Mitte, Berlin",
    });
    expect((await search("potsdam"))[0]).toMatchObject({ label: "Potsdam", type: "region" });
  });

  it("credits the sources of the area", async () => {
    for (const row of await search("Torstraße 125"))
      expect(row.contributors?.map(({ name }) => name)).toEqual([
        "© OpenStreetMap contributors",
        "© OpenMapTiles",
        "Map data of the town",
      ]);
  });

  it("shows the name of the app's language, and the one that was typed", async () => {
    expect((await search("brandenburger tor", { locale: "en" }))[0]).toMatchObject({
      label: "Brandenburg Gate",
      searchMatch: { kind: "name", value: "Brandenburger Tor" },
    });
    expect((await search("brandenburger tor"))[0]?.searchMatch).toBeUndefined();
  });

  it("lists a street and a station once", async () => {
    expect(await labels("torstr")).toEqual(["Torstraße"]);
    expect(await labels("rosenthaler")).toEqual(["U Rosenthaler Platz"]);
  });

  it("finds a house on its street, before the street", async () => {
    const [house, ...rest] = await search("Torstraße 125");
    expect(house).toMatchObject({
      id: "osm:way/99",
      type: "address",
      label: "Torstraße 125",
      sublabel: "Mitte, Berlin",
    });
    expect(rest.map(({ label }) => label)).toContain("Torstraße");
    expect((await labels("torstr. 12 A"))[0]).toBe("Torstraße 12a");
    expect((await labels("125 Torstraße"))[0]).toBe("125 Torstraße");
  });

  it("finds a full postal address, although the map has no postcodes", async () => {
    expect((await labels("Torstraße 125, 10119 Berlin"))[0]).toBe("Torstraße 125");
  });

  it("offers the street when the map does not have the house", async () => {
    expect(await labels("Torstraße 999")).toEqual(["Torstraße"]);
  });

  it("uses a named town to choose between streets", async () => {
    const [row, ...rest] = await search("hauptstraße potsdam");
    expect(row).toMatchObject({ label: "Hauptstraße", sublabel: "Potsdam" });
    expect(rest).toEqual([]);
    expect((await search("hauptstraße"))[0]?.sublabel).toBe("Mitte, Berlin");
  });

  it("does not read a word inside a district's name as that district", async () => {
    expect(await labels("torstraße hauptbahnhof")).toEqual([]);
    expect(await labels("torstraße siedlung")).toEqual(["Torstraße"]);
  });

  it("ranks a widely known place before a closer one", async () => {
    expect((await labels("schloss"))[0]).toBe("Schloss Charlottenburg");
  });

  it("keeps numbers that belong to the name", async () => {
    expect((await labels("Straße des 17. Juni"))[0]).toBe("Straße des 17. Juni");
  });

  it("finds nothing for words no name has, and for a single letter", async () => {
    expect(await labels("torstraße paris")).toEqual([]);
    expect(await labels("t")).toEqual([]);
  });

  it("lists two branches of a shop in one street", async () => {
    expect(await labels("bäckerei schmidt")).toEqual(["Bäckerei Schmidt", "Bäckerei Schmidt"]);
  });

  it("keeps what it found when a map file cannot be read", async () => {
    const query = { locale: "de", proximity: MITTE, zoom: 13 };
    const both = await damagedIndex("one", "two");
    const house = await searchNames(both, { ...query, query: "torstraße 125" });
    expect(house.rows.map(({ label }) => label)).toEqual(["Torstraße"]);
    expect(house.complete).toBe(false);

    const one = await damagedIndex("two");
    const name = await searchNames(one, { ...query, query: "torstraße" });
    expect(name.rows.map(({ label }) => label)).toEqual(["Torstraße"]);
    expect(name.complete).toBe(false);
  });

  it("stops for a newer text", async () => {
    await expect(search("tor", { signal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
  });
});
