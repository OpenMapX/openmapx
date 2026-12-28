import "fake-indexeddb/auto";
import {
  type AutocompleteResult,
  haversineDistance,
  type LngLat,
  matchKey,
  normalizeSearchTerm,
  type SuggestionScoreContext,
  sameSuggestion,
  suggestionScore,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decideOfflineEnter } from "@/components/search/searchSubmission";
import { idbClear } from "../idbStore";
import { LOCAL_SCRIPT_NAME_KEY, resolveLabelName } from "../labelNames";
import { type DownloadedArea, downloadedAreas, type MapLayers } from "./mapTile.fixtures";
import {
  decodeName,
  type IndexBlock,
  type IndexedName,
  OfflineNameIndex,
  tileAt,
} from "./nameIndex";
import { type FoundNames, type NameQuery, searchNames } from "./searchNames";
import { houseKey, type TileName } from "./tileNames";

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
    { id: 912, tags: { housenumber: "41-12;14" }, at: at(-100, 715) },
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

  it("finds a house when the street has only a localized name on the map", async () => {
    const local = await indexOf([
      {
        id: "localized",
        bbox: { west: 13.39, south: 52.51, east: 13.41, north: 52.53 },
        layers: {
          transportation_name: [
            { tags: { "name:en": "Main Street", class: "minor" }, at: [at(-100, 0), at(100, 0)] },
          ],
          housenumber: [{ id: 992, tags: { housenumber: "12" }, at: at(0, 15) }],
        },
      },
    ]);
    const { rows } = await searchNames(local, {
      query: "Main Street 12",
      locale: "en",
      proximity: MITTE,
      zoom: 13,
    });
    expect(rows[0]).toMatchObject({ type: "address", id: "osm:way/99", label: "12 Main Street" });
  });

  it.each([
    ["Torstraße 125", "Torstraße 125"],
    ["125 Torstraße", "Torstraße 125"],
    ["torstr. 12 A", "Torstraße 12a"],
    ["Torstraße 7/2", "Torstraße 7/2"],
    ["Torstraße 7 / 2", "Torstraße 7/2"],
    ["Torstraße 41-12", "Torstraße 41-12"],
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

  it("uses the town in the query before the map has a center", async () => {
    // The eastern end falls outside the first 32 blocks of this strip.
    const wide = await indexOf([
      {
        id: "wide",
        bbox: { west: 0, south: 52.51, east: 13.41, north: 52.53 },
        layers: {
          place: [place(1, "Berlin", "city", MITTE)],
          poi: [shop(2, "Buchhandlung", MITTE)],
        },
      },
    ]);
    const find = (query: string) =>
      searchNames(wide, { query, locale: "de", proximity: null, zoom: undefined });
    expect((await find("Buchhandlung")).rows).toEqual([]);
    expect((await find("Buchhandlung Berlin")).rows[0]?.label).toBe("Buchhandlung");
  });

  it("keeps overlapping downloads of a chosen block when other blocks exceed the limit", async () => {
    const areas = await indexOf([
      { id: "wide", bbox: { west: 0, south: 52.51, east: 13.41, north: 52.53 }, layers: {} },
      {
        id: "local",
        bbox: { west: 0.09, south: 52.51, east: 0.11, north: 52.53 },
        layers: { poi: [shop(3, "Buchhandlung", [0.1, 52.52])] },
      },
    ]);
    const { rows } = await searchNames(areas, {
      query: "Buchhandlung",
      locale: "de",
      proximity: null,
      zoom: undefined,
    });
    expect(rows[0]?.label).toBe("Buchhandlung");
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

  it("handles surroundings tie-breaking, zero-reach places, high latitudes, and the antimeridian", async () => {
    const makeMockIndex = (blocks: IndexBlock[], linesByBlock: Map<IndexBlock, string>) =>
      ({
        async readyBlocks() {
          return blocks;
        },
        async packageIds() {
          return [...new Set(blocks.map((b) => b.packageId))];
        },
        async names(block: IndexBlock) {
          return linesByBlock.get(block) ?? "";
        },
        byPreference<T>(items: readonly T[]) {
          return [...items];
        },
        async tile() {
          return { address: { z: 14, x: 0, y: 0 }, bytes: undefined };
        },
      }) as unknown as OfflineNameIndex;

    // 1. Exact tie-breaking across different grid cells + zero-reach places ignored.
    const tieBlock: IndexBlock = {
      packageId: "tie",
      contributors: [],
      area: { z: 10, x: 550, y: 335 },
      nameZoom: 14,
      center: [10.0, 52.0],
      places: [
        {
          key: "| zero reach|",
          id: "p:zero",
          type: "region",
          rawCategory: "place/locality",
          coordinates: [10.0, 52.0],
          names: { name: "Zero Reach" },
          fame: 0.9,
        },
        // Two towns equidistant east and west of [10.0, 52.0], placed in separate 0.15° cells.
        {
          key: "| east town|",
          id: "p:east",
          type: "region",
          rawCategory: "place/town",
          coordinates: [10.03, 52.0],
          names: { name: "East Town" },
          fame: 0.2,
        },
        {
          key: "| west town|",
          id: "p:west",
          type: "region",
          rawCategory: "place/town",
          coordinates: [9.97, 52.0],
          names: { name: "West Town" },
          fame: 0.2,
        },
        // Two equidistant districts in separate 0.05° cells.
        {
          key: "| north district|",
          id: "p:north",
          type: "region",
          rawCategory: "place/suburb",
          coordinates: [10.0, 52.01],
          names: { name: "North District" },
          fame: 0.1,
        },
        {
          key: "| south district|",
          id: "p:south",
          type: "region",
          rawCategory: "place/suburb",
          coordinates: [10.0, 51.99],
          names: { name: "South District" },
          fame: 0.1,
        },
      ],
    };
    const tieLines = new Map<IndexBlock, string>([
      [
        tieBlock,
        `| center cafe|\t${JSON.stringify(["poi:center", "poi", "amenity/cafe", [10.0, 52.0], { name: "Center Cafe" }, 0.1])}\n`,
      ],
    ]);
    const tieRes = await searchNames(makeMockIndex([tieBlock], tieLines), {
      query: "center cafe",
      locale: "en",
      proximity: [10.0, 52.0],
      zoom: 13,
    });
    expect(tieRes.rows[0]?.sublabel).toBe("North District, East Town");

    // 2. Named settlement takes precedence even when another settlement is closer.
    const namedRes = await searchNames(makeMockIndex([tieBlock], tieLines), {
      query: "center cafe west town",
      locale: "en",
      proximity: [10.0, 52.0],
      zoom: 13,
    });
    expect(namedRes.rows[0]?.sublabel).toBe("North District, West Town");

    // 3. High latitude (>80°): 0.8° of longitude at 82°N is only ~12.3 km (< 15 km city reach).
    const highLatBlock: IndexBlock = {
      packageId: "arctic",
      contributors: [],
      area: { z: 10, x: 540, y: 10 },
      nameZoom: 14,
      center: [10.4, 82.0],
      places: [
        {
          key: "| arctic city|",
          id: "p:arctic",
          type: "region",
          rawCategory: "place/city",
          coordinates: [10.0, 82.0],
          names: { name: "Arctic City" },
          fame: 0.5,
        },
      ],
    };
    const highLatLines = new Map<IndexBlock, string>([
      [
        highLatBlock,
        `| polar hut|\t${JSON.stringify(["poi:polar", "poi", "amenity/shelter", [10.8, 82.0], { name: "Polar Hut" }, 0.1])}\n`,
      ],
    ]);
    const highLatRes = await searchNames(makeMockIndex([highLatBlock], highLatLines), {
      query: "polar",
      locale: "en",
      proximity: [10.8, 82.0],
      zoom: 12,
    });
    expect(highLatRes.rows[0]?.sublabel).toBe("Arctic City");

    // 4. Antimeridian (±179.95°): settlement at -179.95° is ~10.6 km from POI at +179.95°.
    const antiBlock: IndexBlock = {
      packageId: "dateline",
      contributors: [],
      area: { z: 10, x: 1023, y: 460 },
      nameZoom: 14,
      center: [179.95, 16.5],
      places: [
        {
          key: "| west dateline|",
          id: "p:am-west",
          type: "region",
          rawCategory: "place/city",
          coordinates: [-179.95, 16.5],
          names: { name: "West Dateline" },
          fame: 0.5,
        },
      ],
    };
    const antiLines = new Map<IndexBlock, string>([
      [
        antiBlock,
        `| island pier|\t${JSON.stringify(["poi:pier", "poi", "man_made/pier", [179.95, 16.5], { name: "Island Pier" }, 0.1])}\n`,
      ],
    ]);
    const antiRes = await searchNames(makeMockIndex([antiBlock], antiLines), {
      query: "island",
      locale: "en",
      proximity: [179.95, 16.5],
      zoom: 12,
    });
    expect(antiRes.rows[0]?.sublabel).toBe("West Dateline");
  });

  it("falls back cleanly on non-compact JSON lines, single-char seeds, multi-seed queries, and null proximity", async () => {
    const block: IndexBlock = {
      packageId: "custom",
      contributors: [],
      area: { z: 10, x: 550, y: 335 },
      nameZoom: 14,
      center: [13.4, 52.52],
      places: [
        {
          key: "| berlin|",
          id: "p:berlin",
          type: "region",
          rawCategory: "place/city",
          coordinates: [13.4, 52.52],
          names: { name: "Berlin" },
          fame: 0.9,
        },
        {
          key: "| potsdam|",
          id: "p:potsdam",
          type: "region",
          rawCategory: "place/town",
          coordinates: [13.06, 52.4],
          names: { name: "Potsdam" },
          fame: 0.5,
        },
      ],
    };
    // Hand-formatted JSON with spaces to exercise the `decodeName` fallback path.
    const lines = [
      `| a b cafe|\t[ "poi:ab", "poi", "amenity/cafe", [ 13.4, 52.52 ], { "name": "A B Cafe" }, 0.2 ]\n`,
      `| berliner potsdam bar| berlin bar|\t[ "poi:bp", "poi", "amenity/bar", [ 13.401, 52.52 ], { "name": "Berliner Potsdam Bar", "name:en": "Berlin Bar" }, 0.3 ]\n`,
    ].join("");
    const mockIndex = {
      async readyBlocks() {
        return [block];
      },
      async packageIds() {
        return ["custom"];
      },
      async names() {
        return lines;
      },
      byPreference<T>(items: readonly T[]) {
        return [...items];
      },
      async tile() {
        return { address: { z: 14, x: 0, y: 0 }, bytes: undefined };
      },
    } as unknown as OfflineNameIndex;

    const singleCharSeed = await searchNames(mockIndex, {
      query: "a b",
      locale: "en",
      proximity: null,
      zoom: undefined,
    });
    expect(singleCharSeed.rows.map((r) => r.label)).toEqual(["A B Cafe"]);
    expect(singleCharSeed.rows[0]?.sublabel).toBe("Berlin");

    // Multi-seed query where every word matches a settlement.
    const multiSeed = await searchNames(mockIndex, {
      query: "berlin potsdam",
      locale: "de",
      proximity: [13.4, 52.52],
      zoom: 12,
    });
    expect(multiSeed.rows.map((r) => r.id)).toContain("poi:bp");
  });

  it("matches baseline reference output across randomized blocks, incremental warm queries, and edge cases", async () => {
    const REACH_M: Readonly<Record<string, number>> = {
      city: 15_000,
      town: 5_000,
      village: 2_500,
      hamlet: 1_000,
      borough: 5_000,
      suburb: 3_000,
      quarter: 1_500,
      neighbourhood: 1_000,
    };
    const DISTRICTS: ReadonlySet<string> = new Set([
      "borough",
      "suburb",
      "quarter",
      "neighbourhood",
    ]);
    const HOUSE_NUMBER =
      /(?<![\p{L}\p{N}])(\d+(?:\s?\p{L})?(?:\s*[/–-]\s*(?:\d+(?:\s?\p{L})?|\p{L}))*)(?![\p{L}\p{N}])/u;
    const placeKind = ({ rawCategory }: TileName) => rawCategory.slice("place/".length);
    const reachOf = (p: TileName) => REACH_M[placeKind(p)] ?? 0;

    // Reference implementation mirroring the original linear algorithm verbatim.
    async function baselineSearchNames(idx: OfflineNameIndex, q: NameQuery): Promise<FoundNames> {
      const blocks = await idx.readyBlocks();
      type W = { start: string; full: string; number?: string; isComplete?: boolean };
      const words = q.query.split(HOUSE_NUMBER).flatMap((part, at, parts): W[] => {
        if (at % 2) {
          const number = houseKey(part);
          const key = matchKey(number);
          const isComplete =
            /(?:^\s*|[\p{L}\p{M}\p{N}.][\s,]+)$/u.test(parts[at - 1] ?? "") &&
            /^(?:\s*$|[\s,]+[\p{L}\p{N}])/u.test(parts[at + 1] ?? "");
          return [{ start: key, full: key, number, isComplete }];
        }
        return (part.match(/[\p{L}\p{M}\p{N}'’ʼ`]+/gu) ?? []).flatMap((typed) => {
          const full = matchKey(typed);
          const start = /str$/iu.test(typed) ? full.slice(0, -"asse".length) : full;
          return full ? [{ start, full }] : [];
        });
      });
      if (words.map(({ start }) => start).join("").length < 2) return { rows: [], complete: true };

      type R = { name: IndexedName; block: IndexBlock };
      type M = { own: ReadonlySet<number>; named: R[]; score: number; alternatives: R[] } & R;
      const places: R[] = blocks.flatMap((block) => block.places.map((name) => ({ name, block })));
      const from = (pt: LngLat) => (q.proximity ? haversineDistance(pt, q.proximity) : 0);
      const settlements = new Map<(typeof words)[number], R[]>();
      if (words.length > 1) {
        const textual = words.filter(({ number }) => !number);
        const nameable = places
          .filter(
            ({ name }) =>
              reachOf(name) > 0 && textual.some(({ start }) => name.key.includes(`| ${start}`)),
          )
          .sort(
            ({ name: a }, { name: b }) =>
              reachOf(b) - reachOf(a) || from(a.coordinates) - from(b.coordinates),
          );
        for (const word of textual)
          settlements.set(
            word,
            nameable.filter(({ name }) => name.key.includes(` ${word.start}`)),
          );
      }

      const matchName = (key: string, coords: () => LngLat) => {
        const numbersOnly = words.every(({ number }) => number);
        const own = new Set<number>();
        for (const [at, { start, full, number }] of words.entries()) {
          const belongs =
            number && !numbersOnly
              ? (key.includes(` ${full} `) || key.includes(` ${full}|`)) &&
                words.findIndex((w) => w.number === number) === at
              : key.includes(` ${start}`);
          if (belongs) own.add(at);
        }
        if (own.size === 0) return undefined;
        const named: R[] = [];
        for (const [at, word] of words.entries()) {
          if (own.has(at) || (word.number && !numbersOnly)) continue;
          const pt = coords();
          const s = settlements
            .get(word)
            ?.find(({ name }) => haversineDistance(name.coordinates, pt) <= reachOf(name) * 2);
          if (!s) return undefined;
          named.push(s);
        }
        const phrase = (form: "start" | "full") =>
          `| ${words.flatMap((w, at) => (own.has(at) ? [w[form]] : [])).join(" ")}`;
        const starts = key.includes(phrase("full")) || key.includes(phrase("start"));
        return { own, named, score: key.includes(`${phrase("full")}|`) ? 2 : starts ? 1.5 : 1 };
      };

      const matches = new Map<string, M>();
      const consider = (block: IndexBlock, key: string, read: () => IndexedName) => {
        let loaded: IndexedName | undefined;
        const load = () => (loaded ??= read());
        const match = matchName(key, () => load().coordinates);
        if (!match) return;
        const name = load();
        const nearness = 1 / (1 + from(name.coordinates) / 10_000);
        const size = name.type === "region" ? reachOf(name) / 15_000 : 0;
        const score = match.score + nearness + size + name.fame;
        const { x, y } = tileAt(name.coordinates, block.nameZoom);
        const id = name.type === "street" ? `${name.key}${x}/${y}` : name.id;
        const known = matches.get(id);
        if (known && known.score >= score) known.alternatives.push({ name, block });
        else {
          const alternatives = known ? [known, ...known.alternatives] : [];
          matches.set(id, { ...match, name, block, alternatives, score });
        }
      };
      const best = () => [...matches].sort(([, a], [, b]) => b.score - a.score).slice(0, 100);
      for (const { name, block } of places) consider(block, name.key, () => name);

      const required = words.filter((w) => !w.number && !settlements.get(w)?.length);
      const seeds = required.length
        ? [required.reduce((a, b) => (b.start.length > a.start.length ? b : a))]
        : words;
      const anchors = [...settlements.values()].flatMap((found) => found.slice(0, 8));
      const distance = ({ center }: IndexBlock) =>
        Math.min(
          from(center),
          ...anchors.map(({ name }) => haversineDistance(name.coordinates, center)),
        );
      const parts = new Set<string>();
      const nearest = blocks
        .map((block) => ({ block, distance: distance(block) }))
        .sort((a, b) => a.distance - b.distance)
        .filter(({ block }) => parts.add(block.center.join()).size <= 32);

      for (const { block } of nearest) {
        const lines = await idx.names(block, q.signal);
        const seen = new Set<number>();
        for (const seed of seeds.map((w) => w.start)) {
          let at = lines.indexOf(` ${seed}`);
          while (at !== -1) {
            const start = lines.lastIndexOf("\n", at) + 1;
            const tab = lines.indexOf("\t", start);
            if (at < tab && !seen.has(start)) {
              seen.add(start);
              consider(block, lines.slice(start, tab), () => decodeName(lines, start));
            }
            const nl = lines.indexOf("\n", at);
            if (nl === -1) break;
            at = lines.indexOf(` ${seed}`, nl);
          }
        }
        if (matches.size > 100) {
          const kept = best();
          matches.clear();
          for (const [id, m] of kept) matches.set(id, m);
        }
      }

      const surroundingsRef = (point: LngLat, named: readonly R[]) => {
        const closest = (district: boolean) => {
          const wanted = ({ name }: R) => DISTRICTS.has(placeKind(name)) === district;
          let bestPlace = named.find(wanted);
          let share = bestPlace ? 0 : 1;
          for (const p of places) {
            if (!wanted(p)) continue;
            const { coordinates } = p.name;
            if (Math.abs(coordinates[1] - point[1]) > 0.2) continue;
            const next = haversineDistance(coordinates, point) / reachOf(p.name);
            if (next < share) [bestPlace, share] = [p, next];
          }
          return bestPlace ? [bestPlace] : [];
        };
        return [...closest(true), ...closest(false)];
      };

      const context: SuggestionScoreContext = {
        query: q.query,
        proximity: q.proximity ?? undefined,
        zoom: q.zoom,
      };
      const label = ({ names }: TileName) =>
        resolveLabelName(names, q.locale) ??
        names[LOCAL_SCRIPT_NAME_KEY] ??
        Object.values(names)[0] ??
        "";
      const describe = ({ named }: M, coordinates: LngLat, own: Attribution[]) => {
        const around = surroundingsRef(coordinates, named);
        const sublabel = snapshotContributors(...around.map(({ block }) => block.contributors));
        return {
          sublabel: [...new Set(around.map(({ name }) => label(name)))].join(", ") || undefined,
          contributors: snapshotContributors(own, sublabel),
          fieldContributors: {
            id: own,
            type: own,
            rawCategory: own,
            coordinates: own,
            label: own,
            address: own,
            sublabel,
          },
        };
      };

      const rows = best()
        .map(([, m]) => m)
        .map((match) => {
          const { id, type, rawCategory, coordinates, names, fame } = match.name;
          const shown = label(match.name);
          const answers = (name: string) => {
            const key = ` ${matchKey(name)}`;
            return words.every(({ start }, at) => !match.own.has(at) || key.includes(` ${start}`));
          };
          const alias = answers(shown) ? undefined : Object.values(names).find(answers);
          const { contributors } = match.block;
          const row: AutocompleteResult = {
            id,
            type,
            rawCategory,
            coordinates,
            label: shown,
            address: "",
            fame,
            ...(type === "region" ? { contributors } : describe(match, coordinates, contributors)),
            ...(alias && {
              searchMatch: { kind: "name", value: alias, normalized: normalizeSearchTerm(alias) },
            }),
          };
          return { row, score: suggestionScore(row, context) };
        });

      rows.sort((a, b) => b.score - a.score);
      const unique: AutocompleteResult[] = [];
      for (const { row } of rows) {
        if (unique.length === 20) break;
        const isSame = (other: AutocompleteResult) => {
          if (row.type !== "street" || other.type !== "street") return sameSuggestion(row, other);
          if (row.label !== other.label || !row.coordinates || !other.coordinates) return false;
          return haversineDistance(row.coordinates, other.coordinates) < 3_000;
        };
        if (!unique.some(isSame)) unique.push(row);
      }
      return { rows: unique, complete: true };
    }

    // Deterministic LCG PRNG for reproducible randomized differential testing.
    let seed = 0x10_42_cafe;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const pick = <T>(items: readonly T[]): T => {
      const value = items[Math.floor(rand() * items.length)];
      if (value === undefined) throw new Error("empty pool");
      return value;
    };

    const placeKinds = [
      "place/city",
      "place/town",
      "place/village",
      "place/hamlet",
      "place/borough",
      "place/suburb",
      "place/quarter",
      "place/neighbourhood",
      "place/locality",
    ];
    const placeWords = [
      "Berlin",
      "Potsdam",
      "Mitte",
      "Altona",
      "Neustadt",
      "Spandau",
      "Nord",
      "Sued",
    ];
    const streetWords = [
      "Hauptstrasse",
      "Bahnhofstrasse",
      "Berliner Strasse",
      "Gartenweg",
      "Torstrasse",
      "Cafe Central",
      "Backerei Schmidt",
      "A B Markt",
      "Strasse des 17 Juni",
    ];

    const blocks: IndexBlock[] = [];
    const blockLines = new Map<IndexBlock, string>();
    for (let b = 0; b < 12; b++) {
      const baseLng = b === 10 ? 179.85 : 10.0 + (b % 4) * 0.4;
      const baseLat = b === 11 ? 81.8 : 51.0 + Math.floor(b / 4) * 0.4;
      const places: IndexedName[] = [];
      for (let p = 0; p < 30; p++) {
        const lng = baseLng + (p % 6) * 0.04;
        const lat = baseLat + Math.floor(p / 6) * 0.04;
        const name =
          p < 3 ? `${pick(placeWords)}` : `${pick(placeWords)} ${pick(placeWords)} ${b}_${p}`;
        const rawCategory = pick(placeKinds);
        const key = `| ${matchKey(name)}|`;
        places.push({
          key,
          id: `p:${b}:${p}`,
          type: "region",
          rawCategory,
          coordinates: [lng > 180 ? lng - 360 : lng, lat],
          names: { name },
          fame: Math.round(rand() * 10) / 10,
        });
      }
      const block: IndexBlock = {
        packageId: b % 2 === 0 ? "pkg-a" : "pkg-b",
        contributors: [{ sourceId: `src-${b % 3}`, name: `Source ${b % 3}` }],
        area: { z: 10, x: 540 + b, y: 330 + Math.floor(b / 4) },
        nameZoom: 14,
        center: [baseLng > 180 ? baseLng - 360 : baseLng + 0.2, baseLat + 0.2],
        places,
      };
      blocks.push(block);
      const lines: string[] = [];
      for (let i = 0; i < 240; i++) {
        const baseName = pick(streetWords);
        const suffix = rand() < 0.25 ? "" : ` ${i % 40}`;
        const label = `${baseName}${suffix}`;
        const alias = rand() < 0.15 ? `${pick(streetWords)} Alt` : undefined;
        const names: Record<string, string> = alias
          ? { name: label, "name:en": alias }
          : { name: label };
        const keys = [...new Set(Object.values(names).map(matchKey))].filter(Boolean);
        const key = `${keys.map((k) => `| ${k}`).join("")}|`;
        const lngRaw = baseLng + rand() * 0.4;
        const lng = lngRaw > 180 ? lngRaw - 360 : lngRaw;
        const lat = baseLat + rand() * 0.4;
        const type = i % 3 === 0 ? "street" : "poi";
        const cat = type === "street" ? "highway/residential" : "amenity/cafe";
        const fame = Math.round(rand() * 10) / 10;
        const tuple = [
          `n:${b}:${i}`,
          type,
          cat,
          [Math.round(lng * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5],
          names,
          fame,
        ];
        // Mix in occasional non-compact formatting to exercise fallback path.
        const json =
          i % 53 === 0 ? JSON.stringify(tuple, null, 0).replace(/,/g, ", ") : JSON.stringify(tuple);
        lines.push(`${key}\t${json}\n`);
      }
      blockLines.set(block, lines.join(""));
    }

    const activePackages = new Set(["pkg-a", "pkg-b"]);
    const mockIdx = {
      async readyBlocks() {
        return blocks.filter((b) => activePackages.has(b.packageId));
      },
      async packageIds() {
        return [...activePackages];
      },
      async names(b: IndexBlock) {
        return blockLines.get(b) ?? "";
      },
      byPreference<T>(items: readonly T[]) {
        return [...items];
      },
      async tile() {
        return { address: { z: 14, x: 0, y: 0 }, bytes: undefined };
      },
    } as unknown as OfflineNameIndex;

    const queries: NameQuery[] = [
      { query: "ha", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "hau", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "hauptstrasse", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "hauptstrasse berlin", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "hauptstrasse 12", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "ba", locale: "en", proximity: [10.6, 51.4], zoom: 13 },
      { query: "bahnhofstrasse", locale: "en", proximity: [10.6, 51.4], zoom: 13 },
      { query: "berlin potsdam", locale: "de", proximity: [10.2, 51.2], zoom: 11 },
      { query: "a b", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "17", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "strasse 17", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "cafe", locale: "en", proximity: null, zoom: undefined },
      { query: "torstrasse", locale: "de", proximity: [179.95, 52.0], zoom: 12 },
      { query: "torstrasse", locale: "de", proximity: [10.2, 82.0], zoom: 12 },
      { query: "xyznotfound", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
      { query: "xyznotfound", locale: "de", proximity: [10.2, 51.2], zoom: 12 },
    ];

    for (const q of queries) {
      const expected = await baselineSearchNames(mockIdx, q);
      const actual = await searchNames(mockIdx, q);
      expect(actual).toEqual(expected);
    }

    // Remove a package and verify warm caches do not serve stale places or lines.
    activePackages.delete("pkg-b");
    for (const q of queries.slice(2, 7)) {
      const expected = await baselineSearchNames(mockIdx, q);
      const actual = await searchNames(mockIdx, q);
      expect(actual).toEqual(expected);
    }
  });
});
