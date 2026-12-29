import { describe, expect, it } from "vitest";
import { stationFuels, stationPlugs, stationPowerKw } from "./stationTags";

describe("stationPlugs", () => {
  it("lists the plugs with their number and power, fast charging first", () => {
    expect(
      stationPlugs({
        amenity: "charging_station",
        "socket:type2": "16",
        "socket:type2:output": "11 kW",
        "socket:chademo": "4",
        "socket:type2_combo": "10",
        "socket:type2_combo:output": "225 kW",
      }),
    ).toEqual([
      {
        tags: ["socket:type2_combo", "socket:type2_combo:output"],
        socket: "ccs2",
        count: 10,
        powerKw: 225,
      },
      { tags: ["socket:chademo"], socket: "chademo", count: 4 },
      { tags: ["socket:type2", "socket:type2:output"], socket: "type2", count: 16, powerKw: 11 },
    ]);
  });

  it.each([
    ["3,7 kW", 3.7],
    ["22kW", 22],
    ["325", 325],
    ["7-22 kW", 22],
    ["150 kW;300 kW", 300],
    ["16000", 16],
    ["1500 W", 1.5],
    ["2000 kW", 2000],
    ["1.2 MW", 1200],
    ["yes", undefined],
  ])("reads the power %s", (output, powerKw) => {
    const [plug] = stationPlugs({
      "socket:type2_combo": "yes",
      "socket:type2_combo:output": output,
    });
    expect(plug?.powerKw).toBe(powerKw);
    expect(plug).not.toHaveProperty("count");
  });

  it("tells a cable from a socket", () => {
    expect(
      stationPlugs({
        "socket:type2_combo": "4",
        "socket:tesla_supercharger_ccs": "4",
        "socket:type2": "2",
        "socket:type2_cable": "1",
        "socket:schuko": "1",
        "socket:typee": "1",
      }).map(({ socket, cable }) => (cable ? `${socket} cable` : socket)),
    ).toEqual(["ccs2", "type2 cable", "type2", "household"]);
  });

  it("joins two names of one plug with the higher number and power", () => {
    expect(
      stationPlugs({
        "socket:type2_combo": "16",
        "socket:type2_combo:output": "150 kW",
        "socket:tesla_supercharger_ccs": "8",
        "socket:tesla_supercharger_ccs:output": "250 kW",
      }),
    ).toEqual([
      {
        tags: [
          "socket:type2_combo",
          "socket:type2_combo:output",
          "socket:tesla_supercharger_ccs",
          "socket:tesla_supercharger_ccs:output",
        ],
        socket: "ccs2",
        count: 16,
        powerKw: 250,
      },
    ]);
  });

  it("knows a plug by its power alone, and none that is not there", () => {
    expect(
      stationPlugs({
        "socket:type2:output": "22 kW",
        "socket:chademo": "0",
        "socket:chademo:output": "50 kW",
        "socket:type2_cable": "no",
        "socket:shimano_steps_5pin": "2",
      }),
    ).toEqual([{ tags: ["socket:type2:output"], socket: "type2", powerKw: 22 }]);
  });

  it("returns empty for non-charging tags and handles whitespace and multi-segment power values", () => {
    expect(stationPlugs({})).toEqual([]);
    expect(stationPlugs({ amenity: "cafe", name: "Central", wheelchair: "yes" })).toEqual([]);
    expect(
      stationPlugs({
        "socket:type2": "  ",
        "socket:type2:output": "3,7 kW; 11 kW; 22 kW",
        "socket:type2_combo": " 4 ",
        "socket:type2_combo:output": "0 kW; invalid",
      }),
    ).toEqual([
      { tags: ["socket:type2_combo"], socket: "ccs2", count: 4 },
      { tags: ["socket:type2:output"], socket: "type2", powerKw: 22 },
    ]);
  });
});

describe("stationPowerKw", () => {
  it("reads the power of the whole station", () => {
    expect(stationPowerKw({ "charging_station:output": "4 kW;22 kW" })).toBe(22);
    expect(stationPowerKw({ amenity: "charging_station" })).toBeUndefined();
  });
});

describe("stationFuels", () => {
  it("lists what is sold in one order, petrol by its octane", () => {
    expect(
      stationFuels({
        "fuel:lpg": "yes",
        "fuel:octane_98": "yes",
        "fuel:octane_100": "yes",
        "fuel:octane_95": "yes",
        "fuel:e10": "yes",
        "fuel:cng": "no",
        "fuel:hvo100": "yes",
        "fuel:HVO100": "yes",
        "fuel:diesel": "yes",
        "fuel:discount": "Payback",
      }).map(({ fuel, octane }) => octane ?? fuel),
    ).toEqual(["diesel", "hvo100", "e10", 95, 98, 100, "lpg"]);
  });
});
