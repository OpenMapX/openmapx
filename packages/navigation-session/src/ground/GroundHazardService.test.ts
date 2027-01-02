import type { RoadHazards } from "@openmapx/core/navigation";
import { type ApiClient, ApiClientError } from "@openmapx/core/navigation/api";
import { describe, expect, it, vi } from "vitest";
import { GroundHazardService, type HazardOutcome } from "./GroundHazardService";
import { type DriveOptions, drivingAt, pointAt, routeIdOf } from "./testing/straightRoad";

const serverClock = vi.hoisted(() => ({ aheadMs: 0 }));
vi.mock("@openmapx/core/navigation/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  serverNow: () => Date.now() + serverClock.aheadMs,
}));

const EVENTS = "/api/integrations/road-conditions/events";
const ALERTS = "/api/integrations/routing/navigation/alerts";
const COUNTRY = "/api/integrations/geocoding/geocode/country";

/** A closure of a stretch of the road, as the server sends it. */
const closure = (fromMeters: number) => ({
  type: "Feature",
  geometry: {
    type: "LineString",
    coordinates: [pointAt(fromMeters), pointAt(fromMeters + 200)],
  },
  properties: {
    id: `closure-${fromMeters}`,
    kind: "restriction",
    type: "road_closed",
    validity: { status: "active" },
    severity: { label: "critical" },
    origin: "feed",
    effects: [],
  },
});
/** A camera beside the road, as the server sends it. */
const camera = (alongMeters: number) => {
  const [lng, lat] = pointAt(alongMeters);
  return {
    id: `camera-${alongMeters}`,
    type: "speed_camera",
    lat,
    lng,
    roads: [
      {
        wayId: 1,
        line: [pointAt(alongMeters - 40), pointAt(alongMeters), pointAt(alongMeters + 40)],
        anchorIndex: 1,
        forward: true,
        backward: true,
      },
    ],
  };
};

type Answers = Partial<Record<string, unknown>>;

/** Asks for the hazards of a trip that wants all of them unless told otherwise. */
async function ask(answers: Answers, options: DriveOptions = {}, along = 0) {
  const calls: Array<{ path: string; params: Record<string, string> }> = [];
  const client = {
    get: async (path: string, params: Record<string, string>) => {
      calls.push({ path, params });
      const answer = answers[path];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params) : answer;
    },
  } as unknown as ApiClient;
  const session = drivingAt(along, {
    ...options,
    settings: { incidentAlerts: true, speedCameraAlerts: true, ...options.settings },
    payload: { hazardsAsked: { atMs: 1, bucket: Math.floor(along / 5_000) } },
  });
  const outcome = await new GroundHazardService({ client }).request(session);
  expect(outcome?.routeId).toBe(routeIdOf(session));
  return { outcome, calls, to: (path: string) => calls.filter((call) => call.path === path) };
}

function answered(outcome: HazardOutcome | null) {
  if (!outcome) throw new Error("no answer");
  return outcome;
}

