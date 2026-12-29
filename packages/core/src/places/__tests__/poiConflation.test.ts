import { describe, expect, it } from "vitest";
import type { PoiSearchResult } from "../../types/category";
import { diceSimilarity, haversineMeters, nameSimilarity } from "../../utils/geo-server";
import { itemAt } from "../../utils/itemAt";
import {
  assignConflationPairs,
  type ConflationPairScore,
  type ConflationPoint,
  type ConflationThresholds,
  conflate,
  DEFAULT_CONFLATION_THRESHOLDS,
  prepareConflationPoint,
  preparedNameSimilarity,
  type ScoredConflationPair,
  scoreConflationPair,
  scorePreparedConflationPair,
} from "../poiConflation";
import { fusePoiResults } from "../poiFusion";

const T: ConflationThresholds = {
  alwaysMergeM: 25,
  softWindowM: 120,
  nameDiceFloor: 0.8,
};

function pt(
  id: string,
  name: string,
  lat: number,
  lng: number,
  category?: string,
): ConflationPoint {
  return { id, name, lat, lng, category };
}

describe("conflate: exact-coincident pair", () => {
  it("matches two points at the same coordinates", () => {
    const a = [pt("osm:1", "McDonald's", 52.52, 13.4, "restaurants")];
    const b = [pt("ov:1", "McDonald's", 52.52, 13.4, "restaurants")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0]?.a.id).toBe("osm:1");
    expect(result.matched[0]?.b.id).toBe("ov:1");
    expect(result.unmatchedA).toHaveLength(0);
    expect(result.unmatchedB).toHaveLength(0);
  });
});

