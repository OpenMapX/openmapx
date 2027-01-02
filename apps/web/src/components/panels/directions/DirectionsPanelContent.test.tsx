import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
import { captureConsoleErrors } from "@/test/consoleErrors";
import { enterDateTime } from "@/test/dateTimeField";
import { settleHistory } from "@/test/history";
import { providerPlanSelection } from "../../../../../../packages/core/src/travel-plans/__fixtures__/providerPlan";

vi.mock("next-intl", async () =>
  (await import("@/test/intl")).mockNextIntl({ useLocale: () => "de" }),
);

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ flyTo: vi.fn() }),
  useMapOptional: () => null,
}));

// Share the signed-out boundary with hooks that import auth directly (e.g. garage).
vi.mock("../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: null, isPending: false, error: null }),
}));

// Fail immediately if any nested hook reaches the real session client.
vi.mock("../../../../../../packages/core/src/auth/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../../packages/core/src/auth/client")>()),
  authClient: {
    $store: { atoms: {} },
    useSession: () => {
      throw new Error("Directions fixture must not mount Better Auth");
    },
  },
}));

const selectionCallbacks = vi.hoisted(() => ({
  ends: vi.fn(),
  select: undefined as
    | ((
        parent: import("@openmapx/mobility-core/transit").TripItinerary,
        candidate: import("@openmapx/mobility-core/transit").TripItinerary,
      ) => void)
    | undefined,
  refresh: undefined as
    | ((
        updated: import("@openmapx/mobility-core/transit").TripItinerary,
        changed: boolean,
        fallback: boolean,
      ) => void)
    | undefined,
}));
vi.mock("@/components/panels/directions/TransitDetailsView", async (original) => {
  const actual = await original<typeof import("./TransitDetailsView")>();
  return {
    TransitDetailsView: (props: Parameters<typeof actual.TransitDetailsView>[0]) => {
      selectionCallbacks.select = props.onSelectItinerary;
      selectionCallbacks.ends(props.originLabel, props.destinationLabel);
      return <actual.TransitDetailsView {...props} />;
    },
  };
});
const session = vi.hoisted(() => ({ signedIn: false }));
const useDirectionsMock = vi.fn();
const useScheduledDirectionsMock = vi.fn();
const useTransitPlanMock = vi.fn();
const useTransitChainPlanMock = vi.fn();
const useEvDirectionsMock = vi.fn();
const useAutocompleteMock = vi.fn();
const createShare = vi.fn();
const optimizeMutate = vi.fn();
const transitCollection = vi.hoisted(() => ({
  journey: undefined as import("@openmapx/mobility-core/transit").VehicleJourney | undefined,
  alerts: [] as import("@openmapx/mobility-core/transit").ServiceAlert[],
}));
let capabilityServices: Record<
  string,
  { available: boolean; modes?: string[]; timeAware?: boolean; exclusions?: boolean }
> = {};
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useSession: () => ({
      data: session.signedIn ? { user: { id: "owner" } } : null,
      isPending: false,
      error: null,
    }),
    useCreateShare: () => ({ mutate: createShare, isPending: false }),
    useDirections: (...a: unknown[]) => useDirectionsMock(...a),
    useScheduledDirections: (...a: unknown[]) => useScheduledDirectionsMock(...a),
    useTransitPlan: (...a: unknown[]) => useTransitPlanMock(...a),
    useTransitChainPlan: (...a: unknown[]) => useTransitChainPlanMock(...a),
    useEvDirections: (...a: unknown[]) => useEvDirectionsMock(...a),
    useAutocomplete: (...a: unknown[]) => useAutocompleteMock(...a),
    useRideProviders: () => ({
      data: {
        providers: [
          {
            id: "uber",
            name: "Uber",
            homepage: "https://www.uber.com/",
            capabilities: { deepLink: true, quote: false, booking: false, tracking: false },
            permitsComparison: false,
            availability: { available: true, coverageChecked: false, products: [] },
            handoffCarriesCoordinates: true,
            isDefault: true,
          },
        ],
        defaultProvider: "uber",
        comparison: { allowed: false, comparableProviderIds: [] },
      },
      isLoading: false,
    }),
    useRideQuotes: () => ({ results: [], expiresAt: null, refetch: vi.fn() }),
    useVehicleJourney: () => ({ data: transitCollection.journey }),
    useRouteAlerts: () => ({ data: transitCollection.alerts }),
    useCapabilities: () => ({
      offers: () => true,
      services: capabilityServices,
      data: { services: capabilityServices, features: { osmContributions: false } },
      isError: false,
    }),
    useOptimizeRoute: () => ({
      mutate: (...a: unknown[]) => optimizeMutate(...a),
      isPending: false,
    }),
    useRouteInGermany: () => ({ bothInGermany: false }),
  };
});

vi.mock("@/lib/navigation/trip/pageTripChannel", async () =>
  (await import("@/test/trips")).mockPageTripChannel(),
);

// TransitItineraryCard's real mount needs ~8 module mocks (see its own spec);
// keep the card shallow while its Details action opens the real detail consumer.
vi.mock("./RouteStopSearch", () => ({
  RouteStopSearch: (props: { provider?: string; request: { mode: string }; units: string }) => (
    <div
      data-testid="route-stop-search"
      data-mode={props.request.mode}
      data-provider={props.provider}
    />
  ),
}));
vi.mock("@/components/panels/directions/TransitRouteView", () => ({
  TransitItineraryCard: ({
    itinerary,
    onDetails,
    onRefreshed,
  }: {
    itinerary: { duration: number };
    onDetails?: () => void;
    onRefreshed?: (
      updated: import("@openmapx/mobility-core/transit").TripItinerary,
      changed: boolean,
      fallback: boolean,
    ) => void;
  }) => {
    selectionCallbacks.refresh = onRefreshed;
    return (
      <div data-testid="transit-itinerary-card">
        {itinerary.duration}
        <button type="button" onClick={onDetails}>
          Open transit details
        </button>
      </div>
    );
  },
  LegRemarks: () => null,
  LiveStopRow: ({
    time,
    children,
  }: {
    children: React.ReactNode;
    time: { scheduledAt?: string; expectedAt?: string };
  }) => (
    <>
      {children}
      <span>{time.expectedAt ?? time.scheduledAt}</span>
    </>
  ),
  TransitEmissionsBadge: () => null,
  TransitLiveBadge: () => null,
}));

import {
  ApiClientError,
  type DirectionsResult,
  directionsQueryKey,
  formatDuration,
  useDirectionsStore,
  useMapStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { useQuery } from "@tanstack/react-query";
import { MobileSheetContext } from "@/components/panels/sheet/sheetState";
import { useDrawnDirectionsRoutes } from "@/integration-api/map/useDrawnDirectionsRoutes";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { useStopSearchStore } from "@/stores/stopSearchStore";
import { nativeSessionMessageTypes } from "@/test/nativeShell";
import { sentToPageTrip } from "@/test/trips";
import { DirectionsPanelContent } from "./DirectionsPanelContent";

const timerCount = () => vi.getTimerCount();

/** Last positional call arg of a mocked hook, read as the fields under test. */
function lastArg<T>(mockFn: { mock: { calls: unknown[][] } }): T {
  return mockFn.mock.calls.at(-1)?.[0] as T;
}

interface DirectionsCallArgs {
  waypoints: [number, number][];
  mode: string;
  lang: string;
  departAt?: string;
  arriveBy?: string;
}
interface TransitCallArgs {
  origin: [number, number] | null;
  destination: [number, number] | null;
}

beforeEach(() => {
  sentToPageTrip.length = 0;
  session.signedIn = false;
  capabilityServices = {};
  transitCollection.journey = undefined;
  transitCollection.alerts = [];
  useDirectionsMock
    .mockReset()
    .mockReturnValue({ data: undefined, isLoading: false, isError: false });
  useScheduledDirectionsMock
    .mockReset()
    .mockReturnValue({ data: undefined, isLoading: false, isError: false });
  useTransitPlanMock
    .mockReset()
    .mockReturnValue({ data: undefined, isLoading: false, isError: false });
  useTransitChainPlanMock
    .mockReset()
    .mockReturnValue({ data: undefined, isLoading: false, isError: false });
  useEvDirectionsMock
    .mockReset()
    .mockReturnValue({ data: undefined, isLoading: false, isError: false });
  useAutocompleteMock.mockReset().mockReturnValue({ data: [] });
  optimizeMutate.mockReset();
  // Background loads the panel makes on its own: the transit planners' features,
  // the destination's country, the fuel prices around it and the data sources of
  // the charging stops. None is known here.
  const unmocked = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname === "/api/integrations/transit/planning-capabilities") {
      return Response.json({ providers: [] });
    }
    if (pathname === "/api/integrations/geocoding/geocode/country") {
      return Response.json({ countryCode: null });
    }
    if (pathname === "/api/integrations/data-source") {
      return Response.json({ sources: [] });
    }
    if (pathname === "/api/integrations/data-source/fuel/search") {
      return Response.json({ data: [], attributions: [] });
    }
    return unmocked(input, init);
  });
  act(() => {
    useDirectionsStore.getState().close();
    useDirectionsStore.getState().setMode("driving");
    useSidebarStore.setState({ activeSidebarId: null });
    useMapStore.setState({ userLocation: null });
    useSettingsStore.getState().setEvVehicleId(null);
  });
});

afterEach(() => vi.unstubAllGlobals());

function seedOriginDestination() {
  act(() => {
    useDirectionsStore.getState().setWaypoint(0, [13.3, 52.5], "Berlin");
    useDirectionsStore.getState().setWaypoint(1, [11.5, 48.1], "Munich");
  });
}

const renderPanel = () => render(<DirectionsPanelContent />, { wrapper: createQueryWrapper() });

/** The panel on a page whose own trip session can be started. */
const renderPanelWithTrips = () =>
  render(
    <MobileRuntimeProvider webBuildId="web-build-1" scope={{}}>
      <DirectionsPanelContent />
    </MobileRuntimeProvider>,
    { wrapper: createQueryWrapper() },
  );

/** What the trip session was asked to start with, once. */
async function startedPackage() {
  await waitFor(() =>
    expect(nativeSessionMessageTypes(sentToPageTrip)).toEqual(["session.prepare", "session.start"]),
  );
  const { startPackage } = sentToPageTrip[0]?.payload as {
    startPackage: import("@openmapx/core/navigation").GroundNavigationStartPackage;
  };
  sentToPageTrip.length = 0;
  return startPackage;
}

