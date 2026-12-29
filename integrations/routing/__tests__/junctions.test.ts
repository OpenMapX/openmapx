import {
  angularDifference,
  bearingBetween,
  haversineDistance,
  itemAt,
  type JunctionLookupPoint,
  type JunctionLookupResult,
  type JunctionWay,
  type OsmLaneTags,
} from "@openmapx/core";
import { nth } from "@openmapx/integration-framework/testing";
import type { LngLat } from "@openmapx/mobility-core/geometry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import holz from "../../../packages/core/src/navigation/__fixtures__/junction/a44-kreuz-holz-a46.json";

const overpassQuerySafe = vi.fn();

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  overpassQuerySafe: (...args: unknown[]) => overpassQuerySafe(...args),
}));

import {
  buildJunctionsQuery,
  createJunctionMapper,
  junctionCacheKey,
  mapJunctionWays,
  type OverpassWayElement,
  parseJunctionPoints,
} from "../junctions.js";
import {
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract.js";

// The recorded Kreuz Holz lookup point, its trace read as coordinate pairs.
const holzLookupPoint: JunctionLookupPoint = {
  ...holz.lookupPoint,
  trace: holz.lookupPoint.trace.map((pair): LngLat => [nth(pair, 0), nth(pair, 1)]),
};

// The A57 approach to exit 20: six route vertices ending 30 m past the split.
const TRACE = [
  [6.6803, 51.1782],
  [6.6793, 51.1784],
  [6.6785, 51.1786],
  [6.6777, 51.1787],
  [6.6768, 51.1789],
  [6.6766, 51.1789],
] as [number, number][];

function point(overrides: Record<string, unknown> = {}) {
  return { lng: 6.6768, lat: 51.1789, bearing: 283, trace: TRACE, ...overrides };
}

// A second decision point ~2 km away whose ways must never leak into the first.
const FAR_TRACE = [
  [6.7, 51.16],
  [6.699, 51.1602],
] as [number, number][];
const farPoint = () => point({ lng: 6.699, lat: 51.1602, bearing: 290, trace: FAR_TRACE });

const APPROACH_WAY: OverpassWayElement = {
  type: "way",
  id: 314653469,
  tags: {
    highway: "motorway",
    oneway: "yes",
    lanes: "5",
    "destination:ref:lanes": "A 57|A 57|A 57|A 46|A 46",
  },
  geometry: [
    { lat: 51.1786, lon: 6.6785 },
    { lat: 51.1788713, lon: 6.6768301 },
  ],
};

const RAMP_WAY: OverpassWayElement = {
  type: "way",
  id: 163585518,
  tags: { highway: "motorway_link", oneway: "yes", destination: "Neuss-Zentrum" },
  geometry: [
    { lat: 51.1788713, lon: 6.6768301 },
    { lat: 51.1790176, lon: 6.6764196 },
    { lat: 51.179145, lon: 6.675696 },
  ],
};

// The through carriageway continuing past the split: same bearing, starts at the point.
const DOWNSTREAM_WAY: OverpassWayElement = {
  type: "way",
  id: 77,
  tags: { highway: "motorway", oneway: "yes", lanes: "4", "turn:lanes": "none|none|none|none" },
  geometry: [
    { lat: 51.1788713, lon: 6.6768301 },
    { lat: 51.1791214, lon: 6.6751203 },
  ],
};

// The opposite carriageway, drawn against travel and tagged oneway=-1.
const REVERSE_WAY: OverpassWayElement = {
  type: "way",
  id: 99,
  tags: { highway: "motorway", oneway: "-1", lanes: "5", "destination:lanes": "x|x|x|x|x" },
  geometry: [
    { lat: 51.1785, lon: 6.6755 },
    { lat: 51.1786, lon: 6.6765 },
  ],
};

beforeEach(() => {
  overpassQuerySafe.mockReset();
});

describe("parseJunctionPoints", () => {
  it("accepts 1–40 well-formed points", () => {
    const points = parseJunctionPoints({ points: [point()] });
    expect(points).toHaveLength(1);
    expect(points?.[0]?.trace).toHaveLength(6);
    const many = parseJunctionPoints({ points: Array.from({ length: 40 }, () => point()) });
    expect(many).toHaveLength(40);
  });

  it.each([
    ["a missing array", { points: undefined }],
    ["an empty array", { points: [] }],
    ["41 points", { points: Array.from({ length: 41 }, () => point()) }],
    ["an out-of-range bearing", { points: [point({ bearing: 400 })] }],
    ["a one-vertex trace", { points: [point({ trace: [[6.68, 51.17]] })] }],
    ["a nine-vertex trace", { points: [point({ trace: Array(9).fill([6.68, 51.17]) })] }],
    ["a non-finite coordinate", { points: [point({ lng: Number.NaN })] }],
    ["a latitude past the pole", { points: [point({ lat: 91 })] }],
  ])("returns null for %s", (_name, body) => {
    expect(parseJunctionPoints(body)).toBeNull();
  });
});

describe("buildJunctionsQuery", () => {
  it("emits one polyline around statement per point and no per-sample circles", () => {
    const query = buildJunctionsQuery([point()]);
    // Untagged ways too: whether the route is on a motorway at the split does
    // not depend on the carriageway carrying destination tags.
    expect(query).toBe(
      `[out:json][timeout:25];(way(around:20,${TRACE.map(([lng, lat]) => `${lat},${lng}`).join(
        ",",
      )})["highway"~"^(motorway|trunk|motorway_link|trunk_link)$"];);out body geom;`,
    );
    expect((query.match(/around:/g) ?? []).length).toBe(1);
  });

  it("joins several points into one query with one statement each", () => {
    const query = buildJunctionsQuery([point(), farPoint()]);
    expect((query.match(/around:/g) ?? []).length).toBe(2);
    expect((query.match(/\[out:json\]/g) ?? []).length).toBe(1);
  });
});

describe("junctionCacheKey", () => {
  it("is stable to sub-10 m position noise and rounds the bearing to 10°", () => {
    expect(junctionCacheKey(point())).toBe(
      junctionCacheKey(point({ lng: 6.67681, lat: 51.17894, bearing: 284 })),
    );
    expect(junctionCacheKey(point())).not.toBe(junctionCacheKey(point({ bearing: 286 })));
    expect(junctionCacheKey(point())).not.toBe(junctionCacheKey(farPoint()));
  });
});

describe("mapJunctionWays", () => {
  it("rereads ramp tags added to an existing way", () => {
    const tags: Record<string, string> = { highway: "motorway_link" };
    const elements = [{ ...RAMP_WAY, tags }];
    expect(mapJunctionWays(elements, point()).ramps).toEqual([]);
    tags.destination = "Airport";
    expect(mapJunctionWays(elements, point()).ramps[0]?.tags.destination).toBe("Airport");
  });

  it("finds a way moved into the trace by editing its vertices", () => {
    const vertices = [
      { lon: 7, lat: 51 },
      { lon: 7.1, lat: 51 },
    ];
    const elements = [{ ...RAMP_WAY, geometry: vertices }];
    expect(mapJunctionWays(elements, point()).ramps).toEqual([]);
    Object.assign(nth(vertices, 0), { lon: 6.6768, lat: 51.1789 });
    Object.assign(nth(vertices, 1), { lon: 6.6764, lat: 51.179 });
    expect(mapJunctionWays(elements, point()).ramps[0]?.wayId).toBe(RAMP_WAY.id);
  });

  it("sees a replacement between sampled positions of a five-way array", () => {
    const elements = Array.from(
      { length: 5 },
      (_, id): OverpassWayElement => ({ type: "way", id }),
    );
    expect(mapJunctionWays(elements, point()).ramps).toEqual([]);
    elements[1] = RAMP_WAY;
    expect(mapJunctionWays(elements, point()).ramps[0]?.wayId).toBe(RAMP_WAY.id);
  });

  it("skips a clipped way and still maps the complete ways", () => {
    const result = mapJunctionWays(
      [
        { ...APPROACH_WAY, id: 1, geometry: [...(APPROACH_WAY.geometry ?? []), null] },
        APPROACH_WAY,
        RAMP_WAY,
      ],
      point(),
    );
    expect(result.approach.map(({ wayId }) => wayId)).toEqual([APPROACH_WAY.id]);
    expect(result.ramps.map(({ wayId }) => wayId)).toEqual([RAMP_WAY.id]);
    expect(result.onMotorway).toBe(true);
  });

  it("preserves travel-direction geometry for matching the incoming lane layout", () => {
    const result = mapJunctionWays([APPROACH_WAY], point());
    expect(nth(result.approach, 0).geometry).toEqual([
      [6.6785, 51.1786],
      [6.6768301, 51.1788713],
    ]);
  });
  const mapped = () => parseJunctionPoints({ points: [point()] })?.[0] as ReturnType<typeof point>;

  it("reads the bearing at the node nearest the point, splits ramps off, and signs the end distance", () => {
    const result = mapJunctionWays([APPROACH_WAY, RAMP_WAY, REVERSE_WAY], mapped());
    expect(result.approach.map((way) => way.wayId)).toEqual([314653469]);
    const approach = nth(result.approach, 0);
    expect(approach.bearing).toBeGreaterThan(270);
    expect(approach.bearing).toBeLessThan(300);
    expect(approach.endDistanceMeters).toBeGreaterThanOrEqual(0);
    expect(approach.endDistanceMeters).toBeLessThan(5);
    expect(approach.tags).toEqual({ lanes: 5, destinationRefLanes: "A 57|A 57|A 57|A 46|A 46" });
    expect(result.ramps.map((way) => way.wayId)).toEqual([163585518]);
    // The ramp heads north-west out of the split; its far end curves away.
    expect(nth(result.ramps, 0).bearing).toBeGreaterThan(290);
    expect(nth(result.ramps, 0).bearing).toBeLessThan(320);
    expect(nth(result.ramps, 0).startDistanceMeters).toBeLessThan(5);
    expect(nth(result.ramps, 0).endDistanceMeters).toBeLessThan(-50);
    expect(approach.startDistanceMeters).toBeGreaterThan(100);
  });

  it("reverses a oneway=-1 way into travel order before filtering", () => {
    // Drawn against travel, the reverse carriageway reads ~66°; reversed it
    // heads ~246°, which is still 37° off the route and so excluded.
    const asDrawn = mapJunctionWays(
      [{ ...REVERSE_WAY, tags: { ...REVERSE_WAY.tags, oneway: "yes" } }],
      mapped(),
    );
    const reversed = mapJunctionWays([REVERSE_WAY], mapped());
    expect(asDrawn.approach).toEqual([]);
    expect(reversed.approach).toEqual([]);
    // Flipping the drawn direction of a way that then heads the route's way makes it qualify.
    const flipped = mapJunctionWays(
      [
        {
          ...APPROACH_WAY,
          tags: { ...APPROACH_WAY.tags, oneway: "-1" },
          geometry: [...(APPROACH_WAY.geometry ?? [])].reverse(),
        },
      ],
      mapped(),
    );
    expect(flipped.approach).toHaveLength(1);
  });

  it("reports the route on the motorway when a carriageway runs through the split its way", () => {
    expect(mapJunctionWays([APPROACH_WAY], mapped()).onMotorway).toBe(true);
    expect(mapJunctionWays([DOWNSTREAM_WAY], mapped()).onMotorway).toBe(true);
  });

  it("recognizes an untagged trunk carriageway without inventing lane tags", () => {
    const untagged: OverpassWayElement = {
      type: "way",
      id: 55,
      tags: { highway: "trunk", oneway: "yes" },
      geometry: [
        { lat: 51.1786, lon: 6.6785 },
        { lat: 51.1788713, lon: 6.6768301 },
        { lat: 51.1791214, lon: 6.6751203 },
      ],
    };
    const result = mapJunctionWays([untagged], mapped());
    expect(result.onMotorway).toBe(true);
    expect(result.approach).toEqual([]);
  });

  it("returns approach lane counts even without destination or turn tags", () => {
    const result = mapJunctionWays(
      [{ ...APPROACH_WAY, tags: { highway: "motorway", oneway: "yes", lanes: "4" } }],
      mapped(),
    );
    expect(nth(result.approach, 0)?.tags).toEqual({ lanes: 4 });
    expect(result.onMotorway).toBe(true);
  });

  it.each(["4.5", "0", "-2", "unknown"])(
    "does not admit lane-only geometry for invalid count %s",
    (lanes) => {
      const result = mapJunctionWays(
        [{ ...APPROACH_WAY, tags: { highway: "motorway", oneway: "yes", lanes } }],
        mapped(),
      );
      expect(result.approach).toEqual([]);
    },
  );

  it("does not use both directions' lane total on a two-way trunk approach", () => {
    const result = mapJunctionWays(
      [{ ...APPROACH_WAY, tags: { highway: "trunk", lanes: "4" } }],
      mapped(),
    );
    expect(result.approach).toEqual([]);
    expect(result.onMotorway).toBe(true);
  });

  it("does not put an on-ramp's surface street on the motorway", () => {
    // Only the link leaving the split: the road the route arrives on is not
    // a motorway or trunk, so nothing in the result runs through the point.
    expect(mapJunctionWays([RAMP_WAY], mapped()).onMotorway).toBe(false);
  });

  it("ignores a carriageway beside the route or running the other way", () => {
    const shifted = (element: OverpassWayElement, dLat: number): OverpassWayElement => ({
      ...element,
      id: element.id + 1000,
      geometry: element.geometry?.map((node) => node && { lat: node.lat + dLat, lon: node.lon }),
    });
    // ~25 m north: close enough to be matched to this point's trace, not the road.
    expect(mapJunctionWays([shifted(DOWNSTREAM_WAY, 0.000225)], mapped()).onMotorway).toBe(false);
    const oncoming: OverpassWayElement = {
      ...DOWNSTREAM_WAY,
      id: 88,
      geometry: [...(DOWNSTREAM_WAY.geometry ?? [])].reverse(),
    };
    expect(mapJunctionWays([oncoming], mapped()).onMotorway).toBe(false);
  });

  it("keeps the downstream continuation out of the approach set", () => {
    const result = mapJunctionWays([DOWNSTREAM_WAY], mapped());
    expect(result.approach).toEqual([]);
  });

  it("drops ways that were matched by another point's statement", () => {
    const farWay: OverpassWayElement = {
      ...APPROACH_WAY,
      id: 5,
      geometry: [
        { lat: 51.16, lon: 6.7 },
        { lat: 51.1602, lon: 6.699 },
      ],
    };
    const near = mapJunctionWays([APPROACH_WAY, farWay], mapped());
    expect(near.approach.map((way) => way.wayId)).toEqual([314653469]);
    const far = mapJunctionWays(
      [APPROACH_WAY, farWay],
      parseJunctionPoints({ points: [farPoint()] })?.[0] as ReturnType<typeof point>,
    );
    expect(far.approach.map((way) => way.wayId)).toEqual([5]);
  });
});

describe("POST /navigation/junctions", () => {
  function environment() {
    const store = new Map<string, unknown>();
    const cache = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: unknown) => {
        store.set(key, value);
      }),
    };
    const env = createRoutingHandlerEnvironment({
      routingProviders: [],
      contextOverrides: { cache: cache as never },
    });
    return { env, cache, store };
  }

  it("returns 400 for an invalid body", async () => {
    const { env } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/junctions")({ body: { points: [] }, query: {} }, reply);
    expect(reply.code).toBe(400);
  });

  it("answers one junction per input point from a single Overpass query, without Cache-Control", async () => {
    overpassQuerySafe.mockResolvedValue({ elements: [APPROACH_WAY, RAMP_WAY] });
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/junctions")(
      { body: { points: [point(), farPoint()] }, query: {} },
      reply,
    );
    expect(reply.code).toBe(200);
    const body = reply.body as {
      junctions: { index: number; approach: unknown[]; ramps: unknown[] }[];
    };
    expect(body.junctions.map((j) => j.index)).toEqual([0, 1]);
    expect(nth(body.junctions, 0).approach).toHaveLength(1);
    expect(nth(body.junctions, 0).ramps).toHaveLength(1);
    expect(nth(body.junctions, 1).approach).toEqual([]);
    expect(overpassQuerySafe).toHaveBeenCalledTimes(1);
    expect((String(nth(overpassQuerySafe.mock.calls, 0)[0]).match(/around:/g) ?? []).length).toBe(
      2,
    );
    expect(cache.set).toHaveBeenCalledTimes(2);
    expect(reply.header).not.toHaveBeenCalled();
  });

  it("marks the points unavailable when Overpass fails and caches nothing", async () => {
    overpassQuerySafe.mockResolvedValue(null);
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/junctions")(
      { body: { points: [point()] }, query: {} },
      reply,
    );
    expect(reply.code).toBe(200);
    // Without OSM there is no evidence either way, so no candidate is promoted,
    // and the client is told to ask again rather than settle on "nothing".
    expect(reply.body).toEqual({
      junctions: [{ index: 0, approach: [], ramps: [], onMotorway: false, unavailable: true }],
    });
    expect(cache.set).not.toHaveBeenCalled();
    expect(reply.header).not.toHaveBeenCalled();
  });

  it("treats an Overpass runtime error reported with a 200 as no answer, and caches nothing", async () => {
    overpassQuerySafe.mockResolvedValue({
      elements: [APPROACH_WAY],
      remark: 'runtime error: Query timed out in "query" at line 1 after 26 seconds.',
    });
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/junctions")(
      { body: { points: [point()] }, query: {} },
      reply,
    );
    expect(reply.body).toEqual({
      junctions: [{ index: 0, approach: [], ramps: [], onMotorway: false, unavailable: true }],
    });
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("answers but does not cache an answer from an engine holding only part of the area", async () => {
    overpassQuerySafe.mockResolvedValue({ elements: [APPROACH_WAY], partial: "area" });
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/junctions")(
      { body: { points: [point()] }, query: {} },
      reply,
    );
    const body = reply.body as { junctions: { approach: unknown[] }[] };
    expect(nth(body.junctions, 0).approach).toHaveLength(1);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("queries only the points that are not cached yet", async () => {
    overpassQuerySafe.mockResolvedValue({ elements: [APPROACH_WAY] });
    const { env } = environment();
    const handler = env.getHandler("/navigation/junctions");
    await handler({ body: { points: [point()] }, query: {} }, createRoutingTestReply());
    expect(overpassQuerySafe).toHaveBeenCalledTimes(1);

    overpassQuerySafe.mockClear();
    const reply = createRoutingTestReply();
    await handler({ body: { points: [point(), farPoint()] }, query: {} }, reply);
    expect(overpassQuerySafe).toHaveBeenCalledTimes(1);
    const query = String(nth(overpassQuerySafe.mock.calls, 0)[0]);
    expect((query.match(/around:/g) ?? []).length).toBe(1);
    const [farLng, farLat] = nth(FAR_TRACE, 0);
    expect(query).toContain(`${farLat},${farLng}`);
    const body = reply.body as { junctions: { approach: unknown[] }[] };
    expect(nth(body.junctions, 0).approach).toHaveLength(1);

    overpassQuerySafe.mockClear();
    await handler({ body: { points: [point(), farPoint()] }, query: {} }, createRoutingTestReply());
    expect(overpassQuerySafe).not.toHaveBeenCalled();
  });
});