describe("conflate: normalized name match (Tier 1/2)", () => {
  it("matches a case-only name variant within the soft window", () => {
    // ~55 m apart: beyond alwaysMergeM (25), so it must pass via name similarity.
    // Raw char-Dice for "PENNY" vs "Penny" is 0, only normalization rescues it.
    const a = [pt("osm:1", "PENNY", 52.52, 13.4, "supermarkets")];
    const b = [pt("ov:1", "Penny", 52.5205, 13.4, "supermarkets")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(1);
    expect(result.unmatchedB).toHaveLength(0);
  });

  it("matches via shared distinctive tokens despite a prefix difference", () => {
    const a = [pt("osm:1", "U Lindauer Allee", 52.52, 13.4, "transit")];
    const b = [pt("ov:1", "U-Bahnhof Lindauer Allee", 52.5205, 13.4, "transit")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(1);
  });

  it("still rejects genuinely different names within the window", () => {
    const a = [pt("osm:1", "Aldi", 52.52, 13.4, "supermarkets")];
    const b = [pt("ov:1", "Lidl", 52.5205, 13.4, "supermarkets")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(0);
  });
});

describe("conflate: far-apart no-match", () => {
  it("does not match points more than softWindowM apart", () => {
    const a = [pt("osm:1", "Cafe Mitte", 52.52, 13.4)];
    const b = [pt("ov:1", "Cafe Mitte", 52.525, 13.4)]; // ~556 m apart
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(0);
    expect(result.unmatchedA).toHaveLength(1);
    expect(result.unmatchedB).toHaveLength(1);
  });
});

describe("conflate: soft window: same distance, different name → no match", () => {
  it("does not match when names are too different within soft window", () => {
    // ~50 m apart (within softWindowM=120), but very different names
    const a = [pt("osm:1", "Starbucks", 52.52, 13.4)];
    const b = [pt("ov:1", "XYZ Pharmacy", 52.5204, 13.4, "pharmacies")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(0);
    expect(result.unmatchedA).toHaveLength(1);
    expect(result.unmatchedB).toHaveLength(1);
  });
});

describe("conflate: soft window: name variant → match", () => {
  it("matches when dice similarity is above floor within soft window", () => {
    // Points ~50 m apart, similar names (dice ≥ 0.8)
    const a = [pt("osm:1", "Starbucks Coffee", 52.52, 13.4, "cafes")];
    const b = [pt("ov:1", "Starbucks Coffee", 52.5204, 13.4, "cafes")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(1);
    expect(result.unmatchedA).toHaveLength(0);
    expect(result.unmatchedB).toHaveLength(0);
  });
});

describe("conflate: category mismatch within soft window → no match", () => {
  it("does not match category-incompatible points even if name matches and distance is small", () => {
    // In the soft window (>25 m, ≤120 m) the category gate applies: same name
    // but incompatible categories must not match.
    const a = [pt("osm:1", "Berliner Apotheke", 52.52, 13.4, "pharmacies")];
    const b = [pt("ov:1", "Berliner Apotheke", 52.5204, 13.4, "restaurants")]; // ~50 m, cat mismatch
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(0);
    expect(result.unmatchedA).toHaveLength(1);
    expect(result.unmatchedB).toHaveLength(1);
  });
});

describe("conflate: close band (≤ alwaysMergeM) still needs a name signal", () => {
  it("does NOT merge clearly-different names even within alwaysMergeM", () => {
    // ~15 m apart: well within 25 m. Distance alone must not force a merge:
    // adjacent different businesses sit this close in dense areas.
    const a = [pt("osm:1", "Smash Your Burger", 52.52, 13.4)];
    const b = [pt("ov:1", "Tron KFZ-Technik", 52.52013, 13.4)];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(0);
  });

  it("merges close points with a relaxed name match (brand variant)", () => {
    // ~15 m apart with a shared distinctive token → relaxed close-band floor.
    const a = [pt("osm:1", "Aral", 52.52, 13.4)];
    const b = [pt("ov:1", "ARAL Station", 52.52013, 13.4)];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(1);
  });
});

describe("conflate: address corroboration", () => {
  const ap = (
    id: string,
    name: string,
    lat: number,
    lng: number,
    addressKey: string | undefined,
    category?: string,
    wikidata?: string,
  ): ConflationPoint => ({ id, name, lat, lng, addressKey, category, wikidata });

  it("matches same-address points when a name signal corroborates (same place, fuller label)", () => {
    const a = [ap("osm:1", "Schnell", 52.52, 13.4, "10115|hauptstr|5", "bakeries")];
    const b = [
      ap("ov:1", "Bäckerei & Café Schnell", 52.5205, 13.4, "10115|hauptstr|5", "bakeries"),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });

  it("matches same-address points when both categories are a singular-per-address type (weak name)", () => {
    const a = [ap("osm:1", "Nahkauf", 52.52, 13.4, "10115|hauptstr|5", "supermarkets")];
    const b = [ap("ov:1", "Markt am Eck", 52.5205, 13.4, "10115|hauptstr|5", "supermarkets")];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });

  it("does NOT match same-address same-category when the category is plural-per-address", () => {
    // Two restaurants at one address (food court) with no name overlap → different places.
    const a = [ap("osm:1", "Tandoori Nächte", 52.52, 13.4, "10115|hauptstr|5", "restaurants")];
    const b = [ap("ov:1", "Restaurant Greece", 52.5205, 13.4, "10115|hauptstr|5", "restaurants")];
    expect(conflate(a, b, T).matched).toHaveLength(0);
  });

  it("rejects a strong name match when addresses contradict (precision)", () => {
    const a = [ap("osm:1", "Apotheke", 52.52, 13.4, "10115|hauptstr|5", "pharmacies")];
    const b = [ap("ov:1", "Apotheke", 52.5205, 13.4, "10115|nebenstr|9", "pharmacies")];
    expect(conflate(a, b, T).matched).toHaveLength(0);
  });

  it("does NOT merge a same-address pair lacking both name overlap and category corroboration", () => {
    // Address alone is insufficient: OSM and Overture map different businesses
    // at one building, so a name or same-known-category signal is required.
    const a = [ap("osm:1", "Essi", 52.52, 13.4, "10115|hauptstr|5", "cafes")];
    const b = [ap("ov:1", "Temial", 52.5205, 13.4, "10115|hauptstr|5", undefined)];
    expect(conflate(a, b, T).matched).toHaveLength(0);
  });

  it("matches on equal wikidata id within the window regardless of name", () => {
    const a = [ap("osm:1", "KFC", 52.52, 13.4, undefined, "restaurants", "Q524757")];
    const b = [
      ap("ov:1", "Kentucky Fried Chicken", 52.5205, 13.4, undefined, "restaurants", "Q524757"),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });
});

describe("conflate: phone/website corroboration", () => {
  const withContact = (
    p: ConflationPoint,
    contact: { phones?: string[]; website?: string; addressKey?: string; wikidata?: string },
  ): ConflationPoint => ({ ...p, ...contact });

  it("matches on equal phone even when name AND address contradict (rebrand / moved listing)", () => {
    // Different names AND different address keys, but the same phone → the same
    // business that moved/rebranded. Proves the phone confirm overrides an
    // address contradiction (the address gate is checked after phone).
    const a = [
      withContact(pt("osm:1", "Pizzeria Bella", 52.52, 13.4, "restaurants"), {
        phones: ["3012345678"],
        addressKey: "10115|altestr|5",
      }),
    ];
    const b = [
      withContact(pt("ov:1", "Trattoria Roma", 52.5205, 13.4, "restaurants"), {
        phones: ["3012345678"],
        addressKey: "10115|neuestr|9",
      }),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });

  it("merges when the phone sets intersect on a shared number (multi-value tags)", () => {
    // OSM lists two numbers, Overture lists two others sharing one → same business.
    const a = [
      withContact(pt("osm:1", "Café Nord", 52.52, 13.4, "cafes"), {
        phones: ["3011111111", "3022222222"],
      }),
    ];
    const b = [
      withContact(pt("ov:1", "Cafe Nord", 52.5205, 13.4, "cafes"), {
        phones: ["3022222222", "3033333333"],
      }),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });

  it("REJECTS a same-address same-name pair when phone sets are disjoint (distinct businesses)", () => {
    // Address + name both agree, yet fully different phones → different businesses.
    // This is exactly the residual error that name+address alone cannot see.
    const a = [
      withContact(
        { id: "osm:1", name: "Apotheke", lat: 52.52, lng: 13.4, addressKey: "10115|hauptstr|5" },
        { phones: ["3011111111"] },
      ),
    ];
    const b = [
      withContact(
        { id: "ov:1", name: "Apotheke", lat: 52.5205, lng: 13.4, addressKey: "10115|hauptstr|5" },
        { phones: ["3022222222"] },
      ),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(0);
  });

  it("does NOT merge co-located units sharing a switchboard across categories", () => {
    // A hotel reception number listed on its restaurant: same phone, incompatible
    // category → the phone confirm is category-gated, so they stay separate.
    const a = [
      withContact(pt("osm:1", "Grand Hotel", 52.52, 13.4, "hotels"), { phones: ["3055555"] }),
    ];
    const b = [
      withContact(pt("ov:1", "Hotel Restaurant", 52.5205, 13.4, "restaurants"), {
        phones: ["3055555"],
      }),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(0);
  });

  it("matches on an equal (non-generic) website host when no phone is present", () => {
    const a = [
      withContact(pt("osm:1", "Edeka", 52.52, 13.4, "supermarkets"), { website: "edeka.de" }),
    ];
    const b = [
      withContact(pt("ov:1", "Edeka Markt", 52.5205, 13.4, "supermarkets"), {
        website: "edeka.de",
      }),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });

  it("does NOT merge two different businesses sharing a generic platform host", () => {
    // Both link facebook.com: a non-identifying shared host, so it must not
    // confirm a match the way a real own-domain would.
    const a = [
      withContact(pt("osm:1", "Shop A", 52.52, 13.4, "shops"), { website: "facebook.com" }),
    ];
    const b = [
      withContact(pt("ov:1", "Boutique B", 52.5205, 13.4, "shops"), { website: "facebook.com" }),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(0);
  });

  it("honours a wikidata identity link over a phone discrepancy", () => {
    // Same wikidata id but different phones (stale/secondary number) → the
    // explicit identity link wins; the pair is still merged.
    const a = [
      withContact(pt("osm:1", "Museum", 52.52, 13.4, "museums"), {
        wikidata: "Q123",
        phones: ["3011111111"],
      }),
    ];
    const b = [
      withContact(pt("ov:1", "Museum", 52.5205, 13.4, "museums"), {
        wikidata: "Q123",
        phones: ["3022222222"],
      }),
    ];
    expect(conflate(a, b, T).matched).toHaveLength(1);
  });
});

describe("conflate: empty inputs", () => {
  it("handles empty a", () => {
    const b = [pt("ov:1", "Some Place", 52.52, 13.4)];
    const result = conflate([], b, T);
    expect(result.matched).toHaveLength(0);
    expect(result.unmatchedA).toHaveLength(0);
    expect(result.unmatchedB).toHaveLength(1);
  });

  it("handles empty b", () => {
    const a = [pt("osm:1", "Some Place", 52.52, 13.4)];
    const result = conflate(a, [], T);
    expect(result.matched).toHaveLength(0);
    expect(result.unmatchedA).toHaveLength(1);
    expect(result.unmatchedB).toHaveLength(0);
  });

  it("handles both empty", () => {
    const result = conflate([], [], T);
    expect(result.matched).toHaveLength(0);
    expect(result.unmatchedA).toHaveLength(0);
    expect(result.unmatchedB).toHaveLength(0);
  });
});

describe("conflate: bipartite matching (each point matches at most once)", () => {
  it("does not double-match a single b point to multiple a points", () => {
    // Two OSM points very close to one Overture point
    const a = [
      pt("osm:1", "Pizza Roma", 52.52, 13.4, "restaurants"),
      pt("osm:2", "Pizza Roma", 52.52001, 13.4, "restaurants"),
    ];
    const b = [pt("ov:1", "Pizza Roma", 52.52, 13.4, "restaurants")];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(1);
    // The unmatched a count plus matched a count should equal total a length
    expect(result.matched.length + result.unmatchedA.length).toBe(2);
    expect(result.unmatchedB).toHaveLength(0);
  });

  it("global multi-member assignment pairs all mutual members with no duplicate pins", () => {
    // Three OSM + three Overture all within alwaysMergeM of each other. Every
    // cross-side pair mutually matches, so the cluster covers all six points.
    // Greedy pairing must produce min(3,3)=3 pairs, leaving unmatchedB empty.
    const a = [
      pt("osm:1", "Food Court A", 52.52, 13.4, "restaurants"),
      pt("osm:2", "Food Court B", 52.52002, 13.4, "restaurants"),
      pt("osm:3", "Food Court C", 52.52004, 13.4, "restaurants"),
    ];
    const b = [
      pt("ov:1", "Food Court A", 52.52, 13.4, "restaurants"),
      pt("ov:2", "Food Court B", 52.52002, 13.4, "restaurants"),
      pt("ov:3", "Food Court C", 52.52004, 13.4, "restaurants"),
    ];
    const result = conflate(a, b, T);
    expect(result.matched).toHaveLength(3);
    expect(result.unmatchedA).toHaveLength(0);
    expect(result.unmatchedB).toHaveLength(0);
    const matchedAIds = result.matched.map((m) => m.a.id).sort();
    const matchedBIds = result.matched.map((m) => m.b.id).sort();
    expect(matchedAIds).toEqual(["osm:1", "osm:2", "osm:3"]);
    expect(matchedBIds).toEqual(["ov:1", "ov:2", "ov:3"]);
  });
});

describe("conflate: scored global assignment", () => {
  const score = (matchConfidence: number): ConflationPairScore => ({
    matchConfidence,
    method: "spatial-name",
    distanceM: 10,
    nameSimilarity: matchConfidence,
    categoryCompatible: true,
    evidence: ["test"],
  });

  it("maximizes cardinality before confidence instead of taking a greedy dead end", () => {
    const a1 = pt("a1", "A1", 0, 0);
    const a2 = pt("a2", "A2", 0, 0);
    const b1 = pt("b1", "B1", 0, 0);
    const b2 = pt("b2", "B2", 0, 0);
    const selected = assignConflationPairs([
      { a: a1, b: b1, score: score(0.99) },
      { a: a1, b: b2, score: score(0.9) },
      { a: a2, b: b1, score: score(0.89) },
    ]);
    expect(selected.map((edge) => `${edge.a.id}:${edge.b.id}`)).toEqual(["a1:b2", "a2:b1"]);
  });

  it("keeps cardinality lexicographically dominant in larger components", () => {
    const a = Array.from({ length: 8 }, (_, index) => pt(`a${index}`, `A${index}`, 0, 0));
    const b = Array.from({ length: 8 }, (_, index) => pt(`b${index}`, `B${index}`, 0, 0));
    const edges = a.map((point, index) => ({
      a: point,
      b: itemAt(b, index),
      score: score(0.72),
    }));
    // Seven high-confidence shifted edges form a tempting but smaller matching.
    // With a fixed +1 bonus they outweighed the eight-edge diagonal (14 > 13.76).
    for (let index = 0; index < 7; index++) {
      edges.push({ a: itemAt(a, index), b: itemAt(b, index + 1), score: score(1) });
    }

    const selected = assignConflationPairs(edges);
    expect(selected).toHaveLength(8);
    expect(selected.map((edge) => `${edge.a.id}:${edge.b.id}`)).toEqual(
      a.map((_, index) => `a${index}:b${index}`),
    );
  });

  it("is deterministic when candidate edge order changes", () => {
    const a1 = pt("a1", "Same", 0, 0);
    const a2 = pt("a2", "Same", 0, 0);
    const b1 = pt("b1", "Same", 0, 0);
    const edges = [
      { a: a2, b: b1, score: score(0.9) },
      { a: a1, b: b1, score: score(0.9) },
    ];
    const forward = assignConflationPairs(edges);
    const reverse = assignConflationPairs([...edges].reverse());
    expect(reverse).toStrictEqual(forward);
    expect(forward[0]?.a.id).toBe("a1");
  });

  it("unmatches an earlier lower-confidence match when a later node improves total weight at equal cardinality", () => {
    // a0-b0 (0.75), a1-b1 (0.75), a0-b1 (0.76), a2-b0 (0.95):
    // Max cardinality is 2; optimal matching is {a2-b0 (0.95), a0-b1 (0.76)} = 1.71,
    // which requires unmatching a1 on a 2-hop alternating chain.
    const a0 = pt("a0", "A0", 0, 0);
    const a1 = pt("a1", "A1", 0, 0);
    const a2 = pt("a2", "A2", 0, 0);
    const b0 = pt("b0", "B0", 0, 0);
    const b1 = pt("b1", "B1", 0, 0);
    const selected = assignConflationPairs([
      { a: a0, b: b0, score: score(0.75) },
      { a: a1, b: b1, score: score(0.75) },
      { a: a0, b: b1, score: score(0.76) },
      { a: a2, b: b0, score: score(0.95) },
    ]);
    expect(selected.map((edge) => `${edge.a.id}:${edge.b.id}`)).toEqual(["a0:b1", "a2:b0"]);
  });

  it("pairs equally confident candidates with the nearest one", () => {
    const shop = (id: string, lat: number) => ({
      ...pt(id, "Coffee Shop", lat, 13.4),
      phones: ["4930555000"],
    });
    const pairs = (a: ConflationPoint[], b: ConflationPoint[]) =>
      conflate(a, b, T).matched.map((edge) => `${edge.a.id}:${edge.b.id}`);
    const near = 52.52;
    const far = 52.5205; // ~55 m north
    const a = [shop("a1", near), shop("a2", far)];

    expect(pairs(a, [shop("b1", near), shop("b2", far)])).toEqual(["a1:b1", "a2:b2"]);
    expect(pairs(a, [shop("b1", far), shop("b2", near)])).toEqual(["a1:b2", "a2:b1"]);
    expect(pairs([shop("a1", near)], [shop("b1", far), shop("b2", near)])).toEqual(["a1:b2"]);
  });

  it("uses the nearest position of a place that is listed twice, in either order", () => {
    const shop = (id: string, metresNorth: number) => ({
      ...pt(id, "Coffee Shop", 52.52 + metresNorth / 111_195, 13.4),
      phones: ["4930555000"],
    });
    const a = [shop("a1", 100), shop("a1", 0), shop("a2", 20)];
    const b = [shop("b1", 0), shop("b2", 45)];
    for (const listed of [a, a.toReversed()]) {
      expect(conflate(listed, b, T).matched.map((edge) => `${edge.a.id}:${edge.b.id}`)).toEqual([
        "a1:b1",
        "a2:b2",
      ]);
    }
  });

  it("pairs candidates equal in confidence and distance the same way in either order", () => {
    const a = [pt("a1", "Same", 0, 0), pt("a2", "Same", 0, 0)];
    const b = [pt("b1", "Same", 0, 0), pt("b2", "Same", 0, 0)];
    for (const listed of [a, a.toReversed()]) {
      expect(conflate(listed, b, T).matched.map((edge) => `${edge.a.id}:${edge.b.id}`)).toEqual([
        "a1:b1",
        "a2:b2",
      ]);
    }
  });

  it("matches exact brute-force / dense-Hungarian oracle across randomized graphs, ties, and asymmetric sides", () => {
    // Reference dense Hungarian oracle (cardinality-first, confidence-second)
    const denseOracle = (
      candidateEdges: ReadonlyArray<{
        a: ConflationPoint;
        b: ConflationPoint;
        score: ConflationPairScore;
      }>,
    ) => {
      const aIds = [...new Set(candidateEdges.map((e) => e.a.id))].sort();
      const bIds = [...new Set(candidateEdges.map((e) => e.b.id))].sort();
      const size = Math.max(aIds.length, bIds.length);
      const byPair = new Map<string, number>();
      for (const e of candidateEdges) {
        const key = `${e.a.id}\u0000${e.b.id}`;
        const prev = byPair.get(key);
        if (prev === undefined || e.score.matchConfidence > prev) {
          byPair.set(key, e.score.matchConfidence);
        }
      }
      const bonus = size + 1;
      const maxWeight = bonus + 1;
      const w = Array.from({ length: size }, (_, i) =>
        Array.from({ length: size }, (_, j) => {
          const conf = byPair.get(`${aIds[i]}\u0000${bIds[j]}`);
          return conf === undefined ? 0 : bonus + conf;
        }),
      );
      const u = new Array<number>(size + 1).fill(0);
      const v = new Array<number>(size + 1).fill(0);
      const p = new Array<number>(size + 1).fill(0);
      const way = new Array<number>(size + 1).fill(0);
      for (let i = 1; i <= size; i++) {
        p[0] = i;
        let j0 = 0;
        const minv = new Array<number>(size + 1).fill(Number.POSITIVE_INFINITY);
        const used = new Array<boolean>(size + 1).fill(false);
        do {
          used[j0] = true;
          const i0 = p[j0] ?? 0;
          const row = w[i0 - 1] ?? [];
          let delta = Number.POSITIVE_INFINITY;
          let j1 = 0;
          for (let j = 1; j <= size; j++) {
            if (used[j]) continue;
            const cur = maxWeight - (row[j - 1] ?? 0) - (u[i0] ?? 0) - (v[j] ?? 0);
            if (cur < (minv[j] ?? Number.POSITIVE_INFINITY)) {
              minv[j] = cur;
              way[j] = j0;
            }
            if ((minv[j] ?? Number.POSITIVE_INFINITY) < delta) {
              delta = minv[j] ?? Number.POSITIVE_INFINITY;
              j1 = j;
            }
          }
          for (let j = 0; j <= size; j++) {
            if (used[j]) {
              const assigned = p[j] ?? 0;
              u[assigned] = (u[assigned] ?? 0) + delta;
              v[j] = (v[j] ?? 0) - delta;
            } else {
              minv[j] = (minv[j] ?? 0) - delta;
            }
          }
          j0 = j1;
        } while ((p[j0] ?? 0) !== 0);
        do {
          const j1 = way[j0] ?? 0;
          p[j0] = p[j1] ?? 0;
          j0 = j1;
        } while (j0 !== 0);
      }
      let cardinality = 0;
      let totalConfidence = 0;
      for (let j = 1; j <= size; j++) {
        const i = (p[j] ?? 0) - 1;
        if (i < 0 || i >= aIds.length || j - 1 >= bIds.length) continue;
        const conf = byPair.get(`${aIds[i]}\u0000${bIds[j - 1]}`);
        if (conf !== undefined) {
          cardinality++;
          totalConfidence += conf;
        }
      }
      return { cardinality, totalConfidence };
    };

    let seed = 42_001;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let trial = 0; trial < 150; trial++) {
      const nA = 1 + Math.floor(rand() * 14);
      const nB = 1 + Math.floor(rand() * 14);
      const aNodes = Array.from({ length: nA }, (_, i) => pt(`a${i}`, `A${i}`, 0, 0));
      const bNodes = Array.from({ length: nB }, (_, j) => pt(`b${j}`, `B${j}`, 0, 0));
      const edges: Array<{ a: ConflationPoint; b: ConflationPoint; score: ConflationPairScore }> =
        [];
      const edgeProb = trial % 4 === 0 ? 0.65 : 0.25;
      const quantizedTies = trial % 3 === 0;
      for (let i = 0; i < nA; i++) {
        for (let j = 0; j < nB; j++) {
          if (rand() < edgeProb) {
            const conf = quantizedTies
              ? 0.75 + Math.floor(rand() * 4) * 0.05
              : 0.72 + rand() * 0.27;
            edges.push({ a: itemAt(aNodes, i), b: itemAt(bNodes, j), score: score(conf) });
            // Occasionally inject a parallel duplicate edge with higher/lower confidence.
            if (trial % 7 === 0 && rand() < 0.2) {
              edges.push({
                a: itemAt(aNodes, i),
                b: itemAt(bNodes, j),
                score: score(0.72 + rand() * 0.27),
              });
            }
          }
        }
      }
      if (edges.length === 0) continue;

      const got = assignConflationPairs(edges);
      const rev = assignConflationPairs([...edges].reverse());
      const ref = denseOracle(edges);

      // Valid one-to-one matching
      expect(new Set(got.map((e) => e.a.id)).size).toBe(got.length);
      expect(new Set(got.map((e) => e.b.id)).size).toBe(got.length);
      // Exact cardinality and total confidence parity with dense reference oracle
      expect(got.length).toBe(ref.cardinality);
      const gotSum = got.reduce((sum, e) => sum + e.score.matchConfidence, 0);
      expect(Math.abs(gotSum - ref.totalConfidence)).toBeLessThan(1e-9);
      // Strict determinism under reversed edge order
      expect(rev.map((e) => `${e.a.id}:${e.b.id}`)).toEqual(got.map((e) => `${e.a.id}:${e.b.id}`));
    }
  });

  it("returns auditable identity evidence independently of source confidence", () => {
    const result = scoreConflationPair(
      { ...pt("osm", "Old Name", 52.52, 13.4, "cafes"), phones: ["3012345"] },
      { ...pt("gers", "New Name", 52.5202, 13.4, "cafes"), phones: ["3012345"] },
      T,
    );
    expect(result).toMatchObject({
      method: "phone",
      matchConfidence: 0.99,
      categoryCompatible: true,
      evidence: ["shared-phone", "compatible-category"],
    });
    expect(result?.distanceM).toBeGreaterThan(0);
  });
});

function makePoi(
  id: string,
  name: string,
  lat: number,
  lng: number,
  overrides: Partial<PoiSearchResult> = {},
): PoiSearchResult {
  return { id, name, coordinates: [lng, lat], ...overrides };
}

describe("fusePoiResults", () => {
  it("keeps hours-specific source metadata with the schedule chosen by fusion", () => {
    const osm = makePoi("osm:node/1", "Cafe", 52.52, 13.4, {
      openingHours: "Mo-Fr 09:00-17:00",
      openingHoursSource: { name: "OpenStreetMap", checkedAt: "2026-09-01" },
    });
    const overture = makePoi("overture:gers-1", "Cafe", 52.52, 13.4, {
      gersId: "gers-1",
      openingHours: "24/7",
      openingHoursSource: { name: "Overture" },
    });
    const link = new Map([["node/1", "gers-1"]]);
    const fused = itemAt(fusePoiResults([osm], [overture], DEFAULT_CONFLATION_THRESHOLDS, link), 0);
    expect(fused.openingHours).toBe("Mo-Fr 09:00-17:00");
    expect(fused.openingHoursSource).toEqual(osm.openingHoursSource);
    const filled = itemAt(
      fusePoiResults(
        [{ ...osm, openingHours: undefined, openingHoursSource: undefined }],
        [overture],
        DEFAULT_CONFLATION_THRESHOLDS,
        link,
      ),
      0,
    );
    expect(filled.openingHours).toBe("24/7");
    expect(filled.openingHoursSource).toEqual(overture.openingHoursSource);
  });
  it("takes the name from the other source when OpenStreetMap has none", () => {
    const osm = makePoi("osm:node/1", "", 52.52, 13.4, { category: "atm" });
    const other = makePoi("acme:1", "Sparkasse", 52.52, 13.4, { gersId: "gers-1" });
    const link = new Map([["node/1", "gers-1"]]);
    const fused = fusePoiResults([osm], [other], DEFAULT_CONFLATION_THRESHOLDS, link);
    expect(fused).toMatchObject([{ id: "osm:node/1", name: "Sparkasse", category: "atm" }]);
  });
  it("takes a category's label from the provider that supplied the category", () => {
    const osm = makePoi("osm:node/1", "Backhaus", 52.52, 13.4, { category: "bakery" });
    const other = makePoi("acme:1", "Backhaus", 52.52, 13.4, {
      gersId: "gers-1",
      category: "bakeries",
      categoryLabel: "Backstube",
    });
    const link = new Map([["node/1", "gers-1"]]);
    const fuse = (first: PoiSearchResult) =>
      itemAt(fusePoiResults([first], [other], DEFAULT_CONFLATION_THRESHOLDS, link), 0);
    expect(fuse(osm)).toMatchObject({ category: "bakery" });
    expect(fuse(osm).categoryLabel).toBeUndefined();
    expect(fuse({ ...osm, category: undefined })).toMatchObject({
      category: "bakeries",
      categoryLabel: "Backstube",
    });
  });
  it("returns OSM array deep-equal unchanged when overture is empty (optionality invariant)", () => {
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/1", "Starbucks", 52.52, 13.4, { category: "cafes" }),
      makePoi("osm:node/2", "McDonald's", 52.521, 13.401, { category: "restaurants" }),
    ];
    const result = fusePoiResults(osm, [], DEFAULT_CONFLATION_THRESHOLDS);
    expect(result).toStrictEqual(osm);
  });

  it("fuses matched pair: OSM id kept, gersId from Overture, brand tags merged", () => {
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/1", "Starbucks Coffee", 52.52, 13.4, {
        category: "cafes",
        openingHours: "Mo-Su 07:00-22:00",
        osmTags: { wheelchair: "yes" },
        provenance: [{ sourceId: "overpass", dataset: "OpenStreetMap" }],
      }),
    ];
    const overture: PoiSearchResult[] = [
      makePoi("overture:gers-abc-123", "Starbucks Coffee", 52.52, 13.4, {
        gersId: "gers-abc-123",
        category: "cafes",
        address: "Friedrichstraße 1, 10117 Berlin",
        email: "mitte@starbucks.example",
        website: "https://starbucks.example/mitte",
        socials: ["https://instagram.com/starbucks"],
        brand: { name: "Starbucks", wikidata: "Q37158" },
        names: { de: "Starbucks Mitte" },
        osmTags: { brand: "Starbucks", "brand:wikidata": "Q37158" },
        provenance: [
          { sourceId: "overture", dataset: "Overture Maps" },
          { sourceId: "foursquare", dataset: "Foursquare", recordId: "fsq-1" },
        ],
      }),
    ];
    const result = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS);
    expect(result).toHaveLength(1);
    const fused = itemAt(result, 0);
    expect(fused.id).toBe("osm:node/1");
    expect(fused.gersId).toBe("gers-abc-123");
    expect(fused.osmTags?.wheelchair).toBe("yes");
    expect(fused.osmTags?.brand).toBe("Starbucks");
    expect(fused.osmTags?.["brand:wikidata"]).toBe("Q37158");
    expect(fused.openingHours).toBe("Mo-Su 07:00-22:00");
    expect(fused.address).toBe("Friedrichstraße 1, 10117 Berlin");
    expect(fused.email).toBe("mitte@starbucks.example");
    expect(fused.website).toBe("https://starbucks.example/mitte");
    expect(fused.socials).toEqual(["https://instagram.com/starbucks"]);
    expect(fused.brand).toEqual({ name: "Starbucks", wikidata: "Q37158" });
    expect(fused.names).toEqual({ de: "Starbucks Mitte" });
    expect(fused.provenance?.map((source) => source.sourceId)).toEqual([
      "overpass",
      "overture",
      "foursquare",
    ]);
    expect(fused.coordinates).toEqual([13.4, 52.52]);
  });

  it("appends Overture-only result as gap-fill", () => {
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/1", "Café Central", 52.52, 13.4, { category: "cafes" }),
    ];
    const overture: PoiSearchResult[] = [
      makePoi("overture:gers-cafe-999", "Café Central", 52.52, 13.4, {
        gersId: "gers-cafe-999",
        category: "cafes",
      }),
      makePoi("overture:gers-new-555", "Brand New Place", 52.6, 13.5, {
        gersId: "gers-new-555",
        category: "cafes",
      }),
    ];
    const result = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS);
    expect(result).toHaveLength(2);
    const ids = result.map((r) => r.id);
    expect(ids).toContain("osm:node/1");
    expect(ids).toContain("overture:gers-new-555");
  });

  it("emits OSM-only result unchanged when it has no Overture counterpart", () => {
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/42", "Drinking Water Fountain", 52.52, 13.4, {
        category: "drinking_water",
      }),
    ];
    const overture: PoiSearchResult[] = [
      makePoi("overture:gers-unrelated", "Pizza Roma", 52.6, 13.5, {
        gersId: "gers-unrelated",
        category: "restaurants",
      }),
    ];
    const result = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS);
    const osmResult = result.find((r) => r.id === "osm:node/42");
    expect(osmResult).toBeDefined();
    expect(osmResult?.name).toBe("Drinking Water Fountain");
  });
});

describe("fusePoiResults: link-first pass", () => {
  it("keeps canonical gaps separate while residual matching fuses unlinked pairs", () => {
    const neighboring = makePoi("osm:node/2", "Cafe", 52.52, 13.4, { category: "cafes" });
    const residual = makePoi("osm:node/3", "Other cafe", 52.6, 13.5, { category: "cafes" });
    const canonical = makePoi("osm:node/1", "Cafe", 52.52, 13.4, {
      category: "cafes",
      gersId: "gers-canonical",
    });
    const unlinked = makePoi("overture:gers-unlinked", "Other cafe", 52.6, 13.5, {
      category: "cafes",
      gersId: "gers-unlinked",
    });
    const result = fusePoiResults(
      [neighboring, residual],
      [canonical, unlinked],
      DEFAULT_CONFLATION_THRESHOLDS,
    );
    expect(result).toHaveLength(3);
    expect(result.find((r) => r.id === canonical.id)).toStrictEqual(canonical);
    expect(result.find((r) => r.id === neighboring.id)).toStrictEqual(neighboring);
    expect(result.find((r) => r.id === residual.id)?.gersId).toBe(unlinked.gersId);
  });

  it.each([undefined, new Map<string, string>(), new Map([["node/2", "gers-canonical"]])])(
    "preserves distinct accepted OSM identities even when nearby attributes or a stale link agree (%s)",
    (link) => {
      const osm = makePoi("osm:node/2", "Cafe", 52.52, 13.4, { category: "cafes" });
      const canonical = makePoi("osm:node/1", "Cafe", 52.52, 13.4, {
        category: "cafes",
        gersId: "gers-canonical",
        website: "https://canonical.example",
      });
      const result = fusePoiResults([osm], [canonical], DEFAULT_CONFLATION_THRESHOLDS, link);
      expect(result).toHaveLength(2);
      expect(result.find((r) => r.id === osm.id)).toStrictEqual(osm);
      expect(result.find((r) => r.id === canonical.id)).toStrictEqual(canonical);
    },
  );

  it.each([undefined, new Map<string, string>(), new Map([["node/2", "gers-canonical"]])])(
    "fuses equal accepted canonical identities before link and spatial matching (%s)",
    (link) => {
      const osm = makePoi("osm:node/1", "Original local name", 52.52, 13.4, {
        category: "cafes",
        provenance: [{ sourceId: "overpass", dataset: "OpenStreetMap" }],
      });
      const neighboring = makePoi("osm:node/2", "Translated name", 52.6, 13.5, {
        category: "cafes",
      });
      const canonical = makePoi(osm.id, "Translated name", 52.6, 13.5, {
        category: "cafes",
        gersId: "gers-canonical",
        website: "https://canonical.example",
        provenance: [{ sourceId: "overture", dataset: "Overture Maps" }],
      });
      const result = fusePoiResults(
        [osm, neighboring],
        [canonical],
        DEFAULT_CONFLATION_THRESHOLDS,
        link,
      );
      expect(result).toHaveLength(2);
      expect(result.find((r) => r.id === neighboring.id)).toStrictEqual(neighboring);
      expect(result.find((r) => r.id === osm.id)).toMatchObject({
        id: osm.id,
        name: osm.name,
        coordinates: osm.coordinates,
        gersId: canonical.gersId,
        website: canonical.website,
        provenance: [...(osm.provenance ?? []), ...(canonical.provenance ?? [])],
      });
    },
  );

  it("fuses via link even when names are too dissimilar for the scored matcher", () => {
    // OSM: "HARMANS KFC #189", Overture: "KFC", Dice similarity << 0.8, far enough apart
    // that the scored matcher would NOT match, but the link table says they are the same entity.
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/999", "HARMANS KFC #189", 52.52, 13.4, { category: "restaurants" }),
    ];
    const overture: PoiSearchResult[] = [
      makePoi("overture:gers-kfc-001", "KFC", 52.5205, 13.4, {
        gersId: "gers-kfc-001",
        category: "restaurants",
        osmTags: { brand: "KFC", "brand:wikidata": "Q524757" },
      }),
    ];
    // Without a link the names are too dissimilar: the scored matcher should NOT match them.
    const noLinkResult = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS);
    expect(noLinkResult.find((r) => r.gersId === "gers-kfc-001")?.id).not.toBe("osm:node/999");

    // With the link the pair must be fused: OSM id kept, gers carried, brand merged.
    const link = new Map([["node/999", "gers-kfc-001"]]);
    const linked = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS, link);
    expect(linked).toHaveLength(1);
    const fused = itemAt(linked, 0);
    expect(fused.id).toBe("osm:node/999");
    expect(fused.gersId).toBe("gers-kfc-001");
    expect(fused.osmTags?.brand).toBe("KFC");
    expect(fused.osmTags?.["brand:wikidata"]).toBe("Q524757");
  });

  it("an empty link map preserves residual matching and gap filling", () => {
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/1", "Starbucks Coffee", 52.52, 13.4, {
        category: "cafes",
        osmTags: { wheelchair: "yes" },
      }),
      makePoi("osm:node/2", "Lone Café", 52.51, 13.38, { category: "cafes" }),
    ];
    const overture: PoiSearchResult[] = [
      makePoi("overture:gers-sb-001", "Starbucks Coffee", 52.52, 13.4, {
        gersId: "gers-sb-001",
        category: "cafes",
        osmTags: { brand: "Starbucks", "brand:wikidata": "Q37158" },
      }),
      makePoi("overture:gers-gap-fill", "New Place", 52.53, 13.41, {
        gersId: "gers-gap-fill",
        category: "cafes",
      }),
    ];

    const threeArg = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS);
    const fourArgEmpty = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS, new Map());

    expect(fourArgEmpty).toStrictEqual(threeArg);
  });

  it("link fuses one pair while the scored matcher fuses a name-similar pair", () => {
    // node/10 ↔ gers-link-only: name-dissimilar, linked via link table
    // node/20 ↔ gers-name-match: name-similar, matched by the scored matcher
    const osm: PoiSearchResult[] = [
      makePoi("osm:node/10", "TOTALLY DIFFERENT NAME XYZABC", 52.52, 13.4, {
        category: "cafes",
      }),
      makePoi("osm:node/20", "Café Roma", 52.521, 13.401, { category: "cafes" }),
    ];
    const overture: PoiSearchResult[] = [
      makePoi("overture:gers-link-only", "Some Brand Store", 52.5205, 13.4, {
        gersId: "gers-link-only",
        category: "cafes",
        osmTags: { brand: "SomeBrand" },
      }),
      makePoi("overture:gers-name-match", "Café Roma", 52.521, 13.401, {
        gersId: "gers-name-match",
        category: "cafes",
      }),
    ];

    const link = new Map([["node/10", "gers-link-only"]]);
    const result = fusePoiResults(osm, overture, DEFAULT_CONFLATION_THRESHOLDS, link);

    const linkedFused = result.find((r) => r.id === "osm:node/10");
    expect(linkedFused).toBeDefined();
    expect(linkedFused?.gersId).toBe("gers-link-only");
    expect(linkedFused?.osmTags?.brand).toBe("SomeBrand");

    const nameFused = result.find((r) => r.id === "osm:node/20");
    expect(nameFused).toBeDefined();
    expect(nameFused?.gersId).toBe("gers-name-match");
  });
});

