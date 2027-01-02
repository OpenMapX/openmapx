import type { RoutingOptions } from "@openmapx/core";
import { RouteTooFarError } from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import borderFixture from "./__fixtures__/nong-khai-vientiane-border.json";
import { valhallaHarness } from "./__tests__/valhalla-http.js";
import { drivingSideIn } from "./driving-side.js";
import {
  buildCostingOptions,
  buildExclusions,
  buildLocations,
  buildTrafficRequestExtras,
  TRACE_ATTRIBUTE_FILTER,
  transformTraceEdge,
  transformTrip,
  valhallaLanes,
  valhallaManeuverType,
  valhallaSign,
} from "./provider.js";

const valhalla = valhallaHarness();

describe("valhallaManeuverType", () => {
  // Every documented Valhalla maneuver.type (0-43) → normalized { type, modifier }.
  // https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/
  const cases: Array<[number, { type: string; modifier?: string }]> = [
    [0, { type: "turn", modifier: "straight" }], // kNone
    [1, { type: "depart" }], // kStart
    [2, { type: "depart" }], // kStartRight
    [3, { type: "depart" }], // kStartLeft
    [4, { type: "arrive" }], // kDestination
    [5, { type: "arrive", modifier: "right" }], // kDestinationRight
    [6, { type: "arrive", modifier: "left" }], // kDestinationLeft
    [7, { type: "turn", modifier: "straight" }], // kBecomes
    [8, { type: "turn", modifier: "straight" }], // kContinue
    [9, { type: "turn", modifier: "slight right" }], // kSlightRight
    [10, { type: "turn", modifier: "right" }], // kRight
    [11, { type: "turn", modifier: "sharp right" }], // kSharpRight
    [12, { type: "turn", modifier: "uturn" }], // kUturnRight
    [13, { type: "turn", modifier: "uturn" }], // kUturnLeft
    [14, { type: "turn", modifier: "sharp left" }], // kSharpLeft
    [15, { type: "turn", modifier: "left" }], // kLeft
    [16, { type: "turn", modifier: "slight left" }], // kSlightLeft
    [17, { type: "turn", modifier: "straight" }], // kRampStraight
    [18, { type: "fork", modifier: "right" }], // kRampRight
    [19, { type: "fork", modifier: "left" }], // kRampLeft
    [20, { type: "fork", modifier: "right" }], // kExitRight
    [21, { type: "fork", modifier: "left" }], // kExitLeft
    [22, { type: "keep", modifier: "straight" }], // kStayStraight
    [23, { type: "keep", modifier: "right" }], // kStayRight
    [24, { type: "keep", modifier: "left" }], // kStayLeft
    [25, { type: "merge" }], // kMerge
    [26, { type: "roundabout" }], // kRoundaboutEnter
    [27, { type: "exit roundabout" }], // kRoundaboutExit
    [28, { type: "turn", modifier: "straight" }], // kFerryEnter
    [29, { type: "turn", modifier: "straight" }], // kFerryExit
    [30, { type: "turn", modifier: "straight" }], // kTransit
    [36, { type: "turn", modifier: "straight" }], // kPostTransitConnectionDestination
    [37, { type: "merge" }], // kMergeRight
    [38, { type: "merge" }], // kMergeLeft
    [39, { type: "elevator" }], // kElevatorEnter
    [40, { type: "stairs" }], // kStepsEnter
    [41, { type: "stairs" }], // kEscalatorEnter
    [43, { type: "turn", modifier: "straight" }], // kBuildingExit
  ];

  it.each(cases)("maps Valhalla maneuver.type %i", (input, expected) => {
    expect(valhallaManeuverType(input)).toEqual(expected);
  });

  it("falls back to turn/straight for unknown enums", () => {
    expect(valhallaManeuverType(999)).toEqual({ type: "turn", modifier: "straight" });
  });
});

describe("transformTraceEdge", () => {
  it("maps speed_limit (km/h) to speedLimit and length to metres", () => {
    const edge = transformTraceEdge({
      way_id: 12345,
      length: 0.5, // km
      speed: 48,
      speed_limit: 50,
      surface: "paved_smooth",
      names: ["Friedrichstraße"],
      begin_shape_index: 0,
      end_shape_index: 3,
    });
    expect(edge.speedLimit).toBe(50);
    expect(edge.speed).toBe(48);
    expect(edge.length).toBe(500);
    expect(edge.wayId).toBe(12345);
  });

  it("passes through a missing speed_limit as undefined", () => {
    const edge = transformTraceEdge({ length: 0.1 });
    expect(edge.speedLimit).toBeUndefined();
  });

  it("maps end_node.traffic_signal to endNodeTrafficSignal", () => {
    const signal = transformTraceEdge({ length: 0.1, end_node: { traffic_signal: true } });
    expect(signal.endNodeTrafficSignal).toBe(true);

    const plain = transformTraceEdge({ length: 0.1 });
    expect(plain.endNodeTrafficSignal).toBeUndefined();
  });

  it("resolves the end node's country through the admins list", () => {
    // A trace from Eindhoven to Düsseldorf: the Dutch admins come first.
    const admins = [{ country_code: "NL" }, { country_code: "NL" }, { country_code: "de" }];
    expect(
      transformTraceEdge({ length: 0.1, end_node: { admin_index: 2 } }, admins).endNodeCountryCode,
    ).toBe("DE");
    expect(
      transformTraceEdge({ length: 0.1, end_node: { admin_index: 7 } }, admins).endNodeCountryCode,
    ).toBeUndefined();
    expect(transformTraceEdge({ length: 0.1 }, admins).endNodeCountryCode).toBeUndefined();
  });
});