describe("DirectionsPanelContent", () => {
  it.each([502, 503, 504])("shows unavailable routing for an HTTP %i road response", (status) => {
    seedOriginDestination();
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new ApiClientError(status, null, null),
      refetch: vi.fn(),
    });

    renderPanel();
    screen.getByText("directions.routeServiceUnavailable");
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
    screen.getByRole("button", { name: "common.retry" });
  });

  it.each([400, 404, 429, 500, 501, 505])(
    "keeps HTTP %i road failures as generic request failures",
    (status) => {
      seedOriginDestination();
      useDirectionsMock.mockReturnValue({
        data: undefined,
        isLoading: false,
        isError: true,
        error: new ApiClientError(status, null, null),
        refetch: vi.fn(),
      });

      renderPanel();
      screen.getByText("directions.routeRequestFailed");
      expect(screen.queryByText("directions.routeServiceUnavailable")).toBeNull();
    },
  );

  it("keeps an unstructured network failure generic", () => {
    seedOriginDestination();
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new TypeError("Failed to fetch"),
      refetch: vi.fn(),
    });

    renderPanel();
    screen.getByText("directions.routeRequestFailed");
    expect(screen.queryByText("directions.routeServiceUnavailable")).toBeNull();
  });

  it.each([
    ["ride", useDirectionsMock, () => useDirectionsStore.getState().setMode("ride")],
    [
      "EV",
      useEvDirectionsMock,
      () => {
        useSettingsStore.getState().setEvVehicleId("test-vehicle");
        useDirectionsStore.getState().setEvMode(true);
      },
    ],
    ["transit", useTransitPlanMock, () => useDirectionsStore.getState().setMode("transit")],
    [
      "chained transit",
      useTransitChainPlanMock,
      () => {
        useDirectionsStore.getState().addWaypoint(0);
        useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
        useDirectionsStore.getState().setMode("transit");
      },
    ],
    [
      "scheduled",
      useScheduledDirectionsMock,
      () => {
        useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 });
      },
    ],
  ] as const)("shows an unavailable %s planning response", async (name, hook, configure) => {
    seedOriginDestination();
    act(configure);
    hook.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new ApiClientError(503, null, null),
      refetch: vi.fn(),
    });

    renderPanel();
    // The server of these tests has routing engines, but nothing that plans transit.
    const offered = !name.endsWith("transit");
    await screen.findByText(
      offered ? "directions.routeServiceUnavailable" : "directions.notOffered",
    );
    expect(screen.queryAllByRole("button", { name: "common.retry" })).toHaveLength(offered ? 1 : 0);
  });

  it("requests a fresh location when opened and fills the origin", async () => {
    let succeed: ((position: GeolocationPosition) => void) | undefined;
    const getCurrentPosition = vi.fn((...args: unknown[]) => {
      succeed = args[0] as (position: GeolocationPosition) => void;
    });
    vi.stubGlobal("navigator", { geolocation: { getCurrentPosition } });
    act(() => useDirectionsStore.getState().open());

    renderPanel();

    expect(getCurrentPosition).toHaveBeenCalled();
    expect(getCurrentPosition.mock.calls.at(-1)?.[2]).toEqual({ maximumAge: 0 });

    // The fix now arrives through the one-fix adapter, so it lands a microtask
    // after the callback rather than inside it.
    await act(async () => {
      succeed?.({
        coords: { longitude: 13.405, latitude: 52.52 },
        timestamp: Date.now(),
      } as GeolocationPosition);
    });

    expect(useDirectionsStore.getState().waypoints[0]).toMatchObject({
      coords: [13.405, 52.52],
      label: "directions.myLocation",
    });
    expect(useMapStore.getState().userLocation).toEqual([13.405, 52.52]);
  });

  it("mounts with empty waypoints: placeholders + empty-state prompt", () => {
    renderPanel();
    screen.getByPlaceholderText("directions.chooseOrigin");
    screen.getByPlaceholderText("directions.chooseDestination");
    // Placeholder text lives on the input's `placeholder` attribute, not as
    // rendered text, only the empty-state prompt (line 784) is found by text.
    screen.getByText("directions.chooseOrigin");
  });

  it("prompts for the stop that is missing", () => {
    seedOriginDestination();
    useDirectionsStore.setState((s) => ({
      waypoints: s.waypoints.map((stop, i) =>
        i === 1 ? { ...stop, coords: null, label: "" } : stop,
      ),
    }));
    renderPanel();
    screen.getByText("directions.chooseDestination");
    expect(screen.queryByText("directions.chooseOrigin")).toBeNull();
  });

  it("renders waypoints from store state and feeds them to the planning boundary", () => {
    seedOriginDestination();
    renderPanel();

    screen.getByDisplayValue("Berlin");
    screen.getByDisplayValue("Munich");
    const arg = lastArg<DirectionsCallArgs>(useDirectionsMock);
    expect(arg.waypoints).toEqual([
      [13.3, 52.5],
      [11.5, 48.1],
    ]);
    expect(arg.mode).toBe("driving");
    expect(arg.lang).toBe("de");
    expect(useScheduledDirectionsMock).toHaveBeenCalledWith(null);
  });

  it("ignores a link that finishes after its share dialog closed", async () => {
    session.signedIn = true;
    seedOriginDestination();
    renderPanel();
    const openShare = async () => {
      fireEvent.click(screen.getByRole("button", { name: "place.share" }));
      fireEvent.click(await screen.findByText("share.createShareLink"));
    };
    await openShare();
    fireEvent.click(await screen.findByText("share.createLink"));
    const [, callbacks] = nth(createShare.mock.calls, 0);
    fireEvent.click(screen.getByText("common.close"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      useDirectionsStore.getState().setWaypoint(1, [9.99, 53.55], "Hamburg");
      callbacks.onSuccess({ token: "previous-trip" });
    });
    await openShare();
    await screen.findByRole("dialog");
    expect(screen.queryByDisplayValue(/previous-trip/)).toBeNull();
    expect(screen.getByText("share.createLink")).toBeEnabled();
  });

  describe("typing over a chosen stop", () => {
    const planned = () => lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints;
    const typeDestination = (value: string) => {
      const field = screen.getByDisplayValue("Munich");
      fireEvent.focus(field);
      fireEvent.change(field, { target: { value } });
      return field;
    };

    it("no longer plans, draws or saves the trip to the replaced stop", () => {
      session.signedIn = true;
      seedOriginDestination();
      renderPanel();
      screen.getByRole("button", { name: "saved.saveTrip" });

      const field = typeDestination("Hamburg");
      expect(planned()).toEqual([]);
      fireEvent.blur(field);

      screen.getByDisplayValue("Hamburg");
      screen.getByText("directions.chooseTypedStop");
      expect(planned()).toEqual([]);
      // The map, the ride and flight hand-offs and the link read the stop here.
      expect(useDirectionsStore.getState().waypoints[1]).toMatchObject({ coords: null, label: "" });
      expect(screen.queryByRole("button", { name: "saved.saveTrip" })).toBeNull();
    });

    it.each(["Hamburg", ""])("brings the replaced stop back after typing %j", (typed) => {
      const schedule = { arriveBy: "2030-01-01T09:00", timeZone: "Europe/Berlin" };
      seedOriginDestination();
      act(() => useDirectionsStore.getState().setWaypointSchedule(1, schedule));
      const before = nth(useDirectionsStore.getState().waypoints, 1);
      renderPanel();
      typeDestination("Mun");
      fireEvent.change(screen.getByDisplayValue("Mun"), { target: { value: typed } });

      fireEvent.click(screen.getByRole("button", { name: "directions.keepStop" }));

      screen.getByDisplayValue("Munich");
      expect(useDirectionsStore.getState().waypoints[1]).toEqual(before);
      expect(screen.queryByRole("button", { name: "directions.keepStop" })).toBeNull();
    });

    it("still offers the replaced stop after the panel was closed for a while", () => {
      seedOriginDestination();
      const { unmount } = renderPanel();
      typeDestination("Hamburg");
      unmount();
      renderPanel();
      screen.getByDisplayValue("Hamburg");
      fireEvent.click(screen.getByRole("button", { name: "directions.keepStop" }));
      screen.getByDisplayValue("Munich");
    });

    it("brings the stop back when its name is typed out again", () => {
      seedOriginDestination();
      renderPanel();
      const field = typeDestination("Munic");
      fireEvent.change(field, { target: { value: "Munich" } });
      expect(planned()).toEqual([
        [13.3, 52.5],
        [11.5, 48.1],
      ]);
    });

    it("keeps the replaced stop with its field when the trip is reversed", () => {
      seedOriginDestination();
      renderPanel();
      typeDestination("Hamburg");
      act(() => useDirectionsStore.getState().reverseWaypoints());
      fireEvent.click(screen.getByRole("button", { name: "directions.keepStop" }));
      expect(useDirectionsStore.getState().waypoints.map(({ label }) => label)).toEqual([
        "Munich",
        "Berlin",
      ]);
    });

    it.each(["ride", "flying"] as const)("says so in %s mode as well", (mode) => {
      vi.stubGlobal("fetch", async () => Response.json({ matches: [], providers: [] }));
      seedOriginDestination();
      act(() => useDirectionsStore.getState().setMode(mode));
      renderPanel();
      typeDestination("Hamburg");
      screen.getByText("directions.chooseTypedStop");
      screen.getByRole("button", { name: "directions.keepStop" });
    });
  });

  it("add stop: adds an empty waypoint (suppressing the re-plan) then fills it via autocomplete selection", async () => {
    seedOriginDestination();
    renderPanel();

    fireEvent.click(screen.getByText("directions.addStop"));
    expect(useDirectionsStore.getState().waypoints.length).toBe(3);
    // New stop is empty → the re-plan request is suppressed (gating contract).
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([]);

    useAutocompleteMock.mockReturnValue({
      data: [{ id: "x", label: "Leipzig", type: "poi", coordinates: [12.37, 51.34] }],
    });

    const middleInput = screen.getByPlaceholderText(/directions.addStop 1/);
    fireEvent.focus(middleInput);
    fireEvent.change(middleInput, { target: { value: "l" } });

    fireEvent.click(await screen.findByRole("option", { name: /Leipzig/ }));

    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([
      [13.3, 52.5],
      [12.37, 51.34],
      [11.5, 48.1],
    ]);
  });

  it.each([
    ["52.5163, 13.3777", "52.5163, 13.3777"],
    ["9F4MG98G+HV", "9F4MG98G+HV"],
    ["geo:0,0?q=52.5163,13.3777(Brandenburger Tor)", "Brandenburger Tor"],
  ])("fills a stop from the point %s names", async (typed, label) => {
    seedOriginDestination();
    renderPanel();
    const destination = screen.getByDisplayValue("Munich");
    fireEvent.focus(destination);
    fireEvent.change(destination, { target: { value: typed } });

    fireEvent.click(await screen.findByRole("option", { name: (name) => name.includes(label) }));

    const { label: stop, coords } = nth(useDirectionsStore.getState().waypoints, 1);
    expect(stop).toBe(label);
    expect(coords).toEqual([expect.closeTo(13.3777, 2), expect.closeTo(52.5163, 2)]);
    // The text is a point, so no place is searched for under it, also once the field is left.
    await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(useAutocompleteMock.mock.calls.map(([query]) => query)).not.toContain(typed);
  });

  it("credits displayed waypoint suggestions and removes the credit when selected", async () => {
    seedOriginDestination();
    const supplier = { sourceId: "waypoint", name: "Waypoint supplier" };
    useAutocompleteMock.mockReturnValue({
      data: [
        {
          id: "x",
          label: "Leipzig",
          type: "poi",
          coordinates: [12.37, 51.34],
          contributors: [supplier],
        },
      ],
    });
    renderPanel();
    fireEvent.click(screen.getByText("directions.addStop"));
    const input = screen.getByPlaceholderText(/directions.addStop 1/);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Leipzig" } });
    expect(await screen.findByText("Waypoint supplier")).toBeVisible();
    fireEvent.click(screen.getByText("Leipzig"));
    await waitFor(() => expect(screen.queryByText("Waypoint supplier")).not.toBeInTheDocument());
  });

  it("remove stop: goes back to two waypoints and re-plans with the remaining pair", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
    });
    renderPanel();

    // 3 waypoints → every row (incl. origin/destination) shows a remove
    // button (WaypointRow: `canRemove = total > 2`). Removing the first row
    // (the origin, "Berlin") leaves the middle+destination pair.
    const removeButtons = screen.getAllByRole("button", { name: "directions.removeStop" });
    expect(removeButtons.length).toBe(3);
    fireEvent.click(nth(removeButtons, 0));

    expect(useDirectionsStore.getState().waypoints.length).toBe(2);
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([
      [12.37, 51.34],
      [11.5, 48.1],
    ]);
  });

  it("reverse: swaps input values and re-plans with reversed waypoints; store-level reorder also flows through", () => {
    seedOriginDestination();
    const { container } = renderPanel();

    const reverseButton = container
      .querySelector('svg[data-testid="SwapVertIcon"]')
      ?.closest("button");
    expect(reverseButton).not.toBeNull();
    fireEvent.click(reverseButton as HTMLButtonElement);

    screen.getByDisplayValue("Munich");
    screen.getByDisplayValue("Berlin");
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([
      [11.5, 48.1],
      [13.3, 52.5],
    ]);

    act(() => {
      useDirectionsStore.getState().reorderWaypoints(0, 1);
    });
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([
      [13.3, 52.5],
      [11.5, 48.1],
    ]);
  });

  it("requests transit planning options only after switching from driving to transit", async () => {
    const requests = vi.spyOn(globalThis, "fetch");
    const plannerCalls = () =>
      requests.mock.calls.filter(([url]) => String(url).includes("/transit/planning-capabilities"));
    seedOriginDestination();
    renderPanel();
    await act(async () => {});
    expect(plannerCalls()).toHaveLength(0);
    act(() => useDirectionsStore.getState().setMode("transit"));
    await waitFor(() => expect(plannerCalls()).toHaveLength(1));
  });

  it("switching travel mode updates request params (walking then transit)", () => {
    seedOriginDestination();
    renderPanel();

    fireEvent.click(screen.getByLabelText("directions.walking"));
    expect(useDirectionsStore.getState().mode).toBe("walking");
    const walkingArg = lastArg<DirectionsCallArgs>(useDirectionsMock);
    expect(walkingArg.mode).toBe("walking");
    expect(walkingArg.waypoints).toEqual([
      [13.3, 52.5],
      [11.5, 48.1],
    ]);

    fireEvent.click(screen.getByLabelText("directions.transit"));
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([]);
    const transitArg = lastArg<TransitCallArgs>(useTransitPlanMock);
    expect(transitArg.origin).toEqual([13.3, 52.5]);
    expect(transitArg.destination).toEqual([11.5, 48.1]);
  });

  it("exposes one selected travel mode and changes it with keyboard selection", () => {
    seedOriginDestination();
    renderPanel();
    const group = screen.getByRole("radiogroup", { name: "directions.travelMode" });
    const driving = screen.getByRole("radio", { name: "directions.driving" });
    const walking = screen.getByRole("radio", { name: "directions.walking" });
    expect(group.contains(driving)).toBe(true);
    expect((driving as HTMLInputElement).checked).toBe(true);
    walking.focus();
    fireEvent.keyDown(walking, { key: "Enter" });
    expect(useDirectionsStore.getState().mode).toBe("walking");
    expect((walking as HTMLInputElement).checked).toBe(true);
  });

  it("keeps every travel mode in the full-width row with a wrapping fallback", () => {
    renderPanel();
    const group = screen.getByRole("radiogroup", { name: "directions.travelMode" });
    expect(group.querySelectorAll('input[type="radio"]')).toHaveLength(7);
    expect(getComputedStyle(group).flexWrap).toBe("wrap");
    expect(getComputedStyle(group).overflowX).not.toBe("auto");
    expect(
      group.parentElement?.contains(screen.getByRole("button", { name: "directions.close" })),
    ).toBe(true);
  });

  it("driving depart/arrive time feeds the request after the debounce", async () => {
    seedOriginDestination();
    renderPanel();

    fireEvent.click(screen.getByText("directions.departNow"));
    const departAtTab = screen.getByText("directions.departAt");
    fireEvent.click(departAtTab);

    await enterDateTime(
      screen.getByRole("group", { name: "directions.departAt" }),
      "2026-07-04T09:30",
    );

    await waitFor(() => {
      const arg = lastArg<DirectionsCallArgs>(useDirectionsMock);
      expect(arg.departAt).toBe("2026-07-04T09:30");
    });
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).arriveBy).toBe(undefined);

    const arriveByTab = screen.getByText("directions.arriveBy");
    fireEvent.click(arriveByTab);
    await enterDateTime(
      screen.getByRole("group", { name: "directions.arriveBy" }),
      "2026-07-04T18:00",
    );

    await waitFor(() => {
      const arg = lastArg<DirectionsCallArgs>(useDirectionsMock);
      expect(arg.arriveBy).toBe("2026-07-04T18:00");
    });
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).departAt).toBe(undefined);
  });

  it("transit mode delegates to the shallow-stubbed transit view for each itinerary", async () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().setMode("transit");
    });
    const itineraries = [
      {
        duration: 3600,
        startTime: "2026-07-04T09:00:00Z",
        endTime: "2026-07-04T10:00:00Z",
        transfers: 1,
        walkDistance: 250,
        legs: [],
      },
      {
        duration: 5400,
        startTime: "2026-07-04T09:10:00Z",
        endTime: "2026-07-04T10:40:00Z",
        transfers: 0,
        walkDistance: 100,
        legs: [],
      },
    ];
    useTransitPlanMock.mockReturnValue({
      data: { itineraries, provider: "ms" },
      isLoading: false,
      isError: false,
    });

    renderPanel();

    expect((await screen.findAllByTestId("transit-itinerary-card")).length).toBe(2);
    expect(useDirectionsStore.getState().transitItineraries.length).toBe(2);
    // Berlin -> Munich is same-zone, so the destination-zone caption must not
    // render. Note this does *not* pin the (lat, lng) argument order on its
    // own: swapping it on this exact pair resolves to Asia/Aden vs
    // Africa/Mogadishu, which happen to share the same GMT+03:00 offset, so
    // the offset-diff gate would still suppress the caption and this
    // assertion would still pass either way. The Berlin -> Tokyo spec below
    // is what actually pins the order.
    expect(screen.queryByText("directions.arrivalInDestinationTime")).toBeNull();
  });

  it("shows the destination-zone caption when the trip actually crosses zones", async () => {
    act(() => {
      useDirectionsStore.getState().setWaypoint(0, [13.405, 52.52], "Berlin");
      useDirectionsStore.getState().setWaypoint(1, [139.69, 35.68], "Tokyo");
      useDirectionsStore.getState().setMode("transit");
    });
    useTransitPlanMock.mockReturnValue({
      data: {
        itineraries: [
          {
            duration: 3600,
            startTime: "2026-07-04T09:00:00Z",
            endTime: "2026-07-04T10:00:00Z",
            transfers: 0,
            walkDistance: 0,
            legs: [],
          },
        ],
        provider: "ms",
      },
      isLoading: false,
      isError: false,
    });

    renderPanel();

    await screen.findAllByTestId("transit-itinerary-card");
    // This is what actually pins the (lat, lng) argument order passed to the
    // real timeZoneAt (mocked here via importOriginal): waypoint coords are
    // stored as [lng, lat] and the assertion below requires the destination
    // zone to have resolved. Swapping the order for Tokyo's [139.69, 35.68]
    // calls timeZoneAt(139.69, 35.68): 139.69 isn't a valid latitude, so
    // tz-lookup throws, timeZoneAt degrades to null, destinationTimeZone
    // stays null, and this assertion fails.
    expect(screen.getByText("directions.arrivalInDestinationTime")).toBeInTheDocument();
  });

  it("transit request failure offers Retry for the active plan", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().setMode("transit");
    });
    const refetch = vi.fn();
    useTransitPlanMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch,
    });

    const view = renderPanel();
    screen.getByText("directions.routeRequestFailed");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
    useTransitPlanMock.mockReturnValue({
      data: { itineraries: [], provider: "transit-motis-local" },
      isLoading: false,
      isError: false,
    });
    view.rerender(<DirectionsPanelContent />);
    screen.getByText("directions.noRoutesFound");
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
  });

  it("road request failure retries without changing the endpoints", () => {
    seedOriginDestination();
    const refetch = vi.fn();
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch,
    });

    const view = renderPanel();
    screen.getByText("directions.routeRequestFailed");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(useDirectionsStore.getState().waypoints.map((wp) => wp.label)).toEqual([
      "Berlin",
      "Munich",
    ]);
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([
      [13.3, 52.5],
      [11.5, 48.1],
    ]);
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
    useDirectionsMock.mockReturnValue({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [{ mode: "driving", duration: 600, distance: 5000, legs: [] }],
        activeRouteIndex: 0,
      },
      isLoading: false,
      isError: false,
    });
    view.rerender(<DirectionsPanelContent />);
    screen.getByRole("radiogroup", { name: "directions.routes" });
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
  });

  it("successful empty road response offers input alternatives and supported modes", () => {
    seedOriginDestination();
    capabilityServices = {
      "routing-valhalla": {
        available: true,
        modes: ["driving", "walking", "cycling", "motorcycle"],
        timeAware: true,
        exclusions: true,
      },
    };
    useDirectionsMock.mockReturnValue({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [],
        activeRouteIndex: 0,
      },
      isLoading: false,
      isError: false,
    });

    renderPanel();
    screen.getByText("directions.noRoutesFound");
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "directions.changeDestination" }));
    expect(document.activeElement).toBe(screen.getByDisplayValue("Munich"));
    expect(nth(useDirectionsStore.getState().waypoints, 1).coords).toEqual([11.5, 48.1]);
    const modeButtons = screen.getAllByRole("button", { name: "directions.tryMode" });
    expect(modeButtons).toHaveLength(3);
    fireEvent.click(nth(modeButtons, 0));
    expect(useDirectionsStore.getState().mode).toBe("walking");
  });

  it("does not advertise unverified or unavailable mode shortcuts", () => {
    seedOriginDestination();
    capabilityServices = {
      "routing-osrm": { available: true, modes: ["driving"] },
      "routing-valhalla": { available: false, modes: ["driving", "walking", "cycling"] },
    };
    useDirectionsMock.mockReturnValue({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [],
        activeRouteIndex: 0,
      },
      isLoading: false,
      isError: false,
    });

    renderPanel();
    expect(screen.queryByRole("button", { name: "directions.tryMode" })).toBeNull();
    screen.getByRole("button", { name: "directions.changeOrigin" });
    screen.getByRole("button", { name: "directions.changeDestination" });
  });

  it("offers untimed fallback engines after switching from a timed drive to walking", () => {
    seedOriginDestination();
    const store = useDirectionsStore.getState();
    store.setTimeMode("depart");
    store.setTripTime(new Date(2026, 8, 1, 9, 30));
    store.setMode("walking");
    capabilityServices = {
      "routing-first": { available: true, modes: ["walking"], exclusions: true },
      "routing-second": { available: true, modes: ["walking"], exclusions: true, timeAware: false },
    };
    useDirectionsMock.mockReturnValue({
      data: { routes: [], provider: "routing-first" },
      isLoading: false,
      isError: false,
    });
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "directions.tryEngine" }));
    expect(useDirectionsStore.getState().routingProvider).toBe("routing-second");
  });

  it("plans an empty answer again on another engine that can serve the trip", () => {
    seedOriginDestination();
    capabilityServices = {
      // Incidents are avoided by default, so an engine must honour exclusions.
      "routing-first": { available: true, modes: ["driving"], exclusions: true },
      "routing-second": { available: true, modes: ["driving"], exclusions: true },
      "routing-plain": { available: true, modes: ["driving"], exclusions: false },
      "routing-bike": { available: true, modes: ["cycling"], exclusions: true },
    };
    useDirectionsMock.mockImplementation((arg: unknown) => ({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [],
        activeRouteIndex: 0,
        provider: (arg as { provider?: string }).provider ?? "routing-first",
      },
      isLoading: false,
      isError: false,
    }));

    renderPanel();
    const engines = screen.getAllByRole("button", { name: "directions.tryEngine" });
    expect(engines).toHaveLength(1);
    fireEvent.click(nth(engines, 0));
    expect(useDirectionsStore.getState().routingProvider).toBe("routing-second");
    expect(useDirectionsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "routing-second" }),
    );
  });

  it("releases a pinned engine that is no longer loaded and says so", () => {
    seedOriginDestination();
    capabilityServices = {
      "routing-first": { available: true, modes: ["driving"], exclusions: true },
      "routing-second": { available: true, modes: ["driving"], exclusions: true },
    };
    act(() => useDirectionsStore.getState().setRoutingProvider("routing-gone"));
    // The host answers a pin on an unloaded engine with 503; the usual order answers.
    useDirectionsMock.mockImplementation((arg: unknown) =>
      (arg as { provider?: string }).provider === "routing-gone"
        ? { data: undefined, isLoading: false, isError: true, refetch: vi.fn() }
        : {
            data: {
              waypoints: [
                [13.3, 52.5],
                [11.5, 48.1],
              ],
              routes: [],
              activeRouteIndex: 0,
              provider: "routing-first",
            },
            isLoading: false,
            isError: false,
          },
    );

    renderPanel();
    expect(useDirectionsStore.getState().routingProvider).toBeNull();
    expect(useDirectionsMock).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ provider: "routing-gone" }),
    );
    expect(screen.getByText("directions.engineUnavailable")).toBeInTheDocument();
  });

  it("keeps a pin on a loaded engine that failed, so another can be tried", () => {
    seedOriginDestination();
    capabilityServices = {
      "routing-first": { available: true, modes: ["driving"], exclusions: true },
      "routing-second": { available: true, modes: ["driving"], exclusions: true },
    };
    act(() => useDirectionsStore.getState().setRoutingProvider("routing-second"));
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: vi.fn(),
    });
    renderPanel();
    expect(useDirectionsStore.getState().routingProvider).toBe("routing-second");
    expect(screen.queryByText("directions.engineUnavailable")).toBeNull();
  });

  it("clearing a waypoint suppresses an old request failure", () => {
    seedOriginDestination();
    useDirectionsMock.mockImplementation((arg: unknown) => ({
      data: undefined,
      isLoading: false,
      isError: (arg as DirectionsCallArgs).waypoints.length > 0,
      refetch: vi.fn(),
    }));
    renderPanel();
    screen.getByText("directions.routeRequestFailed");
    fireEvent.change(screen.getByDisplayValue("Munich"), { target: { value: "" } });
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("keeps an active road request pending without reporting no route", () => {
    seedOriginDestination();
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isPending: true,
      isFetching: false,
      isError: false,
    });

    renderPanel();
    screen.getByRole("progressbar");
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
  });

  it("ride mode keeps its provider handoff and retries a failed driving route", async () => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setMode("ride"));
    const refetch = vi.fn();
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch,
    });

    renderPanel();
    screen.getByText("directions.routeRequestFailed");
    screen.getByText("directions.rideDisclaimer");
    await screen.findByRole("button", { name: "directions.rideOpenIn" });
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(useDirectionsStore.getState().mode).toBe("ride");
    expect(useDirectionsStore.getState().waypoints.map((wp) => wp.label)).toEqual([
      "Berlin",
      "Munich",
    ]);
  });

  it("ride mode keeps its provider handoff alongside a successful empty route", async () => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setMode("ride"));
    useDirectionsMock.mockReturnValue({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [],
        activeRouteIndex: 0,
      },
      isLoading: false,
      isError: false,
    });

    renderPanel();
    screen.getByText("directions.noRoutesFound");
    screen.getByText("directions.rideDisclaimer");
    await screen.findByRole("button", { name: "directions.rideOpenIn" });
    screen.getByRole("button", { name: "directions.changeOrigin" });
    screen.getByRole("button", { name: "directions.changeDestination" });
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("ride mode shows a pending route without hiding its provider handoff", () => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setMode("ride"));
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      isPending: true,
      isFetching: false,
    });

    renderPanel();
    screen.getByRole("progressbar");
    screen.getByText("directions.rideDisclaimer");
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
  });

  it("only removes intermediate stops after confirming the switch to EV mode", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
    });
    renderPanel();

    expect(useDirectionsStore.getState().waypoints.length).toBe(3);
    screen.getByText("directions.addStop");

    fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));

    expect(useDirectionsStore.getState().isEvMode).toBe(false);
    expect(screen.getByRole("dialog")).toHaveTextContent("directions.ev.removeStops");
    expect(screen.queryByText("directions.ev.resetArrival")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "directions.ev.switchMode" }));

    expect(useDirectionsStore.getState().isEvMode).toBe(true);
    expect(useDirectionsStore.getState().waypoints.map((w) => w.label)).toEqual([
      "Berlin",
      "Munich",
    ]);
    expect(screen.queryByText("directions.addStop")).toBeNull();
  });

  it.each([
    [0, { departAfter: "2026-09-01T10:00" }],
    [1, { arriveBy: "2026-09-01T14:00" }],
    [1, { fixedAt: "2026-09-01T14:00" }],
  ] as const)(
    "warns about the time on endpoint %i and preserves it in EV mode",
    (index, schedule) => {
      seedOriginDestination();
      useDirectionsStore.getState().setWaypointSchedule(index, schedule);
      renderPanel();
      fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("directions.ev.ignoreEndpointTimes");
      expect(dialog).not.toHaveTextContent("directions.ev.removeStops");
      expect(useDirectionsStore.getState().isEvMode).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "directions.ev.switchMode" }));
      expect(useDirectionsStore.getState().isEvMode).toBe(true);
      expect(useDirectionsStore.getState().waypoints[index]?.schedule).toEqual(schedule);
      expect(dialog).toHaveTextContent("directions.ev.ignoreEndpointTimes");
    },
  );

  it("keeps the scheduled stop and arrival time when the EV switch is cancelled", () => {
    seedOriginDestination();
    const store = useDirectionsStore.getState();
    store.addWaypoint(0);
    store.setWaypoint(1, [12.37, 51.34], "Leipzig");
    store.setWaypointSchedule(1, { dwellSeconds: 900 });
    store.setTimeMode("arrive");
    store.setTripTime(new Date(2026, 8, 1, 9, 30));
    const { waypoints, tripTime } = useDirectionsStore.getState();
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("directions.ev.removeStops");
    expect(dialog).toHaveTextContent("directions.ev.resetArrival");
    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(useDirectionsStore.getState()).toMatchObject({
      isEvMode: false,
      waypoints,
      timeMode: "arrive",
      tripTime,
    });
  });

  it("keeps a typed intermediate stop when the EV switch is cancelled", () => {
    seedOriginDestination();
    useDirectionsStore.getState().addWaypoint(0);
    renderPanel();
    const field = screen.getByPlaceholderText(/directions.addStop 1/);
    fireEvent.change(field, { target: { value: "Leip" } });
    fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));
    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(field).toHaveValue("Leip");
    expect(useDirectionsStore.getState().waypoints).toHaveLength(3);
  });

  it("enters EV mode directly when the trip has no stops or arrival deadline to lose", () => {
    seedOriginDestination();
    const store = useDirectionsStore.getState();
    store.setTimeMode("depart");
    const departure = new Date(2026, 8, 1, 9, 30);
    store.setTripTime(departure);
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useDirectionsStore.getState()).toMatchObject({
      isEvMode: true,
      timeMode: "depart",
      tripTime: departure,
    });
  });

  describe("mobile sheet interactions", () => {
    // Wraps the panel with a peek-state MobileSheetContext and a spy snapTo,
    // the way the real MobileBottomSheet does once collapsed.
    function renderAtPeek() {
      const snapTo = vi.fn();
      const Wrapper = createQueryWrapper();
      const { container } = render(
        <Wrapper>
          <MobileSheetContext.Provider
            value={{ detent: "peek", inSheet: true, isExpanded: false, snapTo }}
          >
            <DirectionsPanelContent />
          </MobileSheetContext.Provider>
        </Wrapper>,
      );
      return { snapTo, container };
    }

    it("tapping the collapsed panel's background expands the sheet to mid", () => {
      const { snapTo, container } = renderAtPeek();
      fireEvent.click(container.firstElementChild as Element);
      expect(snapTo).toHaveBeenCalledWith("mid");
    });

    // A control already does something; expanding as the event bubbles would
    // undo it: selecting a route collapses the sheet, and an unguarded handler
    // would immediately re-expand it.
    it("tapping a control inside the collapsed panel does not expand the sheet", () => {
      const { snapTo } = renderAtPeek();
      fireEvent.click(screen.getByLabelText("directions.menu"));
      expect(snapTo).not.toHaveBeenCalledWith("mid");
    });

    it("does not expand the sheet when tapping a dialog rendered outside it", () => {
      seedOriginDestination();
      useDirectionsStore.getState().setTimeMode("arrive");
      const { snapTo } = renderAtPeek();
      fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));
      fireEvent.click(screen.getByText("directions.ev.resetArrival"));
      expect(snapTo).not.toHaveBeenCalledWith("mid");
    });

    it("chooses a stop in the main search instead of typing in the trip card", () => {
      const { snapTo, container } = renderAtPeek();
      const origin = screen.getByPlaceholderText("directions.chooseOrigin");
      // The stops float over the map, outside the sheet's own content, and
      // take no typing there.
      expect(container.contains(origin)).toBe(false);
      expect(origin).toHaveAttribute("readonly");

      fireEvent.click(origin);
      const request = useStopSearchStore.getState().request;
      expect(request?.placeholder).toBe("directions.chooseOrigin");
      expect(snapTo).not.toHaveBeenCalledWith("full");

      act(() => request?.onPick({ coordinates: [13.4, 52.52], label: "Alexanderplatz" }));
      expect(nth(useDirectionsStore.getState().waypoints, 0).coords).toEqual([13.4, 52.52]);
      act(() => useStopSearchStore.getState().close());
    });

    it("selecting a route collapses the sheet to peek", () => {
      seedOriginDestination();
      useDirectionsMock.mockReturnValue({
        data: {
          provider: "osrm",
          routes: [
            { mode: "driving", duration: 600, distance: 5000, legs: [] },
            { mode: "driving", duration: 700, distance: 5200, legs: [] },
          ],
        },
        isLoading: false,
        isError: false,
      });
      const { snapTo } = renderAtPeek();

      fireEvent.click(nth(screen.getAllByText("directions.bestRoute"), 1));
      expect(snapTo).toHaveBeenCalledWith("peek");
    });
  });
});

