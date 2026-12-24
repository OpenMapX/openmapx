import type { IntegrationContext } from "@openmapx/integration-framework";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import type { TransitOrchestrator } from "../orchestrator.js";
import { createPlaceTransit, type PlaceTransitOptions } from "../place-transit.js";

const station: TransitStop[] = [
  { id: "mo:hbf", provider: "mo", name: "München Hbf", lat: 48.1402, lng: 11.56, modes: ["rail"] },
  {
    id: "mo:bus",
    provider: "mo",
    name: "Munich central bus station",
    lat: 48.1425,
    lng: 11.5495,
    modes: ["bus"],
  },
];

/**
 * A board over a cache that keeps what it is given, a stop search returning
 * `stops` and a lookup around the place returning `nearby`.
 */
function setup(
  options: PlaceTransitOptions = {},
  stops: TransitStop[] = station,
  nearby: TransitStop[] = [],
) {
  const values = new Map<string, unknown>();
  const ctx = {
    cache: {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: unknown) => void values.set(key, value),
      withCache: async (key: string, _ttl: number, load: () => Promise<unknown>) => {
        if (values.has(key)) return values.get(key);
        const value = await load();
        values.set(key, value);
        return value;
      },
    },
  } as unknown as IntegrationContext;
  const found = (data: TransitStop[]) => ({ data, attributions: [], freshness: freshnessNow() });
  const search = vi.fn(async (_query: string) => found(stops));
  const around = vi.fn(async () => found(nearby));
  const transit = createPlaceTransit(
    ctx,
    { searchByNameRaw: search, getStopsNearbyRaw: around } as unknown as TransitOrchestrator,
    options,
  );
  return { transit, search, around, queries: () => search.mock.calls.map((call) => call[0]) };
}

const munich = {
  lat: 48.1402,
  lng: 11.56,
  name: "Munich Central Station",
  placeId: "wikidata:Q254647",
};

describe("names that link a place's stops", () => {
  it("links by the place's local name instead of its translated one", async () => {
    const lookupLocalNames = vi.fn(async () => ["München Hauptbahnhof"]);
    const { transit, queries } = setup({ lookupLocalNames });
    const linked = await transit.getLinkedStops({ ...munich, osmRef: "node/2470201868" });
    expect(lookupLocalNames).toHaveBeenCalledWith("node/2470201868");
    expect(queries()).toEqual(expect.arrayContaining(["München Hauptbahnhof", "München Hbf"]));
    expect(queries()).not.toContain("Munich Central Station");
    expect(linked.data.map((stop) => stop.id)).toEqual(["mo:hbf"]);
  });

  it("falls back to the shown name when the local name can't be looked up", async () => {
    const { transit, queries } = setup({
      lookupLocalNames: async () => {
        throw new Error("Nominatim unavailable");
      },
    });
    await transit.getLinkedStops({ ...munich, osmRef: "node/2470201868" });
    expect(queries()).toContain("Munich Central Station");
  });

  it("ignores an OSM reference that isn't one", async () => {
    const lookupLocalNames = vi.fn(async () => ["x"]);
    const { transit } = setup({ lookupLocalNames });
    await transit.getLinkedStops({ ...munich, osmRef: "node/1/../../x" });
    expect(lookupLocalNames).not.toHaveBeenCalled();
  });

  it("links by the place's other local names without searching for them", async () => {
    const names = ["Arts-Loi - Kunst-Wet", "Arts-Loi", "Kunst-Wet"];
    const place = { lat: 50.8452, lng: 4.369, name: "Arts-Loi", osmRef: "node/1" };
    const stops = ["Arts-Loi", "KUNST-WET", "Trône"].map((name, i) =>
      stopAt(`p:${i}`, name, place.lat, place.lng),
    );
    const { transit, queries } = setup({ lookupLocalNames: async () => names }, stops);
    const linked = await transit.getLinkedStops(place);
    expect(linked.data.map((stop) => stop.name)).toEqual(["Arts-Loi", "KUNST-WET"]);
    expect(queries()).toEqual(["Arts-Loi - Kunst-Wet"]);
  });

  it("also links by the name of the stop the place was opened for", async () => {
    const { transit, queries } = setup();
    await transit.getLinkedStops({ ...munich, name: "Bahnhof", stopName: "München Hbf" });
    expect(queries()).toEqual(expect.arrayContaining(["Bahnhof", "München Hbf"]));
  });

  it("keeps a board linked by one name from standing in for another name's", async () => {
    const { transit, search } = setup();
    await transit.getLinkedStops(munich);
    await transit.getLinkedStops(munich);
    const calls = search.mock.calls.length;
    await transit.getLinkedStops({ ...munich, name: "München Hauptbahnhof" });
    expect(search.mock.calls.length).toBeGreaterThan(calls);
  });
});

