import type { SearchResult } from "@openmapx/provider-kit/geocoding";
import { describe, expect, it } from "vitest";
import { isConfidentPlaceMatch, typedAddressIn } from "../placeMatch";

const r = (label: string, type: SearchResult["type"] = "region"): SearchResult => ({
  id: "x",
  label,
  coordinates: [0, 0],
  type,
  confidence: 1,
});

describe("isConfidentPlaceMatch", () => {
  it("rejects a low-coverage far-away match", () => {
    // The recurring teleport bugs: most query tokens are absent from the label.
    expect(isConfidentPlaceMatch("Park mit See in Aachen", r("Glen Park, Gary, Indiana"))).toBe(
      false,
    );
    expect(isConfidentPlaceMatch("Schulen in meiner Nähe", r("In der Esels, Laubenheim"))).toBe(
      false,
    );
  });

  it("accepts a full-coverage place", () => {
    expect(isConfidentPlaceMatch("Berlin", r("Berlin, Germany"))).toBe(true);
    expect(
      isConfidentPlaceMatch(
        "Marienstraße 5, Aachen",
        r("Marienstraße 5, Aachen, Germany", "address"),
      ),
    ).toBe(true);
    expect(isConfidentPlaceMatch("Aachener Dom", r("Aachener Dom, Aachen"))).toBe(true);
  });

  it("handles diacritics and German compounds (substring match)", () => {
    expect(isConfidentPlaceMatch("Koln Hauptbahnhof", r("Köln Hauptbahnhof"))).toBe(true);
    expect(isConfidentPlaceMatch("bahnhof aachen", r("Aachen Hauptbahnhof"))).toBe(true);
  });

  it("rejects when the query has no significant tokens", () => {
    expect(isConfidentPlaceMatch("in the", r("Anything"))).toBe(false);
  });

  it("does not treat a region name prefix as a deliberate destination", () => {
    expect(isConfidentPlaceMatch("coffee", r("Coffee County, Georgia"))).toBe(false);
    expect(isConfidentPlaceMatch("hotel", r("Hotel County, Georgia"))).toBe(false);
    expect(isConfidentPlaceMatch("Coffee County", r("Coffee County, Georgia"))).toBe(true);
    expect(isConfidentPlaceMatch("Coffee County Georgia", r("Coffee County, Georgia"))).toBe(true);
    expect(isConfidentPlaceMatch("New York", r("New York, United States"))).toBe(true);
    expect(isConfidentPlaceMatch("Coffee County near Berlin", r("Coffee County, Georgia"))).toBe(
      false,
    );
  });

  it("does not commit a single-word prefix of a named place", () => {
    expect(isConfidentPlaceMatch("hotel", r("Hotel California", "address"))).toBe(false);
    expect(isConfidentPlaceMatch("Hotel California", r("Hotel California", "address"))).toBe(true);
  });

  it("does not open the house next door", () => {
    const opens = (query: string, label: string) =>
      isConfidentPlaceMatch(query, r(label, "address"));
    expect(opens("Unter den Linden 77", "Unter den Linden 78, Berlin, Germany")).toBe(false);
    expect(opens("Unter den Linden 7", "Unter den Linden 77, Berlin, Germany")).toBe(false);
    expect(opens("Straße des 17. Juni 135", "Straße des 17. Juni 136, Berlin")).toBe(false);
    expect(opens("Straße des 17. Juni 135", "Straße des 17. Juni 135, Berlin")).toBe(true);
  });

  it("opens an address whose postal code or letter only one side has", () => {
    const opens = (query: string, label: string) =>
      isConfidentPlaceMatch(query, r(label, "address"));
    expect(opens("Marienstraße 5, 52062 Aachen", "Marienstraße 5, Aachen, Germany")).toBe(true);
    expect(opens("350 Fifth Avenue", "350 5th Avenue, New York 10118")).toBe(true);
    expect(opens("Jakobstraße 45", "Jakobstraße 45b, Aachen, Germany")).toBe(true);
  });
});

describe("typedAddressIn", () => {
  const inLabel = (query: string, label: string, localities?: string[]) =>
    typedAddressIn(query, { label, localities });

  it("finds the typed street and number in a label led by what stands there", () => {
    expect(
      inLabel("unter den linden 77", "Adlon Kempinski, Unter den Linden 77, Berlin, Germany"),
    ).toBe("Unter den Linden 77");
    expect(inLabel("torstraße 1", "Soho House Berlin, Torstraße 1, Berlin, Germany")).toBe(
      "Torstraße 1",
    );
  });

  it("needs a house number, and that number on the typed street", () => {
    expect(inLabel("unter den linden", "Adlon Kempinski, Unter den Linden 77")).toBe(undefined);
    expect(inLabel("unter den linden 12", "Adlon Kempinski, Unter den Linden 77")).toBe(undefined);
    expect(inLabel("hauptstraße 77", "Café 77, Bahnhofstraße 3, Köln")).toBe(undefined);
  });

  it("does not take a postcode with its town for the address of one place there", () => {
    const cathedral = "Kölner Dom, Domkloster 4, 50667 Köln, Deutschland";
    expect(inLabel("50667 Köln", cathedral, ["Köln"])).toBe(undefined);
    expect(inLabel("Domkloster 4", cathedral, ["Köln"])).toBe("Domkloster 4");
    for (const [query, town, line] of [
      ["1012 AB Amsterdam", "Amsterdam", "1012 AB Amsterdam, Netherlands"],
      ["2000 Sydney", "Sydney", "Sydney New South Wales 2000, Australia"],
      ["238801 Singapore", "Singapore", "238801 Singapore, Singapore"],
    ] as const) {
      expect(inLabel(query, `Museum, 1 Dam, ${line}`, [town])).toBe(undefined);
    }
    // Houses of a village are often numbered without a street.
    expect(inLabel("Hundsheim 31", "Gasthof, Hundsheim 31, 2405 Hundsheim", ["Hundsheim"])).toBe(
      "Hundsheim 31",
    );
  });
});
