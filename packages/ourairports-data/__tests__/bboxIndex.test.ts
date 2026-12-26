import type { AirportType } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { type BboxQueryOptions, buildBboxIndex, queryBboxIndex } from "../bboxIndex.js";
import type { AirportRecord } from "../types.js";

const TYPE_RANK: Record<AirportType, number> = {
  large_airport: 0,
  medium_airport: 1,
  small_airport: 2,
  seaplane_base: 3,
  heliport: 4,
  balloonport: 5,
  closed_airport: 6,
};

function linearReference(all: readonly AirportRecord[], opts: BboxQueryOptions): AirportRecord[] {
  const { west, south, east, north, types, limit = 2000, scheduledOnly = false } = opts;
  const typeFilter = types && types.length > 0 ? new Set(types) : null;
  const crossesAntimeridian = west > east;
  const results: AirportRecord[] = [];
  for (const r of all) {
    if (r.lat < south || r.lat > north) continue;
    if (crossesAntimeridian) {
      if (r.lng < west && r.lng > east) continue;
    } else {
      if (r.lng < west || r.lng > east) continue;
    }
    if (typeFilter && !typeFilter.has(r.type)) continue;
    if (scheduledOnly && !r.scheduledService) continue;
    results.push(r);
  }
  results.sort((a, b) => {
    const ar = TYPE_RANK[a.type] ?? 99;
    const br = TYPE_RANK[b.type] ?? 99;
    if (ar !== br) return ar - br;
    return a.name.localeCompare(b.name);
  });
  return results.slice(0, limit);
}

function makeFixtureAirports(): AirportRecord[] {
  const types: AirportType[] = [
    "large_airport",
    "medium_airport",
    "small_airport",
    "seaplane_base",
    "heliport",
    "balloonport",
    "closed_airport",
  ];
  const records: AirportRecord[] = [
    // Exact boundary airports & duplicate-name tie-break pair
    {
      id: 1,
      ident: "BND1",
      type: "large_airport",
      scheduledService: true,
      lat: 50.0,
      lng: 10.0,
      name: "Boundary Hub",
    },
    {
      id: 2,
      ident: "DUP1",
      type: "small_airport",
      scheduledService: false,
      lat: 50.2,
      lng: 10.9,
      name: "Municipal Field",
    },
    {
      id: 3,
      ident: "DUP2",
      type: "small_airport",
      scheduledService: false,
      lat: 50.8,
      lng: 10.1,
      name: "Municipal Field",
    },
    // Antimeridian neighbors
    {
      id: 4,
      ident: "ANTI_E",
      type: "medium_airport",
      scheduledService: true,
      lat: -17.75,
      lng: 179.5,
      name: "Fiji East",
    },
    {
      id: 5,
      ident: "ANTI_W",
      type: "medium_airport",
      scheduledService: true,
      lat: -17.75,
      lng: -179.5,
      name: "Fiji West",
    },
    // Polar and closed/balloonport coverage
    {
      id: 6,
      ident: "POLE1",
      type: "closed_airport",
      scheduledService: false,
      lat: 82.5,
      lng: -62.3,
      name: "Arctic Strip",
    },
    {
      id: 7,
      ident: "BAL1",
      type: "balloonport",
      scheduledService: false,
      lat: 50.5,
      lng: 10.5,
      name: "Valley Balloonport",
    },
  ];

  // Add a broader global cloud so both grid-scan and wide-bbox tier-scan paths are exercised.
  for (let i = 0; i < 3000; i++) {
    records.push({
      id: 100 + i,
      ident: `AP${String(i).padStart(4, "0")}`,
      type: types[i % types.length] ?? "small_airport",
      scheduledService: i % 5 === 0,
      lat: -75 + ((i * 7919) % 16000) / 100,
      lng: -180 + ((i * 104729) % 36000) / 100,
      name: i % 30 === 0 ? "Shared Strip" : `Airfield ${i}`,
    });
  }
  return records;
}

describe("OurAirports spatial bbox index", () => {
  const all = makeFixtureAirports();
  const index = buildBboxIndex(all);

  it.each<[string, BboxQueryOptions]>([
    ["normal city bbox", { west: 8, south: 49, east: 12, north: 52 }],
    ["exact integer boundary bbox", { west: 9, south: 49, east: 10, north: 50 }],
    ["single-point exact bbox", { west: 10, south: 50, east: 10, north: 50 }],
    ["antimeridian crossing bbox", { west: 170, south: -30, east: -170, north: 30 }],
    [
      "same-column antimeridian bbox without duplicates",
      { west: 10.8, south: 49, east: 10.2, north: 52 },
    ],
    ["polar wide bbox", { west: -180, south: 70, east: 180, north: 90, limit: 150 }],
    ["global wide bbox with limit", { west: -180, south: -90, east: 180, north: 90, limit: 250 }],
    ["inverted south > north empty bbox", { west: 0, south: 60, east: 20, north: 40 }],
    ["empty ocean bbox", { west: -160, south: -50, east: -159, north: -49 }],
    [
      "closed_airport and balloonport included",
      {
        west: -180,
        south: -90,
        east: 180,
        north: 90,
        types: ["closed_airport", "balloonport"],
        limit: 500,
      },
    ],
    [
      "scheduledOnly + type filter + tight limit",
      {
        west: -30,
        south: 20,
        east: 40,
        north: 70,
        types: ["large_airport", "medium_airport"],
        scheduledOnly: true,
        limit: 25,
      },
    ],
  ])("matches linear scan with identical ordering: %s", (_label, opts) => {
    const actual = queryBboxIndex(index, opts);
    const expected = linearReference(all, opts);
    expect(actual.map((r) => r.id)).toEqual(expected.map((r) => r.id));
  });

  it("handles empty catalog and zero limit cleanly", () => {
    const emptyIndex = buildBboxIndex([]);
    expect(queryBboxIndex(emptyIndex, { west: -180, south: -90, east: 180, north: 90 })).toEqual(
      [],
    );
    expect(
      queryBboxIndex(index, { west: -180, south: -90, east: 180, north: 90, limit: 0 }),
    ).toEqual([]);
  });

  it("preserves duplicate-name insertion order across different cells", () => {
    const actual = queryBboxIndex(index, {
      west: 10,
      south: 50,
      east: 11,
      north: 51,
      types: ["small_airport"],
    });
    const dupIds = actual.filter((r) => r.name === "Municipal Field").map((r) => r.id);
    expect(dupIds).toEqual([2, 3]);
  });
});
