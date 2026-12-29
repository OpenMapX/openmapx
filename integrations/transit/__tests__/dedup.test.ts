import { nth } from "@openmapx/integration-framework/testing";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const counts = vi.hoisted(() => ({ distances: 0 }));
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    haversineMeters: (...args: Parameters<typeof actual.haversineMeters>) => {
      counts.distances++;
      return actual.haversineMeters(...args);
    },
  };
});

import {
  bucketTimestamps,
  deduplicateStops,
  diceSimilarity,
  haversineMeters,
  normalizeName,
} from "../dedup";

const stop = (id: string, lat: number, lng: number, name = "Central Market", provider = "a") =>
  ({ id, lat, lng, name, provider }) as TransitStop;

// Independent all-pairs reference preserves the pre-index clustering contract.
function legacy(stops: TransitStop[], priority: (provider: string) => number = () => 10) {
  const sorted = [...stops].sort((a, b) => priority(a.provider) - priority(b.provider));
  const parents = sorted.map((_, i) => i);
  const root = (i: number): number => {
    const parent = nth(parents, i);
    return parent === i ? i : root(parent);
  };
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const left = nth(sorted, i);
      const right = nth(sorted, j);
      if (haversineMeters(left.lat, left.lng, right.lat, right.lng) > 300) continue;
      if (diceSimilarity(normalizeName(left.name), normalizeName(right.name)) < 0.5) continue;
      const a = root(i),
        b = root(j);
      parents[Math.max(a, b)] = Math.min(a, b);
    }
  }
  return sorted.filter((_, i) => root(i) === i);
}

beforeEach(() => {
  counts.distances = 0;
});

