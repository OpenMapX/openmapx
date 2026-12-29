import {
  type DirectionsResult,
  useDirectionsStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createQueryWrapper,
  createTestQueryClient,
  fireEvent,
  nth,
  render,
  screen,
  waitFor,
} from "@/test";
import { DirectionsPanelContent } from "./DirectionsPanelContent";

vi.mock("next-intl", async () =>
  (await import("@/test/intl")).mockNextIntl({ useLocale: () => "de" }),
);

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ flyTo: vi.fn() }),
  useMapOptional: () => null,
}));

vi.mock("../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: null, isPending: false, error: null }),
}));

interface Deferred {
  resolve: (response: Response) => void;
}

const BERLIN: [number, number] = [13.3, 52.5];
const LEIPZIG: [number, number] = [12.37, 51.34];
const MUNICH: [number, number] = [11.5, 48.1];
const DRESDEN: [number, number] = [13.74, 51.05];

let optimizeRequests: { url: URL; reply: Deferred }[] = [];
let queryClient = createTestQueryClient();

function emptyRoute(): DirectionsResult {
  return { waypoints: [], routes: [], activeRouteIndex: 0 };
}

beforeEach(() => {
  optimizeRequests = [];
  queryClient = createTestQueryClient();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    switch (url.pathname) {
      case "/api/integrations/routing/directions/optimize":
        return new Promise<Response>((resolve) => {
          optimizeRequests.push({ url, reply: { resolve } });
        });
      case "/api/integrations/routing/directions/schedule":
      case "/api/integrations/routing/directions":
        return Response.json(emptyRoute());
      case "/api/integrations/transit/planning-capabilities":
        return Response.json({ providers: [] });
      case "/api/integrations/geocoding/geocode/country":
        return Response.json({ countryCode: null });
      case "/api/integrations/data-source/fuel/search":
        return Response.json({ data: [], attributions: [] });
      case "/api/capabilities":
        return Response.json({ services: {} });
      default:
        throw new TypeError(`Unexpected request in the Optimize test: ${url.pathname}`);
    }
  });
  act(() => {
    useDirectionsStore.getState().close();
    useDirectionsStore.getState().setMode("driving");
    useDirectionsStore.setState({ avoidHighways: false, avoidTolls: false, avoidFerries: false });
    useSettingsStore.setState({ avoidIncidents: true });
    useSidebarStore.setState({ activeSidebarId: null });
    useDirectionsStore.getState().setWaypoint(0, BERLIN, "Berlin");
    useDirectionsStore.getState().setWaypoint(1, MUNICH, "Munich");
    useDirectionsStore.getState().insertWaypoint(1, LEIPZIG, "Leipzig");
  });
});

afterEach(() => vi.unstubAllGlobals());

const labels = () => useDirectionsStore.getState().waypoints.map((wp) => wp.label);
const inputValues = () =>
  screen.getAllByRole("combobox").map((input) => (input as HTMLInputElement).value);

async function startOptimize() {
  render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
  fireEvent.click(screen.getByRole("button", { name: /directions.optimizeStopOrder/ }));
  await waitFor(() => expect(optimizeRequests).toHaveLength(1));
  return nth(optimizeRequests, 0);
}

