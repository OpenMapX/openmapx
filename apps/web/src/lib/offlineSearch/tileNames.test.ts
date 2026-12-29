import { fromGeojsonVt } from "@maplibre/vt-pbf";
import type { LngLat } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { type MapLayers, mapTile } from "./mapTile.fixtures";
import { tileAt } from "./nameIndex";
import { findTileHouse, readTileNames } from "./tileNames";

/** The middle of a zoom-14 tile in Berlin, about 1.5 km wide. */
const HERE: LngLat = [13.392334, 52.516221];
const TILE = tileAt(HERE, 14);
/** A position some metres east and north of the middle. */
const at = (east: number, north: number): LngLat => [
  HERE[0] + east / 67_700,
  HERE[1] + north / 111_300,
];

function encode(layers: MapLayers): Uint8Array {
  const bytes = mapTile(TILE, layers);
  if (!bytes) throw new Error("no feature lies in the tile");
  return bytes;
}

describe("readTileNames", () => {
  it("reads places with their OSM element, category and names", () => {
    const names = readTileNames(
      encode({
        place: [{ id: 2409500901, tags: { name: "Mitte", class: "suburb" }, at: at(0, 0) }],
        poi: [
          {
            id: 183,
            tags: {
              name: "Brandenburger Tor",
              "name:de": "Brandenburger Tor",
              "name:en": "Brandenburg Gate",
              "name:it": "Porta di Brandeburgo",
              class: "attraction",
              subclass: "attraction",
              rank: 1,
            },
            at: at(50, 50),
          },
        ],
        mountain_peak: [{ id: 72, tags: { name: "Kreuzberg", class: "peak" }, at: at(90, 0) }],
      }),
      TILE,
    );

    expect(names).toMatchObject([
      { id: "osm:node/240950090", type: "region", rawCategory: "place/suburb" },
      {
        id: "osm:relation/18",
        type: "poi",
        rawCategory: "attraction/attraction",
        // The app's languages, without what repeats the local name.
        names: { name: "Brandenburger Tor", "name:en": "Brandenburg Gate" },
      },
      { id: "osm:way/7", type: "poi", rawCategory: "natural/peak" },
    ]);
    expect(names[0]?.coordinates[0]).toBeCloseTo(HERE[0], 4);
    expect(names[0]?.coordinates[1]).toBeCloseTo(HERE[1], 4);
  });

  it("reads every name the map can show", () => {
    const names = readTileNames(
      encode({
        place: [
          { id: 11, tags: { "name:nonlatin": "東京", class: "city" }, at: at(0, 0) },
          {
            id: 21,
            tags: { name: "Praha", name_de: "Prag", name_en: "Praha", class: "city" },
            at: at(50, 0),
          },
          { id: 31, tags: { class: "city" }, at: at(90, 0) },
        ],
      }),
      TILE,
    );
    expect(names.map((name) => name.names)).toEqual([
      { "name:nonlatin": "東京" },
      { name: "Praha", name_de: "Prag" },
    ]);
  });

  it("rates how well a place is known by the languages that name it", () => {
    const names = Object.fromEntries(
      Array.from({ length: 40 }, (_, language) => [`name:x${language}`, "Pergamonmuseum"]),
    );
    const museum = { name: "Pergamonmuseum", class: "museum", ...names };
    const [known, local] = readTileNames(
      encode({
        poi: [
          { id: 11, tags: museum, at: at(0, 0) },
          { id: 21, tags: { name: "Heimatmuseum", class: "museum" }, at: at(50, 0) },
        ],
      }),
      TILE,
    );
    expect(known?.fame).toBeCloseTo(0.6, 1);
    expect(local?.fame).toBe(0);
  });

  it("leaves out station entrances and information boards", () => {
    const names = readTileNames(
      encode({
        poi: ["subway_entrance", "board", "subway"].map((subclass, index) => ({
          id: index * 10 + 1,
          tags: { name: "Alexanderplatz", class: "x", subclass },
          at: at(index * 30, 0),
        })),
      }),
      TILE,
    );
    expect(names.map(({ rawCategory }) => rawCategory)).toEqual(["x/subway"]);
  });

  it("lists a street once and identifies it by its position", () => {
    const street = { name: "Torstraße", class: "secondary" };
    const names = readTileNames(
      encode({
        transportation_name: [
          { tags: street, at: [at(-200, 0), at(-100, 0)] },
          { tags: street, at: [at(100, 0), at(200, 0)] },
          { tags: { ref: "B 2", class: "primary" }, at: [at(0, 50), at(50, 50)] },
        ],
      }),
      TILE,
    );

    expect(names).toHaveLength(1);
    expect(names[0]).toMatchObject({ type: "street", rawCategory: "highway/secondary" });
    expect(names[0]?.id).toMatch(/^coordinate:/);
  });

  it("leaves what lies in the tile's margin to the neighbouring tile", () => {
    const names = readTileNames(
      encode({
        poi: [
          { id: 11, tags: { name: "Hier", class: "shop" }, at: at(0, 0) },
          { id: 21, tags: { name: "Nebenan", class: "shop" }, at: at(780, 0) },
        ],
        transportation_name: [
          { tags: { name: "Torstraße", class: "minor" }, at: [at(600, 0), at(900, 0)] },
        ],
      }),
      TILE,
    );
    expect(names.map(({ names: { name } }) => name)).toEqual(["Hier", "Torstraße"]);
    expect(names[1]?.coordinates[0]).toBeLessThan(at(744, 0)[0]);
  });

  it("selects a segment midpoint when it is closer to the tile center than either endpoint", () => {
    // Line passes directly across the tile center from west to east; midpoint is at (0, 0).
    const names = readTileNames(
      encode({
        transportation_name: [
          {
            tags: { name: "Mittelweg", class: "residential" },
            at: [at(-400, 0), at(400, 0)],
          },
        ],
      }),
      TILE,
    );
    expect(names).toHaveLength(1);
    expect(names[0]?.coordinates[0]).toBeCloseTo(HERE[0], 3);
    expect(names[0]?.coordinates[1]).toBeCloseTo(HERE[1], 3);
  });

  it("excludes empty language tags and name:latin / name:nonlatin from fame count", () => {
    const [place] = readTileNames(
      encode({
        poi: [
          {
            id: 41,
            tags: {
              name: "Park",
              "name:latin": "Park",
              "name:nonlatin": "公園",
              "name:empty": "",
              class: "park",
            },
            at: at(0, 0),
          },
        ],
      }),
      TILE,
    );
    expect(place?.names).toEqual({ name: "Park", "name:nonlatin": "公園" });
    expect(place?.fame).toBe(0);
  });
});