it("keeps POI field credits with actual fusion winners and copied brand overrides", () => {
  const a = { sourceId: "a", name: "OSM acquisition" };
  const b = { sourceId: "b", name: "Overture phone" };
  const c = { sourceId: "c", name: "Overture name" };
  const d = { sourceId: "d", name: "Overture brand" };
  const osm = makePoi("osm:node/1", "Cafe", 52.52, 13.4, {
    contributors: [a],
    osmTags: { brand: "Old" },
  });
  const overture = makePoi("overture:gers-1", "Rejected name", 52.52, 13.4, {
    gersId: "gers-1",
    phone: "123",
    osmTags: { brand: "New" },
    contributors: [b, c, d],
    fieldContributors: {
      name: [c],
      coordinates: [c],
      gersId: [],
      phone: [b],
      "osmTags.brand": [d],
    },
  });
  const fused = itemAt(
    fusePoiResults(
      [osm],
      [overture],
      DEFAULT_CONFLATION_THRESHOLDS,
      new Map([["node/1", "gers-1"]]),
    ),
    0,
  );
  expect(fused.fieldContributors?.name).toEqual([a]);
  expect(fused.fieldContributors?.coordinates).toEqual([a]);
  expect(fused.fieldContributors?.phone).toEqual([b]);
  expect(fused.fieldContributors?.["osmTags.brand"]).toEqual([d]);
  expect(fused.contributors).toEqual(expect.arrayContaining([a, b, d]));
  expect(fused.contributors).not.toContainEqual(c);
  b.name = "New catalogue";
  expect(fused.fieldContributors?.phone?.[0]?.name).toBe("Overture phone");
});

