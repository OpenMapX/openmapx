import type { CategoryPlace, Route } from "@openmapx/core";
import { useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TripChannel } from "@/lib/navigation/trip/tripChannel";
import { TripCommands } from "@/lib/navigation/trip/tripCommands";
import { nth, render, screen, userEvent, waitFor } from "@/test";
import { showGroundTrip, TEST_TRIP } from "@/test/trips";

const state = vi.hoisted(() => ({ saveHere: vi.fn(async () => "saved" as const) }));

/** The trip session as the page reaches it; it agrees to everything. */
const request = vi.fn<TripChannel["request"]>(async (type) => {
  const trip = { sessionId: "trip-2", revision: 1 };
  if (type === "session.prepare") return { type: "session.prepared", payload: trip };
  if (type === "session.start") return { type: "session.started", payload: trip };
  return { type: "session.stopped", payload: { ...trip, finalStatus: "arrived" } };
});
const belongsTo = vi.fn();
const runtime = {
  state: "browser",
  commands: new TripCommands({ request }, () => ({ sessionId: TEST_TRIP, revision: 1 })),
  pageTrip: { load: async () => {}, belongsTo },
};
vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

/** Checks that the arrived trip was completed and one like `next` started in its place. */
function expectNextLeg(next: Record<string, unknown>) {
  expect(request.mock.calls.map(([type]) => type)).toEqual([
    "session.complete",
    "session.prepare",
    "session.start",
  ]);
  expect(request.mock.calls[1]?.[1]).toEqual({ startPackage: expect.objectContaining(next) });
  // It stays with whoever started the trip, not with the account signed in by now.
  expect(belongsTo).not.toHaveBeenCalled();
}

vi.mock("@/components/panels/parking/useSaveParking", () => ({
  useSaveParking: () => ({ saveHere: state.saveHere, saveAt: vi.fn(), isSaving: false }),
}));

const mockFetchDirections = vi.fn();
const mockUseCategorySearch = vi.fn(() => ({
  data: { results: [] as CategoryPlace[] },
  isLoading: false,
}));

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useSession: () => ({ data: { user: { id: "other-account" } } }),
    fetchDirections: (...args: unknown[]) => mockFetchDirections(...args),
    useCategorySearch: () => mockUseCategorySearch(),
    // No parking source is offered, so arrival parking comes from the place search.
    useDataSources: () => ({ data: { sources: [] }, isLoading: false }),
    useDataSourceSearch: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      partial: null,
    }),
  };
});
vi.mock("@/components/panels/place/useDataSourceI18nResolver", () => ({
  useDataSourceI18nResolver: () => () => "",
}));

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { ArrivalCard } from "./ArrivalCard";

const mockRoute: Route = {
  distance: 1000,
  duration: 300,
  geometry: [
    [10.0, 50.0],
    [10.01, 50.01],
  ],
  legs: [],
  steps: [],
  mode: "driving",
};

const mockWalkingRoute: Route = {
  distance: 250,
  duration: 180,
  geometry: [
    [10.01, 50.01],
    [10.012, 50.012],
  ],
  legs: [],
  steps: [],
  mode: "walking",
};

const sampleParkingPlaces: CategoryPlace[] = [
  { id: "p1", name: "Garage Central", coordinates: [10.011, 50.011] },
  { id: "p2", name: "Street Parking", coordinates: [10.012, 50.012] },
];

beforeEach(() => {
  request.mockClear();
  belongsTo.mockClear();
  state.saveHere.mockClear();
  mockFetchDirections.mockReset();
  // No router answers unless a test gives one: parking stays unmeasured, in distance order.
  mockFetchDirections.mockRejectedValue(new Error("no router in this test"));
  mockUseCategorySearch.mockReturnValue({
    data: { results: [] },
    isLoading: false,
  });
  useNavigationStore.getState().clearTrip();
  showGroundTrip(mockRoute, {
    status: "arrived",
    progress: {
      currentStepIndex: 0,
      distanceToNextManeuver: 0,
      distanceRemaining: 0,
      durationRemaining: 0,
      snapped: [10.01, 50.01],
      alongMeters: 1000,
      deviationMeters: 0,
      segmentIndex: 1,
      etaEpochMs: Date.now(),
      bearing: 45,
      speedMps: 0,
    },
  });
});