interface ScheduleCallArgs {
  waypoints: [number, number][];
  schedules: (Record<string, unknown> | null)[];
  departAt?: string;
  arriveBy?: string;
}

describe("scheduled trips", () => {
  it("retries the scheduled request and ignores the disabled plain query's error", () => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 }));
    const scheduledRefetch = vi.fn();
    const plainRefetch = vi.fn();
    useScheduledDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: scheduledRefetch,
    });
    useDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: plainRefetch,
    });

    renderPanel();
    screen.getByText("directions.routeRequestFailed");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(scheduledRefetch).toHaveBeenCalledTimes(1);
    expect(plainRefetch).not.toHaveBeenCalled();
    expect(useDirectionsStore.getState().waypoints[1]).toMatchObject({
      coords: [11.5, 48.1],
      label: "Munich",
      schedule: { dwellSeconds: 1800 },
    });
  });

  it("treats a successful empty scheduled response as no route", () => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 }));
    useScheduledDirectionsMock.mockReturnValue({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [],
        activeRouteIndex: 0,
      },
      isLoading: false,
      isError: false,
    });

    renderPanel();
    screen.getByText("directions.noRoutesFound");
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("switches to the scheduled query as soon as a waypoint carries a schedule", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 });
    });
    renderPanel();

    const arg = lastArg<ScheduleCallArgs>(useScheduledDirectionsMock);
    expect(arg.waypoints).toEqual([
      [13.3, 52.5],
      [12.37, 51.34],
      [11.5, 48.1],
    ]);
    expect(arg.schedules).toEqual([null, { dwellSeconds: 1800 }, null]);
    // Exactly one query is live, so the two never split the cache.
    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([]);
  });

  it("reads the trip time from the store rather than local state", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().setTimeMode("depart");
      useDirectionsStore.getState().setTripTime(new Date(2026, 8, 1, 9, 30));
    });
    renderPanel();

    expect(lastArg<DirectionsCallArgs>(useDirectionsMock).departAt).toBe("2026-09-01T09:30");
  });

  it("carries the trip time into the scheduled request as departAt", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().setTimeMode("depart");
      useDirectionsStore.getState().setTripTime(new Date(2026, 8, 1, 9, 30));
      useDirectionsStore.getState().setWaypointSchedule(1, { arriveBy: "2026-09-01T14:00" });
    });
    renderPanel();

    expect(lastArg<ScheduleCallArgs>(useScheduledDirectionsMock).departAt).toBe("2026-09-01T09:30");
  });

  it("disables Optimize and explains why while a window constraint is set", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().insertWaypoint(2, [13.74, 51.05], "Dresden");
      useDirectionsStore.getState().setWaypointSchedule(1, { fixedAt: "2026-09-01T14:00" });
    });
    renderPanel();

    const optimize = screen.getByRole("button", { name: /directions.optimizeStopOrder/ });
    expect(optimize.hasAttribute("disabled")).toBe(true);
    expect(optimize.getAttribute("title")).toBe("directions.scheduleOptimizeBlocked");
  });

  it("leaves Optimize enabled for a dwell-only trip", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().insertWaypoint(2, [13.74, 51.05], "Dresden");
      useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 });
    });
    renderPanel();

    const optimize = screen.getByRole("button", { name: /directions.optimizeStopOrder/ });
    expect(optimize.hasAttribute("disabled")).toBe(false);
  });
});