describe("findTileHouse", () => {
  const streets: MapLayers = {
    transportation_name: [
      { tags: { name: "Torstraße", class: "secondary" }, at: [at(-300, 0), at(300, 0)] },
      { tags: { name: "Ackerstraße", class: "minor" }, at: [at(0, 0), at(0, 300)] },
    ],
  };
  const find = (houses: MapLayers[string], street: string, number: string) =>
    findTileHouse(encode({ ...streets, housenumber: houses }), TILE, street, number);

  it("chooses the house nearest to the street among those with the number", () => {
    // Houses that share a number are one feature with several points.
    const houses = [{ id: 992, tags: { housenumber: "12" }, at: [at(15, 200), at(-200, 15)] }];
    expect(find(houses, "Torstraße", "12")?.coordinates[0]).toBeCloseTo(at(-200, 0)[0], 4);
    expect(find(houses, "Ackerstraße", "12")?.coordinates[1]).toBeCloseTo(at(0, 200)[1], 4);
  });

  it("chooses the house nearest to the only street", () => {
    const houses = [{ id: 992, tags: { housenumber: "12" }, at: [at(-100, 70), at(-200, 10)] }];
    const bytes = encode({
      transportation_name: streets.transportation_name?.slice(0, 1) ?? [],
      housenumber: houses,
    });
    const house = findTileHouse(bytes, TILE, "Torstraße", "12");
    expect(house?.coordinates[0]).toBeCloseTo(at(-200, 0)[0], 4);
  });

  it("keeps the OSM element of a house that shares its number with no other", () => {
    const houses = [{ id: 992, tags: { housenumber: "12" }, at: at(-200, 15) }];
    expect(find(houses, "Torstraße", "12")?.id).toBe("osm:way/99");
  });

  it("accepts a corner house a little closer to the side street", () => {
    const houses = [{ id: 992, tags: { housenumber: "12" }, at: at(12, 18) }];
    expect(find(houses, "Torstraße", "12")?.id).toBe("osm:way/99");
  });

  it("prefers the clear match to a number exactly on the crossing, in either order", () => {
    const crossing = { id: 112, tags: { housenumber: "12" }, at: at(0, 0) };
    const clear = { id: 992, tags: { housenumber: "12" }, at: at(-200, 15) };
    for (const houses of [
      [clear, crossing],
      [crossing, clear],
    ]) {
      expect(find(houses, "Torstraße", "12")?.id).toBe("osm:way/99");
    }
  });

  it("compares distances in the same units when the layers use different extents", () => {
    // Both layers describe the same tile. Its centre is 2048 in one and 4096 in the other.
    const road = encode({ transportation_name: streets.transportation_name?.slice(0, 1) ?? [] });
    const house = fromGeojsonVt(
      {
        housenumber: {
          features: [{ id: 992, type: 1, tags: { housenumber: "12" }, geometry: [[4096, 4196]] }],
        },
      },
      { version: 2, extent: 8192 },
    );
    const tile = new Uint8Array([...road, ...house]);
    expect(findTileHouse(tile, TILE, "Torstraße", "12")?.id).toBe("osm:way/99");
  });

  it("finds nothing when the number belongs to another street or stands too far away", () => {
    expect(
      find([{ tags: { housenumber: "12" }, at: at(15, 200) }], "Torstraße", "12"),
    ).toBeUndefined();
    expect(
      find([{ tags: { housenumber: "12" }, at: at(-250, 150) }], "Torstraße", "12"),
    ).toBeUndefined();
    expect(
      find([{ tags: { housenumber: "12" }, at: at(-200, 15) }], "Torstraße", "14"),
    ).toBeUndefined();
  });

  it.each([
    ["12 A", "12a"],
    ["12-14", "14"],
    ["7;12", "12"],
    // How the tiles write the list 7;9;12.
    ["7–12", "12"],
    ["12/3", "12/3"],
    ["12 - 14", "12-14"],
    ["7;12 - 14", "12-14"],
    ["12a-c, 16", "12a-c"],
    ["41-12–14", "41-12"],
    ["7;12–14", "12-14"],
  ])("reads the tagged number %s as %s", (housenumber, number) => {
    const houses = [{ tags: { housenumber }, at: at(-200, 15) }];
    expect(find(houses, "Torstraße", number)).toBeDefined();
  });

  it.each([
    ["12/3", "3"],
    ["12/3", "12"],
    ["41-12", "12"],
    ["41-12;14", "12"],
    ["7;12-14", "13"],
    ["3", "12/3"],
    ["12", "12-14"],
  ])("does not read the tagged number %s as %s", (housenumber, number) => {
    const houses = [{ tags: { housenumber }, at: at(-200, 15) }];
    expect(find(houses, "Torstraße", number)).toBeUndefined();
  });
});