it("aggregates tag credits after brand overwrites a nested tag receipt", () => {
  const original = { sourceId: "osm", name: "Original brand" };
  const localized = { sourceId: "fr", name: "French brand" };
  const brand = { sourceId: "overture", name: "Overture brand" };
  const osm = makePoi("osm:node/1", "Cafe", 52.52, 13.4, {
    osmTags: { "brand.fr": "Ancien", brand: "Old" },
    fieldContributors: { "osmTags.brand.fr": [original] },
  });
  const overture = makePoi("overture:gers-1", "Cafe", 52.52, 13.4, {
    gersId: "gers-1",
    osmTags: { brand: "New" },
    fieldContributors: { "osmTags.brand": [brand], "osmTags.brand.fr": [localized] },
  });

  const fused = itemAt(fusePoiResults([osm], [overture], DEFAULT_CONFLATION_THRESHOLDS), 0);
  expect(fused.fieldContributors?.["osmTags.brand.fr"]).toEqual([localized]);
  expect(fused.fieldContributors?.osmTags).toEqual([localized, brand]);
  expect(fused.contributors).not.toContainEqual(original);
});

it("preserves nested fieldContributors, duplicate receipts and provenance dedup in fusion", () => {
  const osmCredit = { sourceId: "overpass", name: "Overpass" };
  const osmDup = { sourceId: "overpass", name: "Overpass" };
  const ovCredit = { sourceId: "overture", name: "Overture" };
  const wdCredit = { sourceId: "wikidata", name: "Wikidata" };
  const fsqCredit = { sourceId: "foursquare", name: "Foursquare" };

  const osm = makePoi("osm:node/77", "", 52.52, 13.4, {
    category: "cafes",
    osmTags: { wheelchair: "yes", brand: "Old" },
    provenance: [
      { sourceId: "overpass", dataset: "OpenStreetMap" },
      { sourceId: "overpass", dataset: "OpenStreetMap" },
    ],
    contributors: [osmCredit, osmDup],
    fieldContributors: {
      id: [osmCredit],
      name: [osmCredit],
      coordinates: [osmCredit],
      category: [osmCredit],
      osmTags: [osmCredit],
      "osmTags.wheelchair": [osmCredit, osmDup],
    },
  });
  const overture = makePoi("overture:gers-77", "Brand Cafe", 52.52, 13.4, {
    gersId: "gers-77",
    brand: { name: "Brand", wikidata: "Q42" },
    osmTags: { brand: "Brand", "brand:wikidata": "Q42" },
    provenance: [
      { sourceId: "overpass", dataset: "OpenStreetMap" },
      { sourceId: "overture", dataset: "Overture Maps" },
      { sourceId: "foursquare", dataset: "Foursquare", recordId: "fsq-77" },
    ],
    contributors: [ovCredit, wdCredit, fsqCredit],
    fieldContributors: {
      gersId: [ovCredit],
      name: [fsqCredit],
      brand: [ovCredit],
      "brand.wikidata": [wdCredit],
      "osmTags.brand": [ovCredit],
      "osmTags.brand:wikidata": [wdCredit],
    },
  });

  const fused = itemAt(
    fusePoiResults(
      [osm],
      [overture],
      DEFAULT_CONFLATION_THRESHOLDS,
      new Map([["node/77", "gers-77"]]),
    ),
    0,
  );
  expect(fused.name).toBe("Brand Cafe");
  expect(fused.fieldContributors?.name).toEqual([fsqCredit]);
  expect(fused.fieldContributors?.["brand.wikidata"]).toEqual([wdCredit]);
  expect(fused.fieldContributors?.["osmTags.wheelchair"]).toEqual([osmCredit]);
  expect(fused.fieldContributors?.["osmTags.brand"]).toEqual([ovCredit]);
  expect(fused.fieldContributors?.["osmTags.brand:wikidata"]).toEqual([wdCredit]);
  expect(fused.fieldContributors?.osmTags).toEqual([osmCredit, ovCredit, wdCredit]);
  expect(fused.contributors).toEqual([osmCredit, fsqCredit, ovCredit, wdCredit]);
  expect(fused.provenance).toEqual([
    { sourceId: "overpass", dataset: "OpenStreetMap" },
    { sourceId: "overture", dataset: "Overture Maps" },
    { sourceId: "foursquare", dataset: "Foursquare", recordId: "fsq-77" },
  ]);
  // Detached arrays on fieldContributors
  expect(fused.fieldContributors?.id).not.toBe(fused.fieldContributors?.coordinates);
});