describe("cached links", () => {
  it("searches for a name that only linked stops as an alias before", async () => {
    const kbh = { lat: 55.6727, lng: 12.5645, name: "Copenhagen Central", osmRef: "node/1" };
    const lookupLocalNames = async () => ["Københavns Hovedbanegård", "København H"];
    const { transit, queries } = setup({ lookupLocalNames }, []);
    await transit.getLinkedStops(kbh);
    expect(queries()).not.toContain("København H");
    await transit.getLinkedStops({ ...kbh, stopName: "København H" });
    expect(queries()).toContain("København H");
  });
});

describe("stops around the place", () => {
  const york = { lat: 40.7014, lng: -73.9866, name: "York Street" };

  it("links a stop the search misses, once", async () => {
    const stops = [stopAt("mo:york", "York St", york.lat, york.lng)];
    const { transit, around } = setup({}, stops, [
      ...stops,
      stopAt("mbta:york", "York St", york.lat, york.lng),
      stopAt("mbta:high", "High St", york.lat, york.lng),
    ]);
    const linked = await transit.getLinkedStops(york);
    expect(around).toHaveBeenCalledWith({ lat: york.lat, lng: york.lng }, 500);
    expect(linked.data.map((stop) => stop.id)).toEqual(["mo:york", "mbta:york"]);
  });

  it("keeps them, as incomplete, when every search fails", async () => {
    const { transit, search } = setup({}, [], [stopAt("mo:1", "York St", york.lat, york.lng)]);
    search.mockRejectedValue(new Error("Transit stop sources unavailable"));
    const linked = await transit.getLinkedStops(york);
    expect(linked.data.map((stop) => stop.id)).toEqual(["mo:1"]);
    expect(linked.freshness.isPartial).toBe(true);
  });

  it("doesn't take other stops nearby for an answer when every search fails", async () => {
    const { transit, search } = setup({}, [], [stopAt("mo:1", "High St", york.lat, york.lng)]);
    search.mockRejectedValue(new Error("Transit stop sources unavailable"));
    await expect(transit.getLinkedStops(york)).rejects.toThrow("Transit stop sources unavailable");
  });

  it("doesn't report no stops when it fails and no source has a search", async () => {
    const { transit, around } = setup({}, []);
    around.mockRejectedValue(new Error("Transit stop sources unavailable"));
    await expect(transit.getLinkedStops(york)).rejects.toThrow("Transit stop sources unavailable");
  });

  it("keeps the stops found by name, as incomplete, when it fails", async () => {
    const { transit, around } = setup({}, [stopAt("mo:1", "York St", york.lat, york.lng)]);
    around.mockRejectedValue(new Error("Transit stop sources unavailable"));
    const linked = await transit.getLinkedStops(york);
    expect(linked.data.map((stop) => stop.id)).toEqual(["mo:1"]);
    expect(linked.freshness.isPartial).toBe(true);
  });
});

/** A stop `meters` north of (lat, lng): 0.001° of latitude is about 111 m. */
function stopAt(id: string, name: string, lat: number, lng: number, meters = 100): TransitStop {
  return {
    id,
    provider: id.replace(/:.*/, ""),
    name,
    lat: lat + meters / 111_000,
    lng,
    modes: ["bus"],
  };
}

async function linkedNames(
  place: { lat: number; lng: number; name: string },
  names: string[],
  meters?: number,
) {
  const stops = names.map((name, i) => stopAt(`p:${i}`, name, place.lat, place.lng, meters));
  const { transit } = setup({}, stops);
  const linked = await transit.getLinkedStops(place);
  return linked.data.map((stop) => stop.name);
}