describe("GroundHazardService", () => {
  it("finds what lies on the road ahead, by its distance along the route", async () => {
    const { outcome } = await ask({
      [EVENTS]: { features: [closure(12_000)] },
      [ALERTS]: { alerts: [camera(3_000)] },
    });
    const { incidents, alerts } = answered(outcome);
    expect(incidents).toMatchObject({ complete: true, noSource: false });
    expect(incidents?.items).toEqual([
      expect.objectContaining({ id: "closure-12000", type: "traffic_incident" }),
    ]);
    expect(incidents?.items[0]?.alongMeters).toBeCloseTo(12_000, -2);
    expect(alerts.complete).toBe(true);
    expect(alerts.items[0]).toMatchObject({ id: "camera-3000", type: "speed_camera" });
    expect(alerts.items[0]?.alongMeters).toBeCloseTo(3_000, -2);
  });

  it("asks for the stretch the driver is on and what can be warned of from it", async () => {
    const { to } = await ask({ [EVENTS]: {}, [ALERTS]: {} }, {}, 12_000);
    const [west = 0, , east = 0] = (to(EVENTS)[0]?.params.bbox ?? "").split(",").map(Number);
    expect(west).toBeLessThan(pointAt(10_000)[0]);
    expect(west).toBeGreaterThan(pointAt(5_000)[0]);
    expect(east).toBeGreaterThan(pointAt(40_000)[0]);
    const boxes = to(ALERTS).map(({ params }) => (params.bbox ?? "").split(",").map(Number));
    expect(Math.max(...boxes.map(([, , , e = 0]) => e))).toBeGreaterThan(pointAt(15_500)[0]);
  });

  it("asks for what the driver may be warned of, not for what the map may show", async () => {
    const shownOnly = (params: { use?: string }) => ({
      features: params.use === "alerts" ? [closure(9_000)] : [closure(6_000), closure(9_000)],
    });
    const { outcome, to } = await ask({ [EVENTS]: shownOnly, [ALERTS]: {} });
    expect(to(EVENTS).map(({ params }) => params.use)).toEqual(["alerts"]);
    expect(answered(outcome).incidents?.items.map(({ id }) => id)).toEqual(["closure-9000"]);
  });

  it("keeps a closure announced for later with its hour, and what binds the driver alone", async () => {
    const feature = closure(9_000);
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const shut = (applicability: object) => ({
      ...{ id: "c", kind: "closure", v: 1, scope: "road", applicability },
      ...{ compliance: "mandatory", normalization: "complete" },
    });
    const planned = { validity: { status: "planned", start }, effects: [shut({ kind: "all" })] };
    const lorries = { kind: "classes", include: [{ class: "hgv" }] };
    const of = async (over: object) => {
      const features = [{ ...feature, properties: { ...feature.properties, ...over } }];
      const { outcome } = await ask({ [EVENTS]: { features }, [ALERTS]: {} });
      return answered(outcome).incidents?.items[0]?.impacts;
    };
    expect(await of(planned)).toEqual([{ validity: { start }, closesRoad: true }]);
    expect(await of({ kind: "closure", effects: [shut(lorries)] })).toEqual([]);
  });

  it("keeps the server's deadline of an incident by this device's clock", async () => {
    const ends = (expiresAt: number) => {
      const feature = closure(9_000);
      const properties = { ...feature.properties, expiresAt: new Date(expiresAt).toISOString() };
      return { features: [{ ...feature, properties }] };
    };
    const now = 1_800_000_000_000;
    vi.useFakeTimers({ now, toFake: ["Date"] });
    try {
      serverClock.aheadMs = 600_000;
      const { outcome } = await ask({ [EVENTS]: ends(now + 660_000), [ALERTS]: {} });
      expect(answered(outcome).incidents?.items[0]?.expiresAtMs).toBe(now + 60_000);
      const late = await ask({ [EVENTS]: ends(now + 590_000), [ALERTS]: {} });
      expect(answered(late.outcome).incidents).toMatchObject({ items: [], complete: true });
    } finally {
      serverClock.aheadMs = 0;
      vi.useRealTimers();
    }
  });

  it("asks for no incidents that the driver does not want", async () => {
    const { outcome, to } = await ask(
      { [ALERTS]: {} },
      { settings: { incidentAlerts: false, avoidIncidents: false } },
    );
    expect(answered(outcome).incidents).toBeUndefined();
    expect(to(EVENTS)).toEqual([]);
  });

  it.each([
    ["fails", new Error("offline")],
    ["leaves some out", { features: [], partial: true }],
    ["is cut short", { features: [], truncated: true }],
  ])("does not take an answer for complete that %s", async (_label, answer) => {
    const { outcome } = await ask({ [EVENTS]: answer, [ALERTS]: new Error("offline") });
    const { incidents, alerts } = answered(outcome);
    expect(incidents).toMatchObject({ complete: false, noSource: false });
    expect(alerts).toEqual({ items: [], complete: false });
  });

  it("keeps what one source knows when the other is out of time", async () => {
    vi.useFakeTimers();
    try {
      const client = {
        get: (path: string, _params: unknown, { signal }: { signal: AbortSignal }) =>
          path === EVENTS
            ? Promise.resolve({ features: [closure(12_000)] })
            : new Promise((_, reject) =>
                signal.addEventListener("abort", () => reject(new Error("aborted"))),
              ),
      } as unknown as ApiClient;
      const session = drivingAt(0, { settings: { incidentAlerts: true } });
      const pending = new GroundHazardService({ client }).request(session);
      await vi.advanceTimersByTimeAsync(30_000);
      const { incidents, alerts } = answered(await pending);
      expect(incidents).toMatchObject({ complete: true, items: [{ id: "closure-12000" }] });
      expect(alerts).toEqual({ items: [], complete: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells an instance without a source from one that failed", async () => {
    const noSource = new ApiClientError(404, { code: "NO_SOURCE" }, null);
    const { outcome } = await ask({ [EVENTS]: noSource, [ALERTS]: {} });
    expect(answered(outcome).incidents).toMatchObject({ complete: false, noSource: true });
  });

  describe("the country of a camera", () => {
    const spans = (countryCode: string | null) => ({
      guided: { routeCountries: [{ fromMeters: 0, toMeters: 100_000, countryCode }] },
    });
    const answers = { [EVENTS]: {}, [ALERTS]: { alerts: [camera(3_000)] } };

    it("is not looked up where the route's own countries tell it", async () => {
      expect((await ask(answers, spans("AT"))).to(COUNTRY)).toEqual([]);
      // Nor while they may still come.
      expect((await ask(answers)).to(COUNTRY)).toEqual([]);
    });

    it("is looked up at both ends of the way to it where they have a gap", async () => {
      const { outcome, to } = await ask(
        { ...answers, [COUNTRY]: { countryCode: "at" } },
        spans(null),
      );
      expect(answered(outcome).alerts.items[0]?.countries).toEqual(["at", "at"]);
      const asked = to(COUNTRY).map(({ params }) => Number(params.lng));
      expect(asked[0]).toBeCloseTo(pointAt(2_500)[0], 3);
      expect(asked[1]).toBeCloseTo(pointAt(3_000)[0], 3);
    });

    it("stays unknown when the lookup fails, and is not asked for twice", async () => {
      const failed = await ask({ ...answers, [COUNTRY]: new Error("offline") }, spans(null));
      expect(answered(failed.outcome).alerts.items[0]?.countries).toEqual([null, null]);
      const nameless = await ask({ ...answers, [COUNTRY]: {} }, spans(null));
      expect(answered(nameless.outcome).alerts.items[0]?.countries).toEqual([null, null]);

      const known: RoadHazards = {
        incidents: [],
        incidentsComplete: true,
        incidentsMissing: false,
        alerts: [
          {
            id: "camera-3000",
            type: "speed_camera",
            coord: pointAt(3_000),
            alongMeters: 3_000,
            countries: ["at", "at"],
          },
        ],
      };
      const again = await ask(answers, { guided: { ...spans(null).guided, hazards: known } });
      expect(again.to(COUNTRY)).toEqual([]);
      expect(answered(again.outcome).alerts.items[0]?.countries).toEqual(["at", "at"]);

      const partial = {
        ...known,
        alerts: known.alerts.map((alert) => ({ ...alert, countries: ["at"] })),
      };
      const retried = await ask(
        { ...answers, [COUNTRY]: { countryCode: "at" } },
        { guided: { ...spans(null).guided, hazards: partial } },
      );
      expect(retried.to(COUNTRY)).toHaveLength(2);
      expect(answered(retried.outcome).alerts.items[0]?.countries).toEqual(["at", "at"]);
    });

    it("is of no interest to someone who wants no camera warnings", async () => {
      const { to } = await ask(answers, { ...spans(null), settings: { speedCameraAlerts: false } });
      expect(to(COUNTRY)).toEqual([]);
    });
  });

  it("has no answer once it was given up", async () => {
    const client = {
      get: (_path: string, _params: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    } as unknown as ApiClient;
    const hazards = new GroundHazardService({ client });
    const pending = hazards.request(drivingAt(0));
    hazards.abortAll();
    expect(await pending).toBeNull();
  });
});
