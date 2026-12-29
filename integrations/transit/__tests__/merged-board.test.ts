import type { IntegrationContext } from "@openmapx/integration-framework";
import { contributorsForField } from "@openmapx/mobility-core/contributors";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type { Departure, TransitStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import type { TransitOrchestrator } from "../orchestrator.js";
import { createPlaceTransit } from "../place-transit.js";

function stop(id: string, name = "Central"): TransitStop {
  return { id, provider: id.replace(/:.*/, ""), name, lat: 50.775, lng: 6.084, modes: ["rail"] };
}

function dep(
  tripId: string,
  line: string,
  headsign: string,
  time: string,
  extra: Partial<Departure> = {},
): Departure {
  return {
    tripId,
    route: { id: `${tripId.split(":")[0]}:${line}`, shortName: line, longName: "", mode: "rail" },
    headsign,
    scheduledAt: `2026-10-31T${time}Z`,
    ...extra,
  };
}

/**
 * A board whose linked stops answer with the given departures, in stop order.
 * Stops are named "Central" unless `names` says otherwise.
 */
async function board(
  byStop: Record<string, Departure[]>,
  names: Record<string, string> = {},
  placeName = "Central",
  openedFor?: string,
) {
  const ctx = {
    cache: {
      get: async () => null,
      set: async () => {},
      withCache: (_key: string, _ttl: number, load: () => unknown) => load(),
    },
  } as unknown as IntegrationContext;
  const found: MobilityResult<TransitStop[]> = {
    data: Object.keys(byStop).map((id) => stop(id, names[id])),
    attributions: [],
    freshness: freshnessNow(),
  };
  const fetch = async (id: string): Promise<MobilityResult<Departure[]>> => ({
    data: byStop[id] ?? [],
    attributions: [],
    freshness: freshnessNow(),
  });
  const orchestrator = {
    searchByNameRaw: vi.fn(async () => found),
    getStopsNearbyRaw: async () => ({ ...found, data: [] }),
    collectProviders: () => [],
    getDepartures: fetch,
    getArrivals: fetch,
  } as unknown as TransitOrchestrator;
  const result = await createPlaceTransit(ctx, orchestrator).getMergedDepartures(
    { lat: 50.775, lng: 6.084, name: placeName, stopName: openedFor },
    60,
  );
  return result.data;
}

describe("merged place board", () => {
  it("keeps both directions of a line that leave within the same minutes", async () => {
    const rows = await board({
      "ms:central": [
        dep("ms:t1", "S1", "Köln Hbf", "10:00:00"),
        dep("ms:t2", "S1", "Aachen Hbf", "10:01:00"),
      ],
    });
    expect(rows.map((row) => row.headsign)).toEqual(["Köln Hbf", "Aachen Hbf"]);
  });

  it("keeps consecutive departures of a frequent line from one source apart", async () => {
    const rows = await board({
      "ms:central": [
        dep("ms:t1", "U6", "Klinikum", "10:00:00"),
        dep("ms:t2", "U6", "Klinikum", "10:02:00"),
        dep("ms:t3", "U6", "Klinikum", "10:04:00"),
      ],
    });
    expect(rows.map((row) => row.tripId)).toEqual(["ms:t1", "ms:t2", "ms:t3"]);
  });

  it("folds two sources' copies of one departure despite differently written headsigns", async () => {
    const rows = await board({
      "ms:central": [dep("ms:t1", "RE1", "Köln Hbf", "10:00:00")],
      "mo:central": [dep("mo:x1", "RE 1", "Köln Hauptbahnhof", "10:01:00", { platform: "4" })],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tripId: "ms:t1",
      tripIds: ["ms:t1", "mo:x1"],
      platform: "4",
      providers: ["ms", "mo"],
    });
  });

  it("keeps a replacement bus beside the cancelled train it stands in for", async () => {
    const bus = (tripId: string) =>
      dep(tripId, "Bus RE9", "Köln Hbf", "10:00:00", {
        route: { id: "bus", shortName: "Bus RE9", longName: "", mode: "bus" },
      });
    const train = dep("ms:train", "RE9", "Köln Hbf", "10:00:00", { canceled: true });

    const rows = await board({ "ms:central": [train, bus("ms:bus")], "mo:central": [bus("mo:x")] });

    expect(rows.map((row) => [row.tripIds, row.canceled ?? false])).toEqual([
      [["ms:train"], true],
      [["ms:bus", "mo:x"], false],
    ]);
  });

  it("pairs each source's copy of a frequent line with the closest departure", async () => {
    const rows = await board({
      "ms:central": [
        dep("ms:t1", "U6", "Klinikum", "10:00:00"),
        dep("ms:t2", "U6", "Klinikum", "10:02:00"),
      ],
      "mo:central": [
        dep("mo:x1", "U6", "Klinikum", "10:00:30"),
        dep("mo:x2", "U6", "Klinikum", "10:02:30"),
      ],
    });
    expect(rows.map((row) => row.tripIds)).toEqual([
      ["ms:t1", "mo:x1"],
      ["ms:t2", "mo:x2"],
    ]);
  });

  it("does not chain three sources into a row spanning more than 90 seconds", async () => {
    const rows = await board({
      "ms:central": [dep("ms:t1", "U6", "Klinikum", "10:03:00")],
      "mo:central": [dep("mo:x1", "U6", "Klinikum", "10:01:30")],
      "kvb:central": [dep("kvb:y1", "U6", "Klinikum", "10:00:00")],
    });
    expect(rows).toHaveLength(2);
  });

  it("keeps the earlier schedule when the sources use different offsets", async () => {
    const rows = await board({
      "ms:central": [dep("ms:t1", "U6", "Klinikum", "10:00:30")],
      "mo:central": [
        dep("mo:x1", "U6", "Klinikum", "10:00:00", {
          scheduledAt: "2026-10-31T11:00:00+01:00",
        }),
      ],
    });
    expect(rows.map((row) => row.scheduledAt)).toEqual(["2026-10-31T11:00:00+01:00"]);
  });

  it("keeps different lines to the same destination apart across sources", async () => {
    const rows = await board({
      "ms:central": [dep("ms:t1", "S1", "Köln Hbf", "10:00:00", { platform: "2" })],
      "mo:central": [dep("mo:x1", "S2", "Köln Hbf", "10:00:00", { platform: "2" })],
    });
    expect(rows.map((row) => row.route.shortName)).toEqual(["S1", "S2"]);
  });

  it("folds a product-only line name into the numbered line with the same destination", async () => {
    const rows = await board({
      "ms:central": [dep("ms:t1", "ICE 123", "Berlin Hbf", "10:00:00", { platform: "7" })],
      "mo:central": [dep("mo:x1", "ICE", "Berlin Hbf", "10:00:00", { platform: "7" })],
    });
    expect(rows).toHaveLength(1);
  });

  it("folds one train whose destination two sources name in two languages", async () => {
    const train = (trainNumber: string) => ({ serviceInfo: { trainNumber } });
    const rows = await board({
      "mo:central": [
        dep("mo:t1", "S51", "Renaix", "10:00:00", train("862")),
        dep("mo:t2", "S51", "Eeklo", "10:00:00", train("882")),
      ],
      "ir:central": [
        dep("ir:t1", "S51", "Ronse", "10:00:00", train("862")),
        dep("ir:t2", "S51", "Eeklo", "10:00:00", train("882")),
      ],
    });
    expect(rows.map((row) => [row.headsign, row.tripIds])).toEqual([
      ["Renaix", ["mo:t1", "ir:t1"]],
      ["Eeklo", ["mo:t2", "ir:t2"]],
    ]);
  });

  it("folds one source's same trip seen at a station and its platform", async () => {
    const rows = await board({
      "ms:central": [dep("ms:t1", "RE1", "Köln Hbf", "10:00:00")],
      "ms:platform-4": [dep("ms:t1", "RE1", "Köln Hbf", "10:00:00", { platform: "4" })],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.platform).toBe("4");
  });

  it("folds a train one source lists twice under two trip ids", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "RE1 (26826)", "Aachen, Hbf", "17:08:00", { platform: "90" })],
      "rmv:central": [
        dep("rmv:a", "RE1", "Aachen Hbf", "17:08:00", { platform: "8" }),
        dep("rmv:b", "RE 1 (RR", "Aachen Hbf", "17:08:00", { platform: "8" }),
        dep("rmv:c", "RE1", "Aachen Hbf", "17:38:00", { platform: "8" }),
      ],
      "kvb:central": [dep("kvb:k", "RE1RRX", "Aachen Hbf", "17:08:00", { platform: "8" })],
    });
    expect(rows.map((row) => [row.scheduledAt.slice(11, 16), row.tripIds])).toEqual([
      ["17:08", ["mo:x1", "rmv:a", "rmv:b", "kvb:k"]],
      ["17:38", ["rmv:c"]],
    ]);
  });

  it("keeps a source's two departures apart when their platforms differ", async () => {
    const rows = await board({
      "rmv:central": [
        dep("rmv:a", "RE1", "Aachen Hbf", "17:08:00", { platform: "8" }),
        dep("rmv:b", "RE1", "Aachen Hbf", "17:08:00", { platform: "9" }),
      ],
    });
    expect(rows).toHaveLength(2);
  });

  it("folds only exact repeats when a source gives no trip ids", async () => {
    const rows = await board({
      "tfl:central": [
        dep("", "Central", "Ealing", "10:00:00"),
        dep("", "Central", "Ealing", "10:03:00"),
      ],
      "tfl:platform": [dep("", "Central", "Ealing", "10:00:00")],
    });
    expect(rows.map((row) => row.scheduledAt)).toEqual([
      "2026-10-31T10:00:00Z",
      "2026-10-31T10:03:00Z",
    ]);
  });
});