describe("the panel and the map plan the same journey", () => {
  function DrawnRoute() {
    useDrawnDirectionsRoutes();
    return null;
  }

  it.each([
    ["destination", () => useDirectionsStore.getState().setWaypoint(1, [9.99, 53.55], "Hamburg")],
    ["vehicle", () => useSettingsStore.getState().setEvVehicleId("another-vehicle")],
    [
      "closure setting and restoring it",
      () => {
        const settings = useSettingsStore.getState();
        settings.setAvoidIncidents(!settings.avoidIncidents);
        settings.setAvoidIncidents(settings.avoidIncidents);
      },
    ],
    ["starting charge", () => useDirectionsStore.getState().setEvSocStartPct(55)],
  ] as const)("limits a network exception to the retried trip after changing the %s", (_, edit) => {
    seedOriginDestination();
    const previous = useSettingsStore.getState();
    onTestFinished(() => useSettingsStore.setState(previous));
    useSettingsStore.setState({
      evVehicleId: "test-vehicle",
      evPreferredNetworks: ["IONITY"],
      evExclusiveNetworks: true,
    });
    useDirectionsStore.getState().setEvMode(true);
    useEvDirectionsMock.mockReturnValue({
      data: {
        routes: [
          {
            distance: 580_000,
            duration: 21_600,
            geometry: [
              [13.3, 52.5],
              [11.5, 48.1],
            ],
            legs: [],
            steps: [],
          },
        ],
        stops: [],
        totals: { driveSeconds: 21_600, chargeSeconds: 0, energyKwh: 110 },
        warnings: [{ kind: "no-allowed-network", afterStopIndex: 0 }],
      },
      isLoading: false,
      isError: false,
    });
    renderPanel();
    expect(lastArg(useEvDirectionsMock)).toMatchObject({ exclusiveNetworks: true });
    fireEvent.click(screen.getByRole("button", { name: "directions.ev.routeWithoutRestriction" }));
    const retry = lastArg(useEvDirectionsMock);
    expect(retry).toMatchObject({ exclusiveNetworks: false });
    expect(useSettingsStore.getState().evExclusiveNetworks).toBe(true);
    useEvDirectionsMock.mockClear();
    render(<DrawnRoute />, { wrapper: createQueryWrapper() });
    expect(lastArg(useEvDirectionsMock)).toEqual(retry);
    useEvDirectionsMock.mockClear();
    act(edit);
    expect(useEvDirectionsMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [request] of useEvDirectionsMock.mock.calls) {
      expect(request).toMatchObject({ exclusiveNetworks: true, preferredNetworks: ["IONITY"] });
    }
  });

  it("uses the chosen departure for both the EV plan and its charge pins", () => {
    seedOriginDestination();
    const store = useDirectionsStore.getState();
    useSettingsStore.getState().setEvVehicleId("test-vehicle");
    store.setEvMode(true);
    store.setTimeMode("depart");
    store.setTripTime(new Date(2026, 8, 1, 9, 30));
    renderPanel();
    const request = lastArg(useEvDirectionsMock);
    expect(request).toMatchObject({ departAt: "2026-09-01T09:30" });
    useEvDirectionsMock.mockClear();
    render(<DrawnRoute />, { wrapper: createQueryWrapper() });
    expect(lastArg(useEvDirectionsMock)).toEqual(request);
  });

  it("does not offer an unsupported arrival deadline when entering EV mode", async () => {
    seedOriginDestination();
    const store = useDirectionsStore.getState();
    store.setTimeMode("arrive");
    store.setTripTime(new Date(2026, 8, 1, 9, 30));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "directions.evMode" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("directions.ev.resetArrival");
    expect(screen.queryByText("directions.ev.removeStops")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "directions.ev.switchMode" }));
    expect(useDirectionsStore.getState()).toMatchObject({
      isEvMode: true,
      timeMode: "now",
      tripTime: null,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByText("directions.departNow"));
    expect(screen.getByText("directions.departAt")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "directions.arriveBy" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it.each(["cycling", "walking"] as const)(
    "plans a timed %s trip without a clock and gives the clock to its scheduled stops",
    (mode) => {
      seedOriginDestination();
      const store = useDirectionsStore.getState();
      store.setTimeMode("arrive");
      store.setTripTime(new Date(2026, 8, 1, 9, 30));
      store.setMode(mode);
      renderPanel();
      const request = lastArg<DirectionsCallArgs>(useDirectionsMock);
      expect(request.arriveBy).toBeUndefined();
      useDirectionsMock.mockClear();
      render(<DrawnRoute />, { wrapper: createQueryWrapper() });
      expect(lastArg<DirectionsCallArgs>(useDirectionsMock).arriveBy).toBeUndefined();
      act(() => {
        store.addWaypoint(0);
        store.setWaypoint(1, [12, 51], "Via");
        store.setWaypointSchedule(1, { dwellSeconds: 300 });
      });
      const scheduled = useScheduledDirectionsMock.mock.calls.map(([r]) => r).filter(Boolean);
      expect(scheduled.length).toBeGreaterThanOrEqual(2);
      for (const plan of scheduled) expect(plan.arriveBy).toBe("2026-09-01T09:30");
    },
  );
});

describe("EV and chained transit recovery", () => {
  it("keeps an active EV request pending without reporting no route", () => {
    seedOriginDestination();
    act(() => {
      useSettingsStore.getState().setEvVehicleId("test-vehicle");
      useDirectionsStore.getState().setEvMode(true);
    });
    useEvDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isPending: true,
      isFetching: false,
      isError: false,
    });

    renderPanel();
    screen.getByRole("progressbar");
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
  });

  it("follows an electric plan as a drive by way of its charging stops", async () => {
    seedOriginDestination();
    act(() => {
      useSettingsStore.getState().setEvVehicleId("test-vehicle");
      useDirectionsStore.getState().setEvMode(true);
    });
    const start: [number, number] = [13.3, 52.5];
    const charger: [number, number] = [12.1, 50.4];
    const end: [number, number] = [11.5, 48.1];
    const route = {
      mode: "driving",
      distance: 584_000,
      duration: 21_600,
      geometry: [start, charger, end],
      legs: [
        { distance: 260_000, duration: 9_600, geometry: [start, charger], steps: [] },
        { distance: 324_000, duration: 12_000, geometry: [charger, end], steps: [] },
      ],
      steps: [],
    };
    const plan = {
      waypoints: [start, end],
      routes: [route],
      activeRouteIndex: 0,
      provider: "routing-valhalla",
      stops: [
        {
          station: { id: "charger", name: "Autohof Hof", coordinates: charger },
          connector: "ccs2",
          powerKw: 300,
          arriveSocPct: 14,
          departSocPct: 80,
          chargeSeconds: 1500,
          addedKwh: 45,
          attributions: [{ sourceId: "register", name: "Charging register" }],
        },
      ],
      totals: { driveSeconds: 21_600, chargeSeconds: 1500, energyKwh: 110 },
      warnings: [] as object[],
    };
    useEvDirectionsMock.mockReturnValue({ data: plan, isLoading: false, isError: false });
    const view = renderPanelWithTrips();
    fireEvent.click(screen.getByRole("button", { name: "common.details" }));
    expect(screen.getAllByText(/Autohof Hof/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Charging register/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "common.back" }));
    fireEvent.click(screen.getByRole("button", { name: "navigation.start" }));
    const started = await startedPackage();
    expect(started).toMatchObject({
      mode: "driving",
      route,
      routeProvider: "routing-valhalla",
      destinationWaypoints: [start, charger, end],
    });
    const { journey } = started;
    expect(journey?.waypoints.map(({ label }) => label)).toEqual([
      "Berlin",
      "Autohof Hof",
      "Munich",
    ]);
    expect(journey?.isEvMode).toBeUndefined();
    expect(journey?.schedules).toEqual([null, { dwellSeconds: 1500 }, null]);

    useEvDirectionsMock.mockReturnValue({
      data: { ...plan, warnings: [{ kind: "unreachable", afterStopIndex: 0 }] },
      isLoading: false,
      isError: false,
    });
    view.rerender(<DirectionsPanelContent />);
    screen.getByText("directions.ev.unreachable");
    expect(screen.queryByRole("button", { name: "navigation.start" })).toBeNull();
  });

  it("keeps an active chained transit request pending without reporting no route", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().setMode("transit");
    });
    useTransitChainPlanMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isPending: true,
      isFetching: false,
      isError: false,
    });

    renderPanel();
    screen.getByRole("progressbar");
    expect(screen.queryByText("directions.noRoutesFound")).toBeNull();
    expect(screen.queryByText("directions.routeRequestFailed")).toBeNull();
  });

  it("retries the active EV request without changing vehicle or endpoints", () => {
    seedOriginDestination();
    act(() => {
      useSettingsStore.getState().setEvVehicleId("test-vehicle");
      useDirectionsStore.getState().setEvMode(true);
    });
    const refetch = vi.fn();
    useEvDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch,
    });

    const view = renderPanel();
    screen.getByText("directions.routeRequestFailed");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().evVehicleId).toBe("test-vehicle");
    expect(useDirectionsStore.getState().waypoints.map((wp) => wp.label)).toEqual([
      "Berlin",
      "Munich",
    ]);
    useEvDirectionsMock.mockReturnValue({
      data: {
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        routes: [],
        activeRouteIndex: 0,
        stops: [],
        totals: { driveSeconds: 0, chargeSeconds: 0, energyKwh: 0 },
        warnings: [],
      },
      isLoading: false,
      isError: false,
    });
    view.rerender(<DirectionsPanelContent />);
    screen.getByText("directions.noRoutesFound");
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("opens a segment between its own two waypoints and returns to the chain", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().setMode("transit");
    });
    const itinerary = reviewTransitFixture();
    useTransitChainPlanMock.mockReturnValue({
      data: {
        segments: [{ fromIndex: 0, toIndex: 1, itinerary }],
        schedule: {
          stops: [],
          departure: itinerary.startTime,
          arrival: itinerary.endTime,
          totalTravelSeconds: 2280,
          totalDwellSeconds: 0,
          totalWaitSeconds: 0,
          violations: [],
        },
        fidelity: "exact",
        warnings: [],
      },
      isLoading: false,
      isError: false,
    });
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Open transit details" }));
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Leipzig")).toBeInTheDocument();
    expect(screen.getAllByText("Aachen").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Köln").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "common.back" }));
    expect(screen.getByTestId("transit-itinerary-card")).toBeInTheDocument();
  });
  it("keeps an opened segment when a newer chain takes another connection", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().setMode("transit");
    });
    const opened = reviewTransitFixture();
    const publish = (itinerary: typeof opened) =>
      useTransitChainPlanMock.mockReturnValue({
        data: {
          segments: [{ fromIndex: 0, toIndex: 1, itinerary }],
          schedule: {
            stops: [],
            departure: itinerary.startTime,
            arrival: itinerary.endTime,
            totalTravelSeconds: 2280,
            totalDwellSeconds: 0,
            totalWaitSeconds: 0,
            violations: [],
          },
          fidelity: "exact",
          warnings: [],
        },
        isLoading: false,
        isError: false,
      });
    publish(opened);
    const view = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Open transit details" }));
    publish({
      ...opened,
      id: "next",
      legs: [{ ...nth(opened.legs, 0), tripId: "mo:next" }],
    });
    view.rerender(<DirectionsPanelContent />);
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Leipzig")).toBeInTheDocument();
    expect(screen.queryByTestId("transit-itinerary-card")).toBeNull();

    // Another trip has nothing to do with it.
    act(() => useDirectionsStore.getState().setWaypoint(1, [13.74, 51.05], "Dresden"));
    expect(screen.getByTestId("transit-itinerary-card")).toBeInTheDocument();
  });
  it("shows chained transit failure and retries only that request", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().addWaypoint(0);
      useDirectionsStore.getState().setWaypoint(1, [12.37, 51.34], "Leipzig");
      useDirectionsStore.getState().setMode("transit");
    });
    const chainRefetch = vi.fn();
    const planRefetch = vi.fn();
    useTransitChainPlanMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: chainRefetch,
    });
    useTransitPlanMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: planRefetch,
    });

    const view = renderPanel();
    screen.getByText("directions.routeRequestFailed");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(chainRefetch).toHaveBeenCalledTimes(1);
    expect(planRefetch).not.toHaveBeenCalled();
    expect(useDirectionsStore.getState().waypoints.map((wp) => wp.label)).toEqual([
      "Berlin",
      "Leipzig",
      "Munich",
    ]);
    useTransitChainPlanMock.mockReturnValue({
      data: {
        segments: [],
        schedule: {
          stops: [],
          legs: [],
          departure: "2026-09-01T09:00:00+00:00",
          arrival: "2026-09-01T09:00:00+00:00",
          totalTravelSeconds: 0,
          totalDwellSeconds: 0,
          totalWaitSeconds: 0,
          multiDay: false,
          violations: [],
        },
        fidelity: "exact",
        warnings: [{ kind: "no-connection", segmentIndex: 0 }],
      },
      isLoading: false,
      isError: false,
    });
    view.rerender(<DirectionsPanelContent />);
    screen.getByText("directions.noRoutesFound");
    screen.getByText("directions.chainNoConnection");
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });
});

