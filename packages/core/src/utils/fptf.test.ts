import { describe, expect, it } from "vitest";
import {
  mapFptfLoadFactor,
  mapProducts,
  normalizeFptfDeparture,
  normalizeRemarks,
  productToMode,
} from "./fptf";

describe("productToMode", () => {
  // Product ids as the public transport-apis catalogue writes them.
  it.each([
    ["bus", ["regional-bus", "regionalbus", "express-bus", "city-bus", "fernbus", "taxibus"]],
    ["tram", ["strassenbahn", "stadtbahn", "tramway", "regiotram", "luas"]],
    ["subway", ["u-bahn", "ubahn", "metro", "bart"]],
    ["rail", ["bahn-s-bahn", "sbahn", "s-tog", "dart", "commuter", "rapid-transit", "trains"]],
    ["rail", ["ice", "ic-ec", "RE/RB", "re-rb", "region", "regionalverkehr", "urban-train"]],
    ["ferry", ["schiff", "watercraft", "ferry"]],
    ["cable_car", ["seilbahn-zahnradbahn", "aerial-lift", "cable-car"]],
    ["other", ["air"]],
  ])("reads the vehicle, not only the service, as %s", (mode, products) => {
    expect(products.map((product) => [product, productToMode(product)])).toEqual(
      products.map((product) => [product, mode]),
    );
  });

  it("names every mode a stop serves once", () => {
    expect(
      mapProducts({ "bahn-s-bahn": true, regionalbus: true, stadtbus: true, strassenbahn: false }),
    ).toEqual(["rail", "bus"]);
  });
});

describe("mapFptfLoadFactor", () => {
  it("maps the four DB load-factor levels to OccupancyLevel", () => {
    expect(mapFptfLoadFactor("low-to-medium")).toBe("low");
    expect(mapFptfLoadFactor("high")).toBe("medium");
    expect(mapFptfLoadFactor("very-high")).toBe("high");
    expect(mapFptfLoadFactor("exceptionally-high")).toBe("overcrowded");
  });

  it("returns undefined for missing or unknown values", () => {
    expect(mapFptfLoadFactor(undefined)).toBeUndefined();
    expect(mapFptfLoadFactor("")).toBeUndefined();
    expect(mapFptfLoadFactor("nonsense")).toBeUndefined();
  });
});

describe("normalizeFptfDeparture occupancy", () => {
  it("derives occupancy from the FPTF loadFactor field", () => {
    const dep = normalizeFptfDeparture(
      { line: { name: "ICE 1", product: "nationalExpress" }, loadFactor: "very-high" },
      "db:",
    );
    expect(dep.occupancy).toBe("high");
  });

  it("leaves occupancy undefined when no loadFactor is present", () => {
    const dep = normalizeFptfDeparture({ line: { name: "RB 1", product: "regional" } }, "db:");
    expect(dep.occupancy).toBeUndefined();
  });
});

describe("normalizeFptfDeparture mode", () => {
  it("shows a rail replacement bus as a bus", () => {
    const dep = normalizeFptfDeparture(
      { line: { name: "RE 9", product: "regional", productName: "Bus" } },
      "nasa:",
    );
    expect(dep.route.mode).toBe("bus");
  });

  it("reads a train from its name where the product is unknown", () => {
    const dep = normalizeFptfDeparture(
      { line: { name: "RE 9", product: null, productName: "RE" } },
      "nasa:",
    );
    expect(dep.route.mode).toBe("rail");
  });
});

describe("normalizeFptfDeparture stop", () => {
  it("names the stop a HAFAS departure leaves from, which can be a related station", () => {
    const dep = normalizeFptfDeparture(
      {
        line: { name: "ICE 127", product: "nationalExpress" },
        stop: { type: "stop", id: "8000207", name: "Köln Hbf" },
      },
      "oebb:",
    );
    expect(dep.stop).toEqual({ id: "oebb:8000207", name: "Köln Hbf" });
  });

  it("leaves the stop out when the departure names none", () => {
    const dep = normalizeFptfDeparture({ line: { name: "RB 1", product: "regional" } }, "db:");
    expect(dep.stop).toBeUndefined();
  });
});

