import { describe, expect, it } from "vitest";
import { expandSearchQuery, fetchWithVariants, getQueryVariants } from "./query-expansion.js";

describe("geocoding query expansion", () => {
  it("returns the original query first and expands or contracts known transit synonyms", () => {
    expect(getQueryVariants("Aachen Hbf")).toEqual(["Aachen Hbf", "Aachen Hauptbahnhof"]);
    expect(getQueryVariants("Köln Hauptbahnhof")).toEqual(["Köln Hauptbahnhof", "Köln Hbf"]);
    expect(getQueryVariants("London St-Pancras")).toEqual([
      "London St-Pancras",
      "London Saint-Pancras",
    ]);
    expect(getQueryVariants("Paris Saint-Lazare")).toEqual([
      "Paris Saint-Lazare",
      "Paris St-Lazare",
    ]);
    expect(getQueryVariants("Amsterdam Cs")).toEqual(["Amsterdam Cs", "Amsterdam Centraal"]);
    expect(getQueryVariants("Munich ZOB")).toEqual([
      "Munich ZOB",
      "Munich Zentraler Omnibusbahnhof",
    ]);
    expect(getQueryVariants("Kings Cross Stn")).toEqual(["Kings Cross Stn", "Kings Cross Station"]);
    expect(getQueryVariants("Clapham Jct")).toEqual(["Clapham Jct", "Clapham Junction"]);
    expect(getQueryVariants("Ebbsfleet Intl")).toEqual([
      "Ebbsfleet Intl",
      "Ebbsfleet International",
    ]);
  });

  it("matches case-insensitively and respects word boundaries", () => {
    expect(getQueryVariants("aachen hbf")).toEqual(["aachen hbf", "aachen Hauptbahnhof"]);
    expect(getQueryVariants("Busbahnhof")).toEqual(["Busbahnhof"]);
    expect(getQueryVariants("Stationery Shop")).toEqual(["Stationery Shop"]);
    expect(getQueryVariants("Stuttgart")).toEqual(["Stuttgart"]);
    expect(getQueryVariants("Alexanderplatz Berlin")).toEqual(["Alexanderplatz Berlin"]);
  });

  it("handles multiple synonyms and repeated calls without stateful regex drift", () => {
    const query = "St-Pancras Intl Stn";
    const expectedVariants = [
      "St-Pancras Intl Stn",
      "St-Pancras Intl Station",
      "St-Pancras International Stn",
      "Saint-Pancras Intl Stn",
    ];
    const expectedExpanded = "Saint-Pancras International Station";

    for (let i = 0; i < 5; i += 1) {
      expect(getQueryVariants(query)).toEqual(expectedVariants);
      expect(expandSearchQuery(query)).toBe(expectedExpanded);
      expect(getQueryVariants("No Synonyms Here")).toEqual(["No Synonyms Here"]);
      expect(expandSearchQuery("No Synonyms Here")).toBe("No Synonyms Here");
    }
  });

  it("canonicalizes abbreviations without altering already expanded or non-matching queries", () => {
    expect(expandSearchQuery("Aachen Hbf")).toBe("Aachen Hauptbahnhof");
    expect(expandSearchQuery("Aachen hauptbahnhof")).toBe("Aachen hauptbahnhof");
    expect(expandSearchQuery("London St-Pancras")).toBe("London Saint-Pancras");
    expect(expandSearchQuery("St-Hbf")).toBe("Saint-Hauptbahnhof");
    expect(getQueryVariants("St-Hbf")).toEqual(["St-Hbf", "St-Hauptbahnhof", "Saint-Hbf"]);
    expect(expandSearchQuery("Busbahnhof Mitte")).toBe("Busbahnhof Mitte");
  });

  it("fetches once when no synonym matches and merges duplicates across variants", async () => {
    const calls: string[] = [];
    const plain = await fetchWithVariants("Berlin Mitte", async (q) => {
      calls.push(q);
      return [{ id: "1", score: 1 }];
    });
    expect(calls).toEqual(["Berlin Mitte"]);
    expect(plain).toEqual([{ id: "1", score: 1 }]);

    const merged = await fetchWithVariants(
      "Aachen Hbf",
      async (q) =>
        q.includes("Hauptbahnhof")
          ? [
              { id: "1", score: 2 },
              { id: "2", score: 1 },
            ]
          : [{ id: "1", score: 1 }],
      (first, duplicate) => ({ ...first, score: first.score + duplicate.score }),
    );
    expect(merged).toEqual([
      { id: "1", score: 3 },
      { id: "2", score: 1 },
    ]);
  });
});