describe("the platform a merged row shows", () => {
  const re1 = (id: string, platform?: string, scheduledPlatform?: string) =>
    dep(id, "RE1", "Aachen Hbf", "17:08:00", { platform, scheduledPlatform });
  const platformOf = (rows: Departure[]) =>
    rows.map((row) => [row.platform, row.scheduledPlatform]);

  it("shows the platform most sources give over the first source's numbering", async () => {
    // Transitous passes on DELFI's internal numbers at Köln Messe/Deutz.
    const rows = await board({
      "mo:central": [re1("mo:x", "85", "85")],
      "oebb:central": [re1("oebb:x", "2", "2")],
      "kvb:central": [re1("kvb:x", "2", "2")],
    });
    expect(platformOf(rows)).toEqual([["2", "2"]]);
  });

  it("shows a platform change one source reports", async () => {
    const rows = await board({
      "mo:central": [re1("mo:x", "85", "85")],
      "oebb:central": [re1("oebb:x", "2", "2")],
      "kvb:central": [re1("kvb:x", "4", "2")],
    });
    expect(platformOf(rows)).toEqual([["4", "2"]]);
  });

  it("takes the scheduled platform from the source whose platform it shows", async () => {
    // Pairing "85" scheduled with "2" current would show a change that isn't one.
    const rows = await board({
      "mo:central": [re1("mo:x", "85", "85")],
      "rmv:central": [re1("rmv:x", "2")],
      "vsn:central": [re1("vsn:x", "2")],
    });
    expect(platformOf(rows)).toEqual([["2", undefined]]);
  });

  it("doesn't show a change that is only one source's two numberings", async () => {
    // Transitous can pair DELFI's planned "85" with the real current track.
    const rows = await board({
      "mo:central": [re1("mo:x", "2", "85")],
      "oebb:central": [re1("oebb:x", "2", "2")],
    });
    expect(platformOf(rows)).toEqual([["2", "2"]]);
  });

  it("shows a change one source reports in its own numbering against the others' plan", async () => {
    const rows = await board({
      "mo:central": [re1("mo:x", "3", "85")],
      "oebb:central": [re1("oebb:x", "2", "2")],
    });
    expect(platformOf(rows)).toEqual([["3", "2"]]);
  });

  it("doesn't show a change when a source only adds the platform's sections", async () => {
    const rows = await board({
      "mo:central": [re1("mo:x")],
      "kvb:central": [re1("kvb:x", "10 A-B", "10")],
    });
    expect(platformOf(rows)).toEqual([["10 A-B", undefined]]);
  });

  it("counts a source once however many of its stops list the departure", async () => {
    const rows = await board({
      "mo:central": [re1("mo:x", "85", "85")],
      "oebb:central": [re1("oebb:x", "2", "2")],
      "oebb:station": [re1("oebb:x", "2", "2")],
      "kvb:central": [re1("kvb:x", "85", "85")],
    });
    expect(platformOf(rows)).toEqual([["85", "85"]]);
  });

  it("keeps the first source's platform when sources are split evenly", async () => {
    const rows = await board({
      "mo:central": [re1("mo:x", "85", "85")],
      "oebb:central": [re1("oebb:x", "2", "2")],
    });
    expect(platformOf(rows)).toEqual([["85", "85"]]);
  });
});

