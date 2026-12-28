import { describe, expect, it } from "vitest";
import type { Route } from "../types/routing";
import { buildGroundNavigationPackage } from "./groundPackage";

function route(overrides: Partial<Route> = {}): Route {
  return {
    distance: 1_000,
    duration: 120,
    geometry: [
      [8.68, 50.11],
      [8.69, 50.12],
      [8.7, 50.13],
    ],
    steps: [],
    legs: [],
    mode: "driving",
    ...overrides,
  } as unknown as Route;
}

const input = (overrides: Record<string, unknown> = {}) => ({
  route: route(),
  mode: "driving" as const,
  destinationWaypoints: [
    [8.68, 50.11],
    [8.7, 50.13],
  ] as [number, number][],
  routeSelectionIntent: "automatic" as const,
  locale: "en" as const,
  units: "metric" as const,
  settings: {
    voiceEnabled: true,
    keepScreenOn: true,
    voiceTiming: "normal" as const,
    speedCameraAlerts: true,
    incidentAlerts: true,
    avoidIncidents: true,
    fasterRoutes: true,
  },
  ...overrides,
});

describe("buildGroundNavigationPackage", () => {
  it("carries the original intent separately from the active leg, and rejects private extras", () => {
    const journey = {
      version: 2,
      mode: "driving",
      waypoints: [
        { lng: 8, lat: 50 },
        { lng: 9, lat: 51, label: "Museum", place: { placeId: "osm:node/9" } },
      ],
    };
    const flags = { parkingLeg: true, followsTrack: true };
    const built = buildGroundNavigationPackage(input({ journey, ...flags }));
    expect(built).toMatchObject({ ok: true, startPackage: { journey, ...flags } });
    expect(
      buildGroundNavigationPackage(input({ journey: { ...journey, token: "private" } })).ok,
    ).toBe(false);
  });

  it("preserves the provider, options, alternatives and waypoints", () => {
    const result = buildGroundNavigationPackage(
      input({
        routeProvider: "valhalla",
        routeOptions: { avoidTolls: true },
        alternatives: [route({ distance: 1_200 })],
        routeSelectionIntent: "userSelected",
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.startPackage.routeProvider).toBe("valhalla");
    expect(result.startPackage.routeOptions).toEqual({ avoidTolls: true });
    expect(result.startPackage.alternatives).toMatchObject([
      { distance: 1_200, geometry: route().geometry },
    ]);
    expect(result.startPackage.destinationWaypoints).toEqual([
      [8.68, 50.11],
      [8.7, 50.13],
    ]);
    expect(result.startPackage.routeSelectionIntent).toBe("userSelected");

    expect(result.startPackage.kind).toBe("ground");
    expect(result.startPackage.route.geometry).toEqual(route().geometry);
  });

  it("carries no field the schema does not name", () => {
    const contaminated = route() as unknown as Record<string, unknown>;
    contaminated.queryClient = { cache: "should not cross" };
    contaminated.authorization = "Bearer secret";

    const result = buildGroundNavigationPackage(input({ route: contaminated }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The route schema passes unknown keys through, which is right for the
    // router and wrong for something written to durable native storage.
    const sent = result.startPackage.route as unknown as Record<string, unknown>;
    expect(sent.queryClient).toBeUndefined();
    expect(sent.authorization).toBeUndefined();
  });

  it("carries what the server said about the road conditions on the route", () => {
    const roadConditionImpact = {
      availability: "current",
      evaluatedAt: "2026-08-09T08:00:00Z",
      validUntil: null,
      reasons: [],
    };
    const result = buildGroundNavigationPackage(input({ roadConditionImpact }));
    expect(result).toMatchObject({ ok: true, startPackage: { roadConditionImpact } });
  });

  it("refuses a route with no line to follow", () => {
    expect(
      buildGroundNavigationPackage(input({ route: route({ geometry: [[8.68, 50.11]] }) })),
    ).toEqual({ ok: false, code: "no-geometry" });
  });

  it("refuses a trip with no destination", () => {
    expect(buildGroundNavigationPackage(input({ destinationWaypoints: [] }))).toEqual({
      ok: false,
      code: "no-destination",
    });
  });

  it("refuses locally rather than letting the shell reject an oversize trip", () => {
    const huge = route({
      geometry: Array.from({ length: 60_001 }, (_, index) => [8 + index * 1e-6, 50]) as never,
    });

    // Told before Start does anything, not seconds after the driver tapped it.
    expect(buildGroundNavigationPackage(input({ route: huge })).ok).toBe(false);
    expect(buildGroundNavigationPackage(input({ route: huge }))).toEqual({
      ok: false,
      code: "route-too-large",
    });
  });

  it("leaves out the alternatives that do not fit beside the route", () => {
    const long = (points: number) =>
      route({
        geometry: Array.from({ length: points }, (_, index) => [8 + index * 1e-6, 50]) as never,
      });
    const alternatives = [long(10_000), long(30_000), long(1_000)];

    const sent = buildGroundNavigationPackage(input({ route: long(40_000), alternatives }));
    expect(sent.ok && sent.startPackage.alternatives).toHaveLength(1);
    const kept = buildGroundNavigationPackage(
      input({ route: long(40_000), alternatives, inPage: true }),
    );
    expect(kept.ok && kept.startPackage.alternatives).toHaveLength(3);
  });

  it("measures what a route weighs, not only how long it is", () => {
    const wordy = (steps: number) =>
      route({
        steps: Array.from({ length: steps }, () => ({
          instruction: "向右转".repeat(170),
          distance: 10,
          duration: 1,
          coordinates: [[8.68, 50.11]],
          maneuver: { type: "turn", location: [8.68, 50.11] },
        })) as never,
      });
    expect(buildGroundNavigationPackage(input({ route: wordy(3_500) })).ok).toBe(true);
    const sent = buildGroundNavigationPackage(
      input({ route: wordy(2_500), alternatives: [wordy(1_000), wordy(500)] }),
    );
    expect(sent.ok && sent.startPackage.alternatives).toHaveLength(1);
  });

  it("follows a route of any length in the page, which sends it nowhere", () => {
    const huge = route({
      geometry: Array.from({ length: 60_001 }, (_, index) => [8 + index * 1e-6, 50]) as never,
    });
    expect(buildGroundNavigationPackage(input({ route: huge, inPage: true })).ok).toBe(true);
  });

  it.each([{ route: route({ mode: "walking" }) }, { alternatives: [route({ mode: "walking" })] }])(
    "has no place for a route for another means of travel",
    (routes) => {
      expect(buildGroundNavigationPackage(input(routes))).toEqual({
        ok: false,
        code: "invalid-package",
      });
    },
  );

  it("keeps at most the eight alternatives the protocol allows", () => {
    const result = buildGroundNavigationPackage(
      input({ alternatives: Array.from({ length: 12 }, () => route()) }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.startPackage.alternatives).toHaveLength(8);
  });
});

it("retains copied canonical geometry spans through the installed-navigation package", () => {
  const a = { sourceId: "same", name: "Supplier", attributionText: "A required" };
  const r = route({
    contributors: [a],
    fieldContributors: { geometry: [a], duration: [] },
    geometryContributors: [
      { startIndex: 0, endIndex: 1, contributors: [a] },
      { startIndex: 1, endIndex: 2, contributors: [] },
    ],
  });
  const result = buildGroundNavigationPackage(input({ route: r, alternatives: [r] }));
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const serialized = JSON.parse(JSON.stringify(result.startPackage));
  expect(serialized.route.geometryContributors).toEqual(r.geometryContributors);
  expect(serialized.alternatives[0].fieldContributors).toEqual(r.fieldContributors);
  a.attributionText = "Later notice";
  expect(
    (result.startPackage.route.geometryContributors as Route["geometryContributors"])?.[0]
      ?.contributors?.[0]?.attributionText,
  ).toBe("A required");
});

it("detaches child receipts and field ownership for primary and alternative native routes", () => {
  const receipt = { sourceId: "child", name: "Child", publisher: { name: "Acquired publisher" } };
  const step = {
    instruction: "Continue",
    distance: 10,
    duration: 2,
    coordinates: route().geometry,
    contributors: [receipt],
    fieldContributors: { instruction: [receipt], coordinates: [] },
    verbalPre: "Continue ahead",
    maneuver: { type: "continue", modifier: "straight" },
    lanes: [{ indications: ["straight"], valid: true }],
  };
  const r = route({
    steps: [step],
    legs: [
      {
        distance: 10,
        duration: 2,
        geometry: route().geometry,
        contributors: [],
        fieldContributors: { steps: [receipt], geometry: [] },
        steps: [step],
      },
    ],
  });
  const expected = JSON.parse(JSON.stringify(r));
  const built = buildGroundNavigationPackage(input({ route: r, alternatives: [r] }));
  expect(built.ok).toBe(true);
  if (!built.ok) return;
  receipt.publisher.name = "Later publisher";
  step.contributors.push({ sourceId: "later", name: "Later", publisher: { name: "Later" } });
  step.fieldContributors.coordinates.push(receipt as never);
  for (const held of [built.startPackage.route, ...built.startPackage.alternatives]) {
    expect(held.steps).toEqual(expected.steps);
    expect(held.legs).toEqual(expected.legs);
  }
});

it("rejects malformed child contributor metadata before creating a native package", () => {
  const r = route({
    steps: [{ instruction: "Continue", contributors: { sourceId: "bad" } }] as never,
  });
  expect(buildGroundNavigationPackage(input({ route: r }))).toEqual({
    ok: false,
    code: "invalid-package",
  });
});
