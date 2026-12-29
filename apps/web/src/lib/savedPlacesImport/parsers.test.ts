import { savedMatchKeys } from "@openmapx/core/place-ids";
import { placesToGeoJson, placesToGpx, placesToKml } from "@openmapx/core/saved-place-export";
import { strToU8, zipSync } from "fflate";
import { assert, describe, expect, it } from "vitest";
import { nth } from "@/test";
import { coordinatesFromGoogleUrl, s2CellCenter } from "./googleUrl";
import { parseImportFiles, parseImportText } from "./index";

const parse = (name: string, text: string) => parseImportText(name, text);
const current = (coordinates = [13.4, 52.5]) => ({
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates },
      properties: {
        google_maps_url: "https://maps.google.com/?q=Berlin&ftid=0xd193384e8ee1c83:0x1",
        location: { name: "Cafe", address: "Street 1" },
      },
    },
  ],
});

describe("saved place file parsers", () => {
  it.each(["Title,Note,URL,Tags,Comment", "Title,Note,URL,Comment"])(
    "maps Takeout columns by header: %s",
    (header) => {
      const tagged = header.includes("Tags");
      const result = parse(
        "Trip.csv",
        `\uFEFFList description\r\n\r\n${header}\r\n${tagged ? ",,,," : ",,,"}\r\n"Cafe, West","Line one\nLine two",https://google.com/maps/place/Cafe/data=!3d52.5!4d13.4,${tagged ? "food;coffee," : ""}My comment`,
      );
      expect(result[0]?.places[0]).toMatchObject({
        name: "Cafe, West",
        lat: 52.5,
        lng: 13.4,
        status: "exact",
        note: `Line one\nLine two\n\nMy comment${tagged ? "\n\nTags: food, coffee" : ""}`,
      });
    },
  );
  it.each([
    "https://www.google.com/maps/place/Synthetic/data=!4m2!3m1!1s0x1:0x2",
    "https://google.co.uk/maps/search/Synthetic",
    "https://www.google.com.au/maps/place/Synthetic",
    "https://maps.google.de/?q=Synthetic",
    "https://maps.google.co.uk/?cid=123",
    "https://google.com/?q=Synthetic",
    "https://google.com/?cid=123",
    "https://maps.app.goo.gl/synthetic",
    "https://goo.gl/maps/synthetic",
  ])("accepts a Maps save from %s", (url) => {
    expect(parse("Mixed.csv", `Title,URL\nSynthetic,${url}`)[0]?.places).toEqual([
      expect.objectContaining({ name: "Synthetic" }),
    ]);
  });
  it.each([
    "https://www.google.com",
    "https://www.google.com/search?q=film",
    "https://images.google.com/?q=film",
    "https://www.google.com/imgres?imgurl=film",
    "https://example.test/maps/place/Synthetic",
    "https://google.com.example.test/maps/place/Synthetic",
    "https://goo.gl/other/synthetic",
    "javascript:alert(1)",
    "",
  ])("ignores non-place saves in a mixed standalone Takeout CSV: %s", (url) => {
    const lists = parse(
      "Mixed.csv",
      `Title,URL\nFilm,${url}\nSynthetic,https://google.com/maps/place/Synthetic`,
    );
    expect(lists[0]?.places.map((place) => place.name)).toEqual(["Synthetic"]);
  });
  it("keeps explicit coordinates when a standalone CSV also has Title and URL", () => {
    const csv = [
      "Title,Latitude,Longitude,URL",
      "Cafe,52,13,https://example.test/cafe",
      "Museum,51,12,https://google.com/maps/place/Museum",
    ].join("\n");
    expect(parse("Places.csv", csv)[0]?.places).toMatchObject([
      { name: "Cafe", lat: 52, lng: 13, status: "exact" },
      { name: "Museum", lat: 51, lng: 12, status: "exact" },
    ]);
    // Inside a Takeout archive, continue excluding unrelated saved URLs.
    expect(parseImportText("Places.csv", csv, {}, true)[0]?.places.map((p) => p.name)).toEqual([
      "Museum",
    ]);
  });

  it("does not offer standalone saved CSVs without Maps rows", async () => {
    const result = await parseImportFiles([
      new File(["Title,Note,URL,Tags,Comment\n,,,,\nFilm,,https://www.google.com,,"], "Search.csv"),
      new File(["Title,Note,URL,Tags,Comment\n,,,,"], "Empty.csv"),
    ]);
    expect(result.lists).toEqual([]);
    expect(result.errors.map((error) => error.code)).toEqual(["empty", "empty"]);
  });
  it("summarizes empty and non-place saved lists using names, and offers only Maps rows", async () => {
    const result = await parseImportFiles([
      new File(
        [
          zipSync({
            "Takeout/Saved/Mixed.csv": strToU8(
              "Title,URL\nSynthetic,https://google.com/maps/place/Synthetic\nFilm,https://www.google.com",
            ),
            "Takeout/Saved/Search.csv": strToU8("Title,URL\nFilm,https://www.google.com"),
            "Takeout/Saved/Empty.csv": strToU8("Title,Note,URL,Tags,Comment\n,,,,"),
          }),
        ],
        "takeout.zip",
      ),
    ]);
    expect(result.lists.map((list) => list.name)).toEqual(["Mixed"]);
    expect(result.lists[0]?.places.map((place) => place.name)).toEqual(["Synthetic"]);
    expect(result.errors).toEqual([]);
    expect(result.skippedLists).toEqual(["Search", "Empty"]);
  });
  it("lists a Takeout list whose links tell nothing about their places as skipped", async () => {
    const data = zipSync({
      "Takeout/Saved/Links.csv": strToU8("Title,URL\n,https://maps.app.goo.gl/abc"),
    });
    const result = await parseImportFiles([new File([data], "takeout.zip")]);
    expect(result.errors).toEqual([]);
    expect(result.skippedLists).toEqual(["Links"]);
  });
  it("shows only skipped-list information when every saved list has no places", async () => {
    const result = await parseImportFiles([
      new File(
        [
          zipSync({
            "Takeout/Saved/Search.csv": strToU8("Title,URL\nFilm,https://www.google.com"),
          }),
        ],
        "takeout.zip",
      ),
    ]);
    expect(result.lists).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.skippedLists).toEqual(["Search"]);
  });
  it("identifies Takeout without Saved and ignores labelled places and reviews", async () => {
    const result = await parseImportFiles([
      new File(
        [
          zipSync({
            "Takeout/Maps/My labelled places/Labelled places.json": strToU8(
              JSON.stringify(current()),
            ),
            "Takeout/Maps (your places)/Reviews.json": strToU8(JSON.stringify(current())),
            "Takeout/Maps/Answers to automated questions/Synthetic.json": strToU8("{}"),
          }),
        ],
        "takeout.zip",
      ),
    ]);
    expect(result.lists).toEqual([]);
    expect(result.errors).toEqual([{ file: "takeout.zip", code: "takeoutNoSaved" }]);
  });
  it("accepts an older Saved Places JSON without the Saved product", async () => {
    const result = await parseImportFiles([
      new File(
        [
          zipSync({
            "Takeout/Maps (your places)/Saved Places.json": strToU8(JSON.stringify(current())),
          }),
        ],
        "takeout.zip",
      ),
    ]);
    expect(result.lists).toHaveLength(1);
    expect(result.errors).toEqual([]);
  });
  it.each([
    ["empty.gpx", "<gpx/>", "empty"],
    ["route.gpx", "<gpx><rte><rtept lat='52' lon='13'/></rte></gpx>", "emptyTracks"],
    ["empty.kml", "<kml/>", "empty"],
    [
      "route.kml",
      "<kml><Placemark><LineString><coordinates>13,52 14,53</coordinates></LineString></Placemark></kml>",
      "emptyTracks",
    ],
    [
      "track.kml",
      "<kml xmlns:gx='http://www.google.com/kml/ext/2.2'><Placemark><gx:Track/></Placemark></kml>",
      "emptyTracks",
    ],
  ])("mentions tracks and routes only when present: %s", async (filename, input, code) => {
    expect((await parseImportFiles([new File([input], filename)])).errors).toEqual([
      { file: filename, code },
    ]);
  });
  it("derives a decoded name or translated dropped-pin label", () => {
    const result = parse(
      "pins.csv",
      "Title,Note,URL,Comment\n,,https://google.com/maps/place/Caf%C3%A9+West/data=!3d52!4d13,\n,,https://google.com/maps/search/52%2C+13,",
    );
    expect(result[0]?.places.map((p) => p.name)).toEqual(["Café West", "Dropped pin"]);
  });
  it.each([
    ["https://google.com/maps/place/A/data=!3d38.7!4d-9.1", 38.7, -9.1],
    ["https://google.com/maps/search/38.7%2C+-9.1", 38.7, -9.1],
    ["https://google.com/?q=38.7%2C-9.1", 38.7, -9.1],
  ] as const)("extracts exact coordinates from %s", (url, lat, lng) =>
    expect(coordinatesFromGoogleUrl(url)).toMatchObject({ lat, lng, status: "exact" }),
  );
  it("does not locate a named query at the ll viewport centre", () => {
    expect(coordinatesFromGoogleUrl("https://google.com/?q=Cafe+Lisbon&ll=52%2C13")).toEqual({
      status: "needsLookup",
    });
  });
  it.each([
    ["Title,Note,URL,Comment", "Cafe,,https://google.com/?q=52%2C13,"],
    ["Name,Latitude,Longitude", "Cafe,52,13"],
  ])("detects the delimiter from the supported header after a description: %s", (header, row) => {
    const preamble = "Description;with;many;semicolons\n".repeat(12);
    expect(parse("trip.csv", `${preamble}${header}\n${row}`)[0]?.places[0]).toMatchObject({
      name: "Cafe",
      lat: 52,
      lng: 13,
      status: "exact",
    });
  });
  it("preserves the address in the official OsmAnd Favorites example and ignores unrelated addresses", () => {
    // https://osmand.net/docs/user/personal/favorites/#favorites-in-gpx-file
    const result = parse(
      "favorites.gpx",
      `<gpx version="1.1" creator="OsmAnd" xmlns="http://www.topografix.com/GPX/1/1" xmlns:osmand="https://osmand.net" xmlns:test="https://test.net">
      <wpt lat="37.5460870" lon="-77.4532843"><time>2023-06-07T12:31:35Z</time><name>Test</name><type>SOTM</type>
        <extensions><test:address>Wrong address</test:address><osmand:address>Floyd Avenue (The Fan) 907, Richmond</osmand:address><osmand:icon>place_town</osmand:icon><osmand:background>circle</osmand:background><osmand:color>#ff4e4eff</osmand:color><test:country>United States</test:country><test:state>Virginia</test:state><test:telephone>(804) 828-0100</test:telephone><test:postcode>23284</test:postcode></extensions>
      </wpt><wpt lat="38" lon="-77"><name>Other</name><extensions><test:address>Unrelated</test:address></extensions></wpt>
    </gpx>`,
    );
    expect(result[0]?.places[0]?.address).toBe("Floyd Avenue (The Fan) 907, Richmond");
    expect(result[1]?.places[0]).toMatchObject({ name: "Other" });
    expect(result[1]?.places[0]?.address).toBeUndefined();
  });
  it("keeps unsupported saved-list warnings and summarizes empty lists inside Takeout", async () => {
    const data = zipSync({
      "Takeout/Saved/Broken.csv": strToU8("Wrong,Header\nCafe,Here"),
      "Takeout/Gespeichert/Empty.csv": strToU8("Title,Note,URL,Comment\n"),
    });
    const result = await parseImportFiles([new File([data], "takeout.zip")]);
    expect(result.errors).toEqual([
      { file: "takeout.zip/Takeout/Saved/Broken.csv", code: "unsupported" },
    ]);
    expect(result.skippedLists).toEqual(["Empty"]);
  });
  it.each([
    ["Gespeichert", "Titel,Notiz,URL,Tags"],
    ["Enregistré", "Titre,Note,URL,Tags,Commentaire"],
    ["保存済み", "タイトル,メモ,URL,タグ,コメント"],
  ])("reads the lists of a Takeout in another language: %s", async (folder, header) => {
    const data = zipSync({
      // The names of the files are decomposed.
      [`Takeout/${folder}/Mo\u0308chte ich hin.csv`]: strToU8(
        `\uFEFFFür den Sommer\n\n${header}\n,,,\nCafe,Terrasse,https://google.com/?q=52.5%2C13.4,ruhig`,
      ),
      [`Takeout/${folder}/Filme.csv`]: strToU8(`${header}\nFilm,,https://www.google.com,`),
      "Takeout/Autre produit/Table.csv": strToU8("a,b,c\n1,2,3"),
    });
    const result = await parseImportFiles([new File([data], "takeout.zip")], { tagsLabel: "Tags" });
    expect(result.lists).toMatchObject([
      {
        name: "Möchte ich hin",
        systemList: "$wantToGo",
        places: [{ name: "Cafe", lat: 52.5, lng: 13.4, note: "Terrasse\n\nTags: ruhig" }],
      },
    ]);
    expect(result.skippedLists).toEqual(["Filme"]);
    expect(result.errors).toEqual([]);
  });
  it("tells the lists of a Takeout from other tables by their start", async () => {
    const rows = (row: string) => Array.from({ length: 1_000 }, () => row).join("\n");
    const unrelated = {
      "Takeout/Autre produit/Vide.csv": strToU8(""),
      "Takeout/Autre produit/Table.csv": strToU8(`Date,Service,IP\n${rows("2026-12-27,Maps,::1")}`),
    };
    const list = `Titre,Note,URL,Tags\n${rows("Café,,https://google.com/?q=52.5%2C13.4,")}`;
    const parsed = await parseImportFiles([
      new File(
        [zipSync({ ...unrelated, "Takeout/Enregistré/Cafés.csv": strToU8(list) })],
        "takeout.zip",
      ),
    ]);
    expect(parsed.lists.map((l) => [l.name, l.places.length])).toEqual([["Cafés", 1_000]]);
    expect([parsed.errors, parsed.skippedLists]).toEqual([[], []]);
    const nothing = await parseImportFiles([new File([zipSync(unrelated)], "takeout.zip")]);
    expect(nothing.errors).toEqual([{ file: "takeout.zip", code: "takeoutNoSaved" }]);
    expect(nothing.skippedLists).toEqual([]);
  });
  it("does not take the groups of a file for the built-in list it is named after", () => {
    const point = (group: string) =>
      `<wpt lat="52" lon="13"><name>A</name><type>${group}</type></wpt>`;
    const gpx = (...groups: string[]) => `<gpx>${groups.map(point).join("")}</gpx>`;
    expect(
      parse("Favoriten.gpx", gpx("Hotels", "Bars")).map((l) => [l.name, l.systemList]),
    ).toEqual([
      ["Hotels", undefined],
      ["Bars", undefined],
    ]);
    expect(parse("Favoriten.gpx", gpx("Hotels"))[0]?.systemList).toBe("$favorites");
  });
  it("reads a single list of a German Takeout", () => {
    expect(
      parse("Trip.csv", "Titel,Notiz,URL,Tags\nCafe,,https://google.com/maps/place/Cafe,")[0]
        ?.places,
    ).toMatchObject([{ name: "Cafe" }]);
  });
  it("never inflates unrelated CSV entries", async () => {
    const data = zipSync({
      "Other/product.csv": strToU8("broken"),
      "Saved/Trip.csv": strToU8("Title,URL\nCafe,https://google.com/?q=52%2C13"),
    });
    const view = new DataView(data.buffer);
    view.setUint16(8, 99, true);
    for (let i = 0; i < data.length - 46; i++) {
      if (view.getUint32(i, true) === 0x02014b50) {
        view.setUint16(i + 10, 99, true);
        break;
      }
    }
    const result = await parseImportFiles([new File([data], "takeout.zip")]);
    expect(result.errors).toEqual([]);
    expect(result.lists[0]?.places[0]?.name).toBe("Cafe");
  });
  it("skips non-Maps Takeout JSON entries without inflating them", async () => {
    const data = zipSync({
      "Takeout/Location History (Timeline)/Semantic Location History/2025/2025_01.json":
        strToU8('{"timelineObjects":[]}'),
      "Takeout/Google Photos/Photos from 2025/IMG_0001.jpg.supplemental-metadata.json": strToU8(
        '{"title":"IMG_0001.jpg"}',
      ),
      "Takeout/Chrome/BrowserHistory.json": strToU8('{"Browser History":[]}'),
      "Takeout/Maps (your places)/Saved Places.json": strToU8(JSON.stringify(current())),
      "Takeout/Saved/Trips.csv": strToU8("Title,URL\nBakery,https://google.com/?q=52.5%2C13.4"),
    });
    // Corrupt the compression method of the first three non-Maps entries to 99 so any attempt
    // to call entry.start() on them would fail immediately with an unknown-compression error.
    const view = new DataView(data.buffer);
    let localCorrupted = 0;
    let centralCorrupted = 0;
    for (let i = 0; i < data.length - 30; i++) {
      const sig = view.getUint32(i, true);
      if (sig === 0x04034b50 && localCorrupted < 3) {
        view.setUint16(i + 8, 99, true);
        localCorrupted++;
      } else if (sig === 0x02014b50 && centralCorrupted < 3) {
        view.setUint16(i + 10, 99, true);
        centralCorrupted++;
      }
    }
    expect(localCorrupted).toBe(3);
    const result = await parseImportFiles([new File([data], "takeout.zip")]);
    expect(result.errors).toEqual([]);
    expect(result.lists.map((l) => l.name)).toEqual(["Saved Places", "Trips"]);
    expect(result.lists[0]?.places[0]?.name).toBe("Cafe");
    expect(result.lists[1]?.places[0]?.name).toBe("Bakery");
  });
  it("handles truncated or corrupted ZIP archives without throwing", async () => {
    const features = Array.from({ length: 50 }, (_, i) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [13.4 + i * 0.01, 52.5 + i * 0.01] },
      properties: {
        google_maps_url: `https://maps.google.com/?cid=${1000000 + i}`,
        location: { name: `Place ${i} ${"xyz".repeat((i % 7) + 1)}`, address: `Road ${i}` },
      },
    }));
    const full = zipSync({
      "Takeout/Maps (your places)/Saved Places.json": strToU8(
        JSON.stringify({ type: "FeatureCollection", features }),
      ),
    });
    // Truncate mid-stream inside the compressed entry payload to simulate a dropped upload.
    const truncated = full.subarray(0, Math.floor(full.length * 0.4));
    const result = await parseImportFiles([new File([truncated], "truncated.zip")]);
    expect(result.errors).toEqual([{ file: "truncated.zip", code: "malformed" }]);
  });
  it("handles mixed non-Takeout ZIP, KMZ, CSV, GeoJSON, KML and GPX files together", async () => {
    const zip = zipSync({
      "Saved/Favorites.csv": strToU8("Title,URL\nZip Cafe,https://google.com/?q=52.5%2C13.4"),
      "nested/places.json": strToU8(JSON.stringify(current())),
    });
    const kmz = zipSync({
      "bookmarks.kml": strToU8(
        "<kml><Document><name>KMZ Bookmarks</name><Placemark><name>Peak</name><Point><coordinates>11,48</coordinates></Point></Placemark></Document></kml>",
      ),
    });
    const result = await parseImportFiles([
      new File([zip], "archive.zip"),
      new File([kmz], "bookmarks.kmz"),
      new File(["name,lat,lon\nFlat Cafe,52.5,13.4"], "favorites.csv"),
      new File(
        [
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [13.4, 52.5] },
                properties: { name: "GeoJSON Spot" },
              },
            ],
          }),
        ],
        "places.geojson",
      ),
      new File(
        ['<gpx><wpt lat="52.5" lon="13.4"><name>GPX Spot</name></wpt></gpx>'],
        "waypoints.gpx",
      ),
    ]);
    expect(result.errors).toEqual([]);
    expect(result.lists.map((l) => l.name)).toEqual([
      "Favorites",
      "places",
      "KMZ Bookmarks",
      "favorites",
      "places",
      "waypoints",
    ]);
  });
  it("rejects files whose declared size exceeds the 200 MiB guard", async () => {
    const oversized = new File(["small"], "huge.zip");
    Object.defineProperty(oversized, "size", { value: 200 * 1024 * 1024 + 1 });
    const result = await parseImportFiles([oversized]);
    expect(result.errors).toEqual([{ file: "huge.zip", code: "tooLarge" }]);
  });
  it("rejects excessive archive entry counts even for irrelevant entries", async () => {
    const data = zipSync(
      Object.fromEntries(Array.from({ length: 10001 }, (_, i) => [`other/${i}`, new Uint8Array()])),
    );
    expect((await parseImportFiles([new File([data], "many.zip")])).errors).toEqual([
      { file: "many.zip", code: "tooLarge" },
    ]);
  });
  it("caps actual expanded bytes when every entry lies about its size", async () => {
    const one = zipSync({ "Saved/000.csv": strToU8("a".repeat(4 * 1024 * 1024)) });
    const source = new DataView(one.buffer);
    const centralOffset = source.getUint32(one.length - 6, true);
    const local = one.slice(0, centralOffset);
    const central = one.slice(centralOffset, one.length - 22);
    const count = 51;
    const data = new Uint8Array(count * (local.length + central.length) + 22);
    const view = new DataView(data.buffer);
    for (let i = 0; i < count; i++) {
      const offset = i * local.length;
      data.set(local, offset);
      view.setUint32(offset + 22, 64, true);
      data.set(strToU8(String(i).padStart(3, "0")), offset + 36);
      const directory = count * local.length + i * central.length;
      data.set(central, directory);
      view.setUint32(directory + 24, 64, true);
      view.setUint32(directory + 42, offset, true);
      data.set(strToU8(String(i).padStart(3, "0")), directory + 52);
    }
    const end = data.length - 22;
    data.set(one.slice(-22), end);
    view.setUint16(end + 8, count, true);
    view.setUint16(end + 10, count, true);
    view.setUint32(end + 12, count * central.length, true);
    view.setUint32(end + 16, count * local.length, true);
    expect((await parseImportFiles([new File([data], "lying.zip")])).errors).toEqual([
      { file: "lying.zip", code: "tooLarge" },
    ]);
  });
  it("keeps S2 centres approximate and does not use viewport centres as places", () => {
    const coordinates = coordinatesFromGoogleUrl(
      "https://google.com/maps/place/A/@52,13/data=!1s0xd193384e8ee1c83:0x1",
    );
    expect(coordinates.status).toBe("approximate");
    expect(coordinates.lat).toBeCloseTo(38.722, 2);
    expect(coordinates.lng).toBeCloseTo(-9.138, 2);
    expect(coordinatesFromGoogleUrl("https://google.com/maps/place/A/@52,13/")).toEqual({
      status: "needsLookup",
    });
    const cafe = s2CellCenter("0x54b8c77d187a3975");
    expect(cafe?.lat).toBeGreaterThan(40);
    expect(cafe?.lat).toBeLessThan(60);
    expect(cafe?.lng).toBeGreaterThan(-130);
    expect(cafe?.lng).toBeLessThan(-50);
  });
  it.each(["0,0", "91,13", "52,181"])("rejects invalid coordinates %s", (pair) =>
    expect(coordinatesFromGoogleUrl(`https://google.com/?q=${pair}`)).toEqual({
      status: "needsLookup",
    }),
  );
  it("parses current saved JSON and ignores reviews and placeholder comments", () => {
    const value = current();
    const [feature] = value.features;
    assert.isDefined(feature);
    value.features.push({
      ...feature,
      properties: { ...feature.properties, ...{ five_star_rating_published: 5 } },
    });
    const result = parse("Saved Places.json", JSON.stringify(value));
    expect(result[0]?.systemList).toBe("$starredPlaces");
    expect(result[0]?.places).toHaveLength(1);
    expect(result[0]?.places[0]).toMatchObject({ name: "Cafe", address: "Street 1", lat: 52.5 });
    const unknown = current([0, 0]);
    const [unknownFeature] = unknown.features;
    assert.isDefined(unknownFeature);
    Object.assign(unknownFeature.properties, {
      location: undefined,
      Comment: "No location information is available for this saved place",
    });
    expect(parse("places.json", JSON.stringify(unknown))[0]?.places[0]).toMatchObject({
      name: "Berlin",
      status: "approximate",
      note: undefined,
    });
  });
  it("parses old saved JSON coordinates and property names", () => {
    const value = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: {
            Title: "Old cafe",
            "Google Maps URL": "https://google.com/maps/place/Cafe",
            Location: {
              Address: "Old road",
              "Business Name": "Cafe",
              "Geo Coordinates": { Latitude: "48.1", Longitude: "11.2" },
            },
          },
        },
      ],
    };
    expect(parse("old.json", JSON.stringify(value))[0]?.places[0]).toMatchObject({
      name: "Old cafe",
      lat: 48.1,
      lng: 11.2,
      status: "exact",
    });
  });
  it("parses KML HTML, ExtendedData, and prefixed bookmark metadata without splitting folders", () => {
    const text =
      '<kml xmlns:mwm="urn:any"><Document><name>Hikes</name><Folder><Placemark><name>Peak</name><description><![CDATA[<p>Hello</p><p>world &amp; friends</p><script>bad()</script>]]></description><ExtendedData><Data name="Address"><value>Hill road</value></Data></ExtendedData><Point><coordinates>11,48,0</coordinates></Point></Placemark><Placemark><ExtendedData><mwm:name>Cabin</mwm:name><mwm:description>Rest</mwm:description></ExtendedData><Point><coordinates>12,49</coordinates></Point></Placemark></Folder></Document></kml>';
    const result = parse("bookmarks.kml", text);
    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe("Hikes");
    expect(result[0]?.places).toEqual([
      expect.objectContaining({
        name: "Peak",
        address: "Hill road",
        note: "Hello\nworld & friends",
      }),
      expect.objectContaining({ name: "Cabin", note: "Rest" }),
    ]);
  });
  it("reports a network-link-only KML distinctly", () =>
    expect(() =>
      parse(
        "linked.kml",
        "<kml><NetworkLink><Link><href>https://example.test/data</href></Link></NetworkLink></kml>",
      ),
    ).toThrow("networkLink"));
  it("parses every KML in KMZ", async () => {
    const kml = (name: string) =>
      strToU8(
        `<kml><Document><name>${name}</name><Placemark><name>Place</name><Point><coordinates>13,52</coordinates></Point></Placemark></Document></kml>`,
      );
    const data = zipSync({ "doc.kml": kml("One"), "nested/second.kml": kml("Two") });
    const result = await parseImportFiles([new File([data], "bookmarks.kmz")]);
    expect(result.lists.map((l) => l.name)).toEqual(["One", "Two"]);
  });
  it("splits GPX waypoint groups and preserves OsmAnd addresses, ignoring tracks", () => {
    const result = parse(
      "favourites.gpx",
      '<gpx xmlns:osmand="https://osmand.net/docs/technical/osmand-file-formats/osmand-gpx"><metadata><name>Favourites</name></metadata><wpt lat="52" lon="13"><name>Home</name><desc>Note</desc><type>Private</type><extensions><osmand:address>Street 1</osmand:address></extensions></wpt><wpt lat="53" lon="14"><name>Office</name><cmt>Comment</cmt><type>Work</type></wpt><trk><trkseg><trkpt lat="54" lon="15"/></trkseg></trk></gpx>',
    );
    expect(result.map((l) => l.name)).toEqual(["Private", "Work"]);
    expect(result[0]?.places[0]).toMatchObject({ address: "Street 1", note: "Note" });
    expect(result[1]?.places[0]?.note).toBe("Comment");
    expect(() =>
      parse("track.gpx", '<gpx><trk><trkseg><trkpt lat="52" lon="13"/></trkseg></trk></gpx>'),
    ).toThrow("emptyTracks");
    expect(
      nth(
        parse(
          "one.gpx",
          '<gpx><metadata><name>Trip</name></metadata><wpt lat="52" lon="13"><name>Home</name><type>A</type></wpt></gpx>',
        ),
        0,
      ).name,
    ).toBe("Trip");
  });
  it("parses generic GeoJSON points and lat/lon CSV", () => {
    expect(
      parse(
        "points.geojson",
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [13, 52] },
              properties: { label: "Here", description: "Note", address: "Street" },
            },
            {
              type: "Feature",
              geometry: {
                type: "LineString",
                coordinates: [
                  [13, 52],
                  [14, 53],
                ],
              },
              properties: {},
            },
          ],
        }),
      )[0]?.places,
    ).toEqual([
      expect.objectContaining({ name: "Here", note: "Note", address: "Street", status: "exact" }),
    ]);
    expect(
      parse(
        "points.csv",
        'Title,Latitude,Longitude,Comment,Address\n"Here, yes",52,13,Note,Street',
      )[0]?.places[0],
    ).toMatchObject({ name: "Here, yes", lat: 52, lng: 13, note: "Note", address: "Street" });
  });
  it.each([
    ["semicolons", "name;lat;lon\nCafe;52,5163;-13,3777"],
    ["tabs", "name\tlat\tlon\nCafe\t52,5163\t-13,3777"],
    ["commas and quotes", 'name,lat,lon\nCafe,"52,5163","-13,3777"'],
    ["semicolons and decimal points", "name;lat;lon\nCafe;52.5163;-13.3777"],
  ])("reads the coordinates of a spreadsheet export with %s", (_label, csv) => {
    const [list] = parse("points.csv", csv);
    expect(list?.places).toMatchObject([{ name: "Cafe", lat: 52.5163, lng: -13.3777 }]);
    expect(list?.skippedRows).toBeUndefined();
  });
  describe("file encodings", () => {
    const single = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
    const utf16 = (text: string, littleEndian: boolean) => {
      const view = new DataView(new ArrayBuffer(text.length * 2));
      for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), littleEndian);
      return new Uint8Array(view.buffer);
    };
    const csv = "Name;Latitude;Longitude;Note\r\nCafé Müller;52,5;13,4;schön\r\n";
    const gpx = (declaration: string, name = "Café Müller") =>
      `${declaration}<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><wpt lat="52.5" lon="13.4"><name>${name}</name></wpt></gpx>`;
    const kml = `<?xml version='1.0' encoding='iso-8859-1'?><kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><name>Café Müller</name><Point><coordinates>13.4,52.5</coordinates></Point></Placemark></kml>`;

    it.each<[string, string, Uint8Array<ArrayBuffer>]>([
      ["Windows-1252 CSV", "places.csv", single(csv)],
      ["UTF-8 CSV", "places.csv", strToU8(csv)],
      ["UTF-8 CSV with a mark", "places.csv", strToU8(`\uFEFF${csv}`)],
      ["UTF-16 little-endian CSV", "places.csv", utf16(`\uFEFF${csv}`, true)],
      ["UTF-16 big-endian CSV", "places.csv", utf16(`\uFEFF${csv}`, false)],
      ["declared Latin-1 KML", "places.kml", single(kml)],
      ["Latin-1 KML in a KMZ", "places.kmz", zipSync({ "doc.kml": single(kml) })],
      ["undeclared Latin-1 GPX", "places.gpx", single(gpx(""))],
      ["UTF-8 GPX", "places.gpx", strToU8(gpx('<?xml version="1.0" encoding="UTF-8"?>'))],
      [
        "Latin-1 GPX declared as UTF-8",
        "places.gpx",
        single(gpx('<?xml version="1.0" encoding="UTF-8"?>')),
      ],
      [
        "UTF-8 GPX declared as UTF-16",
        "places.gpx",
        strToU8(gpx('<?xml version="1.0" encoding="utf-16"?>')),
      ],
      [
        "UTF-8 GPX declared as Latin-1",
        "places.gpx",
        strToU8(gpx('<?xml version="1.0" encoding="ISO-8859-1"?>')),
      ],
      [
        "UTF-8 CSV with one note cut inside a letter",
        "places.csv",
        new Uint8Array([...strToU8(csv), ...strToU8("Kiosk;52,6;13,5;gr"), 0xc3]),
      ],
      [
        "UTF-8 CSV with as many cut letters as intact ones",
        "places.csv",
        new Uint8Array([
          ...strToU8(csv),
          ...["52", "53", "54"].flatMap((lat) => [...strToU8(`Kiosk;${lat};13;gr`), 0xc3, 0x0a]),
        ]),
      ],
      [
        "UTF-8 GPX with replacement characters and one letter cut",
        "places.gpx",
        new Uint8Array([
          ...strToU8(gpx("<!-- \uFFFD\uFFFD\uFFFD -->")),
          ...strToU8("<!-- gr"),
          0xc3,
          ...strToU8(" -->"),
        ]),
      ],
      [
        // "é" with a no-break space and "»" after it is also a valid Chinese letter in UTF-8.
        "Windows-1252 CSV with a French quotation",
        "places.csv",
        single(`${csv}Kiosk;52,6;13,5;«\u00A0Thé glacé\u00A0»\r\n`),
      ],
      [
        "UTF-8 GPX declared as Latin-1 with one letter cut",
        "places.gpx",
        new Uint8Array([
          ...strToU8(gpx('<?xml version="1.0" encoding="ISO-8859-1"?>')),
          ...strToU8("<!-- gr"),
          0xc3,
          ...strToU8(" -->"),
        ]),
      ],
      [
        "UTF-8 GPX that already contains a replacement character",
        "places.gpx",
        strToU8(gpx("<!-- \uFFFD\uFFFD\uFFFD -->")),
      ],
      [
        "GPX declared in an unknown encoding",
        "places.gpx",
        strToU8(gpx('<?xml version="1.0" encoding="none"?>')),
      ],
    ])("reads accented letters: %s", async (_, name, bytes) => {
      const result = await parseImportFiles([new File([bytes], name)]);
      expect(result.errors).toEqual([]);
      expect(result.lists[0]?.places[0]).toMatchObject({ name: "Café Müller", lat: 52.5 });
    });

    it("follows the encoding an XML file declares", async () => {
      // "Кафе" in Windows-1251.
      const bytes = single(
        gpx('<?xml version="1.0" encoding="windows-1251"?>', "\xca\xe0\xf4\xe5"),
      );
      const result = await parseImportFiles([new File([bytes], "places.gpx")]);
      expect(result.lists[0]?.places[0]?.name).toBe("Кафе");
    });
  });
  it("counts the rows it has to leave out", () => {
    const [list] = parse(
      "points.csv",
      "name;lat;lon\nCafe;52,5;13,4\nNo place;;\nGrouped;52.516.300;13,4\nOut of range;525;13\n;;\n",
    );
    expect(list?.places.map((place) => place.name)).toEqual(["Cafe"]);
    expect(list?.skippedRows).toBe(3);
  });
  it("tells a table without any usable coordinates from one without rows", async () => {
    const result = await parseImportFiles([
      new File(["name,lat,lon\nCafe,north,east"], "Words.csv"),
      new File(["name,lat,lon\n"], "Empty.csv"),
    ]);
    expect(result.errors).toEqual([
      { file: "Words.csv", code: "noCoordinates" },
      { file: "Empty.csv", code: "empty" },
    ]);
  });
  it("detects localized Takeout entries by content and ignores reviews and other data", async () => {
    const data = zipSync({
      "Takeout/Gespeichert/Want to go.csv": strToU8(
        "Title,Note,URL,Comment\nCafe,,https://google.com/?q=52%2C13,",
      ),
      "Takeout/Meine Orte/Orte.json": strToU8(JSON.stringify(current())),
      "Takeout/Maps/Reviews.json": strToU8(
        JSON.stringify({
          ...current(),
          features: current().features.map((f) => ({
            ...f,
            properties: { ...f.properties, "Star Rating": 5 },
          })),
        }),
      ),
      "unrelated.csv": strToU8("a,b\n1,2"),
      "photos/image.jpg": new Uint8Array([1]),
    });
    const result = await parseImportFiles([
      new File([data], "Takeout.zip"),
      new File(["oops"], "bad.json"),
      new File([""], "empty.csv"),
      new File(["<gpx>"], "broken.gpx"),
      new File([""], "unknown.txt"),
    ]);
    expect(result.lists).toHaveLength(2);
    expect(result.lists[0]?.systemList).toBe("$wantToGo");
    expect(result.errors.map((e) => e.code)).toEqual([
      "malformed",
      "empty",
      "malformed",
      "unsupported",
    ]);
  });
  it("does not turn missing coordinate components into zero", () => {
    expect(() =>
      parse(
        "missing.kml",
        "<kml><Placemark><name>Missing latitude</name><Point><coordinates>13,</coordinates></Point></Placemark></kml>",
      ),
    ).toThrow("empty");
    const input = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: {
            Title: "Missing longitude",
            "Google Maps URL": "https://google.com/maps/place/Missing",
            Location: { Latitude: "52", Longitude: "" },
          },
        },
      ],
    };
    expect(parse("missing.json", JSON.stringify(input))[0]?.places[0]).toMatchObject({
      status: "needsLookup",
    });
  });
  it("preserves notes when reimporting an exported GeoJSON list", () => {
    const input = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [13, 52] },
          properties: { name: "Cafe", note: "My saved note" },
        },
      ],
    };
    expect(parse("export.geojson", JSON.stringify(input))[0]?.places[0]?.note).toBe(
      "My saved note",
    );
  });
  it("reports an empty archive without a malformed-file error", async () => {
    const result = await parseImportFiles([new File([zipSync({})], "empty.zip")]);
    expect(result.errors).toEqual([{ file: "empty.zip", code: "empty" }]);
  });
  it("truncates notes without splitting surrogate pairs", () => {
    const note = `${"a".repeat(1999)}😀`;
    const lists = parse(
      "notes.csv",
      `Title,Note,URL,Comment\nCafe,${note},https://google.com/?q=52%2C13,`,
    );
    expect(nth(nth(lists, 0).places, 0).note).toBe("a".repeat(1999));
  });
});