describe("spatial stop clustering", () => {
  it("keeps sparse distance work bounded instead of checking every pair", () => {
    const stops = Array.from({ length: 2_000 }, (_, i) =>
      stop(String(i), -80 + i * 0.08, i % 2 ? 10 : 0),
    );
    expect(deduplicateStops(stops)).toEqual(stops);
    expect(counts.distances).toBeLessThan(stops.length * 4);
  });

  it("matches all-pairs clustering across seeded dense and sparse fixtures", () => {
    let seed = 42;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const priority = (p: string) => (p === "b" ? 1 : 10);
    for (const lat of [0, 50, 89.99, -89.99]) {
      const stops = Array.from({ length: 200 }, (_, i) =>
        stop(
          String(i),
          Math.max(-90, Math.min(90, lat + (random() - 0.5) * 0.025)),
          (random() - 0.5) * 0.05,
          i % 3 ? "Market Bahnhof" : "Airport",
          i % 2 ? "a" : "b",
        ),
      );
      expect(deduplicateStops(stops, priority)).toEqual(legacy(stops, priority));
    }
  });

  it("asks for each provider's priority once, however many stops it returned", () => {
    const stops = Array.from({ length: 200 }, (_, i) =>
      stop(String(i), i / 100, 0, "Market Station", i % 2 ? "a" : "b"),
    );
    const asked: string[] = [];
    const priority = (provider: string) => {
      asked.push(provider);
      return provider === "b" ? 1 : 10;
    };
    deduplicateStops(stops, priority);
    expect(asked.toSorted()).toEqual(["a", "b"]);
  });

  it("preserves transitive clusters, stable ties and provider priority", () => {
    const stops = [
      stop("a", 0, 0),
      stop("b", 0, 0.002, "Market Station", "b"),
      stop("c", 0, 0.004),
    ];
    expect(deduplicateStops(stops).map((s) => s.id)).toEqual(["a"]);
    expect(deduplicateStops(stops, (p) => (p === "b" ? 1 : 10)).map((s) => s.id)).toEqual(["b"]);
  });

  it("matches threshold, coincident, polar, antimeridian and invalid-coordinate cases", () => {
    const radiusDegrees = ((300 / 6_371_000) * 180) / Math.PI;
    const fixtures = [
      [
        stop("a", 0, 0),
        stop("b", radiusDegrees * (1 - 1e-8), 0),
        stop("c", radiusDegrees * (2 + 1e-8), 0),
      ],
      [stop("a", 0, 179.999), stop("b", 0, -179.999)],
      [stop("a", 89.999, 0), stop("b", 89.999, 180)],
      [stop("a", 50, 6), stop("b", 50, 6), stop("c", 50, 6, "Airport")],
      [stop("a", Number.NaN, 0), stop("b", 50, 6), stop("c", 0, 0)],
    ];
    for (const stops of fixtures) expect(deduplicateStops(stops)).toEqual(legacy(stops));
  });

  it("matches all-pairs clustering for dense hubs, out-of-range coordinates, and >512 unique names", () => {
    let seed = 1337;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const priority = (p: string) => ({ db: 1, ms: 2, mo: 3, kvb: 4 })[p] ?? 10;
    const providers = ["ms", "mo", "db", "kvb"];

    // Dense hub within ~1.5 km: verifies Union-Find fast skip, chord² prefilter, and matrix cache
    const dense = Array.from({ length: 320 }, (_, i) => {
      const cluster = i % 16;
      return stop(
        `dense:${i}`,
        50.94 + ((cluster % 4) - 2) * 0.0018 + (random() - 0.5) * 0.0012,
        6.96 + (Math.floor(cluster / 4) - 2) * 0.0024 + (random() - 0.5) * 0.0016,
        `Station ${cluster % 8} ${cluster < 8 ? "Hbf" : "Mitte"}`,
        providers[i % 4] ?? "ms",
      );
    });
    expect(deduplicateStops(dense, priority)).toEqual(legacy(dense, priority));

    // Malformed / out-of-range coordinates (including lat=360 where haversine wraps to 0 m)
    const malformed = [
      stop("a", 360, 0, "Wrap Stop", "a"),
      stop("b", 0, 0, "Wrap Stop", "b"),
      stop("c", Number.POSITIVE_INFINITY, 0, "Inf Stop", "a"),
      stop("d", 10, 185, "Far Lng", "a"),
      stop("e", Number.NaN, 10, "Wrap Stop", "b"),
    ];
    expect(deduplicateStops(malformed, priority)).toEqual(legacy(malformed, priority));

    // >512 unique normalized names exercises the bounded Map fallback cache path
    const manyNames = Array.from({ length: 560 }, (_, i) =>
      stop(
        `u:${i}`,
        50.9 + (i % 10) * 0.0005,
        6.9 + Math.floor(i / 100) * 0.0005,
        `Unique Stop Name ${i}`,
        providers[i % 4] ?? "ms",
      ),
    );
    expect(deduplicateStops(manyNames, priority)).toEqual(legacy(manyNames, priority));
  });

  it("caps fallback pair cache memory on dense >512 unique-name low-similarity inputs while matching legacy output", () => {
    const denseStops: TransitStop[] = Array.from({ length: 600 }, (_, i) => {
      // Distinct 10-character names so length prefilter passes while Dice similarity stays low.
      const code = ((i * 2654435761) >>> 0).toString(36).padStart(7, "0");
      return stop(
        `dense:${i}`,
        50.9 + (i % 5) * 0.00005,
        6.9 + Math.floor(i / 120) * 0.00005,
        `s${code}x${String.fromCharCode(97 + (i % 26))}`,
        i % 2 === 0 ? "ms" : "mo",
      );
    });
    const mapSetCalls: number[] = [];
    const origSet = Map.prototype.set;
    let totalMapSets = 0;
    Map.prototype.set = function (...args) {
      totalMapSets += 1;
      const res = origSet.apply(this, args);
      if (this.size > 16_384) mapSetCalls.push(this.size);
      return res;
    };
    let result: TransitStop[];
    try {
      result = deduplicateStops(denseStops, (p) => (p === "ms" ? 1 : 2));
    } finally {
      Map.prototype.set = origSet;
    }
    expect(mapSetCalls).toEqual([]);
    // 600 dense stops have 179,700 pairs; bounded cache keeps Map.set calls well below pair count.
    expect(totalMapSets).toBeLessThan(20_000);
    expect(result).toEqual(legacy(denseStops, (p) => (p === "ms" ? 1 : 2)));
  });
});

it("finds the same departure across adjacent buckets despite 90 seconds of provider drift", () => {
  const early = bucketTimestamps("2026-01-01T22:41:15Z");
  const late = bucketTimestamps("2026-01-01T22:42:45Z");
  expect(early).toEqual(["2026-01-01T22:40:00.000Z", "2026-01-01T22:42:00.000Z"]);
  expect(late).toEqual(["2026-01-01T22:42:00.000Z", "2026-01-01T22:40:00.000Z"]);
});
