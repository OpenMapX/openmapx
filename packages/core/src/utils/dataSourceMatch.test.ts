import { describe, expect, it } from "vitest";
import type { LngLat } from "../types/geometry";
import { DATA_SOURCE_MATCH_METERS, matchDataSourceResults } from "./dataSourceMatch";

/** Metres north of the origin, in degrees of latitude. */
const north = (meters: number): LngLat => [9, 48 + meters / 111_320];

const result = (id: string, coordinates: LngLat, operator?: string) => ({
  id,
  coordinates,
  ...(operator ? { operator } : {}),
});

describe("matchDataSourceResults", () => {
  it("matches a candidate to the closest result within the distance", () => {
    const matches = matchDataSourceResults(
      [{ id: "osm", coordinates: north(0) }],
      [result("far", north(80)), result("near", north(20))],
    );
    expect(matches.get("osm")?.id).toBe("near");
  });

  it("leaves a candidate unmatched when every result is too far away", () => {
    const matches = matchDataSourceResults(
      [{ id: "osm", coordinates: north(0) }],
      [result("other", north(DATA_SOURCE_MATCH_METERS + 20))],
    );
    expect(matches.has("osm")).toBe(false);
  });

  it("gives each of two stations across a road its own result", () => {
    // Both candidates lie within reach of both results; each keeps its own.
    const matches = matchDataSourceResults(
      [
        { id: "east", coordinates: north(0) },
        { id: "west", coordinates: north(70) },
      ],
      [result("west-price", north(65)), result("east-price", north(5))],
    );
    expect(matches.get("east")?.id).toBe("east-price");
    expect(matches.get("west")?.id).toBe("west-price");
  });

  it("never lends a neighbour's result to a station the source lacks", () => {
    // Only the east station is in the source; the west one stays unmatched
    // instead of borrowing the east station's price.
    const matches = matchDataSourceResults(
      [
        { id: "west", coordinates: north(60) },
        { id: "east", coordinates: north(0) },
      ],
      [result("east-price", north(2))],
    );
    expect(matches.get("east")?.id).toBe("east-price");
    expect(matches.has("west")).toBe(false);
  });

  it("does not match across different brands", () => {
    const matches = matchDataSourceResults(
      [{ id: "osm", coordinates: north(0), brand: "Shell" }],
      [result("aral", north(10), "ARAL")],
    );
    expect(matches.has("osm")).toBe(false);
  });

  it("ignores inherited entries in the result brand cache", () => {
    const previous = Object.getOwnPropertyDescriptor(Array.prototype, 0);
    const length = Array.prototype.length;
    let matched: boolean;
    try {
      Object.defineProperty(Array.prototype, 0, {
        configurable: true,
        writable: true,
        value: "shell",
      });
      matched = matchDataSourceResults(
        [{ id: "osm", coordinates: north(0), brand: "Shell" }],
        [result("aral", north(10), "Aral")],
      ).has("osm");
    } finally {
      if (previous) Object.defineProperty(Array.prototype, 0, previous);
      else Reflect.deleteProperty(Array.prototype, 0);
      Array.prototype.length = length;
    }
    expect(matched).toBe(false);
  });

  it("matches brands that differ only in case, spacing or a suffix", () => {
    const matches = matchDataSourceResults(
      [
        { id: "a", coordinates: north(0), brand: "Aral" },
        { id: "b", coordinates: north(2000), brand: "Shell" },
      ],
      [result("aral", north(10), "ARAL"), result("shell", north(2010), "Shell Deutschland")],
    );
    expect(matches.get("a")?.id).toBe("aral");
    expect(matches.get("b")?.id).toBe("shell");
  });

  it("matches when only one side names a brand", () => {
    const matches = matchDataSourceResults(
      [{ id: "osm", coordinates: north(0), brand: "Jet" }],
      [result("unbranded", north(30))],
    );
    expect(matches.get("osm")?.id).toBe("unbranded");
  });

  it("handles empty inputs, negative or NaN maxMeters, and coincident maxMeters=0", () => {
    const c = [{ id: "a", coordinates: north(0) }];
    const r = [result("r0", north(0)), result("r1", north(1))];
    expect(matchDataSourceResults([], r).size).toBe(0);
    expect(matchDataSourceResults(c, []).size).toBe(0);
    expect(matchDataSourceResults(c, r, -1).size).toBe(0);
    // NaN maxMeters does not fail `meters > maxMeters`, preserving baseline direct-scan behavior.
    expect(matchDataSourceResults(c, r, Number.NaN).get("a")?.id).toBe("r0");

    // Exercise the spatial-grid path (> 256 pairs) with maxMeters = 0.
    const manyCandidates = Array.from({ length: 20 }, (_, i) => ({
      id: `c-${i}`,
      coordinates: [9 + i * 0.01, 48] as LngLat,
    }));
    const manyResults = Array.from({ length: 20 }, (_, i) =>
      result(`r-${i}`, [9 + i * 0.01, 48 + (i % 2 === 0 ? 0 : 1e-6)]),
    );
    const exactZero = matchDataSourceResults(manyCandidates, manyResults, 0);
    expect(exactZero.size).toBe(10);
    expect(exactZero.get("c-0")?.id).toBe("r-0");
    expect(exactZero.has("c-1")).toBe(false);
  });

  it("matches polar, antimeridian, duplicate candidate ids, and exact distance ties on the grid path", () => {
    const padCandidates = Array.from({ length: 20 }, (_, i) => ({
      id: `pad-c-${i}`,
      coordinates: [10 + i * 0.1, 48] as LngLat,
    }));
    const padResults = Array.from({ length: 20 }, (_, i) =>
      result(`pad-r-${i}`, [10 + i * 0.1 + 0.05, 48]),
    );

    const matches = matchDataSourceResults(
      [
        { id: "polar", coordinates: [10, 89], brand: "Shell" },
        { id: "antimeridian", coordinates: [179.9998, 0] },
        { id: "dup", coordinates: [9.0, 48.0], brand: "Shell" },
        { id: "dup", coordinates: [9.0, 48.0], brand: "Aral" },
        { id: "tie-first", coordinates: [9.1, 48.1] },
        { id: "tie-second", coordinates: [9.1, 48.1] },
        ...padCandidates,
      ],
      [
        result("polar-match", [10.01, 89], "Shell Arctic"),
        result("antimeridian-match", [-179.9999, 0]),
        result("dup-aral", [9.0, 48.0], "ARAL AG"),
        result("dup-shell", [9.0, 48.0], "Shell Deutschland"),
        result("tie-r0", [9.1, 48.1]),
        result("tie-r1", [9.1, 48.1]),
        ...padResults,
      ],
      100,
    );

    expect(matches.get("polar")?.id).toBe("polar-match");
    expect(matches.get("antimeridian")?.id).toBe("antimeridian-match");
    // Candidate index 2 ("dup", Shell) beats candidate index 3 ("dup", Aral) on exact 0m tie.
    expect(matches.get("dup")?.id).toBe("dup-shell");
    expect(matches.get("tie-first")?.id).toBe("tie-r0");
    expect(matches.get("tie-second")?.id).toBe("tie-r1");
  });

  it("matches exact brute-force baseline across randomized dense and wide-radius inputs", async () => {
    const { haversineDistance } = await import("./coordinates");
    const { normalizeName } = await import("./geo-server");

    const bruteForce = <T extends { id: string; coordinates: LngLat; operator?: string }>(
      candidates: readonly { id: string; coordinates: LngLat; brand?: string }[],
      results: readonly T[],
      maxMeters: number,
    ): [string, string][] => {
      const key = (v: string) => normalizeName(v).replaceAll(" ", "");
      const agree = (a?: string, b?: string) => {
        if (!a || !b) return true;
        const l = key(a);
        const r = key(b);
        return !l || !r || l.startsWith(r) || r.startsWith(l);
      };
      const pairs: { candidate: number; result: number; meters: number }[] = [];
      for (const [ci, c] of candidates.entries()) {
        for (const [ri, r] of results.entries()) {
          const meters = haversineDistance(c.coordinates, r.coordinates);
          if (meters > maxMeters || !agree(c.brand, r.operator)) continue;
          pairs.push({ candidate: ci, result: ri, meters });
        }
      }
      pairs.sort((a, b) => a.meters - b.meters || a.candidate - b.candidate || a.result - b.result);
      const out = new Map<string, T>();
      const taken = new Set<number>();
      for (const p of pairs) {
        const c = candidates[p.candidate];
        const r = results[p.result];
        if (!c || !r || out.has(c.id) || taken.has(p.result)) continue;
        out.set(c.id, r);
        taken.add(p.result);
      }
      return [...out.entries()].map(([id, target]) => [id, target.id]);
    };

    const brands = ["Shell", "ARAL", "Total", "Total Energies", "Jet", "---", undefined];
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (const radius of [0, 50, 100, 1500, 50_000, 75_000, Number.POSITIVE_INFINITY]) {
      const candidates = Array.from({ length: 35 }, (_, i) => ({
        id: i % 11 === 0 ? `dup-${i % 3}` : `c-${i}`,
        coordinates: [9.0 + rand() * 0.03, 48.0 + rand() * 0.03] as LngLat,
        brand: brands[Math.floor(rand() * brands.length)],
      }));
      const results = Array.from({ length: 45 }, (_, i) =>
        result(
          `r-${i}`,
          [9.0 + rand() * 0.03, 48.0 + rand() * 0.03],
          brands[Math.floor(rand() * brands.length)],
        ),
      );
      const actual = [...matchDataSourceResults(candidates, results, radius).entries()].map(
        ([id, target]) => [id, target.id],
      );
      expect(actual).toEqual(bruteForce(candidates, results, radius));
    }

    // Grid-sized inputs with NaN maxMeters and non-finite coordinates preserve exact direct-scan parity.
    const padCandidates = Array.from({ length: 20 }, (_, i) => ({
      id: `pad-c-${i}`,
      coordinates: [20 + i * 0.1, 48] as LngLat,
    }));
    const padResults = Array.from({ length: 20 }, (_, i) =>
      result(`pad-r-${i}`, [20 + i * 0.1 + 0.05, 48]),
    );
    const nanCoordCandidates = [{ id: "origin", coordinates: [0, 0] as LngLat }, ...padCandidates];
    const nanCoordResults = [
      result("r-pos", [0.0008, 0]),
      result("r-nan", [Number.NaN, 0]),
      result("r-neg", [-0.0001, 0]),
      ...padResults,
    ];
    expect(
      [...matchDataSourceResults(nanCoordCandidates, nanCoordResults, 100).entries()].map(
        ([id, target]) => [id, target.id],
      ),
    ).toEqual(bruteForce(nanCoordCandidates, nanCoordResults, 100));

    expect(
      [...matchDataSourceResults(padCandidates, padResults, Number.NaN).entries()].map(
        ([id, target]) => [id, target.id],
      ),
    ).toEqual(bruteForce(padCandidates, padResults, Number.NaN));
  });
});