describe("connected outgoing roads at Kreuz Holz", () => {
  it("includes the continuing motorway and the routed ramp at their shared OSM node", () => {
    const result = mapJunctionWays(
      holz.osmTopology as unknown as OverpassWayElement[],
      holzLookupPoint,
    );
    expect(result.outgoing?.map((way) => way.wayId).sort()).toEqual([168452743, 971245022]);
    expect(result.outgoing?.find((way) => way.wayId === 971245022)?.tags.destination).toBe(
      "Heinsberg;Venlo;Mönchengladbach",
    );
  });

  it("rejects a nearby road with a different start node, even at the same coordinates", () => {
    const adjacent = {
      ...nth(holz.osmTopology, 2),
      id: 987,
      nodes: [999, ...nth(holz.osmTopology, 2).nodes.slice(1)],
    };
    const result = mapJunctionWays(
      [...holz.osmTopology, adjacent] as unknown as OverpassWayElement[],
      holzLookupPoint,
    );
    expect(result.outgoing?.some((way) => way.wayId === 987)).toBe(false);
  });

  it("uses travel node order for a reversed one-way outgoing road", () => {
    const forward = nth(holz.osmTopology, 2);
    const reverse = {
      ...forward,
      tags: { ...forward.tags, oneway: "-1" },
      nodes: [...forward.nodes].reverse(),
      geometry: [...forward.geometry].reverse(),
    };
    const result = mapJunctionWays(
      [holz.osmTopology[0], holz.osmTopology[1], reverse] as unknown as OverpassWayElement[],
      holzLookupPoint,
    );
    expect(result.outgoing?.map((way) => way.wayId).sort()).toEqual([168452743, 971245022]);
  });
});