describe("a train sources name differently", () => {
  const at = (platform: string) => ({ platform });
  const credit = (id: string) => ({ sourceId: id, name: id, url: "https://example.org/" });

  it("folds long-distance trains that leave one track at the same time", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "ICE 901", "Stuttgart Hbf", "10:12:00", at("4"))],
      "db:central": [dep("db:1", "ICE 3760", "Stuttgart Hbf", "10:12:00", at("4 A-C"))],
      "rmv:central": [dep("rmv:1", "ICE 40", "Stuttgart Hauptbahnhof", "10:13:00", at("4A-C"))],
    });
    expect(rows.map((row) => [row.route.shortName, row.tripIds])).toEqual([
      ["ICE 901", ["mo:x1", "db:1", "rmv:1"]],
    ]);
    expect(rows[0]?.providers).toEqual(["mo", "db", "rmv"]);
  });

  it("folds trains of one number when a source knows no track", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "EST 9426", "Paris-Nord", "10:39:00")],
      "oebb:central": [dep("oebb:1", "EUR 9426", "Paris Nord", "10:39:00", at("8"))],
    });
    expect(rows.map((row) => row.tripIds)).toEqual([["mo:x1", "oebb:1"]]);
    expect(rows[0]?.platform).toBe("8");
  });

  it("shows the destination most sources give a train that one ends at the border", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "ICE 9556", "Saarbrücken Hbf", "10:55:00")],
      "oebb:central": [dep("oebb:1", "ICE 9556", "Paris Est", "10:55:00", at("3"))],
      "rmv:central": [dep("rmv:1", "ICE 9556", "Paris Est", "10:55:00", at("3"))],
    });
    expect(rows.map((row) => [row.headsign, row.tripIds])).toEqual([
      ["Paris Est", ["oebb:1", "rmv:1", "mo:x1"]],
    ]);
  });

  it("folds a train one source lists twice under its number, from two of its feeds", async () => {
    const rows = await board({
      "mo:central": [
        dep("mo:x1", "RJX 162", "Zürich HB", "10:28:00", at("7")),
        dep("mo:x2", "xpress 162", "Zürich HB", "10:28:00"),
      ],
    });
    expect(rows.map((row) => [row.route.shortName, row.tripIds])).toEqual([
      ["RJX 162", ["mo:x1", "mo:x2"]],
    ]);
  });

  it("folds a train into the one closest in time", async () => {
    const rows = await board({
      "mo:central": [
        dep("mo:x1", "IC 123", "Berlin Hbf", "10:00:00", at("8 A-C")),
        dep("mo:x2", "IC 456", "Berlin Hbf", "10:01:15", at("8 D-F")),
      ],
      "oebb:central": [dep("oebb:1", "IC 789", "Berlin Hbf", "10:01:15", at("8"))],
    });
    expect(rows.map((row) => row.tripIds)).toEqual([["mo:x1"], ["mo:x2", "oebb:1"]]);
  });

  it("keeps regional lines apart whose name ends like a train number", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "RE 200", "Ulm Hbf", "10:00:00", at("1"))],
      "oebb:central": [dep("oebb:1", "RE 200", "Wendlingen", "10:00:00", at("3"))],
    });
    expect(rows).toHaveLength(2);
  });

  it("keeps trains on one track apart when a source gives no destination", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "IC 555", "", "10:00:00", at("8"))],
      "oebb:central": [dep("oebb:1", "ICE 126", "Berlin Hbf", "10:00:00", at("8"))],
    });
    expect(rows).toHaveLength(2);
  });

  it("shows the line most sources know a train by", async () => {
    const rows = await board({
      "mo:central": [dep("mo:x1", "REX 22319", "Wiener Neustadt Hbf", "10:59:00", at("3"))],
      "oebb:central": [dep("oebb:1", "REX1", "Wiener Neustadt Hbf", "10:59:00", at("3A-B"))],
      "vor:central": [dep("vor:1", "REX1", "Wiener Neustadt Hbf", "10:59:00", at("3A-B"))],
    });
    expect(rows.map((row) => [row.route.shortName, row.tripId])).toEqual([["REX1", "oebb:1"]]);
  });

  it("keeps trains to other destinations, from other tracks or listed by one source apart", async () => {
    const rows = await board({
      "mo:central": [
        dep("mo:x1", "ICE 1", "Berlin Hbf", "10:00:00", at("4")),
        dep("mo:x2", "EN 40407", "München Hbf", "10:20:00", at("3")),
        dep("mo:x3", "IC 407", "München Hbf", "10:20:00", at("3")),
      ],
      "oebb:central": [
        dep("oebb:1", "RE 2", "Hamburg Hbf", "10:00:00", at("4")),
        dep("oebb:2", "RE 3", "Berlin Hbf", "10:00:00", at("5")),
      ],
    });
    expect(rows.map((row) => row.route.shortName)).toEqual([
      "ICE 1",
      "RE 2",
      "RE 3",
      "EN 40407",
      "IC 407",
    ]);
  });

  it("keeps a cancelled train beside the one that replaces it", async () => {
    const cancelled = { ...at("4"), canceled: true };
    const rows = await board({
      "mo:central": [dep("mo:x1", "ICE 901", "Stuttgart Hbf", "10:12:00", cancelled)],
      "bvg:central": [dep("bvg:1", "ICE 901", "Stuttgart Hbf", "10:12:00", at("4"))],
      "db:central": [dep("db:1", "ICE 2901", "Stuttgart Hbf", "10:12:00", at("4"))],
    });
    expect(rows.map((row) => row.canceled ?? false)).toEqual([true, false]);
  });

  it("keeps buses to one destination at a shared bay apart", async () => {
    const bus = (id: string, line: string) =>
      dep(id, line, "Airport", "10:00:00", {
        ...at("1"),
        route: { id, shortName: line, longName: "", mode: "bus" },
      });
    const rows = await board({ "a:central": [bus("a:1", "73")], "b:central": [bus("b:1", "173")] });
    expect(rows).toHaveLength(2);
  });

  it("keeps buses of one line to the station and elsewhere apart", async () => {
    const bus = (id: string, headsign: string) =>
      dep(id, "5", headsign, "10:00:00", {
        route: { id, shortName: "5", longName: "", mode: "bus" },
      });
    const rows = await board({
      "a:central": [bus("a:1", "Bf")],
      "b:central": [bus("b:1", "Flughafen")],
    });
    expect(rows).toHaveLength(2);
  });

  it("writes a line without the vehicle word one source puts before it", async () => {
    const tram = (id: string, line: string) =>
      dep(id, line, "Heumarkt", "10:09:00", {
        route: { id, shortName: line, longName: "", mode: "tram", color: "ff0000" },
        contributors: [credit(id)],
      });
    const rows = await board({
      "avv:central": [tram("avv:1", "Tra 5")],
      "kvb:central": [tram("kvb:1", "5")],
    });
    expect(rows.map((row) => [row.route.shortName, row.tripIds])).toEqual([
      ["5", ["avv:1", "kvb:1"]],
    ]);
    const credited = (field: string) =>
      rows.flatMap((row) => contributorsForField(row, field).map((source) => source.sourceId));
    expect(credited("route.shortName")).toEqual(["kvb:1"]);
    expect(credited("route.color")).toEqual(["avv:1"]);
  });
});