/** Answers the pending request and waits until the mutation and its callbacks have settled. */
async function answer(request: { reply: Deferred }, response: Response) {
  await act(async () => {
    request.reply.resolve(response);
  });
  await waitFor(() =>
    expect(queryClient.getMutationCache().getAll()[0]?.state.status).toMatch(/success|error/),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("Optimize with trip options", () => {
  beforeEach(() => {
    useDirectionsStore.getState().insertWaypoint(2, DRESDEN, "Dresden");
  });

  it.each(["routing-bike", null])(
    "hides optimization with no capable engine (pin %s)",
    (provider) => {
      const trip = useDirectionsStore.getState();
      trip.setMode("cycling");
      trip.setRoutingProvider(provider);
      queryClient.setQueryData(["capabilities"], {
        services: {
          "routing-bike": { available: true, modes: ["cycling"], optimizationModes: [] },
        },
        features: { osmContributions: false },
      });
      render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
      expect(screen.queryByRole("button", { name: /directions.optimizeStopOrder/ })).toBeNull();
      expect(useDirectionsStore.getState().routingProvider).toBe(provider);
    },
  );

  it.each([{ optimizationModes: ["cycling"] }, { optimizationModes: undefined }])(
    "keeps optimization available for a capable or older engine ($optimizationModes)",
    ({ optimizationModes }) => {
      useDirectionsStore.getState().setMode("cycling");
      queryClient.setQueryData(["capabilities"], {
        services: {
          "routing-bike": { available: true, modes: ["cycling"], optimizationModes: [] },
          "routing-other": { available: true, modes: ["cycling"], optimizationModes },
        },
        features: { osmContributions: false },
      });
      render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
      expect(screen.getByRole("button", { name: /directions.optimizeStopOrder/ })).toBeEnabled();
    },
  );

  it.each([
    { mode: "driving", timeMode: "depart", key: "departAt" },
    { mode: "motorcycle", timeMode: "arrive", key: "arriveBy" },
  ] as const)(
    "sends the $mode trip's $key and routing preferences",
    async ({ mode, timeMode, key }) => {
      const trip = useDirectionsStore.getState();
      trip.setMode(mode);
      trip.setTimeMode(timeMode);
      trip.setTripTime(new Date(2027, 2, 4, 17, 15));
      trip.setRoutingProvider("routing-valhalla");
      const { url } = await startOptimize();
      expect(url.searchParams.get(key)).toBe("2027-03-04T17:15");
      expect(url.searchParams.has(key === "departAt" ? "arriveBy" : "departAt")).toBe(false);
      expect(url.searchParams.get("avoidClosures")).toBe("1");
      expect(url.searchParams.get("provider")).toBe("routing-valhalla");
    },
  );

  it("keeps the chosen engine when the best order is the existing one", async () => {
    const trip = useDirectionsStore.getState();
    trip.setRoutingProvider("routing-valhalla");
    const request = await startOptimize();
    await answer(request, Response.json({ ...emptyRoute(), optimizedOrder: [0, 1, 2, 3] }));
    expect((await screen.findByRole("alert")).textContent).toBe("directions.routeOptimized");
    expect(useDirectionsStore.getState().routingProvider).toBe("routing-valhalla");
  });

  it("respects the clock on a walk with a scheduled visit and ignores an earlier answer", async () => {
    const trip = useDirectionsStore.getState();
    trip.setMode("walking");
    trip.setWaypointSchedule(1, { dwellSeconds: 600 });
    trip.setTimeMode("depart");
    trip.setTripTime(new Date(2027, 2, 4, 17, 15));
    const request = await startOptimize();
    expect(request.url.searchParams.get("departAt")).toBe("2027-03-04T17:15");
    act(() => trip.setTripTime(new Date(2027, 2, 4, 19, 45)));
    await answer(request, Response.json({ ...emptyRoute(), optimizedOrder: [0, 2, 1, 3] }));
    expect(labels()).toEqual(["Berlin", "Leipzig", "Dresden", "Munich"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps cycling preferences without a previous drive's clock, highways or tolls", async () => {
    useSettingsStore.setState({ avoidIncidents: false });
    useDirectionsStore.setState({
      mode: "cycling",
      bikeProfile: "gravel",
      timeMode: "arrive",
      tripTime: new Date(2027, 2, 4, 17, 15),
      avoidHighways: true,
      avoidTolls: true,
      avoidFerries: true,
    });
    const { url } = await startOptimize();
    expect(url.searchParams.get("bikeProfile")).toBe("gravel");
    expect(url.searchParams.get("avoidHighways")).toBe("false");
    expect(url.searchParams.get("avoidTolls")).toBe("false");
    expect(url.searchParams.get("avoidFerries")).toBe("true");
    for (const key of ["departAt", "arriveBy", "avoidClosures"]) {
      expect(url.searchParams.has(key)).toBe(false);
    }
  });

  it.each([
    {
      edit: "the trip clock",
      change: () => useDirectionsStore.getState().setTripTime(new Date(2027, 2, 4, 19, 45)),
    },
    {
      edit: "closure avoidance",
      change: () => useSettingsStore.setState({ avoidIncidents: false }),
    },
    {
      edit: "the selected engine",
      change: () => useDirectionsStore.getState().setRoutingProvider("routing-valhalla"),
    },
    {
      edit: "an entrance at the same place",
      change: () =>
        useDirectionsStore.getState().setWaypoint(1, LEIPZIG, "Leipzig", {
          placeId: "osm:way/1",
          routingEntrance: [12.372, 51.342],
        }),
    },
  ])("ignores an earlier order after changing $edit", async ({ change }) => {
    const trip = useDirectionsStore.getState();
    trip.setTimeMode("depart");
    trip.setTripTime(new Date(2027, 2, 4, 17, 15));
    trip.setWaypoint(1, LEIPZIG, "Leipzig", {
      placeId: "osm:way/1",
      routingEntrance: [12.371, 51.341],
    });
    const request = await startOptimize();
    expect(request.url.searchParams.get("waypoints")?.split(";")[1]).toBe("12.371,51.341");
    act(change);
    await answer(request, Response.json({ ...emptyRoute(), optimizedOrder: [0, 2, 1, 3] }));
    expect(labels()).toEqual(["Berlin", "Leipzig", "Dresden", "Munich"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Optimize through the real mutation", () => {
  beforeEach(() => {
    useDirectionsStore.getState().insertWaypoint(2, [11.08, 49.45], "Nuremberg");
  });

  it("sends the filled stops in their current order with the active mode", async () => {
    const request = await startOptimize();

    expect(request.url.searchParams.get("waypoints")).toBe(
      [BERLIN, LEIPZIG, [11.08, 49.45], MUNICH].map(([lng, lat]) => `${lng},${lat}`).join(";"),
    );
    expect(request.url.searchParams.get("mode")).toBe("driving");
  });

  it("moves each stop with its label to the optimized position", async () => {
    const request = await startOptimize();

    await answer(request, Response.json({ ...emptyRoute(), optimizedOrder: [0, 2, 1, 3] }));

    expect((await screen.findByRole("alert")).textContent).toBe("directions.routeOptimized");
    expect(labels()).toEqual(["Berlin", "Nuremberg", "Leipzig", "Munich"]);
    expect(inputValues()).toEqual(["Berlin", "Nuremberg", "Leipzig", "Munich"]);
  });

  it.each([
    { optimizedOrder: [0, 0, 2, 3] },
    { optimizedOrder: [0, 3, 1, 2] },
    { optimizedOrder: undefined },
  ])(
    "reports a failed request without editing the trip for $optimizedOrder",
    async ({ optimizedOrder }) => {
      const request = await startOptimize();
      await answer(request, Response.json({ ...emptyRoute(), optimizedOrder }));
      expect((await screen.findByRole("alert")).textContent).toBe("directions.routeRequestFailed");
      expect(labels()).toEqual(["Berlin", "Leipzig", "Nuremberg", "Munich"]);
    },
  );

  it("keeps an appointment added during the request", async () => {
    const request = await startOptimize();
    act(() =>
      useDirectionsStore.getState().setWaypointSchedule(1, { fixedAt: "2027-01-03T10:00" }),
    );
    await answer(request, Response.json({ ...emptyRoute(), optimizedOrder: [0, 1, 2, 3] }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "directions.scheduleOptimizeBlocked",
    );
  });

  it.each([
    { code: "ROUTING_UNAVAILABLE", status: 502, text: "routeServiceUnavailable" },
    { code: "ROUTE_TOO_FAR", status: 422, text: "routeTooFar" },
    { code: "ROUTE_OPTIONS_UNSUPPORTED", status: 422, text: "routeOptionsUnsupported" },
  ])("keeps the order and gives the reason for $code", async ({ code, status, text }) => {
    const request = await startOptimize();

    await answer(request, Response.json({ error: "refused", code }, { status }));

    expect((await screen.findByRole("alert")).textContent).toBe(`directions.${text}`);
    expect(labels()).toEqual(["Berlin", "Leipzig", "Nuremberg", "Munich"]);
    expect(inputValues()).toEqual(["Berlin", "Leipzig", "Nuremberg", "Munich"]);
  });

  it("does not report a failure for the previous travel mode", async () => {
    const request = await startOptimize();
    act(() => useDirectionsStore.getState().setMode("walking"));
    await answer(request, Response.json({ error: "upstream" }, { status: 502 }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    {
      edit: "switching to transit",
      change: () => useDirectionsStore.getState().setMode("transit"),
      expected: ["Berlin", "Leipzig", "Nuremberg", "Munich"],
    },
    {
      edit: "changing route preferences",
      change: () =>
        useDirectionsStore.getState().setAvoidFerries(!useDirectionsStore.getState().avoidFerries),
      expected: ["Berlin", "Leipzig", "Nuremberg", "Munich"],
    },
    {
      edit: "replacing the middle stop",
      change: () => useDirectionsStore.getState().setWaypoint(1, DRESDEN, "Dresden"),
      expected: ["Berlin", "Dresden", "Nuremberg", "Munich"],
    },
    {
      edit: "reversing the stops",
      change: () => useDirectionsStore.getState().reverseWaypoints(),
      expected: ["Munich", "Nuremberg", "Leipzig", "Berlin"],
    },
    {
      edit: "moving a stop",
      change: () => useDirectionsStore.getState().reorderWaypoints(2, 1),
      expected: ["Berlin", "Nuremberg", "Leipzig", "Munich"],
    },
  ])("ignores an optimization after $edit while pending", async ({ change, expected }) => {
    const request = await startOptimize();

    act(change);
    await answer(request, Response.json({ ...emptyRoute(), optimizedOrder: [0, 2, 1, 3] }));

    expect(inputValues()).toEqual(expected);
    expect(labels()).toEqual(expected);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