describe("valhallaLanes", () => {
  it("distinguishes initially usable lanes from preferred lanes requiring no later change", () => {
    const result = valhallaLanes({
      type: 24,
      instruction: "",
      length: 0,
      time: 0,
      begin_shape_index: 0,
      end_shape_index: 0,
      lanes: [
        { directions: 10, valid: 8, active: 0 },
        { directions: 10, valid: 8, active: 8 },
      ],
    });
    expect(result).toEqual([
      { indications: ["through", "left"], valid: true, preferred: false, active: "left" },
      { indications: ["through", "left"], valid: true, preferred: true, active: "left" },
    ]);
  });
  it("preserves omitted zero flags in a maneuver with reported active lanes", () => {
    const lanes = valhallaLanes({
      type: 24,
      instruction: "",
      length: 0,
      time: 0,
      begin_shape_index: 0,
      end_shape_index: 0,
      lanes: [{ directions: 32, active: 32 }, { directions: 96, valid: 32 }, { directions: 64 }],
    });
    expect(lanes).toEqual([
      { indications: ["slight_right"], valid: true, preferred: true, active: "slight_right" },
      {
        indications: ["slight_right", "right"],
        valid: true,
        preferred: false,
        active: "slight_right",
      },
      { indications: ["right"], valid: false, preferred: false },
    ]);
  });
  it("leaves a direction-only maneuver without reported flags unknown", () => {
    const lanes = valhallaLanes({
      type: 24,
      instruction: "",
      length: 0,
      time: 0,
      begin_shape_index: 0,
      end_shape_index: 0,
      lanes: [{ directions: 2 }, { directions: 64 }],
    });
    expect(lanes).toHaveLength(2);
    expect(lanes?.every((lane) => lane.valid === undefined && lane.preferred === undefined)).toBe(
      true,
    );
  });
  it("returns undefined when the maneuver carries no lanes", () => {
    expect(
      valhallaLanes({
        type: 10,
        instruction: "",
        length: 0,
        time: 0,
        begin_shape_index: 0,
        end_shape_index: 0,
      }),
    ).toBeUndefined();
  });

  it("decodes current Valhalla direction and active bitmasks", () => {
    const lanes = valhallaLanes({
      type: 24,
      instruction: "Keep left",
      length: 0,
      time: 0,
      begin_shape_index: 0,
      end_shape_index: 0,
      lanes: [
        { directions: 10, valid: 8, active: 8 }, // through + left; left active
        { directions: 64, valid: 0, active: 0 },
      ],
    });
    expect(lanes).toEqual([
      { indications: ["through", "left"], valid: true, preferred: true, active: "left" },
      { indications: ["right"], valid: false, preferred: false },
    ]);
  });
});

describe("TRACE_ATTRIBUTE_FILTER", () => {
  it("requests the node.traffic_signal attribute", () => {
    expect(TRACE_ATTRIBUTE_FILTER).toContain("node.traffic_signal");
  });

  it("requests each node's country", () => {
    expect(TRACE_ATTRIBUTE_FILTER).toContain("node.admin_index");
    expect(TRACE_ATTRIBUTE_FILTER).toContain("admin.country_code");
  });
});

describe("valhallaSign", () => {
  it("returns undefined when there is no sign", () => {
    expect(valhallaSign(undefined)).toBeUndefined();
  });

  it("maps exit number / branch / toward / name elements to text arrays", () => {
    expect(
      valhallaSign({
        exit_number_elements: [{ text: "21" }, { text: "21A" }],
        exit_branch_elements: [{ text: "A 57" }],
        exit_toward_elements: [{ text: "Köln" }, { text: "Bonn" }],
        exit_name_elements: [{ text: "Aéroport" }],
      }),
    ).toEqual({
      exitNumbers: ["21", "21A"],
      exitBranches: ["A 57"],
      exitToward: ["Köln", "Bonn"],
      exitNames: ["Aéroport"],
    });
  });

  it("omits empty element groups and returns undefined when all are empty", () => {
    expect(valhallaSign({ exit_number_elements: [] })).toBeUndefined();
    expect(valhallaSign({ exit_toward_elements: [{ text: "Köln" }] })).toEqual({
      exitToward: ["Köln"],
    });
  });
});

describe("transformTrip motorway and ferry flags and bearings", () => {
  // Minimal two-maneuver trip shaped like the live A57 approach: a motorway
  // start maneuver flagged `highway`, then an unflagged exit maneuver (the
  // serializer writes `highway` only when true and omits it on ramps).
  const trip = {
    summary: { length: 2, time: 120 },
    legs: [
      {
        shape: "_p~iF~ps|U",
        summary: { length: 2, time: 120 },
        maneuvers: [
          {
            type: 2,
            instruction: "Drive northwest.",
            length: 1,
            time: 60,
            begin_shape_index: 0,
            end_shape_index: 1,
            highway: true,
            bearing_after: 298,
          },
          {
            type: 20,
            instruction: "Take the exit toward Neuss-Zentrum.",
            length: 1,
            time: 60,
            begin_shape_index: 1,
            end_shape_index: 2,
            bearing_before: 283,
            bearing_after: 300,
          },
        ],
      },
    ],
  };

  it("maps highway and bearings on the motorway maneuver", () => {
    const step = nth(transformTrip(trip, "driving").steps, 0);
    expect(step.motorway).toBe(true);
    expect(step.bearingBefore).toBeUndefined();
    expect(step.bearingAfter).toBe(298);
  });

  it("keeps the exit maneuver unflagged and carries its bearings", () => {
    const step = nth(transformTrip(trip, "driving").steps, 1);
    expect(step.motorway).toBeUndefined();
    expect(step.bearingBefore).toBe(283);
    expect(step.bearingAfter).toBe(300);
  });

  it("marks a crossing by ferry, also as the start of a route planned aboard", () => {
    const [leg] = trip.legs;
    const [start, exit] = leg?.maneuvers ?? [];
    const aboard = { ...trip, legs: [{ ...leg, maneuvers: [{ ...start, ferry: true }, exit] }] };
    const { steps } = transformTrip(aboard as never, "driving");
    expect(steps.map((step) => step.ferry)).toEqual([true, undefined]);
  });
});