describe("prepared conflation & spatial index parity", () => {
  const referenceDice = (left: string, right: string): number => {
    if (left === right) return 1;
    if (left.length < 2 || right.length < 2) return 0;
    const countBigrams = (s: string) => {
      const counts = new Map<string, number>();
      for (let i = 0; i < s.length - 1; i++) {
        const bg = s.slice(i, i + 2);
        counts.set(bg, (counts.get(bg) ?? 0) + 1);
      }
      return counts;
    };
    const lb = countBigrams(left);
    const rb = countBigrams(right);
    let intersection = 0;
    for (const [bg, count] of lb) {
      intersection += Math.min(count, rb.get(bg) ?? 0);
    }
    return (2 * intersection) / (left.length - 1 + (right.length - 1));
  };

  it("matches multiset diceSimilarity bit-for-bit across ASCII, Unicode, surrogates, and long strings", () => {
    const samples = [
      "",
      "a",
      "ab",
      "ba",
      "aa",
      "aaa",
      "ababab",
      "PENNY",
      "Penny",
      "Schöneberg",
      "Schoneberg",
      "Weißensee Straße",
      "weissensee strasse",
      "Café Crème brûlée",
      "🍣🍕🍔",
      "🍣🍕🌮",
      "東京カフェ",
      "東京レストラン",
      `${"ab".repeat(25)}xyz`,
      `${"ab".repeat(24)}cdxyz`,
    ];
    for (const left of samples) {
      for (const right of samples) {
        expect(Object.is(diceSimilarity(left, right), referenceDice(left, right))).toBe(true);
      }
    }
  });

  it("matches nameSimilarity bit-for-bit with and without floor pruning", () => {
    const names = [
      "",
      "— ·",
      "a",
      "ab",
      "PENNY",
      "penny",
      "Bäckerei & Café Müller",
      "Backerei Cafe Muller",
      "Großbeerenstraße 12",
      "Grossbeerenstrasse 12",
      "U Lindauer Allee",
      "U-Bahnhof Lindauer Allee",
      "Trattoria La Marina",
      "La Marina Trattoria",
      "Cafe Cafe Central",
      "Sushi Bar 🍣 Mitte",
      "Sushi Bar Mitte",
      "Very Long Restaurant Name With More Than Thirty Two Normalized Characters East",
      "Very Long Restaurant Name With More Than Thirty Two Normalized Characters West",
    ];
    const prepared = names.map((name, i) =>
      prepareConflationPoint(pt(`n:${i}`, name, 52.52, 13.4)),
    );
    const floors = [0, 0.14, 0.5, 0.58, 0.7, 0.8, 0.9];

    for (const pa of prepared) {
      for (const pb of prepared) {
        const expected = nameSimilarity(pa.point.name, pb.point.name);
        expect(Object.is(preparedNameSimilarity(pa, pb, 0), expected)).toBe(true);
        for (const floor of floors) {
          const got = preparedNameSimilarity(pa, pb, floor);
          if (expected >= floor) {
            expect(Object.is(got, expected)).toBe(true);
          } else {
            expect(got).toBeLessThan(floor);
          }
        }
      }
    }
  });

  it("handles polar, boundary-seam, antimeridian, non-finite, duplicate-id, and wide-window edges", () => {
    // Polar coordinates (> 85 deg)
    const polar = conflate(
      [pt("pa", "Arctic Station", 89.5, 13.4, "transit")],
      [pt("pb", "Arctic Station", 89.5, 13.45, "transit")],
      T,
    );
    expect(polar.matched).toHaveLength(1);

    // Safe-grid / overflow boundary seam at 85 deg
    const seam = conflate(
      [pt("sa", "Seam Cafe", 84.9999, 13.4, "cafes")],
      [
        pt("sb", "Seam Cafe", 85.0001, 13.4, "cafes"),
        ...Array.from({ length: 40 }, (_, i) =>
          pt(`fill:${i}`, `Filler ${i}`, 52.5 + i * 0.001, 13.4),
        ),
      ],
      T,
    );
    expect(seam.matched).toHaveLength(1);
    expect(seam.matched[0]?.b.id).toBe("sb");

    // Antimeridian wrap (+179.9999 vs -179.9999, ~21m apart)
    const antimeridian = conflate(
      [pt("ama", "Fiji Bakery", -16.5, 179.9999, "bakeries")],
      [
        pt("amb", "Fiji Bakery", -16.5, -179.9999, "bakeries"),
        ...Array.from({ length: 40 }, (_, i) =>
          pt(`afill:${i}`, `Filler ${i}`, -16.5 + i * 0.005, 178),
        ),
      ],
      T,
    );
    expect(antimeridian.matched).toHaveLength(1);
    expect(antimeridian.matched[0]?.score.distanceM).toBeLessThan(30);

    // Non-finite coordinates stay unmatched without throwing
    const nonFinite = conflate(
      [
        pt("na1", "Cafe", Number.NaN, 13.4),
        pt("na2", "Cafe", Number.POSITIVE_INFINITY, 13.4),
        pt("ok1", "Cafe", 52.52, 13.4),
      ],
      [
        pt("nb1", "Cafe", 52.52, Number.NaN),
        pt("nb2", "Cafe", 52.52, Number.NEGATIVE_INFINITY),
        pt("ok2", "Cafe", 52.52, 13.4),
      ],
      T,
    );
    expect(nonFinite.matched).toHaveLength(1);
    expect(nonFinite.matched[0]?.a.id).toBe("ok1");
    expect(nonFinite.unmatchedA.map((p) => p.id)).toEqual(["na1", "na2"]);
    expect(nonFinite.unmatchedB.map((p) => p.id)).toEqual(["nb1", "nb2"]);

    // Wide softWindowM (> BUCKET_DEG * 111320) finds 400m-apart pair
    const wide = conflate(
      [pt("wa", "Wide Match", 52.52, 13.4, "cafes")],
      [
        pt("wb", "Wide Match", 52.5236, 13.4, "cafes"),
        ...Array.from({ length: 40 }, (_, i) =>
          pt(`wfill:${i}`, `Other ${i}`, 52.5 + i * 0.01, 13.4),
        ),
      ],
      { alwaysMergeM: 25, softWindowM: 500, nameDiceFloor: 0.8 },
    );
    expect(wide.matched).toHaveLength(1);
    expect(wide.matched[0]?.b.id).toBe("wb");

    // Duplicate IDs on input sides remain deterministic and one-to-one
    const dup = conflate(
      [
        pt("dup:a", "Bakery", 52.52, 13.4, "bakeries"),
        pt("dup:a", "Bakery", 52.52005, 13.4, "bakeries"),
      ],
      [pt("dup:b", "Bakery", 52.52, 13.4, "bakeries")],
      T,
    );
    expect(dup.matched).toHaveLength(1);
  });

  it("matches brute-force scoreConflationPair + assignConflationPairs across randomized multi-seed batches", () => {
    const names = [
      "Bäckerei Müller",
      "Backerei Muller",
      "Café Schöneberg",
      "PENNY",
      "Penny",
      "Großmarkt Weißensee",
      "Grossmarkt Weissensee",
      "U-Bahnhof Lindauer Allee",
      "U Lindauer Allee",
      "Sushi 🍣 Bar",
      "Apotheke Nord",
      "Sparkasse",
      "—",
    ];
    const cats = ["restaurants", "cafes", "bakeries", "supermarkets", "pharmacies", "transit"];
    const sites = [undefined, "edeka.de", "facebook.com", "cafe-berlin.de"];

    for (const [seed, nA, nB] of [
      [101, 20, 25], // direct path (b.length <= 32)
      [202, 80, 90], // spatial grid path
      [303, 120, 140], // dense conflicts & corroborations
      [404, 60, 75], // another seed
    ] as const) {
      let s = seed >>> 0;
      const rand = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
      };
      const mk = (prefix: string, count: number): ConflationPoint[] =>
        Array.from({ length: count }, (_, i) => ({
          id: `${prefix}:${i}`,
          name: itemAt(names, Math.floor(rand() * names.length)),
          lat: 52.52 + (rand() - 0.5) * 0.008,
          lng: 13.4 + (rand() - 0.5) * 0.012,
          category: rand() < 0.8 ? itemAt(cats, Math.floor(rand() * cats.length)) : undefined,
          addressKey: rand() < 0.35 ? `10115|hauptstr|${1 + Math.floor(rand() * 8)}` : undefined,
          phones:
            rand() < 0.3
              ? [`30100${Math.floor(rand() * 10)}`, ...(rand() < 0.3 ? ["30999999"] : [])]
              : undefined,
          website: sites[Math.floor(rand() * sites.length)],
          wikidata: rand() < 0.1 ? `Q${10 + Math.floor(rand() * 5)}` : undefined,
        }));

      const a = mk("a", nA);
      const b = mk("b", nB);

      // Verify pairwise parity between scoreConflationPair and scorePreparedConflationPair
      const prepA = a.map(prepareConflationPoint);
      const prepB = b.map(prepareConflationPoint);
      const bruteEdges: ScoredConflationPair[] = [];
      for (let i = 0; i < a.length; i++) {
        const pa = itemAt(prepA, i);
        for (let j = 0; j < b.length; j++) {
          const pb = itemAt(prepB, j);
          const expected = scoreConflationPair(pa.point, pb.point, T);
          const gotPrepared = scorePreparedConflationPair(pa, pb, T);
          const d = haversineMeters(pa.point.lat, pa.point.lng, pb.point.lat, pb.point.lng);
          const gotPrecomputed = scorePreparedConflationPair(pa, pb, T, d);
          expect(gotPrepared).toStrictEqual(expected);
          expect(gotPrecomputed).toStrictEqual(expected);
          if (expected) bruteEdges.push({ a: pa.point, b: pb.point, score: expected });
        }
      }

      const expectedMatched = assignConflationPairs(bruteEdges);
      const matchedAIds = new Set(expectedMatched.map((m) => m.a.id));
      const matchedBIds = new Set(expectedMatched.map((m) => m.b.id));
      const expectedResult = {
        matched: expectedMatched,
        unmatchedA: a.filter((p) => !matchedAIds.has(p.id)),
        unmatchedB: b.filter((p) => !matchedBIds.has(p.id)),
      };

      expect(conflate(a, b, T)).toStrictEqual(expectedResult);
    }
  });
});

