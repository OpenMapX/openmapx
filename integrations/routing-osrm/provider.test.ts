import { roundaboutTurnAt } from "@openmapx/core";

import { createTranslator, locales } from "@openmapx/i18n";
import { ProviderDeclinedError } from "@openmapx/integration-framework";
import { fetchFixtureHttpClient, nth } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import roundabouts from "./__fixtures__/roundabouts.json";
import {
  createOsrmService,
  joinSegmentSpeedLimits,
  osrmRouteSegmentSpeedLimits,
  osrmSegmentSpeedLimits,
  transformOsrmStep,
} from "./provider.js";

const http = fetchFixtureHttpClient((url, init) => fetch(url, init));
const osrmService = createOsrmService(http, "http://osrm:5000");
const osrmStep = {
  distance: 120,
  duration: 30,
  name: "Main St",
  maneuver: { type: "turn", modifier: "right", location: [0, 0] as [number, number] },
  geometry: {
    type: "LineString" as const,
    coordinates: [
      [0, 0],
      [0.001, 0],
    ] as [number, number][],
  },
  intersections: [
    {
      lanes: [
        { valid: false, indications: ["left"] },
        { valid: true, indications: ["straight"] },
      ],
    },
  ],
  annotation: { maxspeed: [{ speed: 50, unit: "km/h" }] },
};

describe("transformOsrmStep", () => {
  it("carries maneuver type/modifier", () => {
    const s = transformOsrmStep(osrmStep);
    expect(s.maneuver).toEqual({ type: "turn", modifier: "right" });
  });

  it("carries the road name and split refs for incident matching", () => {
    const s = transformOsrmStep({ ...osrmStep, ref: "A 57; E 31" });
    expect(s.roadNames).toEqual(["Main St", "A 57", "E 31"]);
  });

  it("carries lanes only from the maneuver intersection (intersections[0])", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      intersections: [
        { lanes: undefined },
        {
          lanes: [
            { valid: false, indications: ["left"] },
            { valid: true, indications: ["straight"] },
          ],
        },
      ],
    });
    expect(s.lanes).toBeUndefined();
  });

  it("maps intersections[0].lanes with valid_indication as active", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      intersections: [
        {
          lanes: [
            { valid: false, indications: ["left"] },
            { valid: true, indications: ["straight", "right"], valid_indication: "right" },
          ],
        },
      ],
    });
    expect(s.lanes?.[1]).toEqual({
      indications: ["straight", "right"],
      valid: true,
      active: "right",
    });
    // Invalid lane without a valid_indication carries no `active`.
    expect(nth(s.lanes ?? [], 0).active).toBeUndefined();
  });

  it("carries speed limit in km/h", () => {
    const s = transformOsrmStep(osrmStep);
    expect(s.speedLimit).toBe(50);
  });

  it("converts mph speed limits to km/h", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      annotation: { maxspeed: [{ speed: 30, unit: "mph" }] },
    });
    expect(s.speedLimit).toBe(48); // 30 * 1.609 ≈ 48
  });

  it("omits lanes and speed limit when not provided", () => {
    const s = transformOsrmStep({
      distance: 10,
      duration: 5,
      name: "Side St",
      maneuver: { type: "depart", location: [0, 0] as [number, number] },
      geometry: {
        type: "LineString" as const,
        coordinates: [[0, 0]] as [number, number][],
      },
    });
    expect(s.lanes).toBeUndefined();
    expect(s.speedLimit).toBeUndefined();
    expect(s.maneuver).toEqual({ type: "depart", modifier: undefined });
  });

  it("skips maxspeed entries flagged unknown", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      annotation: { maxspeed: [{ unknown: true }, { speed: 70, unit: "km/h" }] },
    });
    expect(s.speedLimit).toBe(70);
  });

  it("builds the exit sign from destinations, exits and ref on a ramp", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      name: "",
      destinations: "Köln, Bonn",
      exits: "21",
      ref: "A 57",
      maneuver: { type: "off ramp", location: [0, 0] as [number, number] },
    });
    expect(s.sign).toEqual({
      exitNumbers: ["21"],
      exitBranches: ["A 57"],
      exitToward: ["Köln", "Bonn"],
    });
  });

  it("splits the signed refs off a 'ref: towns' destinations string", () => {
    // The shape the public demo server returns for the A57 approach.
    const s = transformOsrmStep({
      ...osrmStep,
      destinations: "A 57: Köln, Bonn",
      maneuver: { type: "fork", modifier: "slight right", location: [0, 0] as [number, number] },
    });
    expect(s.sign).toEqual({ exitBranches: ["A 57"], exitToward: ["Köln", "Bonn"] });
    // A ref repeated by the step's own `ref` is listed once.
    const withRef = transformOsrmStep({
      ...osrmStep,
      ref: "A 57",
      destinations: "A 57: Köln",
      maneuver: { type: "fork", modifier: "slight right", location: [0, 0] as [number, number] },
    });
    expect(withRef.sign?.exitBranches).toEqual(["A 57"]);
  });

  it("maps rotary_name onto exitNames", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      rotary_name: "Place Charles de Gaulle",
      maneuver: { type: "rotary", location: [0, 0] as [number, number] },
    });
    expect(s.sign).toEqual({ exitNames: ["Place Charles de Gaulle"] });
  });

  it("does not set exitBranches on a plain turn step", () => {
    const s = transformOsrmStep({ ...osrmStep, ref: "A 57" });
    expect(s.sign).toBeUndefined();
  });

  it("derives the motorway flag from the maneuver intersection classes", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      intersections: [{ classes: ["motorway"] }],
    });
    expect(s.motorway).toBe(true);
    expect(transformOsrmStep(osrmStep).motorway).toBeUndefined();
  });

  it("tells a crossing by ferry from a road", () => {
    expect(transformOsrmStep({ ...osrmStep, mode: "ferry" }).ferry).toBe(true);
    expect(transformOsrmStep({ ...osrmStep, mode: "driving" }).ferry).toBeUndefined();
  });

  it("carries maneuver bearings", () => {
    const s = transformOsrmStep({
      ...osrmStep,
      maneuver: {
        type: "off ramp",
        modifier: "right",
        location: [0, 0] as [number, number],
        bearing_before: 283,
        bearing_after: 300,
      },
    });
    expect(s.bearingBefore).toBe(283);
    expect(s.bearingAfter).toBe(300);
  });
});