it("credits a duration shared by mode and result once, preserving other terms for the same provider", () => {
  seedOriginDestination();
  const supplier = { name: "City", sourceId: "city", attributionText: "Timing by City" };
  useDirectionsMock.mockReturnValue({
    data: {
      routes: [
        {
          mode: "driving",
          duration: 600,
          distance: 5000,
          geometry: [
            [13.3, 52.5],
            [11.5, 48.1],
          ],
          steps: [],
          legs: [],
          contributors: [supplier],
          fieldContributors: {
            duration: [supplier],
            distance: [{ ...supplier, attributionText: "Distance by City" }],
          },
        },
      ],
    },
    isLoading: false,
    isError: false,
  });
  renderPanel();
  expect(screen.getAllByText("Timing by City")).toHaveLength(1);
  expect(screen.getByText("Distance by City")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "footer.attributions" })).toHaveLength(1);
});

it("credits scheduled cards, the ordinary mode-button duration and selected details", () => {
  seedOriginDestination();
  act(() => useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 }));
  const route = (name: string) => ({
    mode: "driving",
    duration: 600,
    distance: 5000,
    legs: [],
    steps: [],
    geometry: [
      [13.3, 52.5],
      [11.5, 48.1],
    ],
    contributors: [{ sourceId: name, name }],
  });
  useDirectionsMock.mockReturnValue({
    data: { routes: [route("Retained ordinary source")] },
    isLoading: false,
    isError: false,
  });
  useScheduledDirectionsMock.mockReturnValue({
    data: {
      routes: [route("Scheduled first source"), route("Scheduled alternate source")],
      schedule: {
        stops: [],
        legs: [],
        departure: "2026-09-01T09:00:00Z",
        arrival: "2026-09-01T10:00:00Z",
        totalTravelSeconds: 600,
        totalDwellSeconds: 1800,
        totalWaitSeconds: 0,
        multiDay: false,
        violations: [],
      },
      fidelity: "exact",
      warnings: [],
    },
    isLoading: false,
    isError: false,
  });
  renderPanel();
  expect(screen.getByText("Scheduled first source")).toBeTruthy();
  expect(screen.getByText("Scheduled alternate source")).toBeTruthy();
  const footer = screen.getByRole("button", { name: "footer.attributions" });
  const modes = screen.getByRole("radiogroup", { name: "directions.travelMode" });
  expect(modes.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "footer.attributions" })).toHaveLength(1);
  // The ordinary duration remains painted on the active mode button.
  expect(screen.getByText("Retained ordinary source")).toBeTruthy();
  fireEvent.click(nth(screen.getAllByText("common.details"), 1));
  expect(screen.getByText("Scheduled alternate source")).toBeTruthy();
  expect(screen.queryByText("Scheduled first source")).toBeNull();
  expect(screen.queryByText("Retained ordinary source")).toBeNull();
});

it("projects multi-stop leg metrics from indexed fields without reviving canonical empty children", () => {
  seedOriginDestination();
  act(() => {
    useDirectionsStore.getState().addWaypoint(0);
    useDirectionsStore.getState().setWaypoint(1, [12, 50], "Via");
  });
  const visible = { sourceId: "metrics", name: "Visible leg metrics" };
  const hidden = { sourceId: "hidden", name: "Hidden leg container" };
  useDirectionsMock.mockReturnValue({
    data: {
      routes: [
        {
          mode: "driving",
          duration: 600,
          distance: 5000,
          geometry: [
            [13.3, 52.5],
            [12, 50],
            [11.5, 48.1],
          ],
          steps: [],
          contributors: [],
          fieldContributors: {
            legs: [hidden],
            "legs.0.duration": [visible],
            "legs.0.distance": [],
            "legs.1.duration": [hidden],
          },
          legs: [
            { duration: 300, distance: 2500, geometry: [], steps: [] },
            { duration: 300, distance: 2500, geometry: [], steps: [], contributors: [] },
          ],
        },
      ],
    },
    isLoading: false,
    isError: false,
  });
  renderPanel();
  expect(screen.getByText("Visible leg metrics")).toBeTruthy();
  expect(screen.queryByText("Hidden leg container")).toBeNull();
});

it("credits the exact duration fields on inactive cached mode buttons", () => {
  seedOriginDestination();
  const queryClient = createTestQueryClient();
  const duration = { sourceId: "engine", name: "Captured walking duration" };
  const hidden = { sourceId: "engine", name: "Hidden walking geometry" };
  queryClient.setQueryData(
    directionsQueryKey({
      waypoints: [
        [13.3, 52.5],
        [11.5, 48.1],
      ],
      mode: "walking",
      avoidHighways: useDirectionsStore.getState().avoidHighways,
      avoidTolls: useDirectionsStore.getState().avoidTolls,
      avoidFerries: useDirectionsStore.getState().avoidFerries,
      avoidClosures: useSettingsStore.getState().avoidIncidents,
      units: useSettingsStore.getState().units,
      lang: "de",
    }),
    {
      routes: [
        {
          mode: "walking",
          duration: 600,
          distance: 5000,
          geometry: [],
          legs: [],
          steps: [],
          contributors: [hidden],
          fieldContributors: { duration: [duration], geometry: [hidden] },
        },
      ],
      waypoints: [],
      activeRouteIndex: 0,
      provider: "historical-engine",
    } satisfies DirectionsResult,
  );
  render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
  expect(screen.getByText(formatDuration(600, "de"))).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "footer.attributions" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Captured walking duration");
  expect(screen.queryByText("Hidden walking geometry")).toBeNull();
});

it("shows another mode's duration as soon as its plan lands in the cache", () => {
  seedOriginDestination();
  const queryClient = createTestQueryClient();
  render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
  expect(screen.queryByText(formatDuration(900, "de"))).toBeNull();

  act(() => {
    queryClient.setQueryData(
      directionsQueryKey({
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        mode: "walking",
        avoidHighways: useDirectionsStore.getState().avoidHighways,
        avoidTolls: useDirectionsStore.getState().avoidTolls,
        avoidFerries: useDirectionsStore.getState().avoidFerries,
        avoidClosures: useSettingsStore.getState().avoidIncidents,
        units: useSettingsStore.getState().units,
        lang: "de",
      }),
      {
        routes: [
          { mode: "walking", duration: 900, distance: 5000, geometry: [], legs: [], steps: [] },
        ],
        waypoints: [],
        activeRouteIndex: 0,
      } satisfies DirectionsResult,
    );
  });

  expect(screen.getByText(formatDuration(900, "de"))).toBeTruthy();
});