it("binds outgoing topology to its approach way and rejects incomplete node arrays", () => {
  const elements = holz.osmTopology as unknown as OverpassWayElement[];
  const result = mapJunctionWays(elements, holzLookupPoint);
  expect(result.outgoingApproachWayId).toBe(971245021);
  const malformed = elements.map((entry) =>
    entry.id === 971245022 ? { ...entry, nodes: entry.nodes?.slice(0, 1) } : entry,
  );
  expect(
    mapJunctionWays(malformed, holzLookupPoint).outgoing?.some((road) => road.wayId === 971245022),
  ).toBe(false);
});

// Unmodified origin/main reference implementation for differential parity tests.
function mapJunctionWaysReference(
  elements: OverpassWayElement[],
  target: JunctionLookupPoint,
): Omit<JunctionLookupResult, "index"> {
  const TRACE_MATCH_METERS = 60;
  const APPROACH_BEARING_TOLERANCE_DEG = 35;
  const APPROACH_MAX_UPSTREAM_METERS = 450;
  const END_ON_POINT_METERS = 5;
  const ON_CARRIAGEWAY_METERS = 10;
  const LANE_TAG = /^(destination|turn)(:|$)/;

  const laneTags = (tags: Record<string, string>): OsmLaneTags => {
    const lanes = Number(tags.lanes);
    const oneWay =
      ["yes", "1", "true", "-1"].includes(tags.oneway ?? "") ||
      (tags.oneway === undefined && ["motorway", "motorway_link"].includes(tags.highway ?? ""));
    return {
      ...(oneWay && Number.isInteger(lanes) && lanes > 0 ? { lanes } : {}),
      ...(tags["turn:lanes"] ? { turnLanes: tags["turn:lanes"] } : {}),
      ...(tags["destination:lanes"] ? { destinationLanes: tags["destination:lanes"] } : {}),
      ...(tags["destination:ref:lanes"]
        ? { destinationRefLanes: tags["destination:ref:lanes"] }
        : {}),
      ...(tags["destination:symbol:lanes"]
        ? { destinationSymbolLanes: tags["destination:symbol:lanes"] }
        : {}),
      ...(tags["destination:colour:lanes"]
        ? { destinationColourLanes: tags["destination:colour:lanes"] }
        : {}),
      ...(tags.destination ? { destination: tags.destination } : {}),
      ...(tags["destination:ref"] ? { destinationRef: tags["destination:ref"] } : {}),
      ...(tags["destination:symbol"] ? { destinationSymbol: tags["destination:symbol"] } : {}),
      ...(tags["destination:int_ref"] ? { destinationInt: tags["destination:int_ref"] } : {}),
      ...(tags["junction:ref"] ? { junctionRef: tags["junction:ref"] } : {}),
    };
  };

  const distanceToPolyline = (node: LngLat, polyline: LngLat[]): number => {
    const metresPerDegLng = 111_320 * Math.cos((node[1] * Math.PI) / 180);
    const toLocal = ([lng, lat]: LngLat): [number, number] => [
      (lng - node[0]) * metresPerDegLng,
      (lat - node[1]) * 111_320,
    ];
    let best = Number.POSITIVE_INFINITY;
    for (const [i, b] of polyline.entries()) {
      const a = polyline[i - 1];
      if (!a) continue;
      const [ax, ay] = toLocal(a);
      const [bx, by] = toLocal(b);
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSq = dx * dx + dy * dy;
      const t = lengthSq === 0 ? 0 : Math.min(Math.max(-(ax * dx + ay * dy) / lengthSq, 0), 1);
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    return best;
  };

  const mapWay = (element: OverpassWayElement): JunctionWay | null => {
    if (
      !element.geometry ||
      element.geometry.length < 2 ||
      !element.geometry.every((n) => n !== null)
    ) {
      return null;
    }
    const tags = element.tags ?? {};
    const nodes = element.geometry.map((n) => [n.lon, n.lat] as LngLat);
    if (tags.oneway === "-1") nodes.reverse();
    const centre: LngLat = [target.lng, target.lat];
    let nearest = 0;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const [i, n] of nodes.entries()) {
      const distance = haversineDistance(n, centre);
      if (distance < nearestDistance) {
        nearest = i;
        nearestDistance = distance;
      }
    }
    const wayNode = `node of way ${element.id}`;
    const bearing =
      nearest === nodes.length - 1
        ? bearingBetween(itemAt(nodes, nearest - 1, wayNode), itemAt(nodes, nearest, wayNode))
        : bearingBetween(itemAt(nodes, nearest, wayNode), itemAt(nodes, nearest + 1, wayNode));
    const end = itemAt(nodes, nodes.length - 1, wayNode);
    const endDistance = haversineDistance(end, centre);
    const endBearing = bearingBetween(itemAt(nodes, nodes.length - 2, wayNode), end);
    const leadsIn =
      endDistance < END_ON_POINT_METERS ||
      angularDifference(bearingBetween(end, centre), endBearing) <= 90;
    const localSegments = nodes.flatMap((n, i) => {
      const next = nodes[i + 1];
      return next && distanceToPolyline(centre, [n, next]) <= 500 ? [i, i + 1] : [];
    });
    const first = localSegments[0] ?? 0;
    const last = localSegments.at(-1) ?? nodes.length - 1;
    const local = nodes.slice(first, last + 1);
    const geometry =
      local.length <= 128
        ? local
        : Array.from({ length: 128 }, (_, i) =>
            itemAt(nodes, first + Math.round((i * (local.length - 1)) / 127), wayNode),
          );
    return {
      wayId: element.id,
      highway: tags.highway ?? "",
      ...(tags.ref ? { ref: tags.ref } : {}),
      ...(tags.name ? { name: tags.name } : {}),
      bearing,
      endDistanceMeters: leadsIn ? endDistance : -endDistance,
      startDistanceMeters: haversineDistance(itemAt(nodes, 0, wayNode), centre),
      tags: laneTags(tags),
      geometry,
    };
  };

  const centre: LngLat = [target.lng, target.lat];
  const matched = elements.flatMap((element) => {
    if (element.type !== "way" || !element.geometry || !element.geometry.every((n) => n !== null)) {
      return [];
    }
    const nearTrace = element.geometry.some(
      (n) => distanceToPolyline([n.lon, n.lat], target.trace) <= TRACE_MATCH_METERS,
    );
    if (!nearTrace) return [];
    const way = mapWay(element);
    if (!way) return [];
    const tagged = Object.keys(element.tags ?? {}).some((key) => LANE_TAG.test(key));
    const nodes = element.geometry.map((n) => [n.lon, n.lat] as LngLat);
    if (element.tags?.oneway === "-1") nodes.reverse();
    const nodeIds =
      Array.isArray(element.nodes) &&
      element.nodes.length === nodes.length &&
      element.nodes.every((id) => Number.isSafeInteger(id) && id > 0)
        ? [...element.nodes]
        : [];
    if (element.tags?.oneway === "-1") nodeIds.reverse();
    return [{ way, tagged, nodeIds, pointDistance: distanceToPolyline(centre, nodes) }];
  });
  const carriageways = matched.filter(
    ({ way, pointDistance }) =>
      !way.highway.includes("_link") &&
      pointDistance <= ON_CARRIAGEWAY_METERS &&
      angularDifference(way.bearing, target.bearing) <= APPROACH_BEARING_TOLERANCE_DEG,
  );
  const onMotorway = carriageways.length > 0;
  const laneWays = matched
    .filter(
      ({ way, tagged }) =>
        tagged || (!way.highway.includes("_link") && way.tags.lanes !== undefined),
    )
    .map((entry) => entry.way);
  const approach = laneWays.filter(
    (way) =>
      !way.highway.includes("_link") &&
      angularDifference(way.bearing, target.bearing) <= APPROACH_BEARING_TOLERANCE_DEG &&
      way.endDistanceMeters >= 0 &&
      way.endDistanceMeters <= APPROACH_MAX_UPSTREAM_METERS,
  );
  const ramps = laneWays.filter((way) => way.highway.includes("_link"));
  const nearestApproach = [...approach].sort(
    (a, b) => a.endDistanceMeters - b.endDistanceMeters,
  )[0];
  const splitNode = matched.find(({ way }) => way.wayId === nearestApproach?.wayId)?.nodeIds.at(-1);
  const outgoing =
    splitNode === undefined
      ? []
      : matched
          .filter(
            ({ way, nodeIds }) => nodeIds[0] === splitNode && way.wayId !== nearestApproach?.wayId,
          )
          .map(({ way }) => way);
  return {
    approach,
    ramps,
    onMotorway,
    ...(outgoing.length > 0 ? { outgoing, outgoingApproachWayId: nearestApproach?.wayId } : {}),
  };
}