// Steps as the public demo returned them on 2026-11-23: the road in, the
// roundabout, and the way out.
type RawStep = Parameters<typeof transformOsrmStep>[0];
const demo = (key: keyof typeof roundabouts) =>
  (roundabouts[key] as unknown as RawStep[]).map((step) => transformOsrmStep(step));

// Every maneuver type and turn OSRM documents.
const OSRM_TYPES = [
  "turn",
  "new name",
  "depart",
  "arrive",
  "merge",
  "on ramp",
  "off ramp",
  "fork",
  "end of road",
  "continue",
  "roundabout",
  "rotary",
  "roundabout turn",
  "notification",
  "exit roundabout",
  "exit rotary",
];
const OSRM_MODIFIERS = [
  "uturn",
  "sharp right",
  "right",
  "slight right",
  "straight",
  "slight left",
  "left",
  "sharp left",
];

it.each(locales)("has an instruction for every OSRM maneuver in %s", (locale) => {
  const texts = createTranslator(locale, "directions.driveManeuvers");
  for (const type of OSRM_TYPES)
    for (const modifier of OSRM_MODIFIERS) {
      const maneuver = { ...osrmStep.maneuver, type, modifier, exit: 2 };
      const named = transformOsrmStep({ ...osrmStep, maneuver }, texts).instruction;
      if (type !== "arrive") expect(named, `${type} ${modifier}`).toContain("Main St");
      const unnamed = transformOsrmStep({ ...osrmStep, name: "", maneuver }, texts).instruction;
      expect(unnamed, `${type} ${modifier}`).not.toMatch(/Main St|[{}]|\s$/);
    }
  expect(texts.fallbacks()).toEqual([]);
});