it.each(["walking", "ride"] as const)(
  "shows the driving duration planned for the trip's time while %s is open",
  (mode) => {
    seedOriginDestination();
    const store = useDirectionsStore.getState();
    store.setTimeMode("arrive");
    store.setTripTime(new Date(2026, 8, 1, 9, 30));
    store.setAvoidTolls(true);
    store.setMode(mode);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(
      directionsQueryKey({
        waypoints: [
          [13.3, 52.5],
          [11.5, 48.1],
        ],
        mode: "driving",
        arriveBy: "2026-09-01T09:30",
        avoidHighways: store.avoidHighways,
        avoidTolls: true,
        avoidFerries: store.avoidFerries,
        avoidClosures: useSettingsStore.getState().avoidIncidents,
        units: useSettingsStore.getState().units,
        lang: "de",
      }),
      {
        routes: [
          { mode: "driving", duration: 900, distance: 5000, geometry: [], legs: [], steps: [] },
        ],
        waypoints: [],
        activeRouteIndex: 0,
      } satisfies DirectionsResult,
    );
    render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
    expect(screen.getByText(formatDuration(900, "de"))).toBeTruthy();
  },
);

it("does not update while another component creates a query during its render", () => {
  seedOriginDestination();
  // A walking plan for this trip, created with data while it renders.
  function LateQuery({ id }: { id: number }) {
    useQuery({
      queryKey:
        id === 1
          ? ["late"]
          : directionsQueryKey({
              waypoints: [
                [13.3, 52.5],
                [11.5, 48.1],
              ],
              mode: "walking",
              avoidHighways: useDirectionsStore.getState().avoidHighways,
              avoidTolls: useDirectionsStore.getState().avoidTolls,
              avoidFerries: useDirectionsStore.getState().avoidFerries,
              avoidClosures: useSettingsStore.getState().avoidIncidents,
              units: useSettingsStore.getState().units,
              lang: "de",
            }),
      queryFn: () => new Promise<never>(() => {}),
      initialData: { routes: [], waypoints: [], activeRouteIndex: 0 },
    });
    return null;
  }
  const errors = captureConsoleErrors();
  try {
    const queryClient = createTestQueryClient();
    const wrapper = createQueryWrapper(queryClient);
    const { rerender } = render(
      <>
        <DirectionsPanelContent />
        <LateQuery id={1} />
      </>,
      { wrapper },
    );
    rerender(
      <>
        <DirectionsPanelContent />
        <LateQuery id={2} />
      </>,
    );
    expect(
      errors.calls.filter((call) => String(call[0]).includes("while rendering a different")),
    ).toEqual([]);
  } finally {
    errors.restore();
  }
});

it("keeps cached empty duration receipts authoritative and hides spinner-only duration credits", () => {
  seedOriginDestination();
  const queryClient = createTestQueryClient();
  const hidden = { sourceId: "engine", name: "Hidden duration owner" };
  useDirectionsMock.mockReturnValue({
    data: { routes: [{ duration: 600, contributors: [hidden] }] },
    isLoading: true,
    isError: false,
  });
  queryClient.setQueryData(
    directionsQueryKey({
      waypoints: [
        [13.3, 52.5],
        [11.5, 48.1],
      ],
      mode: "cycling",
      avoidHighways: useDirectionsStore.getState().avoidHighways,
      avoidTolls: useDirectionsStore.getState().avoidTolls,
      avoidFerries: useDirectionsStore.getState().avoidFerries,
      avoidClosures: useSettingsStore.getState().avoidIncidents,
      units: useSettingsStore.getState().units,
      lang: "de",
    }),
    {
      routes: [
        {
          mode: "cycling",
          duration: 1200,
          distance: 5000,
          geometry: [],
          legs: [],
          steps: [],
          contributors: [hidden],
          fieldContributors: { duration: [] },
        },
      ],
      waypoints: [],
      activeRouteIndex: 0,
      provider: "historical-engine",
    } satisfies DirectionsResult,
  );
  render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(queryClient) });
  expect(screen.getByText(formatDuration(1200, "de"))).toBeTruthy();
  expect(screen.queryByText(formatDuration(600, "de"))).toBeNull();
  expect(screen.queryByText("Hidden duration owner")).toBeNull();
  expect(screen.queryByRole("button", { name: "footer.attributions" })).toBeNull();
});

it("collects transit details, fetched stops and alerts into one mounted credit footer", () => {
  seedOriginDestination();
  act(() => useDirectionsStore.getState().setMode("transit"));
  const supplier = { sourceId: "transit", name: "Transit plan supplier" };
  const stopSupplier = { sourceId: "stops", name: "Fetched stop supplier" };
  const alertSupplier = { sourceId: "alerts", name: "Fetched alert supplier" };
  const itinerary = {
    duration: 3600,
    startTime: "2026-10-16T08:00:00Z",
    endTime: "2026-10-16T09:00:00Z",
    transfers: 0,
    walkDistance: 0,
    contributors: [supplier],
    legs: [
      {
        mode: "rail",
        startTime: "2026-10-16T08:00:00Z",
        endTime: "2026-10-16T09:00:00Z",
        from: { name: "From", lat: 50, lng: 8, stopId: "from" },
        to: { name: "To", lat: 51, lng: 9, stopId: "to" },
        route: { shortName: "ICE", longName: "Express", color: "DF2027" },
        tripId: "trip",
        routeId: "route",
        _intermediateStopCount: 1,
        contributors: [supplier],
      },
    ],
  };
  useTransitPlanMock.mockReturnValue({
    data: { provider: "captured", itineraries: [itinerary] },
    isLoading: false,
    isError: false,
  });
  const view = renderPanel();
  fireEvent.click(screen.getByRole("button", { name: "Open transit details" }));
  expect(screen.getAllByText("Transit plan supplier")).toHaveLength(1);
  transitCollection.journey = {
    stops: [
      { stopId: "from", name: "From", contributors: [supplier] },
      { stopId: "middle", name: "Middle", contributors: [stopSupplier] },
      { stopId: "to", name: "To", contributors: [supplier] },
    ],
  } as never;
  transitCollection.alerts = [
    { id: "alert", severity: "warning", title: "Disruption", contributors: [alertSupplier] },
  ] as never;
  view.rerender(<DirectionsPanelContent />);
  expect(screen.getAllByText("Transit plan supplier")).toHaveLength(1);
  expect(screen.getByText("Fetched stop supplier")).toBeInTheDocument();
  expect(screen.getByText("Fetched alert supplier")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "footer.attributions" })).toHaveLength(1);
  transitCollection.journey = undefined;
  transitCollection.alerts = [];
  view.rerender(<DirectionsPanelContent />);
  expect(screen.queryByText("Fetched stop supplier")).not.toBeInTheDocument();
  expect(screen.queryByText("Fetched alert supplier")).not.toBeInTheDocument();
  expect(screen.getAllByText("Transit plan supplier")).toHaveLength(1);
});

describe("stops along the route", () => {
  const geometry: [number, number][] = [
    [13.3, 52.5],
    [12.4, 50.3],
    [11.5, 48.1],
  ];
  const routesResult = (mode: string) => ({
    data: {
      provider: "valhalla",
      routes: [{ mode, duration: 600, distance: 5000, legs: [], geometry }],
      activeRouteIndex: 0,
    },
    isLoading: false,
    isError: false,
  });

  it.each(["driving", "motorcycle", "walking", "cycling"] as const)(
    "is offered under %s routes before Start",
    (mode) => {
      seedOriginDestination();
      act(() => useDirectionsStore.getState().setMode(mode));
      useDirectionsMock.mockReturnValue(routesResult(mode));
      renderPanel();
      const section = screen.getByTestId("route-stop-search");
      expect(section).toHaveAttribute("data-mode", mode);
      expect(section).toHaveAttribute("data-provider", "valhalla");
      const routes = screen.getByRole("radiogroup", { name: "directions.routes" });
      expect(
        routes.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    },
  );

  it("stays available after a stop was added, so a second stop can be found", () => {
    seedOriginDestination();
    act(() => {
      useDirectionsStore.getState().insertWaypoint(1, [12.4, 50.3], "Aral");
    });
    useDirectionsMock.mockReturnValue({
      ...routesResult("driving"),
      data: {
        provider: "valhalla",
        routes: [
          {
            mode: "driving",
            duration: 600,
            distance: 5000,
            geometry,
            legs: [
              { duration: 300, distance: 2500 },
              { duration: 300, distance: 2500 },
            ],
          },
        ],
      },
    });
    renderPanel();
    expect(screen.getByTestId("route-stop-search")).toHaveAttribute("data-mode", "driving");
  });

  it("is not offered for transit", () => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setMode("transit"));
    useDirectionsMock.mockReturnValue(routesResult("transit"));
    renderPanel();
    expect(screen.queryByTestId("route-stop-search")).toBeNull();
  });

  it("is not offered in EV mode or for scheduled trips", () => {
    seedOriginDestination();
    useDirectionsMock.mockReturnValue(routesResult("driving"));
    useScheduledDirectionsMock.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
    });
    act(() => useDirectionsStore.getState().setWaypointSchedule(1, { dwellSeconds: 1800 }));
    const view = renderPanel();
    expect(screen.queryByTestId("route-stop-search")).toBeNull();
    act(() => {
      useDirectionsStore.getState().setWaypointSchedule(1, null);
      useDirectionsStore.getState().setEvMode(true);
    });
    view.rerender(<DirectionsPanelContent />);
    expect(screen.queryByTestId("route-stop-search")).toBeNull();
  });

  it("is not offered for a route without drawable geometry", () => {
    seedOriginDestination();
    useDirectionsMock.mockReturnValue({
      ...routesResult("driving"),
      data: { routes: [{ mode: "driving", duration: 600, distance: 5000, legs: [] }] },
    });
    renderPanel();
    expect(screen.queryByTestId("route-stop-search")).toBeNull();
  });
});

function reviewTransitFixture(): import("@openmapx/mobility-core/transit").TripItinerary {
  const leg = {
    mode: "rail" as const,
    from: { name: "Aachen", stopId: "a", lat: 50.7678, lng: 6.0914 },
    to: { name: "Köln", stopId: "b", lat: 50.943, lng: 6.9587 },
    startTime: "2026-11-06T20:44:00Z",
    endTime: "2026-11-06T21:22:00Z",
    route: { shortName: "EST", longName: "" },
    tripId: "mo:est",
    geometry: { type: "LineString" as const, coordinates: [] },
  };
  const replacement = {
    ...leg,
    startTime: "2026-11-06T20:51:00Z",
    endTime: "2026-11-06T21:44:00Z",
    route: { shortName: "RE1", longName: "" },
    tripId: "mo:re1",
  };
  return {
    id: "parent",
    source: "mo",
    instance: "mo",
    datasetEpoch: "epoch",
    regionalOnly: true,
    startTime: leg.startTime,
    endTime: leg.endTime,
    duration: 2280,
    transfers: 0,
    walkDistance: 0,
    legs: [
      {
        ...leg,
        alternatives: [
          {
            routeShortName: "RE1",
            startTime: replacement.startTime,
            endTime: replacement.endTime,
            replaces: { fromLegIndex: 0, toLegIndex: 0 },
            legs: [replacement],
          },
        ],
      },
    ],
  };
}
function publishReviewTransit(items: import("@openmapx/mobility-core/transit").TripItinerary[]) {
  useTransitPlanMock.mockReturnValue({
    data: { provider: "mo", itineraries: items },
    isLoading: false,
    isError: false,
  });
}
it("keeps real details and active selection across result object replacement and preserves an inserted alternative", async () => {
  seedOriginDestination();
  act(() => useDirectionsStore.getState().setMode("transit"));
  const parent = reviewTransitFixture();
  publishReviewTransit([parent]);
  const view = renderPanel();
  fireEvent.click(screen.getByRole("button", { name: "Open transit details" }));
  publishReviewTransit([{ ...parent }]);
  view.rerender(<DirectionsPanelContent />);
  await waitFor(() => expect(screen.queryByTestId("transit-itinerary-card")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: /RE1 \d/ }));
  const selected = nth(useDirectionsStore.getState().transitItineraries, 1);
  expect(nth(selected.legs, 0).tripId).toBe("mo:re1");
  expect(useDirectionsStore.getState().activeItineraryIndex).toBe(1);
  publishReviewTransit([{ ...parent }]);
  view.rerender(<DirectionsPanelContent />);
  await waitFor(() => expect(screen.queryByTestId("transit-itinerary-card")).toBeNull());
  expect(
    useDirectionsStore.getState().transitItineraries[
      useDirectionsStore.getState().activeItineraryIndex
    ],
  ).toBe(selected);
  expect(screen.getAllByText("RE1").length).toBeGreaterThan(0);
  expect(useDirectionsStore.getState().transitItineraries).toHaveLength(2);
});
it("keeps the opened connection when a newer answer no longer lists it", async () => {
  seedOriginDestination();
  act(() => useDirectionsStore.getState().setMode("transit"));
  const opened = reviewTransitFixture();
  const next = {
    ...opened,
    id: "next",
    startTime: "2026-11-06T21:44:00Z",
    legs: [{ ...nth(opened.legs, 0), tripId: "mo:next" }],
  };
  publishReviewTransit([opened]);
  const view = renderPanel();
  fireEvent.click(screen.getByRole("button", { name: "Open transit details" }));
  publishReviewTransit([next]);
  view.rerender(<DirectionsPanelContent />);

  expect(screen.queryByTestId("transit-itinerary-card")).toBeNull();
  expect(screen.getByRole("button", { name: "common.back" })).toBeInTheDocument();
  // The map draws the active one, so it still shows what the details describe.
  const { transitItineraries, activeItineraryIndex } = useDirectionsStore.getState();
  expect(transitItineraries[activeItineraryIndex]).toBe(opened);
  expect(transitItineraries).toEqual([opened, next]);

  fireEvent.click(screen.getByRole("button", { name: "common.back" }));
  expect(screen.getAllByTestId("transit-itinerary-card")).toHaveLength(2);
});
it("ignores an old details callback after the user changes the search", () => {
  seedOriginDestination();
  act(() => useDirectionsStore.getState().setMode("transit"));
  const parent = reviewTransitFixture();
  publishReviewTransit([parent]);
  renderPanel();
  fireEvent.click(screen.getByRole("button", { name: "Open transit details" }));
  const stale = selectionCallbacks.select;
  act(() => useDirectionsStore.getState().setMaxTransfers(0));
  act(() =>
    stale?.(parent, {
      ...parent,
      id: undefined,
      legs: [{ ...nth(parent.legs, 0), tripId: "mo:another" }],
    }),
  );
  expect(useDirectionsStore.getState().transitItineraries).toEqual([parent]);
  expect(useDirectionsStore.getState().activeItineraryIndex).toBe(0);
  expect(screen.queryAllByTestId("transit-itinerary-card")).toHaveLength(1);
});
it.each(["same", "changed", "fallback"])(
  "handles the regional label after a %s refresh in the panel",
  (kind) => {
    seedOriginDestination();
    act(() => useDirectionsStore.getState().setMode("transit"));
    const parent = reviewTransitFixture();
    publishReviewTransit([parent]);
    renderPanel();
    const updated = {
      ...parent,
      regionalOnly: undefined,
      legs: parent.legs.map((l) => ({ ...l, tripId: kind === "changed" ? "mo:new" : l.tripId })),
    };
    act(() => selectionCallbacks.refresh?.(updated, false, kind === "fallback"));
    expect(nth(useDirectionsStore.getState().transitItineraries, 0).regionalOnly).toBe(
      kind === "same" ? true : undefined,
    );
  },
);

