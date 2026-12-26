import "fake-indexeddb/auto";
import type { LngLat } from "@openmapx/core";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decideOfflineEnter } from "@/components/search/searchSubmission";
import { idbClear } from "../idbStore";
import { type DownloadedArea, downloadedAreas, type MapLayers } from "./mapTile.fixtures";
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
    shop(19, "Stadtmuseum", at(0, -400)),
    stop(20, "Stadtmuseum", at(110, -400)),
    { id: 211, tags: { "name:nonlatin": "東京庵", class: "restaurant" }, at: at(400, -400) },
  ],
  transportation_name: [
    street("Torstraße", at(-200, 700), at(200, 700)),
    street("Torstraße", at(1_400, 700), at(1_800, 700)),
    street("Ackerstraße", at(0, 710), at(0, 1_000)),
    street("Hauptstraße", at(-900, -900), at(-700, -900)),
    street("Hauptstraße", near(POTSDAM, -100), near(POTSDAM, 100)),
    street("Straße des 17. Juni", at(-2_500, 0), at(-1_900, 0)),
    street("Main Street", at(2_000, -300), at(2_400, -300)),
    street("Rue de Rivoli", at(2_000, -900), at(2_400, -900)),
  ],
  housenumber: [
    { id: 992, tags: { housenumber: "125" }, at: at(150, 715) },
    { id: 982, tags: { housenumber: "12a" }, at: at(-150, 715) },
    { id: 972, tags: { housenumber: "3" }, at: at(50, 690) },
    { id: 962, tags: { housenumber: "7/2" }, at: at(-50, 690) },
    { id: 952, tags: { housenumber: "1" }, at: at(-2_200, 15) },
    { id: 942, tags: { housenumber: "17" }, at: at(-2_300, 15) },
    { id: 932, tags: { housenumber: "8" }, at: at(2_200, -290) },
    { id: 922, tags: { housenumber: "8" }, at: at(2_200, -890) },
  ],
};

let index: OfflineNameIndex;
beforeAll(async () => {
  index = await indexOf([
    { id: "berlin", bbox: { west: 13, south: 52.38, east: 13.5, north: 52.55 }, layers },
  ]);
});

// Areas of one id have other names in another test.
beforeEach(() => idbClear());

async function indexOf(areas: DownloadedArea[]): Promise<OfflineNameIndex> {
  const { resolver, isStored } = downloadedAreas(areas);
  const next = new OfflineNameIndex(resolver, isStored);
  await next.prepare(null);
  return next;
}

const search = async (query: string, options: Partial<NameQuery> = {}) =>
  (await searchNames(index, { query, locale: "de", proximity: MITTE, zoom: 13, ...options })).rows;
const labels = async (query: string, options?: Partial<NameQuery>) =>
  (await search(query, options)).map(({ label }) => label);

/** What Enter does with the rows for a text once every area was searched. */
async function enter(query: string) {
  const rows = await search(query);
  return decideOfflineEnter(rows, { query, proximity: MITTE, zoom: 13 }, true);
}