describe("roundabouts from the demo server", () => {
  it("carries the exit number on the step that enters the roundabout", () => {
    expect(demo("strausbergerPlatz")[1]?.roundaboutExitCount).toBe(2);
    expect(demo("osdorferStrasse")[1]?.roundaboutExitCount).toBe(1);
    expect(demo("neissestrasse")[1]?.roundaboutExitCount).toBe(1);
  });

  it("counts the exit once, on entry, as the other engines do", () => {
    expect(demo("strausbergerPlatz")[2]?.roundaboutExitCount).toBeUndefined();
    expect(demo("osdorferStrasse")[2]?.roundaboutExitCount).toBeUndefined();
  });

  it("gives what the turn round the roundabout is read from", () => {
    // In from the north-west, out east along Karl-Marx-Allee: past straight on.
    const rotary = roundaboutTurnAt(demo("strausbergerPlatz"), 1);
    expect(rotary?.circulation).toBe("ccw");
    expect(rotary?.exitAngle).toBeGreaterThan(200);
    expect(rotary?.exitAngle).toBeLessThan(250);
    // In heading north, out east at the first exit.
    const small = roundaboutTurnAt(demo("osdorferStrasse"), 1);
    expect(small?.circulation).toBe("ccw");
    expect(small?.exitAngle).toBeGreaterThan(60);
    expect(small?.exitAngle).toBeLessThan(130);
  });

  it("names a rotary by its own name and the exit to take", () => {
    // The road out is named after the square too, and saying it twice reads badly.
    expect(demo("strausbergerPlatz")[1]?.instruction).toBe("At Strausberger Platz, take exit 2");
    const [, rotary] = roundabouts.strausbergerPlatz as unknown as RawStep[];
    expect(transformOsrmStep({ ...(rotary as RawStep), name: "Karl-Marx-Allee" }).instruction).toBe(
      "At Strausberger Platz, take exit 2 onto Karl-Marx-Allee (B 1; B 5)",
    );
    const german = createTranslator("de", "directions.driveManeuvers");
    expect(transformOsrmStep(rotary as RawStep, german).instruction).toBe(
      "Im Kreisverkehr Strausberger Platz die 2. Ausfahrt nehmen",
    );
  });

  it("says when the roundabout is left", () => {
    expect(demo("strausbergerPlatz")[2]?.instruction).toBe(
      "Exit the roundabout onto Strausberger Platz (B 1; B 5)",
    );
    expect(demo("osdorferStrasse")[2]?.instruction).toBe(
      "Exit the roundabout onto Osdorfer Straße",
    );
  });

  it("reads a small roundabout taken as a turn as that turn", () => {
    expect(demo("neissestrasse")[1]?.instruction).toBe(
      "At the roundabout, turn right onto Neißestraße",
    );
  });

  it("enters a roundabout the route ends on without naming an exit", () => {
    const [, rotary] = roundabouts.strausbergerPlatz as unknown as RawStep[];
    const onIt = { ...(rotary as RawStep), maneuver: { ...(rotary as RawStep).maneuver } };
    delete onIt.maneuver.exit;
    expect(transformOsrmStep(onIt).instruction).toBe("Enter Strausberger Platz");
    expect(transformOsrmStep({ ...onIt, rotary_name: undefined }).instruction).toBe(
      "Enter the roundabout",
    );
    expect(transformOsrmStep(onIt).roundaboutExitCount).toBeUndefined();
  });
});

// A step with N geometry coordinates has N-1 segments; OSRM's `maxspeed`
// annotation is already one entry per segment, so the per-segment limit array
// is just the normalized annotation aligned to those segments.
const threeCoordStep = {
  distance: 200,
  duration: 40,
  name: "Main St",
  maneuver: { type: "turn", modifier: "right", location: [0, 0] as [number, number] },
  geometry: {
    type: "LineString" as const,
    coordinates: [
      [0, 0],
      [0.001, 0],
      [0.002, 0],
    ] as [number, number][],
  },
  annotation: {
    maxspeed: [
      { speed: 50, unit: "km/h" },
      { speed: 70, unit: "km/h" },
    ],
  },
};

describe("osrmSegmentSpeedLimits", () => {
  it("returns one normalized km/h value per geometry segment", () => {
    expect(osrmSegmentSpeedLimits(threeCoordStep)).toEqual([50, 70]);
  });

  it("converts mph segments to km/h", () => {
    const limits = osrmSegmentSpeedLimits({
      ...threeCoordStep,
      annotation: { maxspeed: [{ speed: 30, unit: "mph" }, { unknown: true }] },
    });
    expect(limits).toEqual([48, null]); // 30 * 1.609 ≈ 48; unknown → null
  });

  it("yields all-null of length coords-1 when the annotation is absent", () => {
    const limits = osrmSegmentSpeedLimits({
      ...threeCoordStep,
      annotation: undefined,
    });
    expect(limits).toEqual([null, null]);
  });

  it("always has length equal to the segment count (coords - 1)", () => {
    expect(osrmSegmentSpeedLimits(threeCoordStep)).toHaveLength(2);
    // Ragged: fewer annotation entries than segments → padded with null.
    const ragged = osrmSegmentSpeedLimits({
      ...threeCoordStep,
      annotation: { maxspeed: [{ speed: 50, unit: "km/h" }] },
    });
    expect(ragged).toEqual([50, null]);
  });
});