describe("which stops a place's name links", () => {
  // Names live providers give stops within 1 km of Köln Messe/Deutz.
  const deutz = { lat: 50.940833, lng: 6.975, name: "Köln Messe/Deutz" };

  it("links the station under each source's spelling", async () => {
    const station = [
      "Köln Messe/Deutz",
      "Köln Messe/Deutz Bf",
      "Köln Messe/Deutz Bahnhof",
      "Messe/Deutz Bahnhof, Köln",
      "Messe/Deutz",
      "Köln Messe/Deutz Gl. 11-12",
    ];
    expect(await linkedNames(deutz, station)).toEqual(station);
  });

  it("links a stop named as the station's own", async () => {
    const own = ["Köln Bf Deutz/Messe LANXESS arena", "Köln, Deutz Bf Deutz/Messe LANXESS arena"];
    expect(await linkedNames(deutz, own)).toEqual(own);
  });

  it("doesn't link stops that only share the district or the town", async () => {
    const others = [
      "Köln Deutz Suevenstr.",
      "Köln, Deutz Gummersbacher Straße",
      "Köln, Deutz Deutzer Freiheit",
      "Köln Deutz Technische Hochschule",
      "Köln Deutz Koelnmesse",
      "Köln Bf Deutz/Messeplatz",
      "KÖLN",
    ];
    expect(await linkedNames(deutz, others)).toEqual([]);
  });

  it("links a stop named with or without its town", async () => {
    const neumarkt = { lat: 50.9364, lng: 6.9469, name: "Neumarkt" };
    expect(
      await linkedNames(neumarkt, ["Köln Neumarkt", "Neumarkt", "Köln Neumarkt Galerie"]),
    ).toEqual(["Köln Neumarkt", "Neumarkt"]);
    const friedrichstrasse = { lat: 52.5203, lng: 13.3869, name: "Berlin Friedrichstraße" };
    expect(
      await linkedNames(friedrichstrasse, [
        "S+U Friedrichstr. Bhf (Berlin)",
        "Friedrichstr./Reinhardtstr. (Berlin)",
      ]),
    ).toEqual(["S+U Friedrichstr. Bhf (Berlin)"]);
  });

  it("links a stop whose town a comma sets apart, but not another stop of that district", async () => {
    const pasing = { lat: 48.1497, lng: 11.4614, name: "München-Pasing" };
    expect(
      await linkedNames(pasing, [
        "Pasing, München",
        "Pasing Bahnhof, München",
        "Krankenhaus Pasing, München",
        "Rathaus Pasing, München",
      ]),
    ).toEqual(["Pasing, München", "Pasing Bahnhof, München"]);
    const marienplatz = { lat: 48.1372, lng: 11.5755, name: "Marienplatz" };
    expect(await linkedNames(marienplatz, ["Marienplatz, München"])).toEqual([
      "Marienplatz, München",
    ]);
  });

  it("links a station named for its side of town", async () => {
    const ost = { lat: 48.1274, lng: 11.6047, name: "München Ost" };
    expect(
      await linkedNames(ost, [
        "Ostbahnhof, München",
        "München Ostbahnhof (Orleansplatz)",
        "München Ostfriedhof",
      ]),
    ).toEqual(["Ostbahnhof, München", "München Ostbahnhof (Orleansplatz)"]);
  });

  it("links the stops a main station's name marks as its own", async () => {
    const hbf = { lat: 50.9432, lng: 6.9586, name: "Köln Hauptbahnhof" };
    expect(
      await linkedNames(hbf, ["Köln Hbf", "Köln Dom/Hbf", "Köln Breslauer Platz/Hbf", "Köln Dom"]),
    ).toEqual(["Köln Hbf", "Köln Dom/Hbf", "Köln Breslauer Platz/Hbf"]);
    const alex = { lat: 52.5219, lng: 13.4132, name: "Berlin Alexanderplatz" };
    expect(
      await linkedNames(alex, [
        "S+U Alexanderplatz Bhf/Gontardstr. (Berlin)",
        "U Alexanderplatz/Karl-Liebknecht-Str. (Berlin)",
      ]),
    ).toEqual(["S+U Alexanderplatz Bhf/Gontardstr. (Berlin)"]);
  });

  it("links only the station of a place named like its town", async () => {
    const homburg = { lat: 50.2193, lng: 8.6211, name: "Bad Homburg" };
    expect(
      await linkedNames(homburg, ["Bad Homburg Bahnhof", "Bad Homburg Kurhaus", "Bad Homburg"]),
    ).toEqual(["Bad Homburg Bahnhof", "Bad Homburg"]);
  });

  it("doesn't read a comma as setting the town apart when the place is a town", async () => {
    const bruehl = { lat: 50.8285, lng: 6.9036, name: "Brühl" };
    expect(
      await linkedNames(bruehl, [
        "Brühl Bf",
        "Brühl Mitte",
        "Brühl Nord",
        "Brühl Am Stern",
        "Brühl, Giesler Galerie",
        "Rathaus, Brühl",
      ]),
    ).toEqual(["Brühl Bf"]);
  });

  it.each([
    ["Zürich Hauptbahnhof", ["Zürich HB"], ["Zürich, Sihlquai"]],
    ["33rd Street", ["33 St"], ["34 St", "33 Av"]],
    ["Nørreport", ["Nørreport St.", "Nørreport St. (Metro)"], ["Nørregade"]],
    ["Slussen", ["Slussen T-bana"], ["Gamla stan T-bana"]],
    ["Centrum", ["Centrum 03", "Centrum A13"], ["Centralna 03"]],
    ["Canal Street", ["Canal St", "Canal St."], ["Canal"]],
    ["Stazione", ["Stazione"], ["Stazione Nord"]],
  ])("links %s by the short name of its timetable", async (name, own, others) => {
    const place = { lat: 47.3782, lng: 8.5392, name };
    expect(await linkedNames(place, [...own, ...others])).toEqual(own);
  });

  it("links a stop at a street corner only beside the station", async () => {
    const grand = { lat: 40.7182, lng: -73.9937, name: "Grand Street" };
    const corners = ["BOWERY/GRAND ST", "GRAND ST/LUDLOW ST"];
    expect(await linkedNames(grand, corners, 150)).toEqual(["BOWERY/GRAND ST"]);
    expect(await linkedNames(grand, corners, 250)).toEqual([]);
    const sants = { lat: 41.3753, lng: 2.1353, name: "Sants" };
    expect(await linkedNames(sants, ["Pl Sants", "Barcelona Sants"], 400)).toEqual([
      "Barcelona Sants",
    ]);
  });

  it("doesn't read a line or pole code off a stop far away", async () => {
    const centrum = { lat: 52.231, lng: 21.0105, name: "Centrum" };
    expect(await linkedNames(centrum, ["Centrum 03"], 600)).toEqual([]);
  });

  it("links only the nearest of a street's stations that share its name", async () => {
    const sixthAvenue = { lat: 40.7429, lng: -73.9929, name: "23rd Street" };
    const at = (id: string, meters: number) =>
      stopAt(id, "23 St", sixthAvenue.lat, sixthAvenue.lng, meters);
    const { transit } = setup({}, [
      at("mo:7th-avenue", 280),
      at("mo:6th-avenue", 10),
      at("tl:6th-avenue", 40),
      at("tl:8th-avenue", 560),
    ]);
    const linked = await transit.getLinkedStops(sixthAvenue);
    expect(linked.data.map((stop) => stop.id)).toEqual(["mo:6th-avenue", "tl:6th-avenue"]);
  });

  it("keeps different places with a shared last word apart", async () => {
    const tor = { lat: 52.4991, lng: 13.4181, name: "Kottbusser Tor" };
    expect(await linkedNames(tor, ["U Kottbusser Tor (Berlin)", "Schlesisches Tor"])).toEqual([
      "U Kottbusser Tor (Berlin)",
    ]);
  });

  it("doesn't link a stop more than 1 km away", async () => {
    const stops = [stopAt("p:far", "Köln Messe/Deutz", deutz.lat, deutz.lng, 1_200)];
    const { transit } = setup({}, stops);
    expect((await transit.getLinkedStops(deutz)).data).toEqual([]);
  });
});
