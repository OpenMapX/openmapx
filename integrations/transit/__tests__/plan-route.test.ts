import type {
  HostIntegrationContext,
  TransitProvider,
  TripPlanRequest,
} from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { withAttribution } from "@openmapx/mobility-core/result";
import type { TripPlan } from "@openmapx/mobility-core/transit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setup } from "../index.js";

interface Reply {
  statusCode: number;
  body?: unknown;
  header(name: string, value: string): Reply;
  status(code: number): Reply;
  send(value: unknown): Reply;
}
type Handler = (
  request: { query: Record<string, string>; body?: unknown },
  reply: Reply,
) => Promise<void>;

const BRUSSELS = { from_lat: "50.85", from_lng: "4.35" };
const ANTWERP = { to_lat: "51.22", to_lng: "4.42" };
const NOW = new Date("2026-11-10T08:15:42.123Z");

function tripPlan(cursors: { next?: string; previous?: string } = {}): TripPlan {
  const from = { name: "Bruxelles-Central", stopId: "pt:a", lat: 50.85, lng: 4.35 };
  const to = { name: "Antwerpen-Centraal", stopId: "pt:b", lat: 51.22, lng: 4.42 };
  return {
    from,
    to,
    source: "transit-plan-test",
    instance: "pt",
    provider: "pt",
    datasetEpoch: "E1",
    ...(cursors.next ? { nextPageCursor: cursors.next } : {}),
    ...(cursors.previous ? { previousPageCursor: cursors.previous } : {}),
    itineraries: [
      {
        id: "itinerary-1",
        startTime: "2026-11-10T09:00:00.000Z",
        endTime: "2026-11-10T09:45:00.000Z",
        duration: 2700,
        transfers: 0,
        walkDistance: 0,
        legs: [
          {
            mode: "rail",
            from,
            to,
            startTime: "2026-11-10T09:00:00.000Z",
            endTime: "2026-11-10T09:45:00.000Z",
            geometry: {
              type: "LineString",
              coordinates: [
                [4.35, 50.85],
                [4.42, 51.22],
              ],
            },
          },
        ],
      },
    ],
  };
}