describe("mapJunctionWays differential parity", () => {
  it("matches reference across 40 shared decision points, boundary distances, polar, antimeridian, and wide ways", () => {
    const decisionPoints: JunctionLookupPoint[] = Array.from({ length: 40 }, (_, i) => {
      const baseLng = 6.5 + i * 0.05;
      const baseLat = 50.5 + (i % 8) * 0.04;
      const trace: LngLat[] = Array.from(
        { length: 6 },
        (_, k) => [baseLng - (5 - k) * 0.0005, baseLat] as LngLat,
      );
      return { lng: baseLng, lat: baseLat, bearing: 90, trace };
    });

    const elements: OverpassWayElement[] = [];
    let id = 10_000;
    for (const [pIdx, p] of decisionPoints.entries()) {
      const splitNodeId = 500_000 + pIdx * 10;
      // Approach way with 160 nodes (> 128 downsampling path).
      elements.push({
        type: "way",
        id: id++,
        tags: {
          highway: "motorway",
          oneway: pIdx % 3 === 0 ? "-1" : "yes",
          lanes: "3",
          "turn:lanes": "none|none|slight_right",
        },
        nodes: Array.from({ length: 160 }, (_, k) =>
          pIdx % 3 === 0 ? splitNodeId - k : splitNodeId - 159 + k,
        ),
        geometry: Array.from({ length: 160 }, (_, k) => {
          const frac = pIdx % 3 === 0 ? k / 159 : 1 - k / 159;
          return { lat: p.lat, lon: p.lng - frac * 0.004 };
        }),
      });
      // Ramp connected at splitNodeId.
      elements.push({
        type: "way",
        id: id++,
        tags: { highway: "motorway_link", oneway: "yes", destination: `Exit ${pIdx}` },
        nodes: [splitNodeId, splitNodeId + 1, splitNodeId + 2],
        geometry: [
          { lat: p.lat, lon: p.lng },
          { lat: p.lat - 0.0002, lon: p.lng + 0.0008 },
          { lat: p.lat - 0.0006, lon: p.lng + 0.0018 },
        ],
      });
      // Boundary way ~59 m and ~61 m north of trace.
      elements.push({
        type: "way",
        id: id++,
        tags: { highway: "trunk", oneway: "yes", lanes: "2" },
        geometry: [
          { lat: p.lat + 59 / 111_320, lon: p.lng - 0.001 },
          { lat: p.lat + 59 / 111_320, lon: p.lng },
        ],
      });
      elements.push({
        type: "way",
        id: id++,
        tags: { highway: "trunk", oneway: "yes", lanes: "2" },
        geometry: [
          { lat: p.lat + 61 / 111_320, lon: p.lng - 0.001 },
          { lat: p.lat + 61 / 111_320, lon: p.lng },
        ],
      });
    }
    // Wide way (> 64 cells -> overflow), clipped way, node element, polar way, antimeridian way, NaN way.
    elements.push(
      {
        type: "way",
        id: id++,
        tags: { highway: "motorway", oneway: "yes", lanes: "2" },
        geometry: [
          { lat: 50.5, lon: 6.49 },
          { lat: 50.5, lon: 6.5 },
          { lat: 50.9, lon: 7.5 },
        ],
      },
      {
        type: "way",
        id: id++,
        tags: { highway: "motorway", oneway: "yes", lanes: "2" },
        geometry: [{ lat: 50.5, lon: 6.5 }, null],
      },
      { type: "node", id: id++ },
      {
        type: "way",
        id: id++,
        tags: { highway: "motorway", oneway: "yes", lanes: "2" },
        geometry: [
          { lat: 88.5, lon: 10.0 },
          { lat: 88.5, lon: 10.002 },
        ],
      },
      {
        type: "way",
        id: id++,
        tags: { highway: "motorway", oneway: "yes", lanes: "2" },
        geometry: [
          { lat: 10.0, lon: 179.995 },
          { lat: 10.0, lon: 179.998 },
        ],
      },
      {
        type: "way",
        id: id++,
        tags: { highway: "motorway", oneway: "yes", lanes: "2" },
        geometry: [
          { lat: Number.NaN, lon: 6.5 },
          { lat: 50.5, lon: 6.5 },
        ],
      },
    );

    const extraPoints: JunctionLookupPoint[] = [
      {
        lng: 10.002,
        lat: 88.5,
        bearing: 90,
        trace: [
          [10.0, 88.5],
          [10.002, 88.5],
        ],
      },
      {
        lng: 179.998,
        lat: 10.0,
        bearing: 90,
        trace: [
          [179.995, 10.0],
          [179.998, 10.0],
        ],
      },
      { lng: 6.5, lat: 50.5, bearing: 90, trace: [[6.5, 50.5]] },
    ];

    const mapPoint = createJunctionMapper(elements);
    let mismatches = 0;
    for (const p of [...decisionPoints, ...extraPoints]) {
      const expected = mapJunctionWaysReference(elements, p);
      const actual = mapPoint(p);
      try {
        expect(actual).toEqual(expected);
      } catch {
        mismatches++;
      }
    }
    expect(mismatches).toBe(0);
  });

  it("handles in-place elements mutation and returns caller-isolated geometry", () => {
    const mutable: OverpassWayElement[] = [APPROACH_WAY];
    const target = parseJunctionPoints({ points: [point()] })?.[0] as JunctionLookupPoint;

    const mapPoint = createJunctionMapper(mutable);
    const first = mapPoint(target);
    expect(first).toEqual(mapJunctionWaysReference(mutable, target));

    // Mutate returned geometry and verify subsequent call is unaffected.
    const firstCoord = nth(nth(first.approach, 0).geometry ?? [], 0);
    firstCoord[0] = -999;
    const second = mapPoint(target);
    expect(second).toEqual(mapJunctionWaysReference(mutable, target));

    // Reuse the same input array after appending and replacing ways.
    mutable.push(RAMP_WAY);
    expect(mapJunctionWays(mutable, target)).toEqual(mapJunctionWaysReference(mutable, target));
    mutable[0] = DOWNSTREAM_WAY;
    expect(mapJunctionWays(mutable, target)).toEqual(mapJunctionWaysReference(mutable, target));
  });
});