describe("the destination a merged row shows", () => {
  const headsign = async (...headsigns: string[]) => {
    const rows = await board(
      Object.fromEntries(
        headsigns.map((to, i) => [
          `p${i}:central`,
          [dep(`p${i}:1`, "RB25", to, "10:00:00", { serviceInfo: { trainNumber: "1025" } })],
        ]),
      ),
    );
    expect(rows).toHaveLength(1);
    return rows[0]?.headsign;
  };

  it.each([
    [["Lüd., Bahnhof", "Lüdenscheid", "Lüdenscheid Bahnhof"], "Lüdenscheid"],
    [
      [
        "MG Hbf /Europaplatz",
        "Mönchengladbach Hauptbahnhof",
        "Mönchengladbach Hbf",
        "Mönchengladbach Hbf",
      ],
      "Mönchengladbach Hbf",
    ],
    [["Hauptbahnhof", "Stuttgart Hbf"], "Stuttgart Hbf"],
  ])("is not one that only the first source uses: %j", async (stated, shown) => {
    expect(await headsign(...stated)).toBe(shown);
  });

  it.each([
    [["Neugraben", "Hamburg-Neugraben", "Hamburg-Neugraben"]],
    [["S+U Gesundbrunnen Bhf (Berlin)", "Berlin Gesundbrunnen", "Berlin Gesundbrunnen"]],
    [["Kortrijk", "Courtrai"]],
  ])("is the first source's when another confirms it or none agree: %j", async (stated) => {
    expect(await headsign(...stated)).toBe(stated[0]);
  });
});