/** The route under a real orchestrator with one planner, whose requests are the boundary. */
function fixture(rentalFilters = false, withFallback = false) {
  const planTrip = vi.fn(async (_request: TripPlanRequest) =>
    withAttribution(
      [tripPlan({ next: "cursor-next", previous: "cursor-prev" })],
      [],
      freshnessNow(),
    ),
  );
  const provider: TransitProvider = {
    id: "transit-plan-test",
    prefix: "pt:",
    priority: 1,
    role: "baseline",
    coverage: { all: true },
    planningMetadata: withFallback
      ? { source: "local", instance: "first", datasetEpoch: "E1", rentalFormFactors: ["CAR"] }
      : undefined,
    attribution: [],
    capabilities: {
      stops: {
        lookup: false,
        nearby: false,
        bbox: false,
        search: false,
        infrastructure: false,
        platforms: false,
        timetable: false,
      },
      departures: false,
      arrivals: false,
      routes: { lookup: false, forStop: false, stops: false, geometry: false },
      planning: true,
      planningFeatures: {
        maxTransfers: true,
        transferBuffer: true,
        wheelchairRequired: true,
        bikeTransport: false,
        elevation: false,
        chaining: true,
        rentalFilters,
        detailedTransfers: false,
        paging: true,
        refresh: false,
      },
      vehiclePositions: false,
      vehicleJourney: false,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      facilities: false,
    },
    healthCheck: async () => ({ status: "up" }),
    planTrip,
  };
  const fallbackPlan = vi.fn(async (_request: TripPlanRequest) =>
    withAttribution([tripPlan({ next: "hosted-next" })], [], freshnessNow()),
  );
  const fallback: TransitProvider = {
    ...provider,
    id: "fallback",
    prefix: "fb:",
    role: "fallback",
    planningMetadata: {
      source: "hosted",
      instance: "hosted",
      datasetEpoch: "E2",
      rentalFormFactors: ["CAR"],
    },
    planTrip: fallbackPlan,
  };
  const handlers = new Map<string, Handler>();
  const ctx = {
    cache: {
      get: async () => null,
      set: async () => {},
      del: async () => {},
      withCache: async (_key: string, _ttl: number, load: () => Promise<unknown>) => load(),
    },
    providerHealth: {
      isHealthy: async () => true,
      recordSuccess: async () => {},
      recordFailure: async () => {},
    },
    getDisallowedSourceIds: async () => new Set<string>(),
    getProviderOrder: () => [],
    getIntegrationsByDomain: () => [
      {
        id: "planner-test",
        manifest: { dataSources: [{ sourceId: "test-source" }] },
        providers: new Map([["transit", withFallback ? [provider, fallback] : [provider]]]),
      },
    ],
    registerSearchSuggestionProvider: () => {},
    registerRoute: (method: string, path: string, handler: Handler) =>
      handlers.set(`${method} ${path}`, handler),
  } as unknown as HostIntegrationContext;
  setup(ctx);

  async function invoke(route: string, query: Record<string, string>, body?: unknown) {
    const handler = handlers.get(route);
    if (!handler) throw new Error(`Missing ${route}`);
    const reply: Reply = {
      statusCode: 200,
      header() {
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(value) {
        this.body = value;
        return this;
      },
    };
    await handler({ query, body }, reply);
    return reply;
  }
  const plan = (query: Record<string, string>) => invoke("GET /plan", query);
  const chain = (options: Record<string, unknown> = {}) =>
    invoke(
      "POST /plan/chain",
      {},
      {
        waypoints: [
          { lat: 50.85, lng: 4.35 },
          { lat: 51, lng: 4.4 },
          { lat: 51.22, lng: 4.42 },
        ],
        ...options,
      },
    );
  return {
    plan,
    chain,
    planTrip,
    fallbackPlan,
    provider,
    ctx,
    capabilities: () => invoke("GET /planning-capabilities", {}),
  };
}

beforeEach(() => {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-only-plan-route-secret");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("loads rental types for the first planning options response only when the source is allowed", async () => {
  const { provider, ctx, capabilities } = fixture(true, true);
  const refresh = vi.fn(async () => {
    await Promise.resolve();
    if (provider.planningMetadata) provider.planningMetadata.rentalFormFactors = ["BICYCLE"];
  });
  provider.refreshRentalFormFactors = refresh;
  ctx.getDisallowedSourceIds = async () => new Set(["test-source"]);
  await capabilities();
  expect(refresh).not.toHaveBeenCalled();
  ctx.getDisallowedSourceIds = async () => new Set();
  const response = await capabilities();
  expect(response.body).toMatchObject({
    providers: [{ metadata: { rentalFormFactors: ["BICYCLE"] } }, expect.anything()],
  });
});

describe("POST /plan/chain", () => {
  it.each(["departureTime", "arrivalTime"] as const)(
    "preserves an absolute %s across a DST fold",
    async (field) => {
      const { chain, planTrip } = fixture();
      const instant = "2026-10-25T01:30:00.000Z";
      const reply = await chain({ [field]: instant });
      expect(reply.statusCode).toBe(200);
      expect(nth(planTrip.mock.calls, 0)[0][field]).toBe(instant);
    },
  );
  it("keeps an explicit UTC offset and seconds on the first segment", async () => {
    const { chain, planTrip } = fixture();
    const reply = await chain({ departureTime: "2026-10-25T02:30:45+01:00" });
    expect(reply.statusCode).toBe(200);
    expect(nth(planTrip.mock.calls, 0)[0].departureTime).toBe("2026-10-25T01:30:45.000Z");
  });
  it("resolves a local arrival in the destination zone", async () => {
    const { chain, planTrip } = fixture();
    await chain({
      arrivalTime: "2026-11-10T18:00",
      schedules: [null, null, { timeZone: "America/New_York" }],
    });
    expect(nth(planTrip.mock.calls, 0)[0].arrivalTime).toBe("2026-11-10T23:00:00.000Z");
  });
  it.each(["2026-02-30T12:00", "2026-02-30T12:00:00Z", "bad", "", 4])(
    "rejects an invalid anchor %s before planning",
    async (departureTime) => {
      const { chain, planTrip } = fixture();
      expect((await chain({ departureTime })).statusCode).toBe(400);
      expect(planTrip).not.toHaveBeenCalled();
    },
  );
  it("distinguishes an exhausted provider chain from an authoritative empty timetable", async () => {
    const { chain, planTrip } = fixture();
    planTrip.mockRejectedValueOnce(new Error("provider offline"));
    expect((await chain()).statusCode).toBe(503);
    planTrip.mockResolvedValueOnce(
      withAttribution([{ ...tripPlan(), itineraries: [] }], [], freshnessNow()),
    );
    const empty = await chain();
    expect(empty.statusCode).toBe(200);
    expect(empty.body).toMatchObject({ warnings: [{ kind: "no-connection", segmentIndex: 0 }] });
  });
  const rental = {
    preTransitModes: ["RENTAL"],
    postTransitModes: ["RENTAL"],
    directModes: ["RENTAL"],
    rentalFormFactors: ["CAR"],
    rentalSource: "source",
    rentalInstance: "instance",
    capabilityEpoch: "E1",
  };
  it("binds the selected rental type to every segment", async () => {
    const { chain, planTrip } = fixture(true);
    expect((await chain(rental)).statusCode).toBe(200);
    expect(planTrip).toHaveBeenCalledTimes(2);
    const filter = {
      formFactors: ["CAR"],
      source: "source",
      instance: "instance",
      datasetEpoch: "E1",
    };
    for (const [request] of planTrip.mock.calls)
      expect(request.rentalFilters).toMatchObject({
        direct: filter,
        preTransit: filter,
        postTransit: filter,
      });
  });
  it("refuses unsupported and invalid rental filters without querying unfiltered", async () => {
    const { chain, planTrip } = fixture();
    expect((await chain(rental)).statusCode).toBe(422);
    expect((await chain({ ...rental, rentalFormFactors: ["INVALID"] })).statusCode).toBe(400);
    expect((await chain({ rentalFormFactors: ["CAR"] })).statusCode).toBe(400);
    expect(planTrip).not.toHaveBeenCalled();
  });
});

describe("GET /plan parameters", () => {
  it.each([
    ["a missing origin", { ...ANTWERP }],
    ["an origin outside WGS 84", { from_lat: "91", from_lng: "4.35", ...ANTWERP }],
    ["an impossible date", { ...BRUSSELS, ...ANTWERP, date: "2026-02-30", time: "08:00" }],
    ["a date in another format", { ...BRUSSELS, ...ANTWERP, date: "2026/02/01" }],
    ["a clock without leading zero", { ...BRUSSELS, ...ANTWERP, time: "9:30" }],
    ["a clock past midnight", { ...BRUSSELS, ...ANTWERP, time: "24:00" }],
    ["more than eight transfers", { ...BRUSSELS, ...ANTWERP, max_transfers: "9" }],
    ["fractional transfers", { ...BRUSSELS, ...ANTWERP, max_transfers: "1.5" }],
    ["an unknown transfer buffer", { ...BRUSSELS, ...ANTWERP, transfer_buffer: "huge" }],
    ["an unknown hill preference", { ...BRUSSELS, ...ANTWERP, bike_hill_preference: "flat" }],
    [
      "a rental filter without a rental mode",
      { ...BRUSSELS, ...ANTWERP, rental_form_factors: "BICYCLE" },
    ],
    [
      "bike transport with car share",
      {
        ...BRUSSELS,
        ...ANTWERP,
        pre_modes: "RENTAL",
        rental_form_factors: "CAR",
        require_bike_transport: "true",
      },
    ],
    [
      "a provider filter without its source",
      { ...BRUSSELS, ...ANTWERP, pre_modes: "RENTAL", rental_provider_ids: "nextbike" },
    ],
    ["a forged page token", { ...BRUSSELS, ...ANTWERP, page_token: "not-a-token" }],
  ])("answers 400 without planning for %s", async (_case, query) => {
    const { plan, planTrip } = fixture();

    const reply = await plan(query);

    expect(reply.statusCode).toBe(400);
    expect(planTrip).not.toHaveBeenCalled();
  });

  it("answers 422 when no planner offers a requirement", async () => {
    const { plan, planTrip } = fixture();

    const reply = await plan({ ...BRUSSELS, ...ANTWERP, require_bike_transport: "true" });

    expect(reply.statusCode).toBe(422);
    expect(reply.body).toMatchObject({ unsupportedCapabilities: ["bikeTransport"] });
    expect(planTrip).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>, Partial<TripPlanRequest>]>([
    [
      "nothing optional",
      {},
      {
        departureTime: "2026-11-10T08:15:42Z",
        modes: ["TRANSIT"],
        numItineraries: undefined,
        maxTransfers: undefined,
        transferBuffer: "standard",
        bikeHillPreference: "default",
        wheelchairRequired: false,
        requireBikeTransport: false,
        deutschlandticketOnly: false,
        pageCursor: undefined,
      },
    ],
    [
      "a clock on a date",
      { date: "2026-12-24", time: "17:30" },
      { departureTime: "2026-12-24T17:30:00Z" },
    ],
    [
      "an arrival deadline",
      { time: "2026-07-01T08:30:00+02:00", arrive_by: "true" },
      { arrivalTime: "2026-07-01T06:30:00Z" },
    ],
    ["listed modes", { modes: "BUS, TRAM" }, { modes: ["BUS", "TRAM"] }],
    ["too many itineraries", { num_itineraries: "25" }, { numItineraries: 10 }],
    ["a fractional itinerary count", { num_itineraries: "3.7" }, { numItineraries: 3 }],
    ["no itineraries", { num_itineraries: "0" }, { numItineraries: undefined }],
    [
      "accessibility and transfer needs",
      {
        wheelchair: "true",
        max_transfers: "0",
        transfer_buffer: "extra",
        deutschlandticket: "true",
      },
      {
        wheelchairRequired: true,
        maxTransfers: 0,
        transferBuffer: "extra",
        deutschlandticketOnly: true,
      },
    ],
  ])("plans %s", async (_case, query, expected) => {
    const { plan, planTrip } = fixture();

    const reply = await plan({ ...BRUSSELS, ...ANTWERP, ...query });

    expect(reply.statusCode).toBe(200);
    expect(planTrip).toHaveBeenCalledTimes(1);
    const request = nth(planTrip.mock.calls, 0)[0];
    expect(request).toMatchObject({
      from: { lat: 50.85, lng: 4.35 },
      to: { lat: 51.22, lng: 4.42 },
      ...expected,
    });
    if ("arrivalTime" in expected) expect(request.departureTime).toBeUndefined();
    else expect(request.arrivalTime).toBeUndefined();
  });
});

describe("GET /plan page tokens", () => {
  const search = { ...BRUSSELS, ...ANTWERP, date: "2026-11-10", time: "09:00" };

  async function firstPage() {
    const route = fixture();
    const reply = await route.plan(search);
    const page = (reply.body as { data: TripPlan }).data;
    return { ...route, page };
  }

  it.each([true, false])(
    "returns a rental cursor only to its issuing fallback planner (scoped %s)",
    async (scoped) => {
      const { plan, planTrip, fallbackPlan } = fixture(true, true);
      const query = {
        ...search,
        pre_modes: "RENTAL",
        rental_form_factors: "CAR",
        ...(scoped
          ? { rental_source: "local", rental_instance: "first", capability_epoch: "E1" }
          : {}),
      };
      planTrip.mockRejectedValueOnce(new Error("offline"));
      const first = await plan(query);
      expect(first.statusCode).toBe(200);
      const token = (first.body as { data: TripPlan }).data.nextPageToken;
      const second = await plan({ ...query, page_token: token ?? "" });
      expect(second.statusCode).toBe(200);
      expect(planTrip).toHaveBeenCalledOnce();
      expect(nth(fallbackPlan.mock.calls, 1)[0]).toMatchObject({
        pageCursor: "hosted-next",
        capabilityEpoch: "E2",
        rentalFilters: { preTransit: { source: "hosted", instance: "hosted", datasetEpoch: "E2" } },
      });
    },
  );
  it("keeps a fallback cursor on the same planner without a vehicle filter", async () => {
    const { plan, planTrip, fallbackPlan } = fixture(true, true);
    const query = { ...search, pre_modes: "RENTAL" };
    planTrip.mockRejectedValueOnce(new Error("offline"));
    const first = await plan(query);
    const token = (first.body as { data: TripPlan }).data.nextPageToken;
    const second = await plan({ ...query, page_token: token ?? "" });
    expect(second.statusCode).toBe(200);
    expect(planTrip).toHaveBeenCalledOnce();
    expect(nth(fallbackPlan.mock.calls, 1)[0].pageCursor).toBe("hosted-next");
  });

  it("signs the planner's cursors instead of passing them out", async () => {
    const { page } = await firstPage();

    expect(page.nextPageToken).toEqual(expect.any(String));
    expect(page.previousPageToken).toEqual(expect.any(String));
    expect(page).not.toHaveProperty("nextPageCursor");
    expect(page).not.toHaveProperty("previousPageCursor");
  });

  it.each([
    ["next", "nextPageToken", "cursor-next"],
    ["previous", "previousPageToken", "cursor-prev"],
  ] as const)(
    "hands the %s cursor back to the planner for the same search",
    async (_direction, field, cursor) => {
      const { plan, planTrip, page } = await firstPage();

      const reply = await plan({ ...search, page_token: page[field] ?? "" });

      expect(reply.statusCode).toBe(200);
      expect(nth(planTrip.mock.calls, 1)[0].pageCursor).toBe(cursor);
    },
  );

  it.each([
    ["another destination", { to_lat: "51.05" }],
    ["another time", { time: "10:00" }],
    ["arriving instead of departing", { arrive_by: "true" }],
    ["another dataset", { capability_epoch: "E2" }],
  ])("refuses a token for %s", async (_case, change) => {
    const { plan, planTrip, page } = await firstPage();

    const reply = await plan({ ...search, ...change, page_token: page.nextPageToken ?? "" });

    expect(reply.statusCode).toBe(400);
    expect(planTrip).toHaveBeenCalledTimes(1);
  });
});