describe("transformTrip driving side", () => {
  type Trip = Parameters<typeof transformTrip>[0];
  const border = borderFixture.trip as unknown as Trip;

  it("names the side traffic keeps to on each step, from the country it starts in", () => {
    // Over the Friendship Bridge: Thailand drives on the left, Laos on the right.
    const steps = transformTrip(border, "driving").steps;
    const crossing = border.legs[0]?.maneuvers.findIndex((m) => m.begin_shape_index >= 118) ?? -1;
    expect(crossing).toBeGreaterThan(0);
    expect(steps.slice(0, crossing).every((step) => step.drivingSide === "left")).toBe(true);
    expect(steps.slice(crossing).every((step) => step.drivingSide === "right")).toBe(true);
    // The roundabouts in Vientiane are circled counter-clockwise.
    expect(
      steps.filter((s) => s.maneuver?.type === "roundabout").map((s) => s.drivingSide),
    ).toEqual(["right", "right"]);
  });

  it("leaves the side unknown where Valhalla names no country", () => {
    const leg = border.legs[0] as Trip["legs"][number];
    const withoutAdmins = {
      ...border,
      legs: [{ ...leg, summary: { length: leg.summary.length, time: leg.summary.time } }],
    } as Trip;
    expect(
      transformTrip(withoutAdmins, "driving").steps.every((s) => s.drivingSide === undefined),
    ).toBe(true);
  });

  it("reads one country without crossings for the whole leg", () => {
    const leg = border.legs[0] as Trip["legs"][number];
    const japan = {
      ...border,
      legs: [
        {
          ...leg,
          summary: { ...leg.summary, admins: [{ country_code: "jp" }], admin_crossings: [] },
        },
      ],
    } as Trip;
    expect(transformTrip(japan, "driving").steps.every((s) => s.drivingSide === "left")).toBe(true);
  });
});

describe("drivingSideIn", () => {
  it.each([
    ["GB", "left"],
    ["IE", "left"],
    ["JP", "left"],
    ["AU", "left"],
    ["IN", "left"],
    ["ZA", "left"],
    ["VI", "left"],
    ["DE", "right"],
    ["US", "right"],
    ["GI", "right"],
    ["LA", "right"],
  ] as const)("%s drives on the %s", (country, side) => {
    expect(drivingSideIn(country)).toBe(side);
  });

  it("knows nothing without a country", () => {
    expect(drivingSideIn(undefined)).toBeUndefined();
    expect(drivingSideIn("")).toBeUndefined();
  });
});

describe("buildCostingOptions", () => {
  const defaultSpeedTypes = { speed_types: [] };

  it("uses trekking surface preferences and base street speeds for cycling", () => {
    expect(buildCostingOptions({}, "bicycle")).toEqual({
      avoid_bad_surfaces: 0.5,
      ...defaultSpeedTypes,
    });
  });

  it("sets use_tolls=0 when avoidTolls is set", () => {
    expect(buildCostingOptions({ avoidTolls: true }, "bicycle")).toEqual({
      use_tolls: 0,
      avoid_bad_surfaces: 0.5,
      ...defaultSpeedTypes,
    });
  });

  it("maps every avoid flag to its Valhalla costing knob", () => {
    expect(
      buildCostingOptions({ avoidHighways: true, avoidTolls: true, avoidFerries: true }, "bicycle"),
    ).toEqual({
      use_highways: 0,
      use_tolls: 0,
      use_ferry: 0,
      avoid_bad_surfaces: 0.5,
      ...defaultSpeedTypes,
    });
  });

  it("adds a maneuver penalty for motorised costings only", () => {
    expect(buildCostingOptions({}, "auto")).toEqual({
      maneuver_penalty: 10,
      ...defaultSpeedTypes,
    });
    expect(buildCostingOptions({}, "motorcycle")).toEqual({
      maneuver_penalty: 10,
      ...defaultSpeedTypes,
    });
    expect(buildCostingOptions({}, "pedestrian")).toEqual(defaultSpeedTypes);
  });

  it("permits only current traffic on top of base street speeds", () => {
    expect(
      buildCostingOptions({ useLiveTraffic: true } as RoutingOptions, "auto").speed_types,
    ).toEqual(["current"]);
  });
});

describe("buildExclusions", () => {
  it("returns empty object when no exclusion options are set", () => {
    expect(buildExclusions({})).toEqual({});
  });

  it("omits exclude_locations when the array is empty", () => {
    expect(buildExclusions({ excludeLocations: [] })).toEqual({});
  });

  it("converts excludeLocations tuples to {lon,lat} objects", () => {
    expect(buildExclusions({ excludeLocations: [[5.1, 52.1]] })).toEqual({
      exclude_locations: [{ lon: 5.1, lat: 52.1 }],
    });
  });

  it("sends directed exclusions with their heading and a tolerance", () => {
    expect(
      buildExclusions({
        excludeLocations: [[5.1, 52.1]],
        directedExclusions: [{ point: [5.2, 52.2], heading: 90 }],
      }),
    ).toEqual({
      exclude_locations: [
        { lon: 5.1, lat: 52.1 },
        { lon: 5.2, lat: 52.2, heading: 90, heading_tolerance: 45 },
      ],
    });
  });

  it("keeps every directed exclusion and trims undirected points to the remaining budget", () => {
    const directed = Array.from({ length: 40 }, (_, i) => ({
      point: [5 + i / 1000, 52] as [number, number],
      heading: 0,
    }));
    const points = Array.from({ length: 20 }, (_, i) => [6 + i / 1000, 52] as [number, number]);
    const out = buildExclusions({ excludeLocations: points, directedExclusions: directed });
    expect(out.exclude_locations).toHaveLength(45);
    expect(out.exclude_locations?.filter((l) => l.heading !== undefined)).toHaveLength(40);
  });

  it("refuses more directed exclusions than the engine accepts, or an invalid heading", () => {
    const point: [number, number] = [5, 52];
    expect(() =>
      buildExclusions({
        directedExclusions: Array.from({ length: 46 }, () => ({ point, heading: 0 })),
      }),
    ).toThrow(/directed points/);
    expect(() => buildExclusions({ directedExclusions: [{ point, heading: 360 }] })).toThrow(
      /heading/,
    );
  });

  it("converts excludePolygons rings preserving [lon,lat] order", () => {
    const ring: [number, number][] = [
      [5, 52],
      [5.1, 52],
      [5.1, 52.1],
      [5, 52],
    ];
    expect(buildExclusions({ excludePolygons: [ring] })).toEqual({
      exclude_polygons: [ring],
    });
  });

  it("omits exclude_polygons when the array is empty", () => {
    expect(buildExclusions({ excludePolygons: [] })).toEqual({});
  });
});