it("opens provider details without filling the origin from an earlier location request", async () => {
  let giveFix: PositionCallback = () => {};
  const getCurrentPosition = vi.fn((...args: unknown[]) => {
    giveFix = args[0] as PositionCallback;
  });
  vi.stubGlobal("navigator", { geolocation: { getCurrentPosition } });
  const client = createTestQueryClient();
  client.setQueryData(["transit-planning-capabilities"], {
    providers: [
      {
        id: "transit-motis-local",
        metadata: {
          source: "transit-motis-local",
          instance: "ms",
          datasetEpoch: "E",
          rentalFormFactors: [],
        },
      },
    ],
  });
  useDirectionsStore.getState().setWaypoint(1, [11.58, 48.14], "Munich");
  useDirectionsStore.getState().open();
  render(<DirectionsPanelContent />, { wrapper: createQueryWrapper(client) });
  await waitFor(() => expect(getCurrentPosition).toHaveBeenCalled());
  const selection = providerPlanSelection({
    bikeHillPreference: useDirectionsStore.getState().bikeHillPreference,
  });
  act(() => {
    useTransitPlanMock.mockReturnValue({
      data: selection.plan.data,
      isLoading: false,
      isError: false,
    });
    useDirectionsStore.getState().openTransitSelection(selection);
  });
  await act(async () =>
    giveFix({
      coords: { longitude: 13, latitude: 52, accuracy: 5 },
      timestamp: Date.now(),
    } as GeolocationPosition),
  );
  expect(nth(useDirectionsStore.getState().waypoints, 0).coords).toBeNull();
  await screen.findAllByText("Provider Aachen");
  expect(selectionCallbacks.ends).toHaveBeenLastCalledWith("Provider Aachen", "Provider Koeln");
  expect(useDirectionsStore.getState().waypoints.at(-1)?.label).toBe("Munich");
  expect(screen.queryByText("directions.importedTrip")).toBeNull();
  expect(screen.queryByText("DB Navigator")).toBeNull();
  expect(useDirectionsStore.getState().transitItineraries[0]).toMatchObject({
    id: "provider-trip",
    legs: [{ from: { platformCode: "17" } }],
  });
});

