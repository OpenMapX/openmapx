import { describe, expect, it } from "vitest";
import { vehicleTypeName } from "../src/vehicle-type-name.js";

describe("vehicleTypeName", () => {
  it.each([
    ["Ford Transit Custom 2022", "car", "Ford Transit Custom 2022"],
    ["Economy; Komfortable Kleinfahrzeuge mit Tempomat (5 Plätze).", "car", "Economy"],
    ["Budget Electro; null", "car", "Budget Electro"],
    ["+ Kindersitz", "bicycle", "+ Kindersitz"],
    ["E-Bike", "bicycle", "E-Bike"],
    ["BICYCLE", "bicycle", ""],
    ["SCOOTER", "scooter_standing", ""],
    ["zoov03", "bicycle", ""],
    ["electric_smoovebox", "bicycle", ""],
    ["e-208", "car", "e-208"],
    ["CAR", "car", ""],
    ["", "car", ""],
    [undefined, "car", ""],
  ] as const)("calls %j of the form factor %s %j", (name, formFactor, expected) => {
    expect(vehicleTypeName({ name }, formFactor)).toBe(expected);
  });

  it("prefers the make and the model", () => {
    const zoe = { name: "Compact", make: "Renault", model: "ZOE" };
    expect(vehicleTypeName(zoe, "car")).toBe("Renault ZOE");
    expect(vehicleTypeName({ ...zoe, model: "Renault ZOE" }, "car")).toBe("Renault ZOE");
    expect(vehicleTypeName({ ...zoe, make: null }, "car")).toBe("Compact");
  });
});