// Minimal valid Valhalla /route response shape for fetch mocking.
// shape is polyline6 for two [0,0] points: each coord encodes to "?" (value 0 → char 63 = "?").
const MINIMAL_VALHALLA_RESPONSE = {
  trip: {
    locations: [{ original_index: 0 }, { original_index: 1 }],
    summary: { length: 1, time: 60 },
    legs: [
      {
        shape: "????",
        summary: { length: 1, time: 60 },
        maneuvers: [
          {
            type: 1,
            instruction: "Start",
            street_names: ["A 57", "E 31"],
            length: 0.5,
            time: 30,
            begin_shape_index: 0,
            end_shape_index: 1,
          },
          {
            type: 4,
            instruction: "Arrive",
            length: 0.5,
            time: 30,
            begin_shape_index: 1,
            end_shape_index: 1,
          },
        ],
      },
    ],
  },
};

describe("valhalla.service.getRoute exclusion body params", () => {
  let capturedBody: Record<string, unknown>;

  beforeEach(() => {
    valhalla.settings = { ...valhalla.settings, url: "http://valhalla:8002" };
    capturedBody = {};
    valhalla.answer = vi.fn(async (url: string, init?: RequestInit) => {
      // Walking routes follow up with edge and street-name lookups; these
      // tests inspect the route request itself.
      if (/\/(route|optimized_route)(\?|$)/.test(url)) {
        capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      }
      return Response.json(MINIMAL_VALHALLA_RESPONSE);
    });
  });

  const WPS: [number, number][] = [
    [5.1, 52.1],
    [5.2, 52.2],
  ];

  it("posts exclude_locations when excludeLocations is provided", async () => {
    await valhalla.service.getRoute(WPS, "driving", {
      excludeLocations: [[5.1, 52.1]],
    });
    expect(capturedBody.exclude_locations).toEqual([{ lon: 5.1, lat: 52.1 }]);
  });

  it("posts exclude_polygons when excludePolygons is provided", async () => {
    const ring: [number, number][] = [
      [5, 52],
      [5.1, 52],
      [5.1, 52.1],
      [5, 52],
    ];
    await valhalla.service.getRoute(WPS, "driving", { excludePolygons: [ring] });
    expect(capturedBody.exclude_polygons).toEqual([ring]);
  });

  it("omits both keys when no exclusion options are passed", async () => {
    await valhalla.service.getRoute(WPS, "driving", {});
    expect(capturedBody).not.toHaveProperty("exclude_locations");
    expect(capturedBody).not.toHaveProperty("exclude_polygons");
    expect(capturedBody.turn_lanes).toBe(true);
  });

  it("asks for the countries the route passes, for the side traffic keeps to", async () => {
    await valhalla.service.getRoute(WPS, "driving", {});
    expect(capturedBody.admin_crossings).toBe(true);
    await valhalla.service.optimizeRoute?.(WPS, "driving", {});
    expect(capturedBody.admin_crossings).toBe(true);
  });

  it("credits the self-hosted source unless Stadia Maps served the route", async () => {
    valhalla.settings = { ...valhalla.settings, url: "http://valhalla:8002" };
    const selfHosted = await valhalla.service.getRoute(WPS, "driving", {});
    expect(selfHosted.routes[0]?.sourceIds).toEqual(["valhalla"]);

    valhalla.settings = { ...valhalla.settings, url: "https://api.stadiamaps.com" };
    const stadia = await valhalla.service.getRoute(WPS, "driving", {});
    expect(stadia.routes[0]?.sourceIds).toEqual(["stadia-maps"]);
    expect(capturedBody.costing_options).toMatchObject({
      auto: { speed_types: ["freeflow", "constrained", "predicted"] },
    });
  });

  it("preserves maneuver road names for incident matching", async () => {
    const result = await valhalla.service.getRoute(WPS, "driving", {});
    expect(result.routes[0]?.steps[0]?.roadNames).toEqual(["A 57", "E 31"]);
  });

  it.each(["driving", "motorcycle"] as const)(
    "uses current closures only for depart-now %s routes",
    async (mode) => {
      await valhalla.service.getRoute(WPS, mode, { useLiveTraffic: true });
      const costing = mode === "driving" ? "auto" : mode;
      expect(capturedBody.date_time).toEqual({ type: 0 });
      expect(capturedBody.costing_options).toMatchObject({
        [costing]: {
          speed_types: ["current"],
        },
      });
      // Valhalla refuses `ignore_closures` beside a location's `exclude_closures`,
      // even when false: only an explicit true is ever sent.
      expect(
        (capturedBody.costing_options as Record<string, Record<string, unknown>>)[costing],
      ).not.toHaveProperty("ignore_closures");
    },
  );

  it.each(["walking", "cycling"] as const)(
    "explicitly ignores binary closures for unsupported %s routes",
    async (mode) => {
      await valhalla.service.getRoute(WPS, mode, { useLiveTraffic: true });
      const costing = mode === "cycling" ? "bicycle" : "pedestrian";
      expect(capturedBody.costing_options).toMatchObject({
        [costing]: {
          speed_types: [],
          ignore_closures: true,
        },
      });
    },
  );

  it("keeps today's binary closures out of future traffic-aware routes", async () => {
    await valhalla.service.getRoute(WPS, "driving", {
      useLiveTraffic: true,
      departAt: "2026-09-12T10:00",
    });
    expect(capturedBody.date_time).toEqual({ type: 1, value: "2026-09-12T10:00" });
    expect(capturedBody.costing_options).toMatchObject({
      auto: {
        speed_types: [],
        ignore_closures: true,
      },
    });
  });

  it("explicitly ignores binary closures when live traffic is disabled", async () => {
    await valhalla.service.optimizeRoute?.(WPS, "driving", { useLiveTraffic: false });
    expect(capturedBody.costing_options).toMatchObject({
      auto: {
        speed_types: [],
        ignore_closures: true,
      },
    });
  });

  it("uses only current traffic for live optimization and no traffic for an arrival time", async () => {
    await valhalla.service.optimizeRoute?.(WPS, "driving", { useLiveTraffic: true });
    expect(capturedBody.costing_options).toMatchObject({ auto: { speed_types: ["current"] } });
    await valhalla.service.optimizeRoute?.(WPS, "driving", {
      useLiveTraffic: true,
      arriveBy: "2026-09-12T10:00",
    });
    expect(capturedBody.costing_options).toMatchObject({ auto: { speed_types: [] } });
  });

  it("does not let trace matching fall back to baked traffic", async () => {
    valhalla.answer = (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return Response.json({ edges: [] });
    };
    await valhalla.service.getMatch?.(
      WPS.map(([lng, lat]) => ({ lng, lat })),
      "driving",
    );
    expect(capturedBody.costing_options).toEqual({ auto: { speed_types: ["current"] } });
  });

  it("forwards sanitized closure exclusions to optimized routes", async () => {
    const ring: [number, number][] = [
      [5, 52],
      [5.1, 52],
      [5.1, 52.1],
      [5, 52],
    ];
    await valhalla.service.optimizeRoute?.(WPS, "driving", {
      excludeLocations: [[5.1, 52.1]],
      excludePolygons: [ring],
    });
    expect(capturedBody.exclude_locations).toEqual([{ lon: 5.1, lat: 52.1 }]);
    expect(capturedBody.exclude_polygons).toEqual([ring]);
    expect(capturedBody.turn_lanes).toBe(true);
  });
});