describe("place stop linking", () => {
  it("keeps a stop abbreviating the station name when another source spells it out", async () => {
    const rows = await board(
      {
        "ms:hbf": [dep("ms:t1", "RE1", "Aachen Hbf", "10:00:00")],
        "mo:hbf": [dep("mo:x1", "S11", "Bergisch Gladbach", "10:05:00")],
        "mo:messe": [dep("mo:m1", "S6", "Essen Hbf", "10:07:00")],
      },
      { "ms:hbf": "Köln Hbf", "mo:hbf": "Köln Hauptbahnhof", "mo:messe": "Köln Messe" },
      "Köln Hauptbahnhof",
    );
    expect(rows.map((row) => row.stop?.id)).toEqual(["ms:hbf", "mo:hbf"]);
  });
});

describe("the stop a merged row leaves from", () => {
  it("names each row's stop without marking any when sources only spell the station differently", async () => {
    const rows = await board(
      {
        "ms:hbf": [dep("ms:t1", "RE1", "Aachen Hbf", "10:00:00")],
        "mo:hbf": [dep("mo:x1", "S11", "Bergisch Gladbach", "10:05:00")],
        "hm:hbf": [dep("hm:y1", "ICE 315", "Frankfurt(M) Flughafen", "10:10:00")],
      },
      { "ms:hbf": "Köln Hbf", "mo:hbf": "Köln Hauptbahnhof", "hm:hbf": "Hauptbahnhof, Köln" },
      "Köln Hauptbahnhof",
    );
    expect(rows.map((row) => row.stop)).toEqual([
      { id: "ms:hbf", name: "Köln Hbf" },
      { id: "mo:hbf", name: "Köln Hauptbahnhof" },
      { id: "hm:hbf", name: "Hauptbahnhof, Köln" },
    ]);
    expect(rows.some((row) => row.atOtherStop)).toBe(false);
  });

  it("treats a parenthesised qualifier as the same stop", async () => {
    const rows = await board(
      {
        "ms:hbf": [dep("ms:t1", "RE50", "Fulda", "10:00:00")],
        "mo:hbf": [dep("mo:x1", "S8", "Wiesbaden Hbf", "10:05:00")],
      },
      { "ms:hbf": "Frankfurt(Main)Hbf", "mo:hbf": "Frankfurt Hauptbahnhof" },
      "Frankfurt (Main) Hauptbahnhof",
    );
    expect(rows.map((row) => row.tripId)).toEqual(["ms:t1", "mo:x1"]);
    expect(rows.some((row) => row.atOtherStop)).toBe(false);
  });

  it("marks rows leaving from a differently named stop of the place", async () => {
    const rows = await board(
      {
        "ms:hbf": [dep("ms:t1", "RE1", "Aachen Hbf", "10:00:00")],
        "ms:breslauer": [dep("ms:b1", "250", "Bergisch Gladbach", "10:02:00")],
      },
      { "ms:hbf": "Köln Hbf", "ms:breslauer": "Köln Breslauer Platz/Hbf" },
      "Köln Hauptbahnhof",
    );
    expect(rows.map((row) => [row.stop?.name, row.atOtherStop ?? false])).toEqual([
      ["Köln Hbf", false],
      ["Köln Breslauer Platz/Hbf", true],
    ]);
    expect(rows[1]?.fieldContributors?.stop).toBeDefined();
  });

  it("keeps a row at the main stop when another source lists it at a stop nearby", async () => {
    // A stop's board can include the whole station's departures (HAFAS related stations).
    const rows = await board(
      {
        "mo:hbf": [dep("mo:t1", "ICE 127", "Frankfurt(Main)Hbf", "10:00:00")],
        "oebb:breslauer": [
          dep("oebb:t1", "ICE 127", "Frankfurt(Main)Hbf", "10:00:00"),
          dep("oebb:b1", "250", "Bergisch Gladbach", "10:02:00"),
        ],
      },
      { "mo:hbf": "Köln Hbf", "oebb:breslauer": "Breslauer Platz/Hauptbahnhof, Köln" },
      "Köln Hbf",
    );
    expect(
      rows.map((row) => [row.route.shortName, row.stop?.name, row.atOtherStop ?? false]),
    ).toEqual([
      ["ICE 127", "Köln Hbf", false],
      ["250", "Breslauer Platz/Hauptbahnhof, Köln", true],
    ]);
  });

  it("uses the stop a source states for each departure over the stop it was asked about", async () => {
    const rows = await board(
      {
        "oebb:breslauer": [
          dep("oebb:t1", "ICE 127", "Frankfurt(Main)Hbf", "10:00:00", {
            stop: { id: "oebb:8000207", name: "Köln Hbf" },
          }),
        ],
        "db:hbf": [
          dep("db:b1", "250", "Bergisch Gladbach", "10:02:00", {
            stop: { id: "db:breslauer", name: "Köln Breslauer Platz/Hbf" },
          }),
        ],
      },
      { "oebb:breslauer": "Breslauer Platz/Hauptbahnhof, Köln", "db:hbf": "Köln Hbf" },
      "Köln Hbf",
    );
    expect(rows.map((row) => [row.stop?.id, row.atOtherStop ?? false])).toEqual([
      ["oebb:8000207", false],
      ["db:breslauer", true],
    ]);
  });

  it("treats the stop the place was opened for as main, naming the station instead", async () => {
    const rows = await board(
      {
        "ms:hbf": [dep("ms:t1", "RE1", "Aachen Hbf", "10:00:00")],
        "ms:breslauer": [dep("ms:b1", "250", "Bergisch Gladbach", "10:02:00")],
      },
      { "ms:hbf": "Köln Hbf", "ms:breslauer": "Köln Breslauer Platz/Hbf" },
      "Köln Hauptbahnhof",
      "Köln Breslauer Platz/Hbf",
    );
    expect(rows.map((row) => [row.stop?.name, row.atOtherStop ?? false])).toEqual([
      ["Köln Hbf", true],
      ["Köln Breslauer Platz/Hbf", false],
    ]);
  });

  it("takes the stop named most like the place as main when none is named exactly like it", async () => {
    const rows = await board(
      {
        "ms:bf": [dep("ms:t1", "RE1", "Aachen Hbf", "10:00:00")],
        "ms:bus": [dep("ms:u1", "150", "Chorweiler", "10:01:00")],
      },
      { "ms:bf": "Köln Messe/Deutz Bf", "ms:bus": "Köln Bf Deutz/Messe Ottoplatz Bussteig" },
      "Köln Messe/Deutz",
    );
    expect(rows.map((row) => row.atOtherStop ?? false)).toEqual([false, true]);
  });

  it("does not mutate input fieldContributors while tracking per-field receipts across merges", async () => {
    const credit = (id: string) => ({ sourceId: id, name: id, url: `https://example.org/${id}` });
    const inputFieldContributors = { scheduledAt: [credit("ms")] };
    const firstDep = dep("ms:t1", "RE1", "Aachen Hbf", "10:01:00", {
      platform: "4",
      contributors: [credit("ms")],
      fieldContributors: inputFieldContributors,
    });
    const secondDep = dep("mo:t1", "RE 1 (26826)", "Aachen Hauptbahnhof", "10:00:00", {
      platform: "4",
      expectedAt: "2026-10-31T10:02:00Z",
      delaySeconds: 120,
      contributors: [credit("mo")],
    });
    const thirdDep = dep("kvb:t1", "RE1RRX", "Aachen Hbf", "10:00:30", {
      platform: "5",
      scheduledPlatform: "4",
      contributors: [credit("kvb")],
    });

    const rows = await board(
      {
        "ms:hbf": [firstDep],
        "mo:hbf": [secondDep],
        "kvb:breslauer": [thirdDep],
      },
      {
        "ms:hbf": "Köln Hbf",
        "mo:hbf": "Köln Hauptbahnhof",
        "kvb:breslauer": "Köln Breslauer Platz/Hbf",
      },
      "Köln Hauptbahnhof",
    );

    expect(rows).toHaveLength(1);
    // Input's fieldContributors object must remain untouched
    expect(Object.keys(inputFieldContributors)).toEqual(["scheduledAt"]);
    expect(inputFieldContributors.scheduledAt.map((c) => c.sourceId)).toEqual(["ms"]);
    // Merged row carries accurate per-field receipts: since firstDep supplied an
    // explicit fieldContributors map omitting "providers", only mo and kvb certify it.
    const row = rows[0];
    expect(row?.scheduledAt).toBe("2026-10-31T10:00:00Z");
    expect(row?.platform).toBe("5");
    expect(row?.scheduledPlatform).toBe("4");
    expect(contributorsForField(row ?? {}, "scheduledAt").map((c) => c.sourceId)).toEqual(["mo"]);
    expect(contributorsForField(row ?? {}, "expectedAt").map((c) => c.sourceId)).toEqual(["mo"]);
    expect(contributorsForField(row ?? {}, "platform").map((c) => c.sourceId)).toEqual(["kvb"]);
    expect(contributorsForField(row ?? {}, "providers").map((c) => c.sourceId)).toEqual([
      "mo",
      "kvb",
    ]);

    // When firstDep omits fieldContributors, retainFieldReceipt initializes from record.contributors.
    const plainRows = await board(
      {
        "ms:hbf": [
          dep("ms:t2", "RE1", "Aachen Hbf", "10:31:00", {
            platform: "4",
            contributors: [credit("ms")],
          }),
        ],
        "mo:hbf": [
          dep("mo:t2", "RE 1", "Aachen Hauptbahnhof", "10:30:00", {
            platform: "4",
            contributors: [credit("mo")],
          }),
        ],
      },
      { "ms:hbf": "Köln Hbf", "mo:hbf": "Köln Hauptbahnhof" },
      "Köln Hauptbahnhof",
    );
    expect(plainRows).toHaveLength(1);
    expect(contributorsForField(plainRows[0] ?? {}, "providers").map((c) => c.sourceId)).toEqual([
      "ms",
      "mo",
    ]);
    expect(contributorsForField(plainRows[0] ?? {}, "scheduledAt").map((c) => c.sourceId)).toEqual([
      "mo",
    ]);
    expect(contributorsForField(plainRows[0] ?? {}, "platform").map((c) => c.sourceId)).toEqual([
      "ms",
    ]);
  });

  it("handles unparseable scheduledAt timestamps without colliding with numeric buckets", async () => {
    const rows = await board({
      "ms:central": [
        dep("ms:bad", "RE1", "Köln Hbf", "10:00:00", { scheduledAt: "1767225600000" }),
        dep("ms:good", "RE1", "Köln Hbf", "10:00:00", { scheduledAt: "2026-01-01T00:00:00.000Z" }),
      ],
    });
    expect(rows.map((r) => r.tripId)).toEqual(["ms:bad", "ms:good"]);
  });

  it("defines own __proto__ keys safely when initializing fieldContributors from parsed provider records", async () => {
    const credit = (id: string) => ({ sourceId: id, name: id, url: `https://example.org/${id}` });
    const parsedProto = JSON.parse('{"__proto__":"kept-value"}') as Record<string, unknown>;
    const firstDep = {
      ...dep("ms:proto1", "RE1", "Aachen Hbf", "10:00:00", {
        platform: "4",
        contributors: [credit("ms")],
      }),
      ...parsedProto,
    };
    expect(Object.hasOwn(firstDep, "__proto__")).toBe(true);
    const secondDep = dep("mo:proto1", "RE1", "Aachen Hbf", "10:00:00", {
      platform: "4",
      contributors: [credit("mo")],
    });

    const rows = await board({
      "ms:central": [firstDep],
      "mo:central": [secondDep],
    });

    expect(rows).toHaveLength(1);
    const fc = rows[0]?.fieldContributors;
    expect(fc).toBeDefined();
    expect(Object.getPrototypeOf(fc)).toBe(Object.prototype);
    expect(Object.hasOwn(fc ?? {}, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(fc, "__proto__")?.value).toEqual([credit("ms")]);
  });

  it("preserves trip:-prefix classification for a bus line literally named Trip", async () => {
    const bus = (id: string, headsign: string) =>
      dep(id, "Trip", headsign, "10:00:00", {
        platform: "1",
        route: { id, shortName: "Trip", longName: "", mode: "bus" },
      });
    const rows = await board({
      "a:central": [bus("a:1", "North Terminal")],
      "b:central": [bus("b:1", "South Harbor")],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tripIds).toEqual(["a:1", "b:1"]);
  });
});
