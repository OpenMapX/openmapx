import { itemAt } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { dedupeRoadConditionEvents } from "../dedupe.js";
import { hasRestrictionEvidence } from "../effects.js";
import type { LocalizedText, RoadConditionEvent } from "../types.js";
import { effect, situation, text } from "./fixtures.js";

function ev(
  over: Partial<RoadConditionEvent> & Pick<RoadConditionEvent, "id">,
): RoadConditionEvent {
  return situation({
    source: "s",
    provider: "p",
    geometry: { type: "Point", coordinates: [13.4, 52.5] },
    ...over,
  });
}

const works = { kind: "roadworks", type: "works" } as const;

describe("dedupeRoadConditionEvents", () => {
  it("collapses exact-id duplicates, keeping the newest updatedAt", () => {
    const out = dedupeRoadConditionEvents([
      ev({ id: "x", updatedAt: "2026-01-01T00:00:00Z", headline: text("old") }),
      ev({ id: "x", updatedAt: "2026-06-01T00:00:00Z", headline: text("new") }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.headline).toEqual(text("new"));
  });

  it("collapses near-identical situations from different providers (newest wins whole)", () => {
    const older = ev({
      id: "oc:1",
      provider: "road-conditions-openconditions",
      source: "nl-ndw",
      attribution: {
        provider: "NDW",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Incidents",
              license: { kind: "spdx", expression: "CC0-1.0" },
            },
          ],
        },
      },
      updatedAt: "2026-06-01T00:00:00Z",
      headline: text("Accident on the A1 northbound"),
    });
    const newer = ev({
      id: "tt:9",
      provider: "road-conditions-tomtom",
      source: "tomtom",
      attribution: { provider: "TomTom" },
      geometry: { type: "Point", coordinates: [13.4004, 52.5001] }, // ~35 m away
      updatedAt: "2026-06-02T00:00:00Z",
      headline: text("Accident A1 northbound"),
    });
    expect(dedupeRoadConditionEvents([older, newer])).toEqual([newer]);
    expect(dedupeRoadConditionEvents([newer, older])).toEqual([newer]);
  });

  it("matches headlines in a shared language when the publishers' own differ", () => {
    const out = dedupeRoadConditionEvents([
      ev({
        id: "a",
        headline: [
          { lang: "nl", text: "Ongeval op de A1" },
          { lang: "en", text: "Accident on the A1" },
        ],
      }),
      ev({ id: "b", headline: text("Accident A1") }),
    ]);
    expect(out).toHaveLength(1);
  });

  it("keeps situations that differ in classification even when co-located", () => {
    const out = dedupeRoadConditionEvents([ev({ id: "a" }), ev({ id: "b", ...works })]);
    expect(out).toHaveLength(2);
  });

  it("keeps same-type situations that are far apart", () => {
    const out = dedupeRoadConditionEvents([
      ev({ id: "a" }),
      ev({ id: "b", geometry: { type: "Point", coordinates: [9.99, 53.55] } }), // Hamburg, far
    ]);
    expect(out).toHaveLength(2);
  });

  it("merges a Point against a LineString for the same incident (first-vertices far apart)", () => {
    // The point sits ~33 m off the MIDDLE of the line; the line's first vertex is
    // ~340 m away, so first-vertex proximity would miss it — segment distance won't.
    const out = dedupeRoadConditionEvents([
      ev({
        id: "oc:1",
        provider: "road-conditions-openconditions",
        geometry: {
          type: "LineString",
          coordinates: [
            [13.4, 52.5],
            [13.41, 52.5],
          ],
        },
        updatedAt: "2026-06-01T00:00:00Z",
        headline: text("Accident on the A1"),
      }),
      ev({
        id: "tt:9",
        provider: "road-conditions-tomtom",
        geometry: { type: "Point", coordinates: [13.405, 52.5003] },
        updatedAt: "2026-06-02T00:00:00Z",
        headline: text("Accident A1"),
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.provider).toBe("road-conditions-tomtom");
  });

  it("merges two sparsely-digitised overlapping lines (no shared/near vertices)", () => {
    // B overlaps A's eastern half offset ~22 m north; their vertices are >600 m
    // apart, so only vertex-to-SEGMENT distance catches the overlap.
    const out = dedupeRoadConditionEvents([
      ev({
        id: "a",
        ...works,
        headline: text("Roadworks on the A2"),
        geometry: {
          type: "LineString",
          coordinates: [
            [13.4, 52.5],
            [13.42, 52.5],
          ],
        },
      }),
      ev({
        id: "b",
        ...works,
        headline: text("Roadworks A2"),
        geometry: {
          type: "LineString",
          coordinates: [
            [13.41, 52.5002],
            [13.43, 52.5002],
          ],
        },
      }),
    ]);
    expect(out).toHaveLength(1);
  });

  it("keeps two same-type lines that are far apart", () => {
    const out = dedupeRoadConditionEvents([
      ev({
        id: "a",
        ...works,
        geometry: {
          type: "LineString",
          coordinates: [
            [13.4, 52.5],
            [13.41, 52.5],
          ],
        },
      }),
      ev({
        id: "b",
        ...works,
        geometry: {
          type: "LineString",
          coordinates: [
            [13.5, 52.5],
            [13.51, 52.5],
          ],
        },
      }),
    ]);
    expect(out).toHaveLength(2);
  });

  it("returns [] for []", () => {
    expect(dedupeRoadConditionEvents([])).toEqual([]);
  });

  describe("road guard", () => {
    it("does NOT merge co-located same-type situations on different named roads", () => {
      // ~7 m apart, identical generic headline (jaccard 1.0) — would merge on
      // geometry alone — but they name different roads (an interchange).
      const out = dedupeRoadConditionEvents([
        ev({ id: "a", ...works, headline: text("Roadworks"), roads: [{ ref: "A3" }] }),
        ev({
          id: "b",
          ...works,
          headline: text("Roadworks"),
          roads: [{ name: text("A44") }],
          geometry: { type: "Point", coordinates: [13.4001, 52.5] },
        }),
      ]);
      expect(out).toHaveLength(2);
    });

    it("still merges co-located same-type situations that share a road ref or name", () => {
      const out = dedupeRoadConditionEvents([
        ev({ id: "a", ...works, headline: text("Roadworks"), roads: [{ ref: "A 3" }] }),
        ev({
          id: "b",
          ...works,
          headline: text("Roadworks"),
          roads: [{ name: [{ lang: "de", text: "A3" }] }],
          geometry: { type: "Point", coordinates: [13.4001, 52.5] },
        }),
      ]);
      expect(out).toHaveLength(1);
    });

    it("still merges when one situation carries no road (NDW fallback)", () => {
      const out = dedupeRoadConditionEvents([
        ev({ id: "a", ...works, headline: text("Roadworks") }),
        ev({
          id: "b",
          ...works,
          headline: text("Roadworks"),
          roads: [{ ref: "A3" }],
          geometry: { type: "Point", coordinates: [13.4001, 52.5] },
        }),
      ]);
      expect(out).toHaveLength(1);
    });
  });

  describe("semantic guard", () => {
    const closure = { kind: "closure", type: "closure", headline: text("Closed road A1") };

    it("merges copies whose effects differ only in ids and source references", () => {
      const out = dedupeRoadConditionEvents([
        ev({ id: "a", ...closure, effects: [effect("a/1", "closure", { sourceRecordRef: "x" })] }),
        ev({ id: "b", ...closure, effects: [effect("b/7", "closure")] }),
      ]);
      expect(out).toHaveLength(1);
    });

    it("never merges different directions, validity or effect rules", () => {
      const pairs: Array<[Partial<RoadConditionEvent>, Partial<RoadConditionEvent>]> = [
        [{ direction: { value: "positive" } }, { direction: { value: "negative" } }],
        [
          { validity: { status: "active", end: "2026-10-01T00:00:00Z" } },
          { validity: { status: "active", end: "2026-10-02T00:00:00Z" } },
        ],
        [
          { effects: [effect("1", "closure", { scope: "road" })] },
          { effects: [effect("1", "closure", { scope: "ramp" })] },
        ],
        [
          {
            effects: [
              effect("1", "closure", {
                applicability: { kind: "classes", include: [{ class: "truck" }] },
              }),
            ],
          },
          {
            effects: [
              effect("1", "closure", {
                applicability: { kind: "classes", include: [{ class: "car" }] },
              }),
            ],
          },
        ],
      ];
      for (const [a, b] of pairs) {
        const out = dedupeRoadConditionEvents([
          ev({ id: "a", source: "a", ...closure, ...a }),
          ev({ id: "b", source: "b", ...closure, ...b }),
        ]);
        expect(out).toHaveLength(2);
      }
    });

    it("never merges a situation carrying restriction evidence", () => {
      const partial = [effect("1", "closure", { normalization: "partial" })];
      const out = dedupeRoadConditionEvents([
        ev({ id: "a", source: "a", ...closure, effects: partial }),
        ev({ id: "b", source: "b", ...closure, effects: partial }),
      ]);
      expect(out).toHaveLength(2);
    });
  });
});

describe("dedupeRoadConditionEvents across sources", () => {
  // Along Hofmühlenstraße, Dresden: a 300 m line and the 150 m section of it.
  const line = (from: number, to: number) => ({
    type: "LineString" as const,
    coordinates: [
      [13.7 + from * 0.0000142, 51.03],
      [13.7 + to * 0.0000142, 51.03],
    ],
  });
  const dated = (start: string, end: string) => ({ status: "active" as const, start, end });
  const autumn = dated("2026-10-05T22:00:00Z", "2026-11-13T23:00:00Z");
  const state = ev({
    id: "state",
    source: "de-sn-list-events",
    ...works,
    headline: text("Verlegung 110 KV - Leitungsbau", "de"),
    geometry: line(0, 300),
    validity: autumn,
  });

  it("folds a city's record into the state's record of the same works, the covering one surviving", () => {
    const city = ev({
      id: "city",
      source: "de-sn-dresden-events",
      kind: "closure",
      type: "closure",
      headline: text("Vollsperrung", "de"),
      geometry: line(0, 280),
      validity: dated("2026-10-05T22:00:00Z", "2026-11-13T22:59:00Z"),
    });
    expect(dedupeRoadConditionEvents([city, state])).toEqual([state]);
    expect(dedupeRoadConditionEvents([state, city])).toEqual([state]);
  });

  it("keeps a short element lying inside a long record of the same works", () => {
    const ramp = ev({
      id: "ramp",
      source: "de-autobahn-events",
      ...works,
      geometry: line(10, 60),
      validity: autumn,
    });
    expect(dedupeRoadConditionEvents([state, ramp])).toHaveLength(2);
  });

  it("keeps records whose dates differ, unless one end agrees and so do the headlines", () => {
    const later = (headline: string) =>
      ev({
        id: headline,
        source: "de-sn-dresden-events",
        ...works,
        headline: text(headline, "de"),
        geometry: line(0, 290),
        validity: dated("2026-10-19T22:00:00Z", "2026-11-13T23:00:00Z"),
      });
    expect(dedupeRoadConditionEvents([state, later("Verlegung 110 KV - Leitungsbau")])).toEqual([
      state,
    ]);
    expect(dedupeRoadConditionEvents([state, later("Kanalreinigung")])).toHaveLength(2);
  });

  it("keeps records of other kinds, of one source, or without dates", () => {
    const like = (over: Partial<RoadConditionEvent>) =>
      ev({
        id: "x",
        source: "de-sn-dresden-events",
        ...works,
        geometry: line(0, 300),
        validity: autumn,
        ...over,
      });
    expect(
      dedupeRoadConditionEvents([state, like({ kind: "congestion", type: "congestion" })]),
    ).toHaveLength(2);
    expect(
      dedupeRoadConditionEvents([
        state,
        like({ source: "de-sn-list-events", headline: text("Kanal", "de") }),
      ]),
    ).toHaveLength(2);
    expect(
      dedupeRoadConditionEvents([state, like({ validity: { status: "active" } })]),
    ).toHaveLength(2);
  });

  it("keeps the record with restriction evidence, and two such records apart", () => {
    const lanes = [effect("1", "closure", { normalization: "partial" })];
    const motorway = ev({
      id: "motorway",
      source: "de-autobahn-events",
      ...works,
      geometry: line(0, 290),
      validity: autumn,
      effects: lanes,
    });
    expect(dedupeRoadConditionEvents([state, motorway])).toEqual([motorway]);
    expect(dedupeRoadConditionEvents([{ ...state, effects: lanes }, motorway])).toHaveLength(2);
  });

  it("keeps the record stating effects, even when the other covers it", () => {
    const closed = ev({
      id: "closed",
      source: "de-be-berlin-events",
      ...works,
      geometry: line(0, 280),
      validity: autumn,
      effects: [effect("1", "closure")],
    });
    expect(dedupeRoadConditionEvents([state, closed])).toEqual([closed]);
  });

  it("folds two records stating the same kinds of effect, not different ones", () => {
    const closing = (id: string, source: string, kinds: ("closure" | "lane_restriction")[]) =>
      ev({
        id,
        source,
        kind: "closure",
        type: "closure",
        geometry: line(0, 290),
        validity: autumn,
        effects: kinds.map((k, i) => effect(`${id}${i}`, k)),
      });
    expect(
      dedupeRoadConditionEvents([
        closing("viz", "de-be-berlin-events", ["closure"]),
        closing("ab", "de-autobahn-events", ["closure"]),
      ]),
    ).toHaveLength(1);
    expect(
      dedupeRoadConditionEvents([
        closing("viz", "de-be-berlin-events", ["closure"]),
        closing("ab", "de-autobahn-events", ["lane_restriction"]),
      ]),
    ).toHaveLength(2);
  });

  it("keeps a night closure apart from the next night's", () => {
    const night = (id: string, source: string, start: string, end: string) =>
      ev({ id, source, ...works, geometry: line(0, 290), validity: dated(start, end) });
    expect(
      dedupeRoadConditionEvents([
        night("ab", "de-autobahn-events", "2026-10-28T20:00:00Z", "2026-10-29T04:00:00Z"),
        night("viz", "de-be-berlin-events", "2026-10-29T20:00:00Z", "2026-10-30T04:00:00Z"),
      ]),
    ).toHaveLength(2);
  });

  it("keeps one source's two sections apart when both lie along another's whole", () => {
    const section = (id: string, from: number, to: number) =>
      ev({
        id,
        source: "de-sn-dresden-events",
        ...works,
        geometry: line(from, to),
        validity: autumn,
      });
    const out = dedupeRoadConditionEvents([
      state,
      section("west", 0, 150),
      section("east", 150, 300),
    ]);
    expect(out.map((e) => e.id)).toEqual(["state", "east"]);
  });

  it("compares lines of many vertices within a bounded budget", () => {
    const dense = (n: number) => ({
      type: "LineString" as const,
      coordinates: Array.from({ length: n + 1 }, (_, k) => [
        13.7 + ((300 * k) / n) * 0.0000142,
        51.03,
      ]),
    });
    const many = Array.from({ length: 40 }, (_, i) =>
      ev({
        id: `d${i}`,
        source: `de-src-${i}-events`,
        ...works,
        geometry: dense(20_000),
        validity: autumn,
      }),
    );
    const started = performance.now();
    expect(dedupeRoadConditionEvents([state, ...many])).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("does not compare a record spanning more than about 50 km", () => {
    const wide = {
      type: "LineString" as const,
      coordinates: [
        [12, 50],
        [15, 51.5],
      ],
    };
    const out = dedupeRoadConditionEvents([
      { ...state, geometry: wide },
      ev({ id: "w", source: "de-sn-dresden-events", ...works, geometry: wide, validity: autumn }),
    ]);
    expect(out).toHaveLength(2);
  });

  it("keeps a point near another source's record on a crossing road", () => {
    const crossing = ev({
      id: "crossing",
      source: "de-sn-dresden-events",
      ...works,
      roads: [{ name: text("Kesselsdorfer Straße", "de") }],
      geometry: { type: "Point", coordinates: [13.7 + 100 * 0.0000142, 51.03] },
      validity: autumn,
    });
    expect(
      dedupeRoadConditionEvents([
        { ...state, roads: [{ name: text("Hofmühlenstraße", "de") }] },
        crossing,
      ]),
    ).toHaveLength(2);
  });
});

describe("dedupeRoadConditionEvents of one measure's sections", () => {
  it("keeps two sections that only meet at a junction apart", () => {
    const section = (id: string, from: number, to: number) =>
      ev({
        id,
        ...works,
        headline: text("Campuslinie - Bauphase 3", "de"),
        geometry: {
          type: "LineString",
          coordinates: [
            [13.7 + from * 0.0000142, 51.03],
            [13.7 + to * 0.0000142, 51.03],
          ],
        },
      });
    expect(dedupeRoadConditionEvents([section("a", 0, 250), section("b", 250, 500)])).toHaveLength(
      2,
    );
  });
});

function createNaiveOracle() {
  const CLUSTER_METERS = 60;
  const VERTEX_SAMPLE = 24;
  const RAW_VERTEX_CAP = 512;
  const M_PER_DEG = 111_320;
  const COVER_METERS = 15;
  const COPY_ALONG_METERS = 30;
  const SAME_DAY_H = 25;
  const SAME_MONTH_H = 31 * 24;
  const SAMPLES = 64;
  const POINT_METERS = 20;
  const CELL_DEG = 0.01;
  const MAX_CELLS = 2500;
  const WORKS_OR_CLOSURE = new Set(["roadworks", "closure"]);

  const positions = (geometry: RoadConditionEvent["geometry"]): [number, number][] => {
    const raw: [number, number][] = [];
    const walk = (c: unknown): void => {
      if (raw.length >= RAW_VERTEX_CAP || !Array.isArray(c)) return;
      if (typeof c[0] === "number" && typeof c[1] === "number") {
        raw.push([c[0], c[1]]);
        return;
      }
      for (const x of c) {
        if (raw.length >= RAW_VERTEX_CAP) break;
        walk(x);
      }
    };
    const g = geometry as { coordinates?: unknown; geometries?: unknown[] };
    if (Array.isArray(g.geometries)) {
      for (const sub of g.geometries) walk((sub as { coordinates?: unknown }).coordinates);
    } else {
      walk(g.coordinates);
    }
    if (raw.length <= VERTEX_SAMPLE) return raw;
    const stride = raw.length / VERTEX_SAMPLE;
    const out: [number, number][] = [];
    for (let i = 0; i < VERTEX_SAMPLE; i++) {
      out.push(itemAt(raw, Math.floor(i * stride), "vertex sample"));
    }
    return out;
  };

  const toLocal = (p: [number, number], cosRefLat: number): [number, number] => [
    p[0] * M_PER_DEG * cosRefLat,
    p[1] * M_PER_DEG,
  ];

  const pointToSegmentMeters = (
    p: [number, number],
    a: [number, number],
    b: [number, number],
    cosRefLat: number,
  ): number => {
    const [px, py] = toLocal(p, cosRefLat);
    const [ax, ay] = toLocal(a, cosRefLat);
    const [bx, by] = toLocal(b, cosRefLat);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  };

  const pointToPolylineMeters = (
    p: [number, number],
    verts: [number, number][],
    cosRefLat: number,
  ): number => {
    const [only] = verts;
    if (verts.length === 1 && only) return pointToSegmentMeters(p, only, only, cosRefLat);
    let min = Infinity;
    let prev: [number, number] | undefined;
    for (const b of verts) {
      if (prev) {
        const d = pointToSegmentMeters(p, prev, b, cosRefLat);
        if (d < min) min = d;
      }
      prev = b;
    }
    return min;
  };

  const geometryDistanceMeters = (a: [number, number][], b: [number, number][]): number => {
    const [a0] = a;
    const [b0] = b;
    if (!a0 || !b0) return Infinity;
    const cosRefLat = Math.cos((((a0[1] + b0[1]) / 2) * Math.PI) / 180);
    let min = Infinity;
    for (const p of a) {
      const d = pointToPolylineMeters(p, b, cosRefLat);
      if (d < min) min = d;
    }
    for (const p of b) {
      const d = pointToPolylineMeters(p, a, cosRefLat);
      if (d < min) min = d;
    }
    return min;
  };

  const words = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2),
    );

  const textSimilar = (a: string, b: string): boolean => {
    const wa = words(a);
    const wb = words(b);
    if (wa.size === 0 || wb.size === 0) return false;
    let inter = 0;
    for (const w of wa) if (wb.has(w)) inter++;
    const union = wa.size + wb.size - inter;
    return union > 0 && inter / union >= 0.5;
  };

  const headlineSimilar = (a: LocalizedText | undefined, b: LocalizedText | undefined): boolean => {
    const [ownA, ownB] = [a?.[0], b?.[0]];
    if (!a || !b || !ownA || !ownB) return false;
    if (textSimilar(ownA.text, ownB.text)) return true;
    return a.some((ta) =>
      b.some(
        (tb) => ta.lang.toLowerCase() === tb.lang.toLowerCase() && textSimilar(ta.text, tb.text),
      ),
    );
  };

  const roadKey = (s: string) => s.toLowerCase().replace(/\s+/g, "");
  const roadKeys = (e: RoadConditionEvent): Set<string> => {
    const keys = new Set<string>();
    for (const r of e.roads ?? []) {
      if (r.ref) keys.add(roadKey(r.ref));
      for (const name of r.name ?? []) {
        const k = roadKey(name.text);
        if (k) keys.add(k);
      }
    }
    return keys;
  };

  const roadsConflict = (a: RoadConditionEvent, b: RoadConditionEvent): boolean => {
    const ka = roadKeys(a);
    const kb = roadKeys(b);
    if (ka.size === 0 || kb.size === 0) return false;
    for (const k of ka) if (kb.has(k)) return false;
    return true;
  };

  const semanticKey = (e: RoadConditionEvent): string =>
    JSON.stringify([
      e.kind,
      e.type,
      e.subtype ?? null,
      e.validity,
      e.direction?.value ?? null,
      e.effects.map(
        ({ id: _id, sourceRecordRef: _ref, issues: _issues, location: _loc, ...rule }) => rule,
      ),
    ]);

  const newer = (a: RoadConditionEvent, b: RoadConditionEvent): RoadConditionEvent => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return tb > ta ? b : a;
  };

  type Part = [number, number][];
  type Shape = { parts: Part[]; bbox: [number, number, number, number] };

  const partsOf = (geometry: RoadConditionEvent["geometry"]): Part[] => {
    const out: Part[] = [];
    const walk = (c: unknown): void => {
      if (!Array.isArray(c) || c.length === 0) return;
      if (typeof c[0] === "number" && typeof c[1] === "number") {
        out.push([[c[0], c[1]]]);
        return;
      }
      const first = c[0] as unknown;
      if (Array.isArray(first) && typeof first[0] === "number") {
        out.push((c as [number, number][]).map(([x, y]) => [x, y]));
        return;
      }
      for (const x of c) walk(x);
    };
    const g = geometry as { coordinates?: unknown; geometries?: { coordinates?: unknown }[] };
    if (Array.isArray(g.geometries)) for (const sub of g.geometries) walk(sub.coordinates);
    else walk(g.coordinates);
    return out;
  };

  const shapeOf = (geometry: RoadConditionEvent["geometry"]): Shape | undefined => {
    const parts = partsOf(geometry);
    if (parts.length === 0) return undefined;
    const valid = ([x, y]: [number, number]) =>
      Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90;
    if (!parts.every((part) => part.every(valid))) return undefined;
    if (parts.length > RAW_VERTEX_CAP) return undefined;
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    if (total > RAW_VERTEX_CAP) {
      const stride = Math.ceil(total / RAW_VERTEX_CAP);
      for (const [i, part] of parts.entries()) {
        parts[i] = part.filter((_, k) => k % stride === 0 || k === part.length - 1);
      }
    }
    const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const part of parts) {
      for (const [x, y] of part) {
        bbox[0] = Math.min(bbox[0], x);
        bbox[1] = Math.min(bbox[1], y);
        bbox[2] = Math.max(bbox[2], x);
        bbox[3] = Math.max(bbox[3], y);
      }
    }
    return { parts, bbox };
  };

  const segmentsOf = <T>(line: readonly T[]): [T, T][] => {
    const out: [T, T][] = [];
    for (const [i, b] of line.entries()) {
      const a = line[i - 1];
      if (a !== undefined) out.push([a, b]);
    }
    return out;
  };

  const lengthMeters = (parts: Part[], cosRefLat: number): number => {
    let sum = 0;
    for (const part of parts) {
      for (const [a, b] of segmentsOf(part)) {
        const [ax, ay] = toLocal(a, cosRefLat);
        const [bx, by] = toLocal(b, cosRefLat);
        sum += Math.hypot(bx - ax, by - ay);
      }
    }
    return sum;
  };

  const samplesAlong = (parts: Part[], cosRefLat: number): [number, number][] => {
    const total = lengthMeters(parts, cosRefLat);
    if (total === 0) return parts.flatMap((part) => part.slice(0, 1));
    const step = total / SAMPLES;
    const out: [number, number][] = [];
    for (const part of parts) {
      if (part.length === 1) out.push(...part);
      for (const [a, b] of segmentsOf(part)) {
        const [ax, ay] = a;
        const [bx, by] = b;
        const [lx, ly] = toLocal(a, cosRefLat);
        const [mx, my] = toLocal(b, cosRefLat);
        const n = Math.max(1, Math.ceil(Math.hypot(mx - lx, my - ly) / step));
        for (let k = 0; k < n; k++) out.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
      }
      const last = part.at(-1);
      if (part.length > 1 && last) out.push(last);
    }
    return out;
  };

  const coverage = (a: Part[], b: Part[], cosRefLat: number, meters = COVER_METERS): number => {
    const samples = samplesAlong(a, cosRefLat);
    if (samples.length === 0) return 0;
    let near = 0;
    for (const p of samples) {
      let hit = false;
      for (const part of b) {
        hit = pointToPolylineMeters(p, part, cosRefLat) <= meters;
        if (hit) break;
      }
      if (hit) near++;
    }
    return near / samples.length;
  };

  const liesAlong = (
    a: RoadConditionEvent["geometry"],
    b: RoadConditionEvent["geometry"],
  ): boolean => {
    const sa = shapeOf(a);
    const sb = shapeOf(b);
    if (!sa || !sb) return true;
    const cosRefLat = Math.cos((((sa.bbox[1] + sa.bbox[3]) / 2) * Math.PI) / 180);
    if (
      lengthMeters(sa.parts, cosRefLat) < POINT_METERS ||
      lengthMeters(sb.parts, cosRefLat) < POINT_METERS
    ) {
      return true;
    }
    return (
      Math.max(
        coverage(sa.parts, sb.parts, cosRefLat, COPY_ALONG_METERS),
        coverage(sb.parts, sa.parts, cosRefLat, COPY_ALONG_METERS),
      ) >= 0.5
    );
  };

  const hours = (iso: string | undefined): number | undefined => {
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms / 3_600_000 : undefined;
  };

  const kindsAgree = (a: string, b: string) =>
    a === b || (WORKS_OR_CLOSURE.has(a) && WORKS_OR_CLOSURE.has(b));

  const effectKinds = (e: RoadConditionEvent) =>
    [...new Set(e.effects.map((x) => x.kind))].sort().join(",");

  const bboxesNear = (a: Shape["bbox"], b: Shape["bbox"], meters: number): boolean => {
    const dLat = meters / M_PER_DEG;
    const dLon = dLat / Math.max(0.1, Math.cos((((a[1] + a[3]) / 2) * Math.PI) / 180));
    return a[0] - dLon <= b[2] && b[0] - dLon <= a[2] && a[1] - dLat <= b[3] && b[1] - dLat <= a[3];
  };

  const cellsOf = (bbox: Shape["bbox"]): string[] => {
    const grow = (2 * COVER_METERS) / M_PER_DEG;
    const columns =
      Math.floor((bbox[2] + grow) / CELL_DEG) - Math.floor((bbox[0] - grow) / CELL_DEG) + 1;
    const rows =
      Math.floor((bbox[3] + grow) / CELL_DEG) - Math.floor((bbox[1] - grow) / CELL_DEG) + 1;
    if (!Number.isFinite(columns * rows) || columns * rows > MAX_CELLS) return [];
    const out: string[] = [];
    for (
      let x = Math.floor((bbox[0] - grow) / CELL_DEG);
      x <= Math.floor((bbox[2] + grow) / CELL_DEG);
      x++
    ) {
      for (
        let y = Math.floor((bbox[1] - grow) / CELL_DEG);
        y <= Math.floor((bbox[3] + grow) / CELL_DEG);
        y++
      ) {
        out.push(`${x}:${y}`);
      }
    }
    return out;
  };

  const crossSourceSurvivor = (
    a: RoadConditionEvent,
    sa: Shape,
    b: RoadConditionEvent,
    sb: Shape,
  ): RoadConditionEvent | undefined => {
    if (a.source === b.source || !kindsAgree(a.kind, b.kind)) return undefined;
    if (a.effects.length > 0 && b.effects.length > 0 && effectKinds(a) !== effectKinds(b)) {
      return undefined;
    }
    const evidenceA = hasRestrictionEvidence(a);
    const evidenceB = hasRestrictionEvidence(b);
    if (evidenceA && evidenceB) return undefined;
    const [startA, endA, startB, endB] = [
      hours(a.validity.start),
      hours(a.validity.end),
      hours(b.validity.start),
      hours(b.validity.end),
    ];
    if (startA === undefined || endA === undefined || startB === undefined || endB === undefined) {
      return undefined;
    }
    const dStart = Math.abs(startA - startB);
    const dEnd = Math.abs(endA - endB);
    const day = Math.min(SAME_DAY_H, Math.min(endA - startA, endB - startB) / 2);
    const sameDays = dStart <= day && dEnd <= day;
    const oneDay =
      (dStart <= day && dEnd <= SAME_MONTH_H) || (dEnd <= day && dStart <= SAME_MONTH_H);
    const headlines = !sameDays && oneDay && headlineSimilar(a.headline, b.headline);
    if (!sameDays && !headlines) return undefined;
    if (!bboxesNear(sa.bbox, sb.bbox, COVER_METERS)) return undefined;
    const cosRefLat = Math.cos((((sa.bbox[1] + sa.bbox[3]) / 2) * Math.PI) / 180);
    const aInB = coverage(sa.parts, sb.parts, cosRefLat);
    const bInA = coverage(sb.parts, sa.parts, cosRefLat);
    const point =
      lengthMeters(sa.parts, cosRefLat) < POINT_METERS ||
      lengthMeters(sb.parts, cosRefLat) < POINT_METERS;
    const along = sameDays ? 0.8 : 0.6;
    if (Math.max(aInB, bInA) < along) return undefined;
    if (!point && Math.min(aInB, bInA) < 0.3) return undefined;
    if (point && (!headlineSimilar(a.headline, b.headline) || roadsConflict(a, b)))
      return undefined;
    if (evidenceA) return a;
    if (evidenceB) return b;
    if (a.effects.length > 0) return a;
    if (b.effects.length > 0) return b;
    if (aInB !== bInA) return aInB > bInA ? b : a;
    return newer(a, b);
  };

  return function naiveDedupe(events: RoadConditionEvent[]): RoadConditionEvent[] {
    if (events.length === 0) return [];
    const byId = new Map<string, RoadConditionEvent>();
    for (const e of events) {
      const prev = byId.get(e.id);
      byId.set(e.id, prev ? newer(prev, e) : e);
    }
    const unique = [...byId.values()];
    const survivors: RoadConditionEvent[] = [];
    const survivorPos: [number, number][][] = [];
    const survivorKeys: string[] = [];
    for (const e of unique) {
      const ep = positions(e.geometry);
      const key = semanticKey(e);
      const dupIdx = survivors.findIndex((s, i) => {
        if (hasRestrictionEvidence(s) || hasRestrictionEvidence(e)) return false;
        if (survivorKeys[i] !== key) return false;
        const sp = survivorPos[i];
        if (ep.length === 0 || !sp || sp.length === 0) return false;
        if (geometryDistanceMeters(ep, sp) > CLUSTER_METERS) return false;
        if (roadsConflict(s, e)) return false;
        return headlineSimilar(s.headline, e.headline) && liesAlong(s.geometry, e.geometry);
      });
      const duplicate = survivors[dupIdx];
      if (!duplicate) {
        survivors.push(e);
        survivorPos.push(ep);
        survivorKeys.push(key);
      } else if (newer(duplicate, e) === e) {
        survivors[dupIdx] = e;
        survivorPos[dupIdx] = ep;
      }
    }
    type Kept = {
      event: RoadConditionEvent;
      shape: Shape | undefined;
      order: number;
      sources: Set<string>;
    };
    const kept: Kept[] = [];
    const grid = new Map<string, Kept[]>();
    const index = (k: Kept) => {
      if (!k.shape) return;
      for (const cell of cellsOf(k.shape.bbox)) {
        const list = grid.get(cell);
        if (!list) grid.set(cell, [k]);
        else if (!list.includes(k)) list.push(k);
      }
    };
    for (const event of survivors) {
      const shape = shapeOf(event.geometry);
      let folded = false;
      if (shape) {
        const seen = new Set<Kept>();
        const near = cellsOf(shape.bbox)
          .flatMap((cell) => grid.get(cell) ?? [])
          .filter((k) => !seen.has(k) && seen.add(k))
          .sort((a, b) => a.order - b.order);
        for (const k of near) {
          if (!k.shape || k.sources.has(event.source)) continue;
          const survivor = crossSourceSurvivor(k.event, k.shape, event, shape);
          if (!survivor) continue;
          k.sources.add(event.source);
          if (survivor === event) {
            k.event = event;
            k.shape = shape;
            index(k);
          }
          folded = true;
          break;
        }
      }
      if (folded) continue;
      const entry: Kept = { event, shape, order: kept.length, sources: new Set([event.source]) };
      kept.push(entry);
      index(entry);
    }
    return kept.map((k) => k.event);
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("dedupeRoadConditionEvents spatial index invariants and differential parity", () => {
  const naiveDedupe = createNaiveOracle();

  it("re-indexes a survivor when a newer duplicate moves its geometry into another grid cell", () => {
    // Cell boundary at lon = 13.40 (PASS1_CELL_DEG = 0.01).
    // A sits west of 13.40; B (newer) matches A within 60 m and shifts east across 13.40;
    // C sits ~40 m east of B (more than 60 m from A) and must still merge into B.
    const a = ev({
      id: "a",
      headline: text("Accident on the A100"),
      updatedAt: "2026-06-01T00:00:00Z",
      geometry: { type: "Point", coordinates: [13.3999, 52.5] },
    });
    const b = ev({
      id: "b",
      headline: text("Accident on the A100"),
      updatedAt: "2026-06-02T00:00:00Z",
      geometry: { type: "Point", coordinates: [13.4005, 52.5] }, // ~41 m east of A, in next cell
    });
    const c = ev({
      id: "c",
      headline: text("Accident on the A100"),
      updatedAt: "2026-06-01T12:00:00Z",
      geometry: { type: "Point", coordinates: [13.4011, 52.5] }, // ~41 m east of B, ~81 m from A
    });
    const actual = dedupeRoadConditionEvents([a, b, c]);
    const expected = naiveDedupe([a, b, c]);
    expect(actual).toEqual(expected);
    expect(actual.map((e) => e.id)).toEqual(["b"]);
  });

  it("re-indexes a survivor when a newer duplicate upgrades it from normal cell to overflow", () => {
    const a = ev({
      id: "a",
      headline: text("Roadworks corridor A7"),
      updatedAt: "2026-06-01T00:00:00Z",
      geometry: { type: "Point", coordinates: [10.0, 52.0] },
    });
    // Wide >0.5° line spanning into overflow, starting right at A
    const b = ev({
      id: "b",
      headline: text("Roadworks corridor A7"),
      updatedAt: "2026-06-02T00:00:00Z",
      geometry: {
        type: "LineString",
        coordinates: [
          [10.0, 52.0],
          [10.0, 52.7],
        ],
      },
    });
    const c = ev({
      id: "c",
      headline: text("Roadworks corridor A7"),
      updatedAt: "2026-06-01T12:00:00Z",
      geometry: { type: "Point", coordinates: [10.0001, 52.7] },
    });
    const actual = dedupeRoadConditionEvents([a, b, c]);
    const expected = naiveDedupe([a, b, c]);
    expect(actual).toEqual(expected);
    expect(actual.map((e) => e.id)).toEqual(["b"]);
  });

  it("preserves ascending survivor-index tie-breaking when a candidate spans multiple cells", () => {
    // Survivor 0 is at lon 13.401, Survivor 1 is at lon 13.399 (different grid cells).
    // Candidate 2 is a line touching both; greedy single-linkage must merge into Survivor 0.
    const s0 = ev({
      id: "s0",
      headline: text("Incident ring road"),
      updatedAt: "2026-06-01T00:00:00Z",
      geometry: { type: "Point", coordinates: [13.401, 52.5] },
    });
    const s1 = ev({
      id: "s1",
      headline: text("Incident ring road"),
      updatedAt: "2026-06-01T00:00:00Z",
      geometry: { type: "Point", coordinates: [13.399, 52.5] },
    });
    const c = ev({
      id: "c",
      headline: text("Incident ring road"),
      updatedAt: "2026-06-05T00:00:00Z",
      geometry: {
        type: "LineString",
        coordinates: [
          [13.399, 52.5],
          [13.401, 52.5],
        ],
      },
    });
    const actual = dedupeRoadConditionEvents([s0, s1, c]);
    const expected = naiveDedupe([s0, s1, c]);
    expect(actual).toEqual(expected);
    expect(actual.map((e) => e.id)).toEqual(["c", "s1"]);
  });

  it("matches naive oracle on high-latitude (70°N & 87°N), antimeridian, and malformed geometries", () => {
    const cases: RoadConditionEvent[] = [
      // High latitude 70°N (Tromsø / northern Norway)
      ev({
        id: "no-1",
        source: "no-vegvesen",
        ...works,
        headline: text("Arctic roadworks E6"),
        geometry: {
          type: "LineString",
          coordinates: [
            [18.95, 69.65],
            [18.97, 69.65],
          ],
        },
        validity: { status: "active", start: "2026-10-01T00:00:00Z", end: "2026-10-20T00:00:00Z" },
      }),
      ev({
        id: "no-2",
        source: "fi-digitraffic",
        ...works,
        headline: text("Arctic roadworks E6"),
        updatedAt: "2026-06-02T00:00:00Z",
        geometry: {
          type: "LineString",
          coordinates: [
            [18.9508, 69.6501],
            [18.9708, 69.6501],
          ],
        },
        validity: { status: "active", start: "2026-10-01T00:00:00Z", end: "2026-10-20T00:00:00Z" },
      }),
      // Near-pole 87°N (overflow bucket)
      ev({
        id: "pole-1",
        headline: text("Ice road closure"),
        geometry: { type: "Point", coordinates: [15.0, 87.5] },
      }),
      ev({
        id: "pole-2",
        headline: text("Ice road closure"),
        updatedAt: "2026-06-02T00:00:00Z",
        geometry: { type: "Point", coordinates: [15.004, 87.5] },
      }),
      // Antimeridian ±179.999
      ev({
        id: "am-east",
        headline: text("Pacific bridge works"),
        geometry: { type: "Point", coordinates: [179.9999, 16.5] },
      }),
      ev({
        id: "am-west",
        headline: text("Pacific bridge works"),
        geometry: { type: "Point", coordinates: [-179.9999, 16.5] },
      }),
      // Partial NaN line matching valid point at first vertex
      ev({
        id: "nan-line",
        headline: text("Malformed segment"),
        geometry: {
          type: "LineString",
          coordinates: [
            [10.0, 52.0],
            [Number.NaN, 52.0],
          ],
        },
      }),
      ev({
        id: "nan-pt",
        headline: text("Malformed segment"),
        updatedAt: "2026-06-02T00:00:00Z",
        geometry: { type: "Point", coordinates: [10.0, 52.0] },
      }),
      // Out-of-bounds and empty
      ev({
        id: "oob",
        headline: text("OOB"),
        geometry: { type: "Point", coordinates: [210, 95] },
      }),
      ev({
        id: "empty-line",
        headline: text("Empty"),
        geometry: { type: "LineString", coordinates: [] },
      }),
    ];

    expect(dedupeRoadConditionEvents(cases)).toEqual(naiveDedupe(cases));
  });

  it("handles cross-source replacement upgrading plain record to restriction evidence", () => {
    const dated = {
      status: "active" as const,
      start: "2026-10-05T00:00:00Z",
      end: "2026-11-10T00:00:00Z",
    };
    const geom = (x0: number, x1: number) => ({
      type: "LineString" as const,
      coordinates: [
        [13.7 + x0 * 0.0000142, 51.03],
        [13.7 + x1 * 0.0000142, 51.03],
      ],
    });
    const partial = [effect("p1", "closure", { normalization: "partial" })];

    const events = [
      ev({ id: "plain-1", source: "src-1", ...works, geometry: geom(0, 200), validity: dated }),
      ev({
        id: "ev-2",
        source: "src-2",
        ...works,
        geometry: geom(0, 220),
        validity: dated,
        effects: partial,
      }),
      ev({
        id: "ev-3",
        source: "src-3",
        ...works,
        geometry: geom(0, 210),
        validity: dated,
        effects: partial,
      }),
      ev({ id: "plain-4", source: "src-4", ...works, geometry: geom(0, 210), validity: dated }),
    ];

    const actual = dedupeRoadConditionEvents(events);
    const expected = naiveDedupe(events);
    expect(actual).toEqual(expected);
    expect(actual.map((e) => e.id)).toEqual(["ev-2", "ev-3"]);
  });

  it("matches naive oracle with 0 mismatches across randomized and adversarial multi-geometry suites", () => {
    const kinds = ["roadworks", "closure", "incident", "congestion"] as const;
    const sources = ["de-autobahn", "de-be-berlin", "de-sn-list", "nl-ndw", "no-vegvesen"];
    const headlines: LocalizedText[] = [
      [{ lang: "de", text: "Baustelle auf der Autobahn A1" }],
      [{ lang: "de", text: "Baustelle Autobahn A1 Abschnitt" }],
      [
        { lang: "nl", text: "Ongeval op de A1" },
        { lang: "en", text: "Accident on the A1" },
      ],
      [{ lang: "en", text: "Accident A1 northbound" }],
      [{ lang: "de", text: "Vollsperrung Innenstadt" }],
      [{ lang: "en", text: "Roadworks" }],
    ];
    const roadOptions = [
      undefined,
      [{ ref: "A1" }],
      [{ ref: "A 1" }],
      [{ name: text("A2", "de") }],
      [{ ref: "A1" }, { name: text("Ringstraße", "de") }],
      [{ ref: "B10" }],
    ];
    const validities = [
      { status: "active" as const, start: "2026-10-05T00:00:00Z", end: "2026-11-13T00:00:00Z" },
      { status: "active" as const, start: "2026-10-05T12:00:00Z", end: "2026-11-13T06:00:00Z" },
      { status: "active" as const, start: "2026-10-18T00:00:00Z", end: "2026-11-13T00:00:00Z" },
      { status: "active" as const, start: "2026-10-28T20:00:00Z", end: "2026-10-29T04:00:00Z" },
      { status: "active" as const },
    ];

    const makeGeom = (
      rng: () => number,
      baseLon: number,
      baseLat: number,
    ): RoadConditionEvent["geometry"] => {
      const mode = Math.floor(rng() * 8);
      const lon = baseLon + (rng() - 0.5) * 0.015;
      const lat = baseLat + (rng() - 0.5) * 0.015;
      const len = 0.0005 + rng() * 0.004;
      const ang = rng() * Math.PI * 2;
      const dx = Math.cos(ang) * len;
      const dy = Math.sin(ang) * len;

      if (mode === 0 || mode === 1) {
        return { type: "Point", coordinates: [lon, lat] };
      }
      if (mode === 2 || mode === 3) {
        const n = 2 + Math.floor(rng() * 28);
        return {
          type: "LineString",
          coordinates: Array.from({ length: n }, (_, k) => [
            lon + (dx * k) / (n - 1),
            lat + (dy * k) / (n - 1),
          ]),
        };
      }
      if (mode === 4) {
        return {
          type: "MultiLineString",
          coordinates: [
            [
              [lon, lat],
              [lon + dx * 0.5, lat + dy * 0.5],
            ],
            [
              [lon + dx * 0.5, lat + dy * 0.5],
              [lon + dx, lat + dy],
            ],
          ],
        };
      }
      if (mode === 5) {
        const d = 0.0004;
        return {
          type: "Polygon",
          coordinates: [
            [
              [lon, lat],
              [lon + d, lat],
              [lon + d, lat + d],
              [lon, lat + d],
              [lon, lat],
            ],
          ],
        };
      }
      if (mode === 6) {
        return {
          type: "GeometryCollection",
          geometries: [
            { type: "Point", coordinates: [lon, lat] },
            {
              type: "LineString",
              coordinates: [
                [lon, lat],
                [lon + dx * 0.4, lat + dy * 0.4],
              ],
            },
          ],
        };
      }
      // Malformed / degenerate geometry
      return rng() < 0.5
        ? {
            type: "LineString",
            coordinates: [
              [lon, lat],
              [Number.NaN, lat],
            ],
          }
        : { type: "Point", coordinates: [Number.NaN, lat] };
    };

    const centers: Array<[number, number]> = [
      [13.4, 52.5], // Berlin
      [18.95, 69.65], // 70°N Norway
      [179.995, 16.5], // Near antimeridian
      [10.0, 86.0], // Arctic >85°N
    ];

    for (let seed = 1; seed <= 12; seed++) {
      const rng = mulberry32(seed * 7919);
      const center = centers[(seed - 1) % centers.length] ?? [13.4, 52.5];
      const events: RoadConditionEvent[] = [];

      for (let i = 0; i < 65; i++) {
        const kind = kinds[Math.floor(rng() * kinds.length)] ?? "roadworks";
        const source = sources[Math.floor(rng() * sources.length)] ?? "de-autobahn";
        const headline = headlines[Math.floor(rng() * headlines.length)] ?? text("Roadworks");
        const roads = roadOptions[Math.floor(rng() * roadOptions.length)];
        const validity = validities[Math.floor(rng() * validities.length)] ?? { status: "active" };
        const effMode = Math.floor(rng() * 6);
        const effects =
          effMode === 0
            ? [effect(`e-${i}`, "closure", { normalization: "partial" })]
            : effMode === 1
              ? [effect(`e-${i}`, "closure")]
              : effMode === 2
                ? [effect(`e-${i}`, "lane_restriction")]
                : [];
        const day = 1 + Math.floor(rng() * 10);
        const id = i > 5 && rng() < 0.08 ? `ev-${Math.floor(rng() * i)}` : `ev-${i}`;
        const reusePrev = i > 0 && rng() < 0.4;
        const baseEv = reusePrev ? events[Math.floor(rng() * events.length)] : undefined;
        let geometry: RoadConditionEvent["geometry"];
        if (baseEv && baseEv.geometry.type === "LineString" && baseEv.geometry.coordinates.length) {
          const jitterLon = (rng() - 0.5) * 0.00018;
          const jitterLat = (rng() - 0.5) * 0.00012;
          geometry = {
            type: "LineString",
            coordinates: baseEv.geometry.coordinates.map(([x, y]) => [
              (x ?? 0) + jitterLon,
              (y ?? 0) + jitterLat,
            ]),
          };
        } else if (baseEv && baseEv.geometry.type === "Point") {
          geometry = {
            type: "Point",
            coordinates: [
              (baseEv.geometry.coordinates[0] ?? 0) + (rng() - 0.5) * 0.0003,
              (baseEv.geometry.coordinates[1] ?? 0) + (rng() - 0.5) * 0.0002,
            ],
          };
        } else {
          geometry = makeGeom(rng, center[0], center[1]);
        }

        events.push(
          ev({
            id,
            source,
            kind,
            type: kind === "roadworks" ? "works" : kind,
            headline,
            roads,
            validity,
            effects,
            geometry,
            updatedAt: `2026-10-${String(day).padStart(2, "0")}T12:00:00Z`,
          }),
        );
      }

      const actual = dedupeRoadConditionEvents(events);
      const expected = naiveDedupe(events);
      expect(actual.map((e) => e.id)).toEqual(expected.map((e) => e.id));
      expect(actual).toEqual(expected);
    }
  });
});