describe("transformTrip baseline duration", () => {
  const trip = (summary: Partial<Parameters<typeof transformTrip>[0]["summary"]> = {}) => ({
    summary: { length: 10, time: 600, ...summary },
    legs: [
      {
        shape: "_p~iF~ps|U",
        summary: { length: 10, time: 600 },
        maneuvers: [
          {
            type: 1,
            instruction: "Drive north.",
            length: 10,
            time: 600,
            begin_shape_index: 0,
            end_shape_index: 1,
          },
        ],
      },
    ],
  });

  it("maps time_baseline onto baselineDuration", () => {
    const route = transformTrip(trip({ time_baseline: 520 }), "driving");
    expect(route.baselineDuration).toBe(520);
    expect(route.duration).toBe(600);
  });

  it("carries the engine's toll flag, and leaves it unknown when absent", () => {
    expect(transformTrip(trip({ has_toll: true }), "driving").hasTolls).toBe(true);
    expect(transformTrip(trip({ has_toll: false }), "driving").hasTolls).toBe(false);
    expect(transformTrip(trip(), "driving").hasTolls).toBeUndefined();
  });

  it("treats a null time_baseline as absent", () => {
    const route = transformTrip(trip({ time_baseline: null }), "driving");
    expect(route.baselineDuration).toBeUndefined();
  });

  it("omits baselineDuration when the engine sent no recosting", () => {
    const route = transformTrip(trip(), "driving");
    expect(route.baselineDuration).toBeUndefined();
  });

  it("ignores non-finite or negative baseline values", () => {
    expect(
      transformTrip(trip({ time_baseline: Number.NaN }), "driving").baselineDuration,
    ).toBeUndefined();
    expect(transformTrip(trip({ time_baseline: -1 }), "driving").baselineDuration).toBeUndefined();
  });
});

describe("transformTrip elevation", () => {
  const trip = (units: "kilometers" | "miles", ...legElevations: (number[] | undefined)[]) => ({
    units,
    summary: { length: 1, time: 600 },
    legs: legElevations.map((elevation) => ({
      shape: "_p~iF~ps|U",
      summary: { length: 1, time: 600 },
      maneuvers: [],
      elevation,
      elevation_interval: units === "miles" ? 98.4 : 30,
    })),
  });

  it("joins the samples of every leg, including land below sea level", () => {
    const route = transformTrip(trip("kilometers", [12, 14.5], [14.5, -430]), "walking");
    expect(route.elevation).toEqual([12, 14.5, 14.5, -430]);
    expect(route.elevationInterval).toBe(30);
  });

  it("keeps the common interval and heights in metres for imperial routes", () => {
    const route = transformTrip(trip("miles", [10, 20], [20, 10]), "driving");
    expect(route.elevation).toEqual([3.048, 6.096, 6.096, 3.048]);
    expect(route.elevationInterval).toBeCloseTo(29.99232, 5);
  });

  // Answers of Valhalla 3.9.1 with a graph built without elevation.
  it.each([
    ["kilometers", -500],
    ["miles", -1640.4],
  ] as const)("carries no profile when the graph has no elevation, in %s", (units, noData) => {
    const route = transformTrip(trip(units, [noData, noData]), "walking");
    expect(route).not.toHaveProperty("elevation");
    expect(route).not.toHaveProperty("elevationInterval");
  });

  it("carries no profile when elevation is missing along part of the route", () => {
    const route = transformTrip(trip("kilometers", [12, 14], [-500, 15]), "walking");
    expect(route).not.toHaveProperty("elevation");
  });

  it.each([
    { gap: "missing", samples: undefined },
    { gap: "empty", samples: [] },
  ])("keeps the route without a partial profile for a leg with $gap samples", ({ samples }) => {
    const route = transformTrip(trip("kilometers", [12, 14], samples, [50, 52]), "driving");
    expect(route.legs).toHaveLength(3);
    expect(route).not.toHaveProperty("elevation");
    expect(route).not.toHaveProperty("elevationInterval");
  });

  it("allows an unsampled zero-length leg between measured legs", () => {
    const answer = trip("kilometers", [12, 14], undefined, [14, 16]);
    nth(answer.legs, 1).summary.length = 0;
    expect(transformTrip(answer, "driving").elevation).toEqual([12, 14, 14, 16]);
  });

  it("does not apply the first leg's sample spacing to differently spaced legs", () => {
    const answer = trip("kilometers", [12, 14], [14, 16]);
    nth(answer.legs, 1).elevation_interval = 60;
    const route = transformTrip(answer, "cycling");
    expect(route).not.toHaveProperty("elevation");
    expect(route).not.toHaveProperty("elevationInterval");
  });
});