const captured = {
  lat: [
    {
      sourceId: "original",
      name: "Original publisher",
      attributionText: '<a href="https://example.test/license">Required notice</a>',
    },
  ],
  lng: [],
};
const exportedPlace = {
  name: 'Café & <bar> "name"',
  lat: 52,
  lng: 13,
  address: 'Road & <lane> "20"',
  placeId: "osm:node/123",
  note: "Keep & <literal> > \"quotes\" and 'apostrophes'\n\nSecond line",
  fieldContributors: captured,
};
describe("OpenMapX export round trips", () => {
  it.each([
    ["geojson", () => JSON.stringify(placesToGeoJson([exportedPlace]))],
    ["gpx", () => placesToGpx([exportedPlace])],
    ["kml", () => placesToKml([exportedPlace])],
  ] as const)(
    "preserves names, clean notes, addresses, place ids and validated captures in %s",
    (format, output) => {
      expect(parse(`export.${format}`, output())[0]?.places[0]).toEqual({
        ...exportedPlace,
        status: "exact",
      });
    },
  );
  it.each(["geojson", "gpx", "kml"])(
    "keeps the OSM duplicate key of an Overture place through %s",
    (format) => {
      const place = {
        ...exportedPlace,
        placeId: "overture:00000000-0000-4000-8000-000000000001",
        ids: { osm: "node/123", wikidata: "Q42", instagram: "sample" },
      };
      const text =
        format === "geojson"
          ? JSON.stringify(placesToGeoJson([place]))
          : format === "gpx"
            ? placesToGpx([place])
            : placesToKml([place]);
      expect(text).not.toContain("Q42");
      expect(text).not.toContain("instagram");
      const imported = parse(`export.${format}`, text)[0]?.places[0];
      expect(imported?.placeId).toBe(place.placeId);
      expect(savedMatchKeys(imported?.placeId, imported?.ids)).toContain("osm:node/123");
    },
  );
  it.each([
    { osm: "node/456" },
    { gers: "bad" },
    {
      gers: "00000000-0000-4000-8000-000000000001",
      overture: "00000000-0000-4000-8000-000000000002",
    },
    { wikidata: "Q42" },
  ])("ignores conflicting or unrelated alias data %j without losing the place", (ids) => {
    const feature = {
      type: "Feature",
      geometry: { type: "Point", coordinates: [13, 52] },
      properties: { name: "Cafe", placeId: "osm:node/123", "openmapx:ids": ids },
    };
    const place = parse("place.geojson", JSON.stringify(feature))[0]?.places[0];
    expect(place).toMatchObject({ name: "Cafe", placeId: "osm:node/123" });
    expect(place).not.toHaveProperty("ids");
  });
  it.each(["geojson", "gpx", "kml"])(
    "keeps an alias without a primary ID in an OpenMapX %s export",
    (format) => {
      const row = { name: "Cafe", lat: 52, lng: 13, ids: { osm: "node/123" } };
      const text =
        format === "geojson"
          ? JSON.stringify(placesToGeoJson([row]))
          : format === "gpx"
            ? placesToGpx([row])
            : placesToKml([row]);
      const place = parse(`export.${format}`, text)[0]?.places[0];
      expect(place).toMatchObject(row);
      expect(place).not.toHaveProperty("placeId");
    },
  );

  it("ignores generic GeoJSON ids and aliases beside a session-local primary", () => {
    const point = { type: "Feature", geometry: { type: "Point", coordinates: [13, 52] } };
    const features = [
      { ...point, properties: { name: "Cafe", placeId: "example:1", ids: { osm: "node/123" } } },
      {
        ...point,
        properties: { name: "Bar", placeId: "saved:row", "openmapx:ids": { osm: "node/123" } },
      },
    ];
    const places = parse(
      "place.geojson",
      JSON.stringify({ type: "FeatureCollection", features }),
    )[0]?.places;
    expect(places).toHaveLength(2);
    for (const place of places ?? []) expect(place).not.toHaveProperty("ids");
  });

  it("drops a session-local place id from an imported file", () => {
    const text = JSON.stringify(placesToGeoJson([{ ...exportedPlace, placeId: "saved:row" }]));
    expect(parse("export.geojson", text)[0]?.places[0]).not.toHaveProperty("placeId");
  });
  it.each(["gpx", "kml"])(
    "keeps edited descriptions when the generated suffix is no longer exact in %s",
    (format) => {
      const output = format === "gpx" ? placesToGpx([exportedPlace]) : placesToKml([exportedPlace]);
      const tag = format === "gpx" ? "desc" : "description";
      const edited = output.replace(`</${tag}>`, `\nUser addition</${tag}>`);
      expect(parse(`export.${format}`, edited)[0]?.places[0]?.note).toContain("Required notice");
      expect(parse(`export.${format}`, edited)[0]?.places[0]?.note).toContain("User addition");
    },
  );
  it.each(["gpx", "kml"])(
    "does not strip generated text followed by extra whitespace in %s",
    (format) => {
      const output = format === "gpx" ? placesToGpx([exportedPlace]) : placesToKml([exportedPlace]);
      const tag = format === "gpx" ? "desc" : "description";
      const edited = output.replace(`</${tag}>`, `  </${tag}>`);
      expect(parse(`export.${format}`, edited)[0]?.places[0]?.note).toContain("Required notice");
    },
  );
  it.each(["gpx", "kml"])("round trips an address without captures in %s", (format) => {
    const place = { name: "Mine", lat: 52, lng: 13, address: "My address", note: "My note" };
    const output = format === "gpx" ? placesToGpx([place]) : placesToKml([place]);
    expect(parse(`export.${format}`, output)[0]?.places[0]).toMatchObject(place);
  });
  it.each([
    [
      "gpx",
      '<gpx xmlns:osmand="https://osmand.net"><wpt lat="52" lon="13"><name>Place</name><desc>My note\nMy address</desc><extensions><osmand:address>My address</osmand:address></extensions></wpt></gpx>',
    ],
    [
      "kml",
      "<kml><Placemark><name>Place</name><address>My address</address><description>My note\nMy address</description><Point><coordinates>13,52</coordinates></Point></Placemark></kml>",
    ],
  ])("does not strip an unmarked third-party description in %s", (format, output) => {
    expect(parse(`external.${format}`, output)[0]?.places[0]?.note).toBe("My note\nMy address");
  });
  it("matches GPX extension namespaces rather than prefixes and ignores unvalidated metadata", () => {
    const output = placesToGpx([exportedPlace])
      .replaceAll("omx:", "other:")
      .replace("xmlns:omx=", "xmlns:other=");
    expect(parse("renamed.gpx", output)[0]?.places[0]?.fieldContributors).toEqual(captured);
    const spoof = output.replaceAll(
      "https://openmapx.org/ns/saved-place/1",
      "https://untrusted.test/ns",
    );
    const spoofed = parse("spoof.gpx", spoof)[0]?.places[0];
    assert.isDefined(spoofed);
    expect(spoofed.fieldContributors).toBeUndefined();
  });
  it.each([
    [
      "geojson",
      JSON.stringify({
        type: "Feature",
        geometry: { type: "Point", coordinates: [13, 52] },
        properties: {
          name: "Place",
          fieldContributors: { lat: [{}] },
          _mapAttributions: captured.lat,
        },
      }),
    ],
    [
      "gpx",
      '<gpx xmlns:omx="https://openmapx.org/ns/saved-place/1"><wpt lat="52" lon="13"><name>Place</name><extensions><omx:fieldContributors>{"lat":[{}]}</omx:fieldContributors></extensions></wpt></gpx>',
    ],
    [
      "kml",
      '<kml><Placemark><name>Place</name><ExtendedData><Data name="fieldContributors"><value>{"lat":[{}]}</value></Data></ExtendedData><Point><coordinates>13,52</coordinates></Point></Placemark></kml>',
    ],
  ])("silently drops invalid captures but retains the place in %s", (format, output) => {
    const place = parse(`bad.${format}`, output)[0]?.places[0];
    assert.isDefined(place);
    expect(place.name).toBe("Place");
    expect(place.fieldContributors).toBeUndefined();
  });
});