describe("normalizeFptfDeparture line name", () => {
  it("shows the line riders know and keeps the train number apart", () => {
    const dep = normalizeFptfDeparture(
      {
        line: {
          name: "DB S11 (Zug-Nr. 33192)",
          fahrtNr: "33192",
          productName: "DB",
          product: "suburban",
        },
      },
      "oebb:",
    );
    expect(dep.route.shortName).toBe("S11");
    expect(dep.serviceInfo?.trainNumber).toBe("33192");
  });

  it.each([
    ["Bus 132", "132"],
    ["Straßenbahn 62", "62"],
    ["Tra 18", "18"],
    ["Tram D", "D"],
    ["Vienna Airport Bus VAB 1", "VAB 1"],
    ["BusRE22X", "RE22X"],
    ["ICE 859", "ICE 859"],
    ["SEV RE8", "SEV RE8"],
    ["AST 809", "AST 809"],
    ["FlixBus 1360", "FlixBus 1360"],
    ["Metro North", "Metro North"],
  ])("shows %j as %j", (name, shown) => {
    const dep = normalizeFptfDeparture({ line: { name, product: "bus" } }, "vor:");
    expect(dep.route.shortName).toBe(shown);
  });

  it("leaves a plain line name and sets no train number", () => {
    const dep = normalizeFptfDeparture({ line: { name: "RE1", product: "regional" } }, "vsn:");
    expect(dep.route.shortName).toBe("RE1");
    expect(dep.serviceInfo).toBeUndefined();
  });
});

describe("normalizeFptfDeparture platform", () => {
  const line = { name: "RE1", product: "regional" };

  it("shows the platform a train was moved to and keeps the planned one", () => {
    // hafas-client: `platform` is the prognosed platform, else the planned one.
    const dep = normalizeFptfDeparture({ line, platform: "4", plannedPlatform: "2" }, "db:");
    expect(dep.platform).toBe("4");
    expect(dep.scheduledPlatform).toBe("2");
  });

  it("shows the planned platform when nothing changed", () => {
    const dep = normalizeFptfDeparture({ line, platform: "2", plannedPlatform: "2" }, "db:");
    expect(dep.platform).toBe("2");
    expect(dep.scheduledPlatform).toBe("2");
  });

  it("keeps the planned platform of a cancelled departure", () => {
    // hafas-client sets `platform: null` when a departure is cancelled.
    const dep = normalizeFptfDeparture(
      { line, cancelled: true, platform: null, plannedPlatform: "2" },
      "db:",
    );
    expect(dep.platform).toBe("2");
    expect(dep.canceled).toBe(true);
  });
});

describe("normalizeRemarks cancellation", () => {
  const typeOf = (remark: Record<string, unknown>) => normalizeRemarks([remark])?.[0]?.type;

  it.each([
    { type: "hint", code: "FB", text: "Fahrradmitnahme nicht möglich" },
    { type: "hint", code: "bf", text: "Halt nicht barrierefrei" },
    { type: "hint", text: "WLAN nicht verfügbar" },
    { type: "status", text: "Reservierung nicht erforderlich" },
    { type: "hint", text: "Cancellation policy applies to reserved seats" },
  ])("keeps the informational remark $text as info", (remark) => {
    expect(typeOf(remark)).toBe("info");
  });

  it.each([
    { type: "status", code: "text.realtime.journey.cancelled", text: ": S41" },
    { type: "status", code: "cancelled", text: "Fahrt" },
    { type: "status", text: "Zug fällt aus" },
    { type: "status", text: "Halt entfällt" },
    { type: "status", text: "Teilausfall zwischen Köln und Bonn" },
    { type: "status", text: "Fährt nicht" },
    { type: "status", text: "Journey cancelled" },
    { type: "status", text: "Stop canceled" },
  ])("marks $text ($code) as a cancellation", (remark) => {
    expect(typeOf(remark)).toBe("cancellation");
  });

  it("keeps a service warning a warning even when it mentions nicht", () => {
    expect(
      typeOf({
        type: "warning",
        summary: "Haltestelle wird nicht bedient",
        text: "Bitte nutzen Sie die Ersatzhaltestelle.",
      }),
    ).toBe("warning");
  });
});