describe("buildTrafficRequestExtras", () => {
  const live = { useLiveTraffic: true } as RoutingOptions;
  const costingOptions = { maneuver_penalty: 10 };

  it("sends nothing at all when the feature flag is off", () => {
    expect(buildTrafficRequestExtras(live, "auto", costingOptions, 2, false)).toEqual({});
  });

  it("sends nothing for a non-live-traffic mode", () => {
    expect(
      buildTrafficRequestExtras({} as RoutingOptions, "pedestrian", costingOptions, 2, true),
    ).toEqual({});
  });

  it("sends all three fields for a depart-now two-waypoint motorised request", () => {
    const extras = buildTrafficRequestExtras(live, "auto", costingOptions, 2, true);
    expect(extras.prioritize_bidirectional).toBe(true);
    expect(extras.reverse_time_tracking).toBe("heuristic");
    expect(extras.recostings).toHaveLength(1);
  });

  it("omits the bidirectional fields when departAt pins the departure", () => {
    const extras = buildTrafficRequestExtras(
      { ...live, departAt: "2026-08-01T09:00" } as RoutingOptions,
      "auto",
      costingOptions,
      2,
      true,
    );
    expect(extras.prioritize_bidirectional).toBeUndefined();
    expect(extras.reverse_time_tracking).toBeUndefined();
    expect(extras.recostings).toHaveLength(1);
  });

  it("omits the bidirectional fields for arriveBy", () => {
    const extras = buildTrafficRequestExtras(
      { ...live, arriveBy: "2026-08-01T09:00" } as RoutingOptions,
      "auto",
      costingOptions,
      2,
      true,
    );
    expect(extras.prioritize_bidirectional).toBeUndefined();
  });

  it("omits the bidirectional fields when there are more than two waypoints", () => {
    const extras = buildTrafficRequestExtras(live, "auto", costingOptions, 3, true);
    expect(extras.prioritize_bidirectional).toBeUndefined();
    expect(extras.recostings).toHaveLength(1);
  });

  it("keeps the hosted provider's own historical speeds in its comparison", () => {
    const extras = buildTrafficRequestExtras(
      live,
      "auto",
      { speed_types: ["freeflow", "constrained", "predicted", "current"] },
      2,
      true,
    );
    expect(extras.recostings).toMatchObject([
      { speed_types: ["freeflow", "constrained", "predicted"] },
    ]);
  });

  it("compares against the base graph without live or baked speeds", () => {
    const extras = buildTrafficRequestExtras(
      live,
      "auto",
      { maneuver_penalty: 10, use_tolls: 0 },
      2,
      true,
    );
    expect(extras.recostings).toEqual([
      // Valhalla reads a recosting's options flat on it; nested ones are ignored.
      {
        costing: "auto",
        name: "baseline",
        maneuver_penalty: 10,
        use_tolls: 0,
        speed_types: [],
      },
    ]);
  });
});

describe("getRoute request body", () => {
  const capture = () => {
    const spy = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify(MINIMAL_VALHALLA_RESPONSE), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    valhalla.answer = spy;
    return spy;
  };

  const bodyOf = (spy: ReturnType<typeof capture>) =>
    JSON.parse(String(spy.mock.calls[0]?.[1]?.body));

  afterEach(() => {
    valhalla.settings = { ...valhalla.settings, bidirectionalAlternates: true };
  });

  it("includes the traffic extras for a depart-now driving route", async () => {
    const spy = capture();
    await valhalla.service.getRoute(
      [
        [6.08, 50.77],
        [6.68, 51.51],
      ],
      "driving",
      { useLiveTraffic: true },
    );
    const body = bodyOf(spy);
    expect(body.prioritize_bidirectional).toBe(true);
    expect(body.reverse_time_tracking).toBe("heuristic");
    expect(body.costing_options.auto.speed_types).toEqual(["current"]);
    expect(body.recostings).toMatchObject([{ speed_types: [] }]);
    // The running Valhalla service caps this at two alternates, i.e. three
    // routes including the primary. Request the service-limit-aligned value
    // rather than relying on server-side clamping.
    expect(body.alternates).toBe(2);
  });

  it("preserves Valhalla's diagnostic response body on an upstream error", async () => {
    valhalla.answer = vi.fn(
      async () => new Response('{"error":"Exceeded max avoid locations: 50"}', { status: 400 }),
    );

    await expect(
      valhalla.service.getRoute(
        [
          [6.08, 50.77],
          [6.68, 51.51],
        ],
        "driving",
        {},
      ),
    ).rejects.toThrow('Valhalla error 400: {"error":"Exceeded max avoid locations: 50"}');
  });

  it("sends a body without any of the new keys when the flag is off", async () => {
    valhalla.settings = { ...valhalla.settings, bidirectionalAlternates: false };
    const spy = capture();
    await valhalla.service.getRoute(
      [
        [6.08, 50.77],
        [6.68, 51.51],
      ],
      "driving",
      { useLiveTraffic: true },
    );
    const body = bodyOf(spy);
    expect(body).not.toHaveProperty("prioritize_bidirectional");
    expect(body).not.toHaveProperty("reverse_time_tracking");
    expect(body).not.toHaveProperty("recostings");
  });

  it("does not add the new keys for walking", async () => {
    const spy = capture();
    await valhalla.service.getRoute(
      [
        [6.08, 50.77],
        [6.09, 50.78],
      ],
      "walking",
      {},
    );
    const body = bodyOf(spy);
    expect(body).not.toHaveProperty("prioritize_bidirectional");
    expect(body).not.toHaveProperty("recostings");
  });
});