describe("osrmRouteSegmentSpeedLimits", () => {
  // Compatible servers may return maxspeed on the LEG (one entry per overview segment),
  // not on steps. The overview here has 3 coords = 2 segments.
  const baseRoute = {
    distance: 200,
    duration: 30,
    geometry: {
      type: "LineString" as const,
      coordinates: [
        [0, 0],
        [0.001, 0],
        [0.002, 0],
      ] as [number, number][],
    },
    legs: [
      {
        summary: "Main St",
        distance: 200,
        duration: 30,
        annotation: {
          maxspeed: [
            { speed: 50, unit: "km/h" },
            { speed: 70, unit: "km/h" },
          ],
        },
        steps: [],
      },
    ],
  };

  it("builds per-segment limits from an optional leg annotation", () => {
    expect(osrmRouteSegmentSpeedLimits(baseRoute)).toEqual([50, 70]);
  });

  it("falls back to per-step annotation when the leg has none", () => {
    const route = {
      ...baseRoute,
      legs: [{ ...nth(baseRoute.legs, 0), annotation: undefined, steps: [threeCoordStep] }],
    };
    expect(osrmRouteSegmentSpeedLimits(route)).toEqual([50, 70]);
  });

  it("returns undefined when neither leg nor step annotation is present", () => {
    const route = {
      ...baseRoute,
      legs: [{ ...nth(baseRoute.legs, 0), annotation: undefined, steps: [] }],
    };
    expect(osrmRouteSegmentSpeedLimits(route)).toBeUndefined();
  });
});

describe("joinSegmentSpeedLimits", () => {
  it("concatenates per-step segment limits into one route-aligned array", () => {
    const joined = joinSegmentSpeedLimits(
      [
        [50, 70],
        [70, 100, 100],
      ],
      5,
    );
    expect(joined).toEqual([50, 70, 70, 100, 100]);
  });

  it("returns undefined when the total length does not match the route segments", () => {
    // expectedLen mismatch (overview geometry diverged from step geometry).
    expect(joinSegmentSpeedLimits([[50], [70, 70]], 5)).toBeUndefined();
  });

  it("returns undefined when every segment is unknown (a useless array)", () => {
    expect(
      joinSegmentSpeedLimits(
        [
          [null, null],
          [null, null],
        ],
        4,
      ),
    ).toBeUndefined();
  });
});

describe("osrmService.temporal", () => {
  it("declares every semantic approximate and travel time not time-dependent", () => {
    expect(osrmService.temporal).toEqual({
      tripDepartAt: "approximate",
      tripArriveBy: "approximate",
      dwell: "approximate",
      waypointDepartAfter: "approximate",
      waypointArriveBy: "approximate",
      timeDependentTravel: "unsupported",
    });
  });
});

describe("osrmService requests", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["getRoute", "optimizeRoute"] as const)(
    "%s omits unsupported maxspeed requests while preserving response extensions",
    async (method) => {
      let requestedUrl: URL | undefined;
      const route = {
        distance: 120,
        duration: 30,
        geometry: osrmStep.geometry,
        legs: [{ summary: "Main St", distance: 120, duration: 30, steps: [osrmStep] }],
      };
      vi.stubGlobal("fetch", async (input: string) => {
        requestedUrl = new URL(input);
        return Response.json({
          code: "Ok",
          routes: [route],
          trips: [route],
          waypoints: [
            { waypoint_index: 0, trips_index: 0, location: [0, 0] },
            { waypoint_index: 1, trips_index: 0, location: [0.001, 0] },
          ],
        });
      });

      const request = osrmService[method];
      if (!request) throw new Error(`OSRM does not implement ${method}`);
      const result = await request(
        [
          [0, 0],
          [0.001, 0],
        ],
        "driving",
      );

      expect(requestedUrl?.searchParams.has("annotations")).toBe(false);
      expect(requestedUrl?.pathname).toBe(
        method === "getRoute" ? "/route/v1/driving/0,0;0.001,0" : "/trip/v1/driving/0,0;0.001,0",
      );
      expect(requestedUrl?.searchParams.get("steps")).toBe("true");
      expect(requestedUrl?.searchParams.get("geometries")).toBe("geojson");
      expect(requestedUrl?.searchParams.get("overview")).toBe("full");
      expect(result.routes[0]?.steps?.[0]?.speedLimit).toBe(50);
      expect(result.routes[0]?.segmentSpeedLimits).toEqual([50]);
    },
  );
});

