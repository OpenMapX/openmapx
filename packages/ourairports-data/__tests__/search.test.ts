import { describe, expect, it } from "vitest";
import { buildSearchIndex } from "../search.js";
import type { AirportRecord } from "../types.js";

const fra: AirportRecord = {
  id: 1,
  ident: "EDDF",
  type: "large_airport",
  iata: "FRA",
  icao: "EDDF",
  scheduledService: true,
  lat: 50.0379,
  lng: 8.5622,
  name: "Frankfurt am Main Airport",
  keywords: "FRA, EDDF, frankfurt",
};
const fkb: AirportRecord = {
  id: 2,
  ident: "EDSB",
  type: "medium_airport",
  iata: "FKB",
  icao: "EDSB",
  scheduledService: true,
  lat: 48.7794,
  lng: 8.0805,
  name: "Karlsruhe/Baden-Baden Airport",
  keywords: "Söllingen",
};
const eddf_tiny: AirportRecord = {
  id: 3,
  ident: "EDXY",
  type: "small_airport",
  scheduledService: false,
  lat: 53.0,
  lng: 7.0,
  name: "Some small airfield",
  keywords: "",
};

const index = buildSearchIndex([fra, fkb, eddf_tiny]);

describe("OurAirports search index", () => {
  it("exact IATA wins regardless of name overlap", () => {
    const results = index.query("FRA");
    expect(results[0]?.iata).toBe("FRA");
  });

  it("preserves authoritative code match evidence", () => {
    expect(index.queryMatches("FRA")[0]).toMatchObject({
      record: { iata: "FRA" },
      kind: "authoritative_code",
      matchedValue: "FRA",
      namespace: "iata",
    });
    expect(index.queryMatches("EDDF")[0]).toMatchObject({
      kind: "authoritative_code",
      matchedValue: "EDDF",
      namespace: "icao",
    });
  });

  it("exact ICAO matches", () => {
    expect(index.query("EDDF")[0]?.icao).toBe("EDDF");
  });

  it("name prefix beats name-contains", () => {
    const competing = buildSearchIndex([
      { ...fra, id: 4, ident: "TEST", iata: "TST", icao: "TEST", name: "Main Frankfurt Airport" },
      fra,
    ]);
    expect(competing.query("frankfurt").map((record) => record.id)).toEqual([1, 4]);
  });

  it("keyword match returns the airport", () => {
    const results = index.query("Söllingen");
    expect(results.some((r) => r.iata === "FKB")).toBe(true);
  });

  it("reports a keyword match as a keyword, not as the airport's name", () => {
    // Keywords hold city names ("Köln") and plain tags ("restaurant") too.
    expect(index.queryMatches("Söllingen")[0]).toMatchObject({
      record: { iata: "FKB" },
      kind: "keyword",
      matchedValue: "Söllingen",
    });
  });

  it("matches only codes people type, not GPS or local filing codes", () => {
    const strip: AirportRecord = {
      id: 4,
      ident: "PG-0045",
      type: "small_airport",
      icao: "AYBJ",
      localCode: "BANK",
      gpsCode: "AYBJ",
      scheduledService: false,
      lat: -6,
      lng: 145,
      name: "Bank Airstrip",
      keywords: "",
    };
    const withStrip = buildSearchIndex([fra, strip]);
    expect(withStrip.queryMatches("bank")[0]).toMatchObject({ kind: "name" });
    expect(withStrip.queryMatches("AYBJ")[0]).toMatchObject({
      kind: "authoritative_code",
      namespace: "icao",
    });
    // Looking a known code up directly still works for every code.
    expect(withStrip.byCode("BANK")?.id).toBe(4);
  });

  it("reports the start of a keyword as a keyword match too", () => {
    expect(index.queryMatches("Söll")[0]).toMatchObject({
      record: { iata: "FKB" },
      kind: "keyword",
      matchedValue: "Söllingen",
    });
  });

  it("matches names and keywords only at word starts", () => {
    expect(index.query("furt")).toEqual([]);
    expect(index.query("lingen")).toEqual([]);
    expect(index.query("baden")[0]?.iata).toBe("FKB");
  });

  it("returns empty for missing query", () => {
    expect(index.query("")).toEqual([]);
  });

  it("byCode is case-insensitive and accepts whitespace", () => {
    expect(index.byCode("fra")?.iata).toBe("FRA");
    expect(index.byCode("  EDDF ")?.icao).toBe("EDDF");
  });

  it("byCode returns null for unknown codes", () => {
    expect(index.byCode("ZZZZ")).toBeNull();
  });

  describe("differential parity against linear reference", () => {
    const TYPE_RANK: Record<string, number> = {
      large_airport: 0,
      medium_airport: 1,
      small_airport: 2,
      seaplane_base: 3,
      heliport: 4,
      balloonport: 5,
      closed_airport: 6,
    };

    function linearStartsAWord(text: string, query: string): boolean {
      for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + 1)) {
        if (at === 0 || !/[\p{L}\p{N}]/u.test(text.charAt(at - 1))) return true;
      }
      return false;
    }

    function linearQueryMatches(records: AirportRecord[], q: string, limit = 10) {
      const byTypedCodeMap = new Map<string, AirportRecord>();
      const entries = records.map((r) => {
        for (const code of [r.iata, r.icao, r.ident]) {
          if (code && !byTypedCodeMap.has(code)) byTypedCodeMap.set(code, r);
        }
        return {
          record: r,
          nameLower: r.name.toLowerCase(),
          keywordsLower: r.keywords?.toLowerCase() ?? "",
        };
      });

      const trimmed = q.trim();
      if (trimmed.length === 0) return [];
      const queryLower = trimmed.toLowerCase();
      const queryUpper = trimmed.toUpperCase();
      const ranked: Array<{
        rank: number;
        typeRank: number;
        match: {
          record: AirportRecord;
          kind: "authoritative_code" | "name" | "keyword";
          matchedValue: string;
          namespace?: "iata" | "icao" | "ident";
        };
      }> = [];
      const seen = new Set<number>();

      const exact = byTypedCodeMap.get(queryUpper);
      if (exact) {
        const codeFields = [
          ["iata", exact.iata],
          ["icao", exact.icao],
          ["ident", exact.ident],
        ] as const;
        const evidence = codeFields.find(([, value]) => value?.toUpperCase() === queryUpper);
        ranked.push({
          rank: 0,
          typeRank: TYPE_RANK[exact.type] ?? 99,
          match: {
            record: exact,
            kind: "authoritative_code",
            matchedValue: evidence?.[1] ?? queryUpper,
            namespace: evidence?.[0],
          },
        });
        seen.add(exact.id);
      }

      for (const entry of entries) {
        if (seen.has(entry.record.id)) continue;
        let rank: number | null = null;
        let matchedValue = entry.record.name;
        if (entry.nameLower.startsWith(queryLower)) {
          rank = 1;
        } else if (linearStartsAWord(entry.nameLower, queryLower)) {
          rank = 2;
        } else if (linearStartsAWord(entry.keywordsLower, queryLower)) {
          const keyword = entry.record.keywords
            ?.split(",")
            .map((value) => value.trim())
            .find((value) => linearStartsAWord(value.toLowerCase(), queryLower));
          if (keyword) {
            rank = 3;
            matchedValue = keyword;
          }
        }
        if (rank !== null) {
          ranked.push({
            rank,
            typeRank: TYPE_RANK[entry.record.type] ?? 99,
            match: {
              record: entry.record,
              kind: rank === 3 ? "keyword" : "name",
              matchedValue,
            },
          });
          seen.add(entry.record.id);
        }
        if (ranked.length >= limit * 20) break;
      }

      ranked.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
        return a.match.record.name.localeCompare(b.match.record.name);
      });
      return ranked.slice(0, limit).map(({ match }) => match);
    }

    const corpus: AirportRecord[] = [
      fra,
      fkb,
      eddf_tiny,
      {
        id: 10,
        ident: "KLAX",
        type: "large_airport",
        iata: "LAX",
        icao: "KLAX",
        scheduledService: true,
        lat: 33.9425,
        lng: -118.408,
        name: "Los Angeles (LAX) International",
        keywords: "(lax-hub), -field, O'Hare-link",
      },
      {
        id: 11,
        ident: "EDDK",
        type: "large_airport",
        iata: "CGN",
        icao: "EDDK",
        scheduledService: true,
        lat: 50.8659,
        lng: 7.1427,
        name: "Köln/Bonn Konrad-Adenauer Airport",
        keywords: "Köln, Cologne, Bonn, Überflug",
      },
      {
        id: 12,
        ident: "EDDM",
        type: "large_airport",
        iata: "MUC",
        icao: "EDDM",
        scheduledService: true,
        lat: 48.3538,
        lng: 11.7861,
        name: "Flughafen München",
        keywords: "MUC, München, Munich, Strasse-Nord",
      },
      {
        id: 13,
        ident: "LSZH",
        type: "large_airport",
        iata: "ZRH",
        icao: "LSZH",
        scheduledService: true,
        lat: 47.4647,
        lng: 8.5492,
        name: "Zürich-Kloten Airport",
        keywords: "ZRH, Zürich, Kloten, 🛫Skyline",
      },
      {
        id: 14,
        ident: "OA-SUR",
        type: "small_airport",
        scheduledService: false,
        lat: 40,
        lng: 10,
        name: "🛫Jetport Alpha,Beta",
        keywords: "foo, bar, baz, alpha,beta",
      },
      {
        id: 15,
        ident: "OA-DUP",
        type: "heliport",
        scheduledService: false,
        lat: 41,
        lng: 11,
        name: "Alpha Alpha Field",
        keywords: "alpha, alpha-two",
      },
      // Duplicate ID record to verify identical `seen` behavior in ascending entry order.
      {
        id: 15,
        ident: "OA-DUP-2",
        type: "large_airport",
        scheduledService: true,
        lat: 41.1,
        lng: 11.1,
        name: "Alpha Duplicate ID Large Airport",
        keywords: "alpha",
      },
      // 240 additional entries to cross the `limit * 20` truncation boundary.
      ...Array.from({ length: 240 }, (_, i) => ({
        id: 1000 + i,
        ident: `M${String(i).padStart(4, "0")}`,
        type: (i % 5 === 0
          ? "large_airport"
          : i % 3 === 0
            ? "medium_airport"
            : "small_airport") as AirportRecord["type"],
        scheduledService: i % 3 === 0,
        lat: 45 + (i % 10) * 0.1,
        lng: 5 + (i % 10) * 0.1,
        name:
          i % 2 === 0
            ? `Municipal Field ${String(240 - i).padStart(3, "0")}`
            : `West Municipal Strip ${String(i).padStart(3, "0")}`,
        keywords: i % 4 === 0 ? `muni-${i}, common-tag, district ${i % 12}` : undefined,
      })),
    ];

    const built = buildSearchIndex(corpus);

    const queries = [
      // Empty / whitespace
      "",
      "   ",
      // 1-char
      "f",
      "k",
      "m",
      "s",
      "(",
      "-",
      "z",
      // 2-char (ASCII, Unicode, punctuation)
      "fr",
      "ba",
      "kö",
      "mü",
      "zü",
      "sö",
      "üb",
      "(l",
      "-f",
      "'h",
      "mu",
      "zz",
      // 3+ char (names, words, keywords, Unicode, punctuation, surrogates)
      "fra",
      "frankfurt",
      "baden",
      "konrad",
      "adenauer",
      "köln",
      "münchen",
      "zürich",
      "söll",
      "über",
      "(lax",
      "lax)",
      "-field",
      "field",
      "hare",
      "o'hare",
      "jetport",
      "skyline",
      "🛫jet",
      "🛫sky",
      "foo, bar",
      "alpha,beta",
      // Exact codes (IATA, ICAO, ident) + whitespace + mixed case
      "FRA",
      "fra",
      "  eddf ",
      "KLAX",
      "LAX",
      "CGN",
      "M0010",
      "OA-DUP",
      // Mid-word non-matches
      "furt",
      "lingen",
      "port",
      "nicipal",
      // `limit * 20` cutoff boundary queries
      "mu",
      "mun",
      "muni",
      "municipal",
      "common",
      "district 4",
      "alpha",
      // Non-airport misses
      "cafe central",
      "alexanderplatz",
      "hauptstrasse",
      "bäckerei",
    ];

    it("matches linear reference bit-for-bit across all query lengths, scripts, boundaries, and limits", () => {
      for (const q of queries) {
        for (const limit of [1, 3, 5, 10]) {
          expect(built.queryMatches(q, limit), `query=${JSON.stringify(q)} limit=${limit}`).toEqual(
            linearQueryMatches(corpus, q, limit),
          );
        }
      }
    });
  });
});