describe("ArrivalCard", () => {
  it("offers it after a motorcycle trip", () => {
    useNavigationStore.setState({ kind: "ground", mode: "motorcycle" });
    render(<ArrivalCard onClose={() => {}} />);
    expect(screen.getByRole("button", { name: /parking.saveParking/ })).toBeInTheDocument();
  });

  it("hides it for a transit arrival", () => {
    useNavigationStore.setState({ kind: "transit", mode: "driving" });
    render(<ArrivalCard onClose={() => {}} />);
    expect(screen.queryByRole("button", { name: /parking.saveParking/ })).toBeNull();
  });

  it("labels the save as an arrival and never saves without a press", async () => {
    render(<ArrivalCard onClose={() => {}} />);
    expect(state.saveHere).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /parking.saveParking/ }));
    await waitFor(() => expect(state.saveHere).toHaveBeenCalledWith({ source: "arrival" }));
  });

  it("keeps Done as the primary action", async () => {
    const onClose = vi.fn();
    render(<ArrivalCard onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "navigation.done" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("starts walking navigation when clicking Start walking", async () => {
    useNavigationStore.setState({
      parkingLeg: true,
      journey: {
        version: 2,
        mode: "driving",
        waypoints: [
          { lng: 10, lat: 50 },
          { lng: 10.012, lat: 50.012, label: "City Museum" },
        ],
      },
    });
    mockFetchDirections.mockResolvedValue({ routes: [mockWalkingRoute] });

    render(<ArrivalCard onClose={() => {}} />);

    const startWalkBtn = await screen.findByRole("button", { name: "navigation.startWalking" });
    expect(screen.getByText("navigation.walkToDestination")).toBeInTheDocument();
    expect(screen.getByText("City Museum")).toBeInTheDocument();
    await userEvent.click(startWalkBtn);

    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expectNextLeg({
      route: mockWalkingRoute,
      mode: "walking",
      destinationWaypoints: [
        [10.01, 50.01],
        [10.012, 50.012],
      ],
      routeSelectionIntent: "userSelected",
    });
  });

  it("drives to parking when clicking Drive here on a carousel place", async () => {
    const driveToParkingRoute: Route = {
      distance: 350,
      duration: 90,
      geometry: [
        [10.01, 50.01],
        [10.011, 50.011],
      ],
      legs: [],
      steps: [],
      mode: "driving",
    };

    mockUseCategorySearch.mockReturnValue({
      data: { results: sampleParkingPlaces },
      isLoading: false,
    });
    mockFetchDirections.mockResolvedValue({ routes: [driveToParkingRoute] });

    render(<ArrivalCard onClose={() => {}} />);

    expect(screen.getByText(/navigation.nearbyParking/)).toBeInTheDocument();
    expect(screen.getByText("Garage Central")).toBeInTheDocument();
    expect(screen.getByText("Street Parking")).toBeInTheDocument();
    const driveHereBtns = screen.getAllByRole("button", { name: "navigation.driveHere" });
    expect(driveHereBtns).toHaveLength(2);
    await userEvent.click(nth(driveHereBtns, 0));

    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expectNextLeg({
      route: driveToParkingRoute,
      parkingLeg: true,
      mode: "driving",
      destinationWaypoints: [
        [10.01, 50.01],
        [10.011, 50.011],
      ],
      routeSelectionIntent: "userSelected",
    });
  });

  it("announces a failed parking continuation", async () => {
    mockUseCategorySearch.mockReturnValue({
      data: { results: sampleParkingPlaces },
      isLoading: false,
    });
    // The car parks are reachable when measured; the drive started later finds no route.
    mockFetchDirections.mockResolvedValue({ routes: [mockWalkingRoute] });

    render(<ArrivalCard onClose={() => {}} />);
    await waitFor(() =>
      expect(screen.getAllByText("navigation.parkingWalkToDestination")).toHaveLength(2),
    );
    mockFetchDirections.mockResolvedValue({ routes: [] });
    await userEvent.click(nth(screen.getAllByRole("button", { name: "navigation.driveHere" }), 0));

    expect(await screen.findByText("navigation.handoffFailed")).toBeInTheDocument();
  });

  it("hides walking handoff and parking features for walking arrivals", () => {
    mockUseCategorySearch.mockReturnValue({
      data: { results: sampleParkingPlaces },
      isLoading: false,
    });
    useNavigationStore.setState({ kind: "ground", mode: "walking" });

    render(<ArrivalCard onClose={() => {}} />);

    expect(screen.queryByRole("button", { name: /parking.saveParking/ })).toBeNull();
    expect(screen.queryByText(/navigation.nearbyParking/)).toBeNull();
    expect(screen.queryByText("navigation.startWalking")).toBeNull();
  });
});