/** An index whose map files can no longer be read, with only the names of `stored` left. */
async function damagedIndex(...stored: string[]): Promise<OfflineNameIndex> {
  const bbox = { west: 13.39, south: 52.51, east: 13.41, north: 52.53 };
  const { resolver, isStored } = downloadedAreas(
    ["one", "two"].map((id) => ({ id, bbox, layers })),
  );
  const damaged = new OfflineNameIndex(resolver, isStored);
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
  });

  it("writes street and number in the order of the street's language", async () => {
    for (const query of ["Torstraße 125", "125 Torstraße"])
      expect((await search(query))[0]).toMatchObject({
        label: "Torstraße 125",
        address: "Torstraße 125",
      });
    expect((await labels("Main Street 8"))[0]).toBe("8 Main Street");
    expect((await labels("rue de rivoli 8"))[0]).toBe("8 Rue de Rivoli");
  });

  it.each([
    ["Torstraße 125", "Torstraße 125"],
    ["125 Torstraße", "Torstraße 125"],
    ["torstr. 12 A", "Torstraße 12a"],
    ["Torstraße 7/2", "Torstraße 7/2"],
    ["Torstraße 7 / 2", "Torstraße 7/2"],
    ["Straße des 17. Juni 1", "Straße des 17. Juni 1"],
    ["Straße des 17. Juni 17", "Straße des 17. Juni 17"],
    ["Torstraße 3 Berlin", "Torstraße 3"],
    ["Torstraße 3, Berlin-Mitte", "Torstraße 3"],
    ["Mitte, Berlin, 3 Torstraße", "Torstraße 3"],
  ])("lets Enter open the address %s", async (query, label) => {
    expect(await enter(query)).toMatchObject({ kind: "open-row", row: { type: "address", label } });
  });

  it.each([
    // Unfinished, or with another number that can belong to the house.
    "Torstraße 3/",
    "Torstraße 3-",
    "Torstraße 3,",
    "Torstraße 3.",
    "Torstraße 3/ Berlin",
    "Torstraße / 3",
    "Torstraße 3 Berlin,",
    "125 Torstraße 3",
    "Torstraße 3, 125",
    "Torstraße 3 125",
    // The map has no postcodes.
    "Torstraße 3, 10119 Berlin",
    "10119 Berlin, Torstraße 3",
    "3 Torstraße 10119 Berlin",
    "Torstraße 3, 110 00 Berlin",
    // Typed in part, or a district that does not reach there.
    "tors 3",
    "Torstraße 3 Berl",
    "Torstraße 3 Siedlung am Hauptbahnhof",
  ])("lists the address for %s, but leaves the choice to the person", async (query) => {
    expect(await enter(query)).toMatchObject({
      kind: "choose-row",
      row: { type: "address", label: "Torstraße 3" },
    });
  });

  it.each([
    "Torstraße 12/3",
    "Torstraße 12-3",
    "Torstraße 12, 3",
    "Torstraße 12 3",
    "3 Torstraße 12",
    "Torstraße Berlin 3",
    "Torstraße 7",
  ])("offers the street when the map does not have the number of %s", async (query) => {
    expect(await labels(query)).toEqual(["Torstraße"]);
    expect((await enter(query)).kind).toBe("choose-row");
  });

  it("knows that a place has no address on the map", async () => {
    for (const query of ["Stadtmuseum", "Torstraße", "Potsdam"])
      expect((await search(query))[0]?.address).toBe("");
  });

  it("lists a place and the stop named after it, wherever the map is", async () => {
    for (const proximity of [at(0, -400), at(110, -400)]) {
      const ids = (await search("Stadtmuseum", { proximity })).map(({ id }) => id);
      expect(ids.sort()).toEqual(["osm:node/19", "osm:node/20"]);
    }
  });

  it("finds and shows a name in the local script", async () => {
    expect(await labels("東京")).toEqual(["東京庵"]);
  });

  it("finds an English street at every letter", async () => {
    for (const query of ["Main St", "Main Str", "Main Stre"])
      expect(await labels(query)).toEqual(["Main Street"]);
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

  it("finds a house on a long street in two overlapping areas as in one", async () => {
    // Each piece lies in a tile of its own, and the house at the last one.
    const pieces = Array.from({ length: 8 }, (_, piece) => at(piece * 1_700, 0));
    const far = pieces.at(-1) ?? MITTE;
    const long: MapLayers = {
      transportation_name: pieces.map((piece) => street("Lange Straße", piece, near(piece, 100))),
      housenumber: [{ id: 992, tags: { housenumber: "17" }, at: near(far, 50) }],
    };
    const area = { bbox: { west: 13.39, south: 52.5, east: 13.7, north: 52.54 }, layers: long };
    const query = { query: "Lange Straße 17", locale: "de", proximity: MITTE, zoom: 13 };
    for (const ids of [["one"], ["one", "two"]]) {
      const { rows } = await searchNames(await indexOf(ids.map((id) => ({ id, ...area }))), query);
      expect(rows[0]).toMatchObject({ type: "address", id: "osm:way/99" });
    }
  });

  it("finds a house that only one of two overlapping areas has", async () => {
    const bbox = { west: 13.39, south: 52.51, east: 13.41, north: 52.53 };
    const area = (id: string, numbers: Record<string, number>) => ({
      id,
      bbox,
      layers: {
        transportation_name: [street("Torstraße", at(-200, 700), at(200, 700))],
        housenumber: Object.entries(numbers).map(([housenumber, osmId]) => ({
          id: osmId * 10 + 2,
          tags: { housenumber },
          at: at(50, 690),
        })),
      },
    });
    const query = { query: "Torstraße 3", locale: "de", proximity: MITTE, zoom: 13 };
    for (const areas of [
      [area("old", { 5: 1 }), area("new", { 3: 2 })],
      [area("new", { 3: 2 }), area("old", { 5: 1 })],
      // Where both have it, the area the map shows there decides.
      [area("shown", { 3: 2 }), area("other", { 3: 1 })],
    ]) {
      const { resolver, isStored } = downloadedAreas(areas);
      resolver.compatiblePackageIds = () => areas.map(({ id }) => id).sort();
      const both = new OfflineNameIndex(resolver, isStored);
      await both.prepare(null);
      const { rows, complete } = await searchNames(both, query);
      expect(rows[0]).toMatchObject({ type: "address", id: "osm:way/2" });
      expect(complete).toBe(true);
    }

    // The area the map shows there may have the house at another place.
    const { resolver, isStored } = downloadedAreas([
      area("damaged", { 3: 1 }),
      area("other", { 3: 2 }),
    ]);
    const both = new OfflineNameIndex(resolver, isStored);
    await both.prepare(null);
    const { openReader } = resolver;
    resolver.openReader = async (id) => {
      if (id === "damaged") throw new Error("archive is damaged");
      return openReader(id);
    };
    const { rows, complete } = await searchNames(both, query);
    expect(rows[0]).toMatchObject({ type: "address", id: "osm:way/2" });
    expect(complete).toBe(false);
  });

  it("does not answer from an area that is removed while it is read", async () => {
    const bbox = { west: 13.39, south: 52.51, east: 13.41, north: 52.53 };
    const town = { place: [place(1, "Berlin", "city", at(0, 0))] };
    const areas = [
      { id: "removed", bbox, layers },
      { id: "kept", bbox, layers: town },
    ];
    const { resolver, isStored } = downloadedAreas(areas);
    const known = resolver.compatiblePackageIds();
    resolver.compatiblePackageIds = () => known;
    const both = new OfflineNameIndex(resolver, isStored);
    await both.prepare(null);
    const { tile } = both;
    // The file that is open here stays readable.
    both.tile = (...args) => {
      if (areas.length > 1) areas.shift();
      return tile.apply(both, args);
    };
    const query = { locale: "de", proximity: MITTE, zoom: 13 };
    expect((await searchNames(both, { ...query, query: "Torstraße 125" })).rows).toEqual([]);
    expect((await searchNames(both, { ...query, query: "Berlin" })).rows).toHaveLength(1);
  });

  it("credits the area that supplied the town of a result", async () => {
    const bbox = { west: 13.39, south: 52.51, east: 13.41, north: 52.53 };
    const { resolver, isStored } = downloadedAreas([
      { id: "shops", bbox, layers: { poi: [shop(1, "Markt", at(0, 0))] } },
      { id: "towns", bbox, layers: { place: [place(2, "Brandenburg", "town", at(200, 0))] } },
    ]);
    const { get } = resolver;
    resolver.get = (id) => {
      const record = get(id);
      return record && { ...record, manifest: { ...record.manifest, attribution: [id] } };
    };
    const both = new OfflineNameIndex(resolver, isStored);
    await both.prepare(null);
    const query = { query: "Markt", locale: "de", proximity: MITTE, zoom: 13 };
    const [row] = (await searchNames(both, query)).rows;
    expect(row?.sublabel).toBe("Brandenburg");
    expect(row?.contributors?.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["shops", "towns"]),
    );
    const credits = (field: string) => row?.fieldContributors?.[field]?.map(({ name }) => name);
    for (const field of ["id", "label", "coordinates"]) {
      expect(credits(field)).toContain("shops");
      expect(credits(field)).not.toContain("towns");
    }
    expect(credits("sublabel")).toContain("towns");
    expect(credits("sublabel")).not.toContain("shops");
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
