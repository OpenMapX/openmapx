import "fake-indexeddb/auto";
import { type BoundingBox, CATEGORY_FILTERS, type LngLat } from "@openmapx/core";
import { describe, expect, it, vi } from "vitest";
import { findCategoryPlaces, OFFLINE_CATEGORIES } from "./categoryPlaces";
import { type DownloadedArea, downloadedAreas } from "./mapTile.fixtures";
import { OfflineNameIndex, tileAt } from "./nameIndex";

const VIEW: BoundingBox = { west: 13.38, south: 52.51, east: 13.41, north: 52.53 };
const pharmacies = { category: "pharmacies", bbox: VIEW, locale: "de", kindLabel: () => "" };

let nextId = 1;
const poi = (kind: string, name: string | undefined, at: LngLat = [13.395, 52.52]) => {
  const [category, subclass] = kind.split("/");
  const tags = { class: `${category}`, subclass: `${subclass}`, ...(name && { name }) };
  return { id: nextId++ * 10 + 1, tags, at };
};
const area = (
  places: ReturnType<typeof poi>[],
  bbox: BoundingBox = VIEW,
  id = "berlin",
): DownloadedArea => ({ id, bbox, layers: { poi: places } });

function find(category: string, areas: DownloadedArea[], bbox = VIEW) {
  const { resolver, read, isStored } = downloadedAreas(areas);
  const found = findCategoryPlaces(new OfflineNameIndex(resolver, isStored), {
    category,
    bbox,
    locale: "de",
    kindLabel: ({ subclass }) => `kind:${subclass}`,
  });
  return { found, read, resolver };
}
const listed = async (category: string, places: ReturnType<typeof poi>[]) =>
  (await find(category, [area(places)]).found).places.map(({ name }) => name).sort();