describe("getRoute near a road closed to all but local access", () => {
  const noPath = () =>
    new Response('{"error_code":442,"error":"No path could be found for input"}', {
      status: 400,
    });
  const ok = () => Response.json(MINIMAL_VALHALLA_RESPONSE);
  const WPS: [number, number][] = [
    [13.3, 52.5],
    [13.486, 52.4373],
  ];
  const onStreet: [number, number] = [13.486, 52.437];
  const behind: [number, number] = [13.4855, 52.4369];
  const localAccess = {
    destination: { snapOntoClosure: true, accessPoints: [onStreet, behind] },
  };

  const run = async (responses: Array<() => Response>, options: Record<string, unknown>) => {
    const bodies: Record<string, unknown>[] = [];
    let i = 0;
    valhalla.answer = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
      const respond = nth(responses, Math.min(i++, responses.length - 1));
      return respond();
    });
    const result = await valhalla.service.getRoute(WPS, "driving", options);
    return { bodies, result };
  };

  it("recognizes a disconnected regional optimization without masking outages", async () => {
    const regional = { ...valhalla.service, getCoverage: () => [{ outer: [], exclusions: [] }] };
    valhalla.answer = noPath;
    await expect(regional.optimizeRoute?.(WPS, "driving")).resolves.toMatchObject({ routes: [] });
    await expect(valhalla.service.optimizeRoute?.(WPS, "driving")).rejects.toThrow();
    valhalla.answer = () => Response.json({ error_code: 442 }, { status: 503 });
    await expect(regional.optimizeRoute?.(WPS, "driving")).rejects.toThrow();
  });

  it("lets the destination snap onto the road and reach a street behind it", async () => {
    const { bodies } = await run([ok], { useLiveTraffic: true, localAccess });
    const body = nth(bodies, 0);
    const locations = body["locations"] as Record<string, unknown>[];
    expect(locations[0]).not.toHaveProperty("search_filter");
    expect(locations[1]).toMatchObject({
      search_filter: { exclude_closures: false },
      minimum_reachability: 0,
    });
    expect(body["prioritize_bidirectional"]).toBe(true);
  });

  it("only relaxes reachability for an end that must not snap onto the road", async () => {
    const { bodies } = await run([ok], {
      useLiveTraffic: true,
      localAccess: { origin: { snapOntoClosure: false, accessPoints: [onStreet] } },
    });
    const locations = nth(bodies, 0)["locations"] as Record<string, unknown>[];
    expect(locations[0]).toEqual({ lon: 13.3, lat: 52.5, type: "break", minimum_reachability: 0 });
  });

  it.each([
    ["a bike", "cycling", { useLiveTraffic: true }],
    ["a planned trip", "driving", { useLiveTraffic: true, departAt: "2026-10-04T10:00" }],
  ] as const)("relaxes nothing for %s, which ignores closures", async (_name, mode, options) => {
    const bodies: Record<string, unknown>[] = [];
    valhalla.answer = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
      return ok();
    });
    await valhalla.service.getRoute(WPS, mode, { ...options, localAccess });
    const locations = nth(bodies, 0)["locations"] as Record<string, unknown>[];
    expect(locations[1]).toEqual({ lon: 13.486, lat: 52.4373, type: "break" });
  });

  it("reaches an end behind the road through its nearest point when there is no path", async () => {
    const { bodies, result } = await run([noPath, ok], { useLiveTraffic: true, localAccess });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.costing_options).toMatchObject({ auto: { speed_types: ["current"] } });
      expect(body.recostings).toMatchObject([{ speed_types: [] }]);
    }
    const locations = nth(bodies, 1)["locations"] as Record<string, unknown>[];
    expect(locations).toEqual([
      expect.objectContaining({ lon: 13.3, lat: 52.5, type: "break" }),
      { lon: 13.486, lat: 52.437, type: "through", search_filter: { exclude_closures: false } },
      expect.objectContaining({ lon: 13.486, lat: 52.4373, type: "break" }),
    ]);
    expect(result.routes).toHaveLength(1);
  });

  it("tries through, then via, at most four points, then the request as it was", async () => {
    const { bodies } = await run([noPath, noPath, noPath, noPath, noPath, ok], {
      useLiveTraffic: true,
      localAccess,
    });
    const inserted = bodies.slice(1, 5).map((b) => {
      const l = nth(b["locations"] as Record<string, unknown>[], 1);
      return [l["type"], l["lat"]];
    });
    expect(inserted).toEqual([
      ["through", 52.437],
      ["via", 52.437],
      ["through", 52.4369],
      ["via", 52.4369],
    ]);
    const last = nth(bodies, 5)["locations"] as Record<string, unknown>[];
    expect(last).toHaveLength(2);
    expect(last[1]).toEqual({ lon: 13.486, lat: 52.4373, type: "break" });
  });

  it("does not retry another answer, and reads an end far from any road as no route", async () => {
    const answer = vi.fn(
      async () => new Response('{"error_code":171,"error":"No suitable edges"}', { status: 400 }),
    );
    valhalla.answer = answer;
    const result = await valhalla.service.getRoute(WPS, "driving", {
      useLiveTraffic: true,
      localAccess,
    });
    expect(result.routes).toEqual([]);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("reads disconnected regions as no route but declines a trip that is too far", async () => {
    valhalla.answer = vi.fn(
      async () => new Response('{"error_code":170,"error":"disconnected"}', { status: 400 }),
    );
    expect((await valhalla.service.getRoute(WPS, "driving", {})).routes).toEqual([]);
    valhalla.answer = vi.fn(
      async () =>
        new Response('{"error_code":154,"error":"Path distance exceeds"}', { status: 400 }),
    );
    await expect(valhalla.service.getRoute(WPS, "driving", {})).rejects.toThrow(RouteTooFarError);
  });

  it("answers no routes when no attempt finds a path, instead of failing", async () => {
    const { result } = await run([noPath], { useLiveTraffic: true, localAccess });
    expect(result.routes).toEqual([]);
  });

  it("answers no routes for a trip with no path and no closed road", async () => {
    const { result } = await run([noPath], {});
    expect(result).toEqual({ waypoints: WPS, routes: [], activeRouteIndex: 0 });
  });
});