describe("osrmService departure heading", () => {
  afterEach(() => vi.unstubAllGlobals());
  const waypoints: [number, number][] = [
    [0, 0],
    [0.001, 0],
    [0.002, 0],
  ];
  const answer = {
    code: "Ok",
    routes: [{ distance: 120, duration: 30, geometry: osrmStep.geometry, legs: [] }],
  };

  function stubOsrm(replies: Response[]): URL[] {
    const urls: URL[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      urls.push(new URL(input));
      return replies.shift();
    });
    return urls;
  }

  it("asks for a street near the start that runs in the direction of travel", async () => {
    const urls = stubOsrm([Response.json(answer)]);
    const result = await osrmService.getRoute(waypoints, "driving", { heading: 359.6 });

    expect(result.routes).toHaveLength(1);
    expect(urls.map((url) => url.searchParams.get("bearings"))).toEqual(["0,60;;"]);
    expect(urls.map((url) => url.searchParams.get("radiuses"))).toEqual(["50;;"]);
  });

  it("starts in any direction where no street runs that way", async () => {
    const urls = stubOsrm([
      Response.json({ code: "NoSegment", message: "x" }, { status: 400 }),
      Response.json(answer),
    ]);
    const result = await osrmService.getRoute(waypoints, "driving", { heading: 90 });

    expect(result.routes).toHaveLength(1);
    expect(urls).toHaveLength(2);
    expect(urls[1]?.searchParams.has("bearings")).toBe(false);
    expect(urls[1]?.searchParams.has("radiuses")).toBe(false);
  });

  it("asks once when no direction is given", async () => {
    const urls = stubOsrm([Response.json({ code: "NoRoute", message: "x" }, { status: 400 })]);
    await expect(osrmService.getRoute(waypoints, "driving")).resolves.toMatchObject({ routes: [] });
    expect(urls).toHaveLength(1);
  });
});

it.each(["", "https://router.project-osrm.org/", "http://ROUTER.project-osrm.org.:8000/other"])(
  "rejects absent and demo URLs (%s)",
  (url) => {
    expect(() => createOsrmService(http, url)).toThrow();
  },
);

describe("osrmService trips without a route", () => {
  afterEach(() => vi.unstubAllGlobals());
  const waypoints: [number, number][] = [
    [0, 0],
    [0.001, 0],
  ];

  it.each(["NoRoute", "NoSegment"])("answers no routes for OSRM's %s", async (code) => {
    vi.stubGlobal("fetch", async () => Response.json({ code, message: "x" }, { status: 400 }));
    await expect(osrmService.getRoute(waypoints, "driving")).resolves.toEqual({
      waypoints,
      routes: [],
      activeRouteIndex: 0,
    });
  });

  it.each(["NoTrips", "NoSegment"])("recognizes %s on a regional optimizer", async (code) => {
    const regional = { ...osrmService, getCoverage: () => [{ outer: [], exclusions: [] }] };
    vi.stubGlobal("fetch", async () => Response.json({ code }, { status: 400 }));
    await expect(regional.optimizeRoute?.(waypoints, "driving")).resolves.toMatchObject({
      routes: [],
    });
    await expect(osrmService.optimizeRoute?.(waypoints, "driving")).rejects.toThrow(
      "OSRM trip error 400",
    );
    vi.stubGlobal("fetch", async () => Response.json({ code }, { status: 503 }));
    await expect(regional.optimizeRoute?.(waypoints, "driving")).rejects.toThrow(
      "OSRM trip error 503",
    );
  });

  it.each(["getRoute", "optimizeRoute"] as const)(
    "%s declines road types its graph cannot avoid together",
    async (method) => {
      vi.stubGlobal("fetch", async () =>
        Response.json(
          { code: "InvalidValue", message: "Exclude flag combination is not supported." },
          { status: 400 },
        ),
      );
      await expect(
        osrmService[method]?.(waypoints, "driving", { avoidHighways: true, avoidTolls: true }),
      ).rejects.toThrow(ProviderDeclinedError);
      await expect(osrmService[method]?.(waypoints, "driving")).rejects.toThrow(/error 400/);
    },
  );

  it("fails on any other OSRM error", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ code: "InvalidQuery", message: "x" }, { status: 400 }),
    );
    await expect(osrmService.getRoute(waypoints, "driving")).rejects.toThrow("OSRM error 400");
    vi.stubGlobal("fetch", async () => new Response("bad gateway", { status: 502 }));
    await expect(osrmService.getRoute(waypoints, "driving")).rejects.toThrow("OSRM error 502");
    // A server error is not an answer, whatever code its body carries.
    vi.stubGlobal("fetch", async () => Response.json({ code: "NoRoute" }, { status: 503 }));
    await expect(osrmService.getRoute(waypoints, "driving")).rejects.toThrow("OSRM error 503");
  });
});