describe("findCategoryPlaces", () => {
  it("lists every kind of a category, and says which kind a place is", async () => {
    const { places, total, truncated, areas } = await find("restaurants", [
      area([
        poi("restaurant/restaurant", "Zur Linde"),
        poi("cafe/cafe", "Café Anna", [13.4, 52.52]),
        poi("shop/bakery", "Bäckerei", [13.39, 52.52]),
      ]),
    ]).found;
    expect(places).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^osm:node\/\d+$/),
        name: "Zur Linde",
        category: "restaurant",
        categoryLabel: "kind:restaurant",
        contributors: expect.arrayContaining([
          expect.objectContaining({ name: "Map data of the town" }),
        ]),
      }),
      expect.objectContaining({ name: "Café Anna", categoryLabel: "kind:cafe" }),
    ]);
    expect({ total, truncated, areas }).toEqual({ total: 2, truncated: false, areas: "all" });
  });

  it("lists places without a name only where people look for them all the same", async () => {
    expect(await listed("toilets", [poi("toilets/toilets", undefined)])).toEqual(["kind:toilets"]);
    expect(await listed("restaurants", [poi("restaurant/restaurant", undefined)])).toEqual([]);
    // A car wash belongs to the repair shops, but is not what they are named after.
    expect(await listed("car_repair", [poi("car/car_wash", undefined)])).toEqual([]);
  });

  it("tells places apart that share a value on the map", async () => {
    const university = poi("college/university", "Universität");
    const office = poi("office/university", "Verwaltung der Universität");
    expect(await listed("schools", [university, office])).toEqual(["Universität"]);
    const church = poi("place_of_worship/christian", "Dom");
    const mosque = poi("place_of_worship/muslim", "Moschee");
    expect(await listed("mosques", [church, mosque])).toEqual(["Moschee"]);
    expect(await listed("churches", [church, mosque])).toEqual(["Dom"]);
  });

  it("lists the two directions of a stop once, and each kind of stop there", async () => {
    const stops = [
      poi("bus/bus_stop", "Rathaus", [13.395, 52.52]),
      poi("bus/bus_stop", "Rathaus", [13.396, 52.52]),
      poi("railway/subway", "Rathaus", [13.3955, 52.52]),
      // Another village has a town hall too.
      poi("bus/bus_stop", "Rathaus", [13.405, 52.52]),
      poi("railway/subway_entrance", "Rathaus", [13.3951, 52.52]),
    ];
    const { places } = await find("transit", [area(stops)]).found;
    expect(places.map(({ categoryLabel }) => categoryLabel).sort()).toEqual([
      "kind:bus_stop",
      "kind:bus_stop",
      "kind:subway",
    ]);
  });

  it("looks only at the visible part of the areas", async () => {
    const inside = poi("pharmacy/pharmacy", "Adler", [13.385, 52.52]);
    const outside = poi("pharmacy/pharmacy", "Löwen", [13.405, 52.52]);
    const { found, read } = find("pharmacies", [area([inside, outside])], {
      ...VIEW,
      west: 13.2,
      east: 13.39,
    });
    expect((await found).places.map(({ name }) => name)).toEqual(["Adler"]);
    expect(read.length).toBeLessThan(6);

    const away = find("pharmacies", [area([inside])], { west: 9, south: 53, east: 9.1, north: 54 });
    expect(await away.found).toMatchObject({ places: [], areas: "none" });
    expect(away.read).toEqual([]);
  });

  it("searches 8 km around the middle of a wide view and says so", async () => {
    const wide = { west: 12.9, south: 52.3, east: 13.9, north: 52.7 };
    const near = poi("pharmacy/pharmacy", "Adler", [13.4, 52.5]);
    const diagonal = poi("pharmacy/pharmacy", "Bären", [13.5, 52.56]);
    const far = poi("pharmacy/pharmacy", "Löwen", [13.85, 52.5]);
    const east = { ...wide, west: 13.7 };
    const areas = [area([near, diagonal, far], wide), area([far], east, "east")];
    const { found, read } = find("pharmacies", areas, wide);
    const { places, ...rest } = await found;
    expect(places.map(({ name }) => name)).toEqual(["Adler"]);
    expect(rest).toEqual({ total: undefined, truncated: false, clipped: true, areas: "all" });
    expect(read.length).toBeLessThan(200);

    // Within the 16 km square around the middle, but more than 8 km away.
    const corner = { west: 13.49, south: 52.55, east: 13.9, north: 52.7 };
    const beside = find("pharmacies", [area([], corner)], wide);
    expect(await beside.found).toMatchObject({ clipped: true, areas: "none" });
    expect(beside.read).toEqual([]);
  });

  it("finds places when the map shows another copy of the world", async () => {
    const copy = { ...VIEW, west: VIEW.west - 360, east: VIEW.east - 360 };
    const { places } = await find("pharmacies", [area([poi("pharmacy/pharmacy", "Adler")])], copy)
      .found;
    expect(places[0]?.coordinates[0]).toBeCloseTo(13.395, 4);
  });

  it.each([
    ["west", 179.95, 180.03],
    ["east", -180.03, -179.95],
  ])(
    "finds the places on both sides of 180 degrees in a view that starts in the %s",
    async (_side, west, east) => {
      const view = { west, south: 0, east, north: 0.01 };
      const adler = poi("pharmacy/pharmacy", "Adler", [179.98, 0.005]);
      const lion = poi("pharmacy/pharmacy", "Löwen", [-179.985, 0.005]);
      const away = poi("pharmacy/pharmacy", "Schwan", [-179.9, 0.005]);
      const downloaded = [
        [
          area([adler], { ...view, west: 179.96, east: 179.999 }, "fiji"),
          area([lion, away], { ...view, west: -179.999, east: -179.98 }, "samoa"),
        ],
        [area([adler, lion, away], { ...view, west: -180, east: 180 }, "both")],
      ];
      for (const areas of downloaded) {
        const { resolver, isStored } = downloadedAreas(areas);
        resolver.packageForCoordinate = ([lng]) =>
          resolver.get(areas.find(({ bbox }) => lng >= bbox.west && lng <= bbox.east)?.id ?? "");
        const { places, ...rest } = await findCategoryPlaces(
          new OfflineNameIndex(resolver, isStored),
          {
            category: "pharmacies",
            bbox: view,
            locale: "de",
            kindLabel: () => "",
          },
        );
        expect(places.map(({ name }) => name).sort()).toEqual(["Adler", "Löwen"]);
        expect(rest).toEqual({ total: 2, truncated: false, clipped: false, areas: "all" });
      }
    },
  );

  it("stops when nobody waits any more, also after the last tile", async () => {
    const { resolver, isStored } = downloadedAreas([area([poi("pharmacy/pharmacy", "Adler")])]);
    const leave = new AbortController();
    const reader = await resolver.openReader("berlin");
    const readTile = reader.tile.bind(reader);
    vi.spyOn(reader, "tile").mockImplementation((z, x, y) => {
      leave.abort();
      return readTile(z, x, y);
    });
    vi.spyOn(resolver, "openReader").mockResolvedValue(reader);
    const found = findCategoryPlaces(new OfflineNameIndex(resolver, isStored), {
      category: "pharmacies",
      bbox: { west: 13.394, south: 52.519, east: 13.396, north: 52.521 },
      locale: "de",
      kindLabel: () => "",
      signal: leave.signal,
    });
    await expect(found).rejects.toThrow();
  });

  it("lists the places of the area that the map shows where several overlap", async () => {
    const old = { ...poi("pharmacy/pharmacy", "Adler"), id: 7771 };
    const renamed = { ...old, tags: { ...old.tags, name: "Neue Adler" } };
    const closed = poi("pharmacy/pharmacy", "Löwen");
    const areas = [area([old, closed]), area([renamed], VIEW, "potsdam")];
    const { resolver, isStored } = downloadedAreas(areas);
    resolver.packageForCoordinate = (_, ids) =>
      resolver.get(ids?.includes("potsdam") ? "potsdam" : "berlin");
    const { places } = await findCategoryPlaces(
      new OfflineNameIndex(resolver, isStored),
      pharmacies,
    );
    expect(places.map(({ name }) => name)).toEqual(["Neue Adler"]);
  });

  it("lists a place in overlapping areas once, and the others when an area cannot be read", async () => {
    const shared = poi("pharmacy/pharmacy", "Adler");
    const areas = [area([shared]), area([shared], VIEW, "potsdam")];
    expect((await find("pharmacies", areas).found).places).toHaveLength(1);

    const damaged = new Set(["berlin"]);
    const { resolver, isStored } = downloadedAreas(areas);
    const open = resolver.openReader.bind(resolver);
    vi.spyOn(resolver, "openReader").mockImplementation((id) =>
      damaged.has(id) ? Promise.reject(new Error("damaged")) : open(id),
    );
    const again = () => findCategoryPlaces(new OfflineNameIndex(resolver, isStored), pharmacies);
    expect(await again()).toMatchObject({
      places: [{ name: "Adler" }],
      total: undefined,
      areas: "some",
    });
    damaged.add("potsdam");
    expect(await again()).toMatchObject({ places: [], total: undefined, areas: "unreadable" });
  });

  it("keeps reading after a damaged tile and falls back only in that tile", async () => {
    const shared = poi("pharmacy/pharmacy", "Adler");
    const closed = poi("pharmacy/pharmacy", "Löwen", [13.395, 52.529]);
    const later = poi("pharmacy/pharmacy", "Bären", [13.405, 52.52]);
    const { resolver, isStored } = downloadedAreas([
      area([shared, closed]),
      area([later], VIEW, "new"),
    ]);
    // The map prefers the newer area even though it is read last.
    resolver.packageForCoordinate = (_, ids) =>
      resolver.get(ids?.includes("new") ? "new" : "berlin");
    const reader = await resolver.openReader("new");
    const damaged = tileAt(shared.at, 14);
    const read = reader.tile.bind(reader);
    vi.spyOn(reader, "tile").mockImplementation(async (z, x, y) => {
      if (x === damaged.x && y === damaged.y) throw new Error("damaged");
      return read(z, x, y);
    });
    const open = resolver.openReader.bind(resolver);
    vi.spyOn(resolver, "openReader").mockImplementation((id) =>
      id === "new" ? Promise.resolve(reader) : open(id),
    );
    const result = await findCategoryPlaces(new OfflineNameIndex(resolver, isStored), pharmacies);
    expect(result.places.map(({ name }) => name).sort()).toEqual(["Adler", "Bären"]);
    expect(result).toMatchObject({ areas: "some", total: undefined });
  });

  it("falls back for both independent payload failures even if storage reuses an error", async () => {
    const second = poi("pharmacy/pharmacy", "Adler", [13.395, 52.529]);
    const { resolver, isStored } = downloadedAreas([area([]), area([second], VIEW, "old")]);
    const reader = await resolver.openReader("berlin");
    const open = resolver.openReader.bind(resolver);
    resolver.openReader = (id) => (id === "berlin" ? Promise.resolve(reader) : open(id));
    const error = new Error("payload unavailable");
    const tile = vi.spyOn(reader, "tile").mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const result = await findCategoryPlaces(new OfflineNameIndex(resolver, isStored), pharmacies);

    expect(result).toMatchObject({ areas: "some", places: [{ name: "Adler" }] });
    expect(tile).toHaveBeenCalledTimes(6);
  });

  it("falls back from an unreadable archive without waiting for a pending sibling", async () => {
    const later = poi("pharmacy/pharmacy", "Adler");
    const { resolver, isStored } = downloadedAreas([area([]), area([later], VIEW, "old")]);
    const reader = await resolver.openReader("berlin");
    const open = resolver.openReader.bind(resolver);
    resolver.openReader = (id) => (id === "berlin" ? Promise.resolve(reader) : open(id));
    vi.spyOn(reader, "tile")
      .mockRejectedValueOnce(new Error("storage unavailable"))
      .mockReturnValueOnce(new Promise<never>(() => {}));
    vi.spyOn(reader, "canReadHeader").mockResolvedValue(false);
    const search = findCategoryPlaces(new OfflineNameIndex(resolver, isStored), pharmacies);
    expect(
      await Promise.race([search, new Promise((resolve) => setTimeout(resolve, 0))]),
    ).toMatchObject({
      areas: "some",
      places: [{ name: "Adler" }],
    });
  });

  it("stops reading an unavailable archive and allows fallback for the remaining tiles", async () => {
    // Spans 30 zoom-14 tiles (~2 waves at concurrency 16), all within 8 km of the center.
    const multiWave: BoundingBox = { west: 13.34, south: 52.49, east: 13.45, north: 52.55 };
    const later = poi("pharmacy/pharmacy", "Adler", [13.44, 52.495]);
    const { resolver, isStored } = downloadedAreas([
      area([], multiWave),
      area([later], multiWave, "old"),
    ]);
    const reader = await resolver.openReader("berlin");
    const open = resolver.openReader.bind(resolver);
    vi.spyOn(resolver, "openReader").mockImplementation((id) =>
      id === "berlin" ? Promise.resolve(reader) : open(id),
    );
    const tile = vi
      .spyOn(reader, "tile")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("storage unavailable"));
    const header = vi.spyOn(reader, "canReadHeader").mockResolvedValue(false);
    const index = new OfflineNameIndex(resolver, isStored);
    const query = { ...pharmacies, bbox: multiWave };
    expect(await findCategoryPlaces(index, query)).toMatchObject({
      areas: "some",
      places: [{ name: "Adler" }],
      total: undefined,
    });
    // Wave 1 reads 16 tiles; wave 2 is never dispatched once the header check fails.
    expect(tile).toHaveBeenCalledTimes(16);
    expect(header).toHaveBeenCalledTimes(1);

    tile.mockRestore();
    header.mockRestore();
    expect(await findCategoryPlaces(index, query)).toMatchObject({ areas: "all", places: [] });
  });

  it("marks later same-wave tiles as failed when an earlier tile reports an unavailable archive", async () => {
    const later = poi("pharmacy/pharmacy", "Adler", [13.405, 52.512]);
    const { resolver, isStored } = downloadedAreas([area([]), area([later], VIEW, "old")]);
    const reader = await resolver.openReader("berlin");
    const open = resolver.openReader.bind(resolver);
    vi.spyOn(resolver, "openReader").mockImplementation((id) =>
      id === "berlin" ? Promise.resolve(reader) : open(id),
    );
    // Tile 0 succeeds, tile 1 rejects and header is unreadable, tiles 2..5 resolve.
    // Even though tiles 2..5 resolved in the same wave, processing in ascending order
    // must mark them failed so "Adler" still falls back to "old".
    vi.spyOn(reader, "tile")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("storage unavailable"))
      .mockResolvedValue(undefined);
    const header = vi.spyOn(reader, "canReadHeader").mockResolvedValue(false);
    const index = new OfflineNameIndex(resolver, isStored);
    expect(await findCategoryPlaces(index, pharmacies)).toMatchObject({
      areas: "some",
      places: [{ name: "Adler" }],
      total: undefined,
    });
    expect(header).toHaveBeenCalledTimes(1);
  });

  it("discards places from a download removed during the search", async () => {
    const { resolver } = downloadedAreas([
      area([poi("pharmacy/pharmacy", "Adler")]),
      area([poi("pharmacy/pharmacy", "Löwen")], VIEW, "kept"),
    ]);
    let removed = false;
    const open = resolver.openReader.bind(resolver);
    vi.spyOn(resolver, "openReader").mockImplementation((id) => {
      if (id === "kept") removed = true;
      return open(id);
    });
    const index = new OfflineNameIndex(resolver, async (id) => !removed || id === "kept");
    expect(await findCategoryPlaces(index, pharmacies)).toMatchObject({
      places: [{ name: "Löwen" }],
      areas: "all",
      total: 1,
    });
  });

  it("distinguishes readable empty tiles from a wholly unreadable download", async () => {
    const { resolver, isStored } = downloadedAreas([area([])]);
    const reader = await resolver.openReader("berlin");
    const read = vi.spyOn(reader, "tile").mockRejectedValue(new Error("damaged"));
    vi.spyOn(resolver, "openReader").mockResolvedValue(reader);
    const index = new OfflineNameIndex(resolver, isStored);
    expect(await findCategoryPlaces(index, pharmacies)).toMatchObject({
      areas: "unreadable",
      total: undefined,
    });
    read.mockResolvedValueOnce(undefined);
    expect(await findCategoryPlaces(index, pharmacies)).toMatchObject({
      areas: "some",
      total: undefined,
    });
  });

  it("offers only categories it can look for", () => {
    const ids = OFFLINE_CATEGORIES.map(({ id }) => id);
    expect(ids).toEqual(expect.arrayContaining(["fuel", "ev_charging", "transit", "gyms"]));
    expect(ids).not.toContain("beaches");
    expect(ids.filter((id) => !CATEGORY_FILTERS[id])).toEqual([]);
  });
});

it.each(["tile", "header"])("cancels without waiting for a pending %s read", async (pending) => {
  const { resolver, isStored } = downloadedAreas([area([])]);
  const reader = await resolver.openReader("berlin");
  resolver.openReader = async () => reader;
  const started = Promise.withResolvers<void>();
  const sibling = Promise.withResolvers<never>();
  const block = () => {
    started.resolve();
    return sibling.promise;
  };
  if (pending === "tile") {
    vi.spyOn(reader, "tile").mockResolvedValueOnce(undefined).mockImplementationOnce(block);
  } else {
    vi.spyOn(reader, "tile").mockRejectedValueOnce(new Error("storage interrupted"));
    vi.spyOn(reader, "canReadHeader").mockImplementation(block);
  }
  const controller = new AbortController();
  const search = findCategoryPlaces(new OfflineNameIndex(resolver, isStored), {
    ...pharmacies,
    signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  try {
    await expect(
      Promise.race([search, new Promise((resolve) => setTimeout(resolve, 0))]),
    ).rejects.toBe(controller.signal.reason);
  } finally {
    sibling.reject(new Error("late storage failure"));
  }
});
