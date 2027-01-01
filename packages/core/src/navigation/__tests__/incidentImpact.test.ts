import { describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import type { RoadConditionEvent } from "../../types/roadConditions";
import { incidentAt } from "../incidentImpact";
import { projectEventsToRoute } from "../incidentProjection";

type Effect = RoadConditionEvent["effects"][number];
type Mode = NonNullable<NonNullable<Parameters<typeof projectEventsToRoute>[3]>["mode"]>;

const route: LngLat[] = [
  [13.0, 52.0],
  [13.1, 52.0],
];
/** A Friday, 12:00 UTC: when the answer came. */
const NOON = Date.parse("2026-09-11T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const effect = (kind: string, fields: Record<string, unknown> = {}): Effect =>
  ({
    id: kind,
    kind,
    v: 1,
    applicability: { kind: "all" },
    compliance: "mandatory",
    normalization: "complete",
    ...(kind === "closure" ? { scope: "road" } : {}),
    ...fields,
  }) as Effect;
const lorries = { kind: "classes", include: [{ class: "hgv" }, { class: "truck" }] };
const weight = (value: number) => ({
  kind: "classes",
  include: [
    { when: [{ dimension: "gross_weight", operator: "gt", value: { value, unit: "kg" } }] },
  ],
});
/** In force from 20:00 to 06:00 UTC on every day. */
const nights = {
  status: "active",
  start: "2026-09-07T00:00:00Z",
  end: "2026-09-30T00:00:00Z",
  periods: [
    {
      startDate: "2026-09-07",
      endDate: "2026-09-30",
      startTime: "20:00",
      duration: "PT10H",
      scheduleTimezone: "UTC",
    },
  ],
} as RoadConditionEvent["validity"];

/** The alert of one situation on the route, as a trip in `mode` holds it. */
function alertOf(over: Partial<RoadConditionEvent>, mode: Mode = "driving") {
  const event = {
    id: "a",
    source: "s",
    provider: "p",
    kind: "closure",
    type: "closure",
    severity: { label: "major" },
    certainty: "observed",
    temporality: "live",
    planned: false,
    geometry: { type: "Point", coordinates: [13.05, 52.0] },
    validity: { status: "active" },
    effects: [effect("closure")],
    origin: "feed",
    attribution: { provider: "s" },
    fetchedAt: "2026-09-11T12:00:00Z",
    ...over,
  } as RoadConditionEvent;
  const [alert] = projectEventsToRoute([event], route, 0, { mode, clock: new Date(NOON) });
  if (!alert) throw new Error("not on the route");
  return alert;
}
/** What the trip may say of it at an instant: nothing, or whether it closes the road. */
const at = (alert: ReturnType<typeof alertOf>, atMs: number) =>
  incidentAt(alert, atMs)?.closesRoad ?? null;

describe("a situation judged while the trip runs", () => {
  it("holds when it is in effect, not when it was announced", () => {
    expect(at(alertOf({}), NOON)).toBe(true);
    const later = { status: "planned", start: "2026-09-11T13:00:00Z", end: "2026-09-11T14:00:00Z" };
    for (const over of [
      { validity: later },
      { kind: "roadworks", type: "works", validity: later },
      { kind: "roadworks", type: "works", validity: later, effects: [] },
    ] as Partial<RoadConditionEvent>[]) {
      const alert = alertOf(over);
      expect(at(alert, NOON)).toBeNull();
      expect(at(alert, NOON + HOUR - 1)).toBeNull();
      // No new answer: the trip knows the hour it was announced for.
      expect(at(alert, NOON + HOUR)).toBe((over.effects?.length ?? 1) > 0);
      expect(at(alert, NOON + 2 * HOUR)).toBeNull();
    }
  });

  it("begins and ends a night closure by its hours", () => {
    for (const over of [
      { validity: nights },
      { effects: [effect("closure", { validity: nights })] },
    ]) {
      const alert = alertOf(over as Partial<RoadConditionEvent>);
      const evening = Date.parse("2026-09-11T20:00:00Z");
      expect(
        [NOON, evening - 1, evening, evening + 10 * HOUR - 1, evening + 10 * HOUR].map((t) =>
          at(alert, t),
        ),
      ).toEqual([null, null, true, true, null]);
    }
  });

  it("says by day that works are there, and that they close the road only at night", () => {
    const alert = alertOf({
      kind: "roadworks",
      type: "works",
      effects: [effect("closure", { validity: nights })],
    });
    expect(at(alert, NOON)).toBe(false);
    expect(at(alert, NOON + 9 * HOUR)).toBe(true);
  });

  it("does not call a closure by the speed limit or the detour beside it", () => {
    const beside = [
      effect("speed_limit", { limit: { value: 60, unit: "km/h" } }),
      effect("detour"),
    ];
    const alert = alertOf({ effects: [effect("closure", { validity: nights }), ...beside] });
    expect(at(alert, NOON)).toBeNull();
    expect(at(alert, NOON + 9 * HOUR)).toBe(true);
  });

  it("holds no more than its source vouches for", () => {
    for (const status of ["suspended", "unknown", "ended", "cancelled"] as const) {
      expect(at(alertOf({ validity: { status }, effects: [] }), NOON), status).toBeNull();
    }
    expect(at(alertOf({ temporality: "scheduled", effects: [] }), NOON)).toBeNull();
    const ends = alertOf({ expiresAt: "2026-09-11T12:05:00Z" });
    expect([at(ends, NOON + 5 * MINUTE - 1), at(ends, NOON + 5 * MINUTE)]).toEqual([true, null]);
  });

  it("counts the delay that applies now", () => {
    const delay = effect("delay", {
      delay: { value: 900, unit: "s" },
      validity: { status: "active", end: "2026-09-11T13:00:00Z" },
    });
    const alert = alertOf({ kind: "incident", type: "accident", effects: [delay] });
    expect(incidentAt(alert, NOON)?.delaySeconds).toBe(900);
    expect(incidentAt(alert, NOON + HOUR)).not.toHaveProperty("delaySeconds");
  });
});

describe("whom a rule binds", () => {
  const ban = (fields: Record<string, unknown>) =>
    alertOf({
      kind: "restriction",
      type: "access",
      effects: [effect("access", { mode: "prohibited", ...fields })],
    });
  const limit = (dimension: string, value: number, unit: string) =>
    alertOf({
      kind: "restriction",
      type: "dimension",
      effects: [
        effect("dimension_limit", {
          dimension,
          operator: "lte",
          meaning: "maximum_permitted",
          value: { value, unit },
        }),
      ],
    });

  it("leaves out for a car what only lorries have to follow", () => {
    expect(at(ban({ applicability: lorries }), NOON)).toBeNull();
    expect(at(ban({ applicability: weight(7_500) }), NOON)).toBeNull();
    expect(
      at(alertOf({ effects: [effect("closure", { applicability: lorries })] }), NOON),
    ).toBeNull();
    expect(
      at(
        alertOf({
          kind: "restriction",
          type: "access",
          effects: [effect("hazmat", { mode: "prohibited" })],
        }),
        NOON,
      ),
    ).toBeNull();
    expect(at(limit("gross_weight", 7_500, "kg"), NOON)).toBeNull();
    expect(at(limit("height", 3.8, "m"), NOON)).toBeNull();
    expect(
      at(ban({ applicability: { kind: "all", except: [{ class: "car" }] } }), NOON),
    ).toBeNull();
  });

  it("keeps what a car may have to follow, and what the source leaves open", () => {
    for (const applicability of [
      { kind: "all" },
      { kind: "unknown" },
      weight(2_800),
      { kind: "classes", include: [{ class: "hgv" }, { class: "motor_vehicle" }] },
      { kind: "all", except: [{ usage: "residents" }] },
    ]) {
      expect(at(ban({ applicability }), NOON), JSON.stringify(applicability)).toBe(false);
    }
    expect(at(limit("width", 2, "m"), NOON)).toBe(false);
    expect(at(limit("height", 2.1, "m"), NOON)).toBe(false);
  });

  it("still warns everyone of an accident that closes the road to lorries alone", () => {
    const accident = { kind: "incident", type: "accident" };
    const effects = [effect("closure", { applicability: lorries })];
    expect(at(alertOf({ ...accident, effects }), NOON)).toBe(false);
  });

  it("asks who travels", () => {
    const cyclists = { applicability: { kind: "classes", include: [{ class: "bicycle" }] } };
    const closed = (over: Record<string, unknown>, mode: Mode) =>
      at(alertOf({ effects: [effect("closure", over)] }, mode), NOON);
    expect(closed(cyclists, "driving")).toBeNull();
    expect(closed(cyclists, "cycling")).not.toBeNull();
    expect(closed({ scope: "cycleway" }, "driving")).toBeNull();
    expect(closed({ scope: "cycleway" }, "cycling")).not.toBeNull();
    expect(closed({ scope: "rest_area" }, "driving")).toBeNull();
  });
});

describe("a report nobody confirmed", () => {
  const report = (evidence?: RoadConditionEvent["evidence"]) =>
    incidentAt(alertOf({ origin: "crowd", ...(evidence ? { evidence } : {}) }), NOON);

  it("is a report, and closes no road", () => {
    for (const state of ["self_reported", "corroborated", undefined]) {
      const alert = report(state ? { state, routingEligible: false } : undefined);
      expect(alert, state).toMatchObject({ unconfirmed: true, closesRoad: false });
    }
  });

  it("is a closure once it is confirmed here", () => {
    const confirmed = report({ state: "externally_resolved", routingEligible: true });
    expect(confirmed).toMatchObject({ closesRoad: true });
    expect(confirmed).not.toHaveProperty("unconfirmed");
    // A peer's word on it is that it is so, not that this instance may act on it.
    const elsewhere = report({ state: "externally_resolved", routingEligible: false });
    expect(elsewhere).toMatchObject({ closesRoad: false });
    expect(elsewhere).not.toHaveProperty("unconfirmed");
  });
});