describe("buildLocations", () => {
  const dwellWaypoints: [number, number][] = [
    [6.96, 50.94],
    [7.1, 51.0],
    [7.2, 51.1],
  ];

  it("marks every waypoint as a break and omits waiting when no dwell is set", () => {
    expect(buildLocations(dwellWaypoints, {})).toEqual([
      { lon: 6.96, lat: 50.94, type: "break" },
      { lon: 7.1, lat: 51.0, type: "break" },
      { lon: 7.2, lat: 51.1, type: "break" },
    ]);
  });

  it("sets waiting on intermediate waypoints only", () => {
    const locations = buildLocations(dwellWaypoints, { dwellSeconds: [300, 900, 600] });
    expect(locations[0]).not.toHaveProperty("waiting");
    expect(locations[1]).toMatchObject({ waiting: 900 });
    expect(locations[2]).not.toHaveProperty("waiting");
  });

  it("gives the direction of travel to the first location only", () => {
    expect(buildLocations(dwellWaypoints, { heading: 0 })).toEqual([
      { lon: 6.96, lat: 50.94, type: "break", heading: 0, heading_tolerance: 60 },
      { lon: 7.1, lat: 51.0, type: "break" },
      { lon: 7.2, lat: 51.1, type: "break" },
    ]);
  });

  it("omits waiting for a zero or missing dwell", () => {
    const locations = buildLocations(dwellWaypoints, { dwellSeconds: [undefined, 0, undefined] });
    expect(locations[1]).not.toHaveProperty("waiting");
  });
});

describe("valhalla.service.temporal", () => {
  it("declares dwell as native and the waypoint windows as emulated", () => {
    expect(valhalla.service.temporal).toEqual({
      tripDepartAt: "native",
      tripArriveBy: "native",
      dwell: "native",
      waypointDepartAfter: "emulated",
      waypointArriveBy: "emulated",
      timeDependentTravel: "native",
    });
  });
});

describe("Valhalla proof propagation", () => {
  afterEach(() => {
    valhalla.settings = { ...valhalla.settings, url: "https://api.stadiamaps.com" };
  });
  it.each(["getRoute", "optimizeRoute"] as const)(
    "binds %s to its fresh engine proof",
    async (method) => {
      valhalla.settings = { ...valhalla.settings, url: "http://localhost:8002" };
      valhalla.answer = vi.fn(async (_url: string, init?: RequestInit) => {
        const request = JSON.parse(init?.body as string);
        expect(request.openmapx_request_id).toMatch(/^[0-9a-f-]{36}$/);
        return Response.json({
          ...MINIMAL_VALHALLA_RESPONSE,
          openmapx_traffic_proof: {
            schemaVersion: 1,
            requestId: request.openmapx_request_id,
            writeId: "write",
            graphGeneration: "graph",
            engineBootId: "boot",
            validUntil: new Date(Date.now() + 60000).toISOString(),
            evaluatedAt: new Date().toISOString(),
            endpoint: method === "getRoute" ? "route" : "optimized_route",
            costing: "auto",
          },
        });
      });
      const call = valhalla.service[method];
      if (!call) throw new Error("missing provider method");
      const result = await call(
        [
          [7, 50],
          [7.1, 50.1],
        ],
        "driving",
        { useLiveTraffic: true },
      );
      expect(result.routes[0]?.trafficProof?.writeId).toBe("write");
    },
  );
  it("attaches coverage when a trace of the route's shape is proven against the same write", async () => {
    valhalla.settings = { ...valhalla.settings, url: "http://localhost:8002" };
    const proofFor = (requestId: string, endpoint: string) => ({
      schemaVersion: 1,
      requestId,
      writeId: "write",
      graphGeneration: "graph",
      engineBootId: "boot",
      validUntil: new Date(Date.now() + 60000).toISOString(),
      evaluatedAt: new Date().toISOString(),
      endpoint,
      costing: "auto",
    });
    const urls: string[] = [];
    valhalla.answer = vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(new URL(url).pathname);
      const request = JSON.parse(init?.body as string);
      if (new URL(url).pathname === "/trace_attributes") {
        expect(request.shape_match).toBe("edge_walk");
        expect(request.costing_options.auto.speed_types).toEqual(["current"]);
        return Response.json({
          units: "kilometers",
          edges: [{ length: 1, speeds_non_faded: { current_flow: 80 } }],
          openmapx_traffic_proof: proofFor(request.openmapx_request_id, "trace_attributes"),
        });
      }
      return Response.json({
        ...MINIMAL_VALHALLA_RESPONSE,
        openmapx_traffic_proof: proofFor(request.openmapx_request_id, "route"),
      });
    });
    const result = await valhalla.service.getRoute(
      [
        [7, 50],
        [7.1, 50.1],
      ],
      "driving",
      { useLiveTraffic: true },
    );
    expect(urls).toEqual(["/route", "/trace_attributes"]);
    expect(result.routes[0]?.trafficCoverage).toEqual({
      complete: true,
      evaluatedAt: result.routes[0]?.trafficProof?.evaluatedAt,
      validUntil: expect.any(String),
    });
  });
  it("does not accept Stadia proof even when its nonce matches", async () => {
    valhalla.settings = { ...valhalla.settings, url: "https://api.stadiamaps.com" };
    valhalla.answer = vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(init?.body as string);
      return Response.json({
        ...MINIMAL_VALHALLA_RESPONSE,
        openmapx_traffic_proof: {
          schemaVersion: 1,
          requestId: request.openmapx_request_id,
          writeId: "write",
          graphGeneration: "graph",
          engineBootId: "boot",
          validUntil: new Date(Date.now() + 60000).toISOString(),
          evaluatedAt: new Date().toISOString(),
          endpoint: "route",
          costing: "auto",
        },
      });
    });
    const result = await valhalla.service.getRoute(
      [
        [7, 50],
        [7.1, 50.1],
      ],
      "driving",
      { useLiveTraffic: true },
    );
    expect(result.routes[0]?.trafficProof).toBeUndefined();
  });
});