it("uses the same delimited provenance key for two and three entries", () => {
  const first = { sourceId: "osm", dataset: "OSM", property: "a|b", recordId: "c" };
  const collision = { ...first, property: "a", recordId: "b|c" };
  const osm = makePoi("osm:node/1", "Cafe", 52, 13, { provenance: [first] });
  for (const provenance of [[collision], [collision, first]]) {
    const other = makePoi("overture:1", "Cafe", 52, 13, { gersId: "1", provenance });
    const [fused] = fusePoiResults(
      [osm],
      [other],
      DEFAULT_CONFLATION_THRESHOLDS,
      new Map([["node/1", "1"]]),
    );
    expect(fused?.provenance).toEqual([first]);
  }
});

it("credits an empty tag key individually and in the tag union", () => {
  const credit = { sourceId: "osm", name: "OpenStreetMap" };
  const osm = makePoi("osm:node/1", "Cafe", 52, 13, {
    contributors: [credit],
    osmTags: { "": "value" },
  });
  const other = makePoi("overture:1", "Cafe", 52, 13, { gersId: "1" });
  const [fused] = fusePoiResults(
    [osm],
    [other],
    DEFAULT_CONFLATION_THRESHOLDS,
    new Map([["node/1", "1"]]),
  );
  expect(fused?.fieldContributors?.["osmTags."]).toEqual([credit]);
  expect(fused?.fieldContributors?.osmTags).toEqual([credit]);
});