describe("directions input behaviour", () => {
  function seedThreeStops() {
    act(() => {
      useDirectionsStore.getState().setWaypoint(0, [13.3, 52.5], "Berlin");
      useDirectionsStore.getState().setWaypoint(1, [11.5, 48.1], "Munich");
      useDirectionsStore.getState().insertWaypoint(1, [12.37, 51.34], "Leipzig");
    });
  }
  const inputValues = () =>
    screen.getAllByRole("combobox").map((input) => (input as HTMLInputElement).value);

  describe("Optimize", () => {
    it("hides optimization when the only stop between the endpoints cannot move", () => {
      seedThreeStops();
      renderPanel();
      expect(screen.queryByRole("button", { name: /directions.optimizeStopOrder/ })).toBeNull();
      expect(optimizeMutate).not.toHaveBeenCalled();
    });

    it("asks for the best order of the filled stops with the active mode", () => {
      seedThreeStops();
      act(() => useDirectionsStore.getState().insertWaypoint(2, [13.74, 51.05], "Dresden"));
      renderPanel();

      fireEvent.click(screen.getByRole("button", { name: /directions.optimizeStopOrder/ }));

      expect(optimizeMutate).toHaveBeenCalledTimes(1);
      const [request] = optimizeMutate.mock.calls[0] as [{ waypoints: unknown; mode: string }];
      expect(request.waypoints).toEqual([
        [13.3, 52.5],
        [12.37, 51.34],
        [13.74, 51.05],
        [11.5, 48.1],
      ]);
      expect(request.mode).toBe("driving");
    });

    it("moves each stop with its label to the optimized position", () => {
      seedThreeStops();
      act(() => useDirectionsStore.getState().insertWaypoint(2, [13.74, 51.05], "Dresden"));
      renderPanel();
      fireEvent.click(screen.getByRole("button", { name: /directions.optimizeStopOrder/ }));
      const [, callbacks] = optimizeMutate.mock.calls[0] as [
        unknown,
        { onSuccess: (result: { optimizedOrder: number[] }) => void },
      ];

      act(() => callbacks.onSuccess({ optimizedOrder: [0, 2, 1, 3] }));

      expect(useDirectionsStore.getState().waypoints.map((wp) => wp.label)).toEqual([
        "Berlin",
        "Dresden",
        "Leipzig",
        "Munich",
      ]);
      expect(inputValues()).toEqual(["Berlin", "Dresden", "Leipzig", "Munich"]);
    });

    it("keeps the order and reports a failed optimization", async () => {
      seedThreeStops();
      act(() => useDirectionsStore.getState().insertWaypoint(2, [13.74, 51.05], "Dresden"));
      renderPanel();
      fireEvent.click(screen.getByRole("button", { name: /directions.optimizeStopOrder/ }));
      const [, callbacks] = optimizeMutate.mock.calls[0] as [
        unknown,
        { onError: (error: Error) => void },
      ];

      act(() => callbacks.onError(new Error("offline")));

      expect(inputValues()).toEqual(["Berlin", "Leipzig", "Dresden", "Munich"]);
      await screen.findByText("directions.routeRequestFailed");
    });
  });

  describe("waypoint editing", () => {
    it("clearing a field empties its waypoint and the plan request", () => {
      seedOriginDestination();
      renderPanel();

      fireEvent.change(screen.getByDisplayValue("Munich"), { target: { value: "" } });

      expect(useDirectionsStore.getState().waypoints[1]).toMatchObject({ coords: null, label: "" });
      expect(lastArg<DirectionsCallArgs>(useDirectionsMock).waypoints).toEqual([]);
    });

    it("shows a label another surface writes into a field", () => {
      seedOriginDestination();
      renderPanel();

      act(() => useDirectionsStore.getState().setWaypoint(1, [10, 53.5], "Hamburg"));

      expect(inputValues()).toEqual(["Berlin", "Hamburg"]);
    });

    it("keeps the planned stops when opening an imported itinerary", () => {
      seedOriginDestination();
      renderPanel();
      fireEvent.change(screen.getByDisplayValue("Munich"), { target: { value: "Mun" } });
      const selection = providerPlanSelection({
        bikeHillPreference: useDirectionsStore.getState().bikeHillPreference,
      });

      act(() => {
        useTransitPlanMock.mockReturnValue({
          data: selection.plan.data,
          isLoading: false,
          isError: false,
        });
        useDirectionsStore.getState().openTransitSelection(selection);
      });

      const labels = useDirectionsStore.getState().waypoints.map((wp) => wp.label);
      expect(labels).toEqual(["Berlin", ""]);
      expect(inputValues()).toEqual(["Berlin", "Mun"]);
    });

    describe("choosing a suggestion with the keyboard", () => {
      const rows = ["Leipzig", "Leipheim"].map((label, i) => ({
        id: label,
        label,
        type: "poi",
        coordinates: [12 + i, 51],
      }));
      const searchDelay = () => act(() => new Promise((resolve) => setTimeout(resolve, 350)));
      async function typeDestination(value: string) {
        const input = screen.getByPlaceholderText("directions.chooseDestination");
        act(() => input.focus());
        fireEvent.change(input, { target: { value } });
        await searchDelay();
        return input;
      }
      const destination = () => nth(useDirectionsStore.getState().waypoints, 1).label;

      it("marks a row with the arrow keys and takes it with Enter", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows });
        seedOriginDestination();
        renderPanel();
        const input = await typeDestination("Leip");

        fireEvent.keyDown(input, { key: "ArrowDown" });
        fireEvent.keyDown(input, { key: "ArrowDown" });

        const option = screen.getByRole("option", { name: /Leipheim/, selected: true });
        expect(input).toHaveAttribute("aria-activedescendant", option.id);
        expect(input).toHaveAttribute("aria-controls", screen.getByRole("listbox").id);
        fireEvent.keyDown(input, { key: "Enter" });
        expect(destination()).toBe("Leipheim");
        expect(input).toHaveValue("Leipheim");
        expect(input).toHaveAttribute("aria-expanded", "false");
        expect(screen.queryByRole("listbox")).toBeNull();
      });

      it("takes the first suggestion on Enter once the typed text was searched for", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows, isFetching: true });
        seedOriginDestination();
        const { rerender } = renderPanel();
        const input = await typeDestination("Leip");
        fireEvent.keyDown(input, { key: "Enter" });
        expect(destination()).toBe("");

        useAutocompleteMock.mockReturnValue({ data: rows, isFetching: false });
        rerender(<DirectionsPanelContent />);

        expect(destination()).toBe("Leipzig");
      });

      it("leaves a chosen stop as it is on Enter", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows });
        seedOriginDestination();
        renderPanel();
        const input = screen.getByPlaceholderText("directions.chooseDestination");
        act(() => input.focus());
        await searchDelay();
        fireEvent.keyDown(input, { key: "Enter" });

        expect(destination()).toBe("Munich");
      });

      it("closes only the list on Escape and reopens it with an arrow key", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows });
        seedOriginDestination();
        renderPanel();
        const input = await typeDestination("Leip");

        // False: the event is used up, so the panel stays open.
        expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
        expect(screen.queryByRole("listbox")).toBeNull();
        expect(input).toHaveValue("Leip");
        expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(true);

        fireEvent.keyDown(input, { key: "ArrowDown" });
        expect(screen.getByRole("listbox")).toBeInTheDocument();
      });

      it("offers a field nothing that was found for the field before it", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows });
        seedOriginDestination();
        renderPanel();
        fireEvent.keyDown(await typeDestination("Leip"), { key: "ArrowDown" });

        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        act(() => origin.focus());
        expect(screen.queryByRole("listbox")).toBeNull();
        fireEvent.keyDown(origin, { key: "Enter" });
        await searchDelay();

        expect(nth(useDirectionsStore.getState().waypoints, 0).label).toBe("Berlin");
        expect(screen.queryByRole("option", { selected: true })).toBeNull();
      });

      it("says that a search failed, and searches again from the notice or with Enter", async () => {
        const refetch = vi.fn();
        useAutocompleteMock.mockReturnValue({ isError: true, refetch });
        seedOriginDestination();
        const { rerender } = renderPanel();
        const input = await typeDestination("Leip");

        expect(screen.getByRole("alert")).toHaveTextContent("search.suggestionsFailed");
        const retry = screen.getByRole("button", { name: "common.retry" });
        // Pressing it leaves the focus in the field, whose list would close otherwise.
        expect(fireEvent.mouseDown(retry)).toBe(false);
        fireEvent.click(retry);
        fireEvent.keyDown(input, { key: "Enter" });
        expect(refetch).toHaveBeenCalledTimes(2);
        expect(destination()).toBe("");

        useAutocompleteMock.mockReturnValue({ isFetching: true, refetch });
        rerender(<DirectionsPanelContent />);
        expect(screen.getByText("search.suggestionsFailed")).toBeInTheDocument();
        useAutocompleteMock.mockReturnValue({ data: rows, refetch });
        rerender(<DirectionsPanelContent />);
        expect(screen.queryByText("search.suggestionsFailed")).toBeNull();
        expect(screen.getAllByRole("option")).toHaveLength(2);
      });

      it("says that the search waits for the connection", async () => {
        useAutocompleteMock.mockReturnValue({ isPaused: true });
        seedOriginDestination();
        renderPanel();
        await typeDestination("Leip");
        expect(screen.getByText("search.suggestionsFailed")).toBeInTheDocument();
      });

      it("says that nothing matches, but only once the search has answered", async () => {
        useAutocompleteMock.mockReturnValue({ isFetching: true });
        seedOriginDestination();
        const { rerender } = renderPanel();
        const input = await typeDestination("Xqzv");
        fireEvent.keyDown(input, { key: "Enter" });
        expect(screen.queryByText("search.suggestionsNone")).toBeNull();

        useAutocompleteMock.mockReturnValue({ data: [] });
        rerender(<DirectionsPanelContent />);
        expect(screen.getByText("search.suggestionsNone")).toHaveAttribute("role", "status");
        expect(input).toHaveAttribute("aria-expanded", "false");

        expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
        expect(screen.queryByText("search.suggestionsNone")).toBeNull();
      });

      it("says nothing of a search for a stop that is chosen already", async () => {
        useAutocompleteMock.mockReturnValue({ data: [] });
        seedOriginDestination();
        renderPanel();
        act(() => screen.getByPlaceholderText("directions.chooseDestination").focus());
        await searchDelay();
        expect(screen.queryByText("search.suggestionsNone")).toBeNull();
      });

      it("takes the first suggestion on Enter after Escape closed the list", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows });
        seedOriginDestination();
        renderPanel();
        const input = await typeDestination("Leip");
        fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.keyDown(input, { key: "Enter" });
        await searchDelay();
        expect(destination()).toBe("Leipzig");
      });

      it("offers nothing once the text is emptied", async () => {
        useAutocompleteMock.mockReturnValue({ data: rows });
        seedOriginDestination();
        renderPanel();
        const input = await typeDestination("Leip");
        expect(screen.getByRole("listbox")).toBeInTheDocument();

        fireEvent.change(input, { target: { value: "" } });
        expect(screen.queryByRole("listbox")).toBeNull();
        await searchDelay();
        expect(screen.queryByRole("listbox")).toBeNull();
      });
    });

    describe("typed text and focus", () => {
      function stubFix() {
        let giveFix: PositionCallback = () => {};
        vi.stubGlobal("navigator", {
          geolocation: {
            getCurrentPosition: vi.fn((...args: unknown[]) => {
              giveFix = args[0] as PositionCallback;
            }),
          },
        });
        return () =>
          act(async () =>
            giveFix({
              coords: { longitude: 13.405, latitude: 52.52, accuracy: 5 },
              timestamp: Date.now(),
            } as GeolocationPosition),
          );
      }

      it("keeps text typed into the destination when the location fix fills the origin", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const destination = screen.getByPlaceholderText("directions.chooseDestination");
        fireEvent.focus(destination);
        fireEvent.change(destination, { target: { value: "Muni" } });

        await deliverFix();

        expect(useDirectionsStore.getState().waypoints[0]).toMatchObject({
          coords: [13.405, 52.52],
          label: "directions.myLocation",
        });
        expect(screen.getByDisplayValue("directions.myLocation")).toBeVisible();
        expect(screen.getByPlaceholderText("directions.chooseDestination")).toHaveValue("Muni");
      });

      it("keeps text typed into the origin instead of replacing it with the location fix", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        fireEvent.focus(origin);
        fireEvent.change(origin, { target: { value: "Alexan" } });

        await deliverFix();

        expect(screen.getByPlaceholderText("directions.chooseOrigin")).toHaveValue("Alexan");
        expect(nth(useDirectionsStore.getState().waypoints, 0).coords).toBeNull();
        expect(useMapStore.getState().userLocation).toEqual([13.405, 52.52]);
      });

      it("fills the origin when the text typed into it is cleared before the fix arrives", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        fireEvent.focus(origin);
        fireEvent.change(origin, { target: { value: "Alexan" } });
        fireEvent.change(origin, { target: { value: "" } });

        await deliverFix();

        expect(useDirectionsStore.getState().waypoints[0]).toMatchObject({
          coords: [13.405, 52.52],
          label: "directions.myLocation",
        });
        expect(screen.getByDisplayValue("directions.myLocation")).toBeVisible();
      });

      it("fills the origin from a fix that arrived while text was typed once that text is cleared", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        fireEvent.focus(origin);
        fireEvent.change(origin, { target: { value: "Alexan" } });
        await deliverFix();
        expect(nth(useDirectionsStore.getState().waypoints, 0).coords).toBeNull();

        fireEvent.change(screen.getByPlaceholderText("directions.chooseOrigin"), {
          target: { value: "" },
        });

        expect(useDirectionsStore.getState().waypoints[0]).toMatchObject({
          coords: [13.405, 52.52],
          label: "directions.myLocation",
        });
        expect(screen.getByDisplayValue("directions.myLocation")).toBeVisible();
      });

      it("does not refill an origin the person picked after typing", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        fireEvent.focus(origin);
        fireEvent.change(origin, { target: { value: "Alexan" } });
        await deliverFix();
        act(() => useDirectionsStore.getState().setWaypoint(0, [13.4, 52.52], "Alexanderplatz"));

        fireEvent.change(screen.getByDisplayValue("Alexanderplatz"), { target: { value: "" } });

        expect(useDirectionsStore.getState().waypoints[0]).toMatchObject({
          coords: null,
          label: "",
        });
      });

      it("treats whitespace typed into the origin as no choice when the fix arrives", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        fireEvent.focus(origin);
        fireEvent.change(origin, { target: { value: "  " } });

        await deliverFix();

        expect(useDirectionsStore.getState().waypoints[0]).toMatchObject({
          coords: [13.405, 52.52],
          label: "directions.myLocation",
        });
        expect(screen.getByDisplayValue("directions.myLocation")).toBeVisible();
      });

      it("fills the origin when text is replaced by whitespace after the fix was withheld", async () => {
        const deliverFix = stubFix();
        act(() => useDirectionsStore.getState().open());
        renderPanel();
        const origin = screen.getByPlaceholderText("directions.chooseOrigin");
        fireEvent.focus(origin);
        fireEvent.change(origin, { target: { value: "Alexan" } });
        await deliverFix();

        fireEvent.change(screen.getByPlaceholderText("directions.chooseOrigin"), {
          target: { value: " " },
        });

        expect(nth(useDirectionsStore.getState().waypoints, 0).coords).toEqual([13.405, 52.52]);
      });

      it("keeps a typed stop with that stop when another one is removed", () => {
        seedThreeStops();
        renderPanel();
        fireEvent.change(screen.getByDisplayValue("Munich"), { target: { value: "Mun" } });

        fireEvent.click(nth(screen.getAllByRole("button", { name: "directions.removeStop" }), 1));

        expect(inputValues()).toEqual(["Berlin", "Mun"]);
      });

      it("shows the chosen suggestion rather than the text typed before it", async () => {
        seedOriginDestination();
        useAutocompleteMock.mockReturnValue({
          data: [{ id: "x", label: "Munich", type: "poi", coordinates: [11.6, 48.2] }],
        });
        renderPanel();
        const destination = screen.getByDisplayValue("Munich");
        fireEvent.focus(destination);
        fireEvent.change(destination, { target: { value: "Mun" } });

        fireEvent.click(await screen.findByRole("option", { name: /Munich/ }));

        expect(inputValues()).toEqual(["Berlin", "Munich"]);
        expect(nth(useDirectionsStore.getState().waypoints, 1).coords).toEqual([11.6, 48.2]);
      });

      it("keeps autocomplete open on the next field after the previous field blurred", () => {
        vi.useFakeTimers();
        try {
          seedOriginDestination();
          useAutocompleteMock.mockReturnValue({
            data: [{ id: "x", label: "Leipzig", type: "poi", coordinates: [12.37, 51.34] }],
          });
          renderPanel();
          const origin = screen.getByDisplayValue("Berlin");
          const destination = screen.getByDisplayValue("Munich");

          fireEvent.focus(origin);
          fireEvent.blur(origin);
          fireEvent.focus(destination);
          act(() => {
            vi.advanceTimersByTime(300);
          });

          expect(screen.getByText("Leipzig")).toBeVisible();
        } finally {
          vi.useRealTimers();
        }
      });

      it("closes autocomplete once a field blurs and nothing else takes focus", () => {
        vi.useFakeTimers();
        try {
          seedOriginDestination();
          useAutocompleteMock.mockReturnValue({
            data: [{ id: "x", label: "Leipzig", type: "poi", coordinates: [12.37, 51.34] }],
          });
          renderPanel();
          const origin = screen.getByDisplayValue("Berlin");

          fireEvent.focus(origin);
          fireEvent.blur(origin);
          act(() => {
            vi.advanceTimersByTime(300);
          });

          expect(screen.queryByText("Leipzig")).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });

      it("drops a pending blur when the panel unmounts", () => {
        vi.useFakeTimers();
        try {
          seedOriginDestination();
          const { unmount } = renderPanel();
          const origin = screen.getByDisplayValue("Berlin");
          fireEvent.focus(origin);
          const timersBeforeBlur = timerCount();
          fireEvent.blur(origin);
          expect(timerCount()).toBeGreaterThan(timersBeforeBlur);

          unmount();

          expect(timerCount()).toBeLessThanOrEqual(timersBeforeBlur);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("reverse keeps the input texts in step with their stops", () => {
      seedThreeStops();
      const { container } = renderPanel();

      const reverseButton = container
        .querySelector('svg[data-testid="SwapVertIcon"]')
        ?.closest("button");
      fireEvent.click(reverseButton as HTMLButtonElement);

      expect(inputValues()).toEqual(["Munich", "Leipzig", "Berlin"]);
    });

    it("starts a three-stop driving trip from the summary and from its Details view", async () => {
      seedThreeStops();
      const roadConditionImpact = {
        availability: "limited" as const,
        evaluatedAt: "2026-09-12T12:00:00Z",
        validUntil: null,
        reasons: ["planned_closure_on_route"],
      };
      const multiRoute = {
        mode: "driving" as const,
        duration: 1800,
        distance: 12000,
        geometry: [
          [13.3, 52.5],
          [12.37, 51.34],
          [11.5, 48.1],
        ] as [number, number][],
        steps: [],
        legs: [
          {
            duration: 900,
            distance: 6000,
            geometry: [
              [13.3, 52.5],
              [12.37, 51.34],
            ] as [number, number][],
            steps: [],
          },
          {
            duration: 900,
            distance: 6000,
            geometry: [
              [12.37, 51.34],
              [11.5, 48.1],
            ] as [number, number][],
            steps: [],
          },
        ],
      };
      useDirectionsMock.mockReturnValue({
        data: {
          provider: "routing-valhalla",
          roadConditionImpact,
          routes: [multiRoute],
        },
        isLoading: false,
        isError: false,
      });

      const view = renderPanelWithTrips();
      try {
        fireEvent.click(screen.getByRole("button", { name: "navigation.start" }));
        expect(await startedPackage()).toMatchObject({
          kind: "ground",
          mode: "driving",
          routeProvider: "routing-valhalla",
          roadConditionImpact,
          destinationWaypoints: [
            [13.3, 52.5],
            [12.37, 51.34],
            [11.5, 48.1],
          ],
        });

        fireEvent.click(screen.getByRole("button", { name: "common.details" }));
        fireEvent.click(await screen.findByRole("button", { name: "navigation.start" }));
        expect(await startedPackage()).toMatchObject({
          kind: "ground",
          mode: "driving",
          routeProvider: "routing-valhalla",
          roadConditionImpact,
          destinationWaypoints: [
            [13.3, 52.5],
            [12.37, 51.34],
            [11.5, 48.1],
          ],
        });
      } finally {
        view.unmount();
      }
    });

    it("returns from the Details to the routes with the system Back", async () => {
      seedOriginDestination();
      const geometry: [number, number][] = [
        [13.3, 52.5],
        [11.5, 48.1],
      ];
      const route = { mode: "driving", duration: 1800, distance: 10000, geometry, steps: [] };
      const legs = [{ duration: 1800, distance: 10000, geometry, steps: [] }];
      useDirectionsMock.mockReturnValue({
        data: { provider: "routing-valhalla", routes: [{ ...route, legs }] },
        isLoading: false,
        isError: false,
      });
      renderPanel();

      fireEvent.click(screen.getByRole("button", { name: "common.details" }));
      expect(screen.getByRole("button", { name: "common.back" })).toBeVisible();
      window.history.back();
      await act(settleHistory);

      expect(screen.getByRole("button", { name: "common.details" })).toBeVisible();
      expect(inputValues()).toEqual(["Berlin", "Munich"]);
    });

    it("starts an alternative route from Details preserving alternatives and userSelected intent", async () => {
      seedOriginDestination();
      const route0 = {
        mode: "driving" as const,
        duration: 1800,
        distance: 10000,
        summary: "via A9",
        geometry: [
          [13.3, 52.5],
          [11.5, 48.1],
        ] as [number, number][],
        steps: [],
        legs: [],
      };
      const route1 = {
        ...route0,
        duration: 2100,
        summary: "via B2",
      };
      useDirectionsMock.mockReturnValue({
        data: {
          provider: "routing-valhalla",
          routes: [route0, route1],
        },
        isLoading: false,
        isError: false,
      });
      act(() => useDirectionsStore.getState().setActiveRouteIndex(1));

      const view = renderPanelWithTrips();
      try {
        fireEvent.click(screen.getByRole("button", { name: "common.details" }));
        fireEvent.click(await screen.findByRole("button", { name: "navigation.start" }));
        expect(await startedPackage()).toMatchObject({
          route: route1,
          alternatives: [route0],
          routeSelectionIntent: "userSelected",
          routeProvider: "routing-valhalla",
          destinationWaypoints: [
            [13.3, 52.5],
            [11.5, 48.1],
          ],
        });
      } finally {
        view.unmount();
      }
    });
  });
});
