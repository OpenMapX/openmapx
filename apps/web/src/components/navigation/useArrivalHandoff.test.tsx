import {
  bboxAroundPoint,
  type CategoryPlace,
  type useCategorySearch as categorySearchHook,
  type DataSourceResult,
  type useDataSourceSearch as dataSourceSearchHook,
  type LngLat,
  type Route,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, nth, renderHook, waitFor } from "@/test";
import { showGroundTrip } from "@/test/trips";

const museumJourney = {
  version: 2 as const,
  mode: "driving" as const,
  waypoints: [
    { lng: 10, lat: 50 },
    { lng: 10.02, lat: 50.02, label: "Museum", place: { placeId: "osm:node/9" } },
  ],
};

const state = vi.hoisted(() => ({
  saveHere: vi.fn(async () => "saved" as const),
  completeArrival: vi.fn(async () => true),
  startGround: vi.fn(async () => ({ ok: true as const })),
}));

vi.mock("@/components/panels/parking/useSaveParking", () => ({
  useSaveParking: () => ({ saveHere: state.saveHere, isSaving: false }),
}));
vi.mock("@/lib/navigation/trip/useNavigationMutations", () => ({
  useNavigationMutations: () => ({ completeArrival: state.completeArrival }),
}));
vi.mock("@/lib/navigation/trip/useStartNavigation", () => ({
  useStartNavigation: () => ({ startGround: state.startGround }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const fetchDirections = vi.fn();
const useCategorySearch = vi.fn((..._args: Parameters<typeof categorySearchHook>) => ({
  data: { results: [] as CategoryPlace[] },
  isLoading: false,
}));
const useDataSources = vi.fn(() => ({
  data: { sources: [] as { id: string }[] } as { sources: { id: string }[] } | undefined,
  isLoading: false,
}));
const useDataSourceSearch = vi.fn((..._args: Parameters<typeof dataSourceSearchHook>) => ({
  data: undefined as DataSourceResult[] | undefined,
  isLoading: false,
  isError: false,
  partial: null as "area" | "unavailable" | null,
}));
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    fetchDirections: (...args: unknown[]) => fetchDirections(...args),
    useCategorySearch: (...args: Parameters<typeof categorySearchHook>) =>
      useCategorySearch(...args),
    useDataSources: () => useDataSources(),
    useDataSourceSearch: (...args: Parameters<typeof dataSourceSearchHook>) =>
      useDataSourceSearch(...args),
  };
});

/** The bounded search area around the destination. */
const AREA = expect.objectContaining({ west: expect.any(Number), east: expect.any(Number) });

function site(id: string, offset: number, over: Partial<DataSourceResult> = {}): DataSourceResult {
  return {
    id,
    name: id,
    coordinates: [10.01 + offset / 1000, 50.01],
    source: "osm-parking",
    variant: "available",
    contributors: [{ sourceId: "osm-parking", name: "OpenStreetMap" }],
    ...over,
  };
}

function offerParkingSource(search: Partial<ReturnType<typeof useDataSourceSearch>> = {}): void {
  useDataSources.mockReturnValue({ data: { sources: [{ id: "parking" }] }, isLoading: false });
  useDataSourceSearch.mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
    partial: null,
    ...search,
  });
}

import { useArrivalHandoff } from "./useArrivalHandoff";

const drivingRoute: Route = {
  distance: 1000,
  duration: 300,
  geometry: [
    [10, 50],
    [10.01, 50.01],
  ],
  legs: [],
  steps: [],
  mode: "driving",
};

const walkingRoute: Route = {
  distance: 250,
  duration: 180,
  geometry: [
    [10.01, 50.01],
    [10.02, 50.02],
  ],
  legs: [],
  steps: [],
  mode: "walking",
};

describe("useArrivalHandoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.saveHere.mockResolvedValue("saved");
    state.startGround.mockResolvedValue({ ok: true });
    state.completeArrival.mockResolvedValue(true);
    // No router answers unless a test gives one: candidates stay unmeasured.
    fetchDirections.mockRejectedValue(new Error("no router in this test"));
    useCategorySearch.mockReturnValue({ data: { results: [] }, isLoading: false });
    useDataSources.mockReturnValue({ data: { sources: [] }, isLoading: false });
    useDataSourceSearch.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      partial: null,
    });
    useNavigationStore.getState().clearTrip();
    showGroundTrip(drivingRoute, {
      status: "arrived",
      routeProvider: "valhalla",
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

  it("offers parking only after motorized ground arrivals", () => {
    const { result, rerender } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(result.current.canSaveParking).toBe(true);
    expect(result.current.showParkingOptions).toBe(true);
    act(() => useNavigationStore.setState({ mode: "walking" }));
    rerender();
    expect(result.current.canSaveParking).toBe(false);
  });

  it("saves parking only after the user asks", async () => {
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(state.saveHere).not.toHaveBeenCalled();
    expect(fetchDirections).not.toHaveBeenCalled();
    await act(() => result.current.handleSaveParking());
    expect(state.saveHere).toHaveBeenCalledWith({ source: "arrival", mode: "driving" });
    expect(result.current.isParkingSaved).toBe(true);
  });

  it("queries a bounded destination area and sorts the closest four places", () => {
    const places = [5, 1, 4, 2, 3].map((offset) => ({
      id: `p${offset}`,
      name: `P${offset}`,
      coordinates: [10.01 + offset / 1000, 50.01] as [number, number],
    }));
    useCategorySearch.mockReturnValue({ data: { results: places }, isLoading: false });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(useDataSourceSearch).toHaveBeenCalledWith(null, AREA, { open_now: true });
    expect(useCategorySearch).toHaveBeenCalledWith(
      "parking",
      expect.objectContaining({ west: expect.any(Number), east: expect.any(Number) }),
      "en",
    );
    expect(result.current.nearbyParking.map((place) => place.id)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("waits for the source list before choosing where to search", () => {
    useDataSources.mockReturnValue({ data: undefined, isLoading: true });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(useCategorySearch).toHaveBeenLastCalledWith(null, AREA, "en");
    expect(result.current.isParkingLoading).toBe(true);
  });

  it("offers the parking source's open sites a visitor may use, with fee and free spaces", () => {
    const spaces = { $t: "summary.spaces", values: { count: 12 } };
    offerParkingSource({
      data: [
        site("closed", 1, { status: "non-operational", variant: "closed" }),
        site("private", 2, { access: "private" }),
        site("permit", 3, { access: "permit" }),
        site("restricted", 4, { access: "restricted" }),
        site("garage", 7, { fee: "paid", summary: spaces }),
        site("shop", 6, { access: "customers", fee: "free" }),
        site("lot", 5, { access: "public" }),
        site("street", 8),
        site("far", 9),
      ],
    });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(useDataSourceSearch).toHaveBeenCalledWith("parking", AREA, { open_now: true });
    expect(useCategorySearch).toHaveBeenLastCalledWith(null, AREA, "en");
    expect(result.current.nearbyParking.map((place) => place.id)).toEqual([
      "lot",
      "shop",
      "garage",
      "street",
    ]);
    const [lot, shop, garage] = result.current.nearbyParking;
    expect(lot).not.toHaveProperty("fee");
    expect(shop).toMatchObject({ fee: "free", access: "customers" });
    expect(garage).toMatchObject({ fee: "paid", summary: spaces });
    expect(garage?.contributors).toEqual([{ sourceId: "osm-parking", name: "OpenStreetMap" }]);
  });

  it("ranks a site reported full after farther sites that may have room", () => {
    offerParkingSource({
      data: [
        site("full", 1, { variant: "full" }),
        site("open", 3, { variant: "available" }),
        site("stale", 2, { variant: "unknown" }),
      ],
    });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(result.current.nearbyParking.map((place) => place.id)).toEqual([
      "stale",
      "open",
      "full",
    ]);
  });

  it("leaves private, reserved and closed places out of the place search's suggestions", () => {
    const now = Date.now();
    useCategorySearch.mockReturnValue({
      data: {
        results: [
          {
            id: "private",
            name: "A",
            coordinates: [10.011, 50.01],
            osmTags: { access: "private" },
          },
          {
            id: "bay",
            name: "B",
            coordinates: [10.012, 50.01],
            osmTags: { parking_space: "disabled" },
          },
          {
            id: "night",
            name: "C",
            coordinates: [10.013, 50.01],
            openingHours: "Mo-Sa 07:00-22:00",
            openingHoursInfo: {
              status: { isOpen: false },
              isAlwaysOpen: false,
              weekBitmap: "",
              validUntil: new Date(now + 60_000).toISOString(),
            },
          },
          { id: "free", name: "D", coordinates: [10.014, 50.01], osmTags: { fee: "no" } },
        ],
      },
      isLoading: false,
    });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(result.current.nearbyParking.map((place) => [place.id, place.fee])).toEqual([
      ["free", "free"],
    ]);
  });

  it("measures the closest car parks and offers the quickest drive and walk first", async () => {
    offerParkingSource({ data: [site("near", 1), site("middle", 2), site("far", 3)] });
    const route = (duration: number, distance: number) => ({
      routes: [
        {
          ...walkingRoute,
          duration,
          distance,
          contributors: [{ sourceId: "valhalla", name: "Valhalla" }],
        },
      ],
      provider: "valhalla",
    });
    // The nearest is a long drive round a one-way loop; the middle one is quick to both.
    const drives: Record<string, number> = { "10.011": 400, "10.012": 40, "10.013": 60 };
    const walks: Record<string, number> = { "10.011": 60, "10.012": 120, "10.013": 200 };
    fetchDirections.mockImplementation(async (...args: unknown[]) => {
      const { waypoints, mode } = args[0] as { waypoints: LngLat[]; mode: string };
      if (mode === "walking") return route(walks[nth(waypoints, 0)[0].toFixed(3)] ?? 0, 150);
      return route(drives[nth(waypoints, 1)[0].toFixed(3)] ?? 0, 500);
    });
    useNavigationStore.setState({
      journey: {
        version: 2,
        mode: "driving",
        waypoints: [
          { lng: 10, lat: 50 },
          { lng: 10.01, lat: 50.01 },
        ],
        avoidTolls: true,
      },
    });

    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(result.current.nearbyParking.map((place) => place.id)).toEqual([
      "near",
      "middle",
      "far",
    ]);
    await waitFor(() =>
      expect(result.current.nearbyParking.map((place) => place.id)).toEqual([
        "middle",
        "far",
        "near",
      ]),
    );
    expect(result.current.nearbyParking[0]?.walk).toEqual({
      seconds: 120,
      meters: 150,
      contributors: [{ sourceId: "valhalla", name: "Valhalla" }],
    });
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({
        waypoints: [
          [10.01, 50.01],
          [10.012, 50.01],
        ],
        mode: "driving",
        avoidTolls: true,
      }),
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({
        waypoints: [
          [10.012, 50.01],
          [10.01, 50.01],
        ],
        mode: "walking",
      }),
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("drops a car park no route reaches and keeps measuring through position noise", async () => {
    offerParkingSource({ data: [site("cut-off", 1), site("open", 2)] });
    fetchDirections.mockImplementation(async (...args: unknown[]) => {
      const { waypoints, mode } = args[0] as { waypoints: LngLat[]; mode: string };
      return mode !== "walking" && (waypoints[1]?.[0] ?? 0) < 10.0115
        ? { routes: [] }
        : { routes: [walkingRoute], provider: "valhalla" };
    });
    const { result, rerender } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await waitFor(() =>
      expect(result.current.nearbyParking.map((place) => place.id)).toEqual(["open"]),
    );
    const calls = fetchDirections.mock.calls.length;

    const progress = useNavigationStore.getState().progress;
    if (!progress) throw new Error("Expected arrival progress");
    act(() =>
      useNavigationStore.setState({
        progress: { ...progress, snapped: [10.01000002, 50.01000001] },
      }),
    );
    rerender();
    expect(fetchDirections).toHaveBeenCalledTimes(calls);
    expect(result.current.nearbyParking.map((place) => place.id)).toEqual(["open"]);
  });

  it("measures a car park again when its location changes under the same ID", async () => {
    offerParkingSource({ data: [site("garage", 1)] });
    fetchDirections.mockResolvedValueOnce({ routes: [] });
    const { result, rerender } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await waitFor(() => expect(result.current.nearbyParking).toHaveLength(0));

    offerParkingSource({ data: [site("garage", 2)] });
    fetchDirections.mockResolvedValue({ routes: [walkingRoute], provider: "valhalla" });
    rerender();
    await waitFor(() =>
      expect(result.current.nearbyParking[0]?.walk?.meters).toBe(walkingRoute.distance),
    );
  });

  it("reports the parking source's loading state", () => {
    offerParkingSource({ data: undefined, isLoading: true });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(result.current.isParkingLoading).toBe(true);
  });

  it.each<[string, Partial<ReturnType<typeof useDataSourceSearch>>]>([
    ["fails", { data: undefined, isError: true }],
    ["did not answer", { data: [], partial: "unavailable" }],
  ])("falls back to the place search when the parking source %s", (_, search) => {
    offerParkingSource(search);
    useCategorySearch.mockReturnValue({
      data: { results: [{ id: "poi", name: "POI", coordinates: [10.011, 50.01] }] },
      isLoading: false,
    });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(useCategorySearch).toHaveBeenLastCalledWith("parking", AREA, "en");
    expect(result.current.nearbyParking.map((place) => place.id)).toEqual(["poi"]);
  });

  it("does not carry a parking leg into a different session", () => {
    useNavigationStore.setState({ parkingLeg: true, journey: museumJourney });
    showGroundTrip(walkingRoute, { sessionId: "trip-2" });
    expect(useNavigationStore.getState()).toMatchObject({ journey: null, parkingLeg: false });
  });

  it("looks for parking at the entrance without offering a walk back to the place pin", () => {
    const routingEntrance: LngLat = [10.01, 50.01];
    useNavigationStore.setState({
      journey: {
        ...museumJourney,
        waypoints: [
          { lng: 10, lat: 50 },
          { lng: 10.012, lat: 50.01, place: { placeId: "osm:way/9", routingEntrance } },
        ],
      },
    });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    expect(useCategorySearch).toHaveBeenLastCalledWith(
      "parking",
      bboxAroundPoint(routingEntrance, 500),
      "en",
    );
    expect(result.current.destinationCoords).toEqual(routingEntrance);
    expect(fetchDirections).not.toHaveBeenCalled();
  });

  it("walks from parking at the place pin to the entrance as part of the same trip", async () => {
    const walkingOptions = {
      avoidHighways: false,
      avoidTolls: false,
      avoidFerries: true,
      avoidClosures: useSettingsStore.getState().avoidIncidents,
    };
    const journey = {
      ...museumJourney,
      waypoints: [
        { lng: 10, lat: 50 },
        {
          lng: 10.01,
          lat: 50.01,
          label: "Museum",
          place: { placeId: "osm:way/9", routingEntrance: [10.02, 50.02] as LngLat },
        },
      ],
      avoidFerries: true,
      avoidTolls: true,
      avoidHighways: true,
    };
    useNavigationStore.setState({ parkingLeg: true, journey });
    fetchDirections.mockResolvedValue({ routes: [walkingRoute], provider: "openroute" });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await waitFor(() => expect(result.current.walkingRoute).toEqual(walkingRoute));
    expect(result.current.destinationCoords).toEqual([10.02, 50.02]);
    expect(result.current.destinationName).toBe("Museum");
    expect(result.current.showParkingOptions).toBe(false);
    expect(fetchDirections).toHaveBeenCalledWith(
      expect.objectContaining({
        waypoints: [
          [10.01, 50.01],
          [10.02, 50.02],
        ],
        mode: "walking",
        ...walkingOptions,
      }),
    );
    await act(() => result.current.handleStartWalking());
    expect(state.completeArrival).toHaveBeenCalledTimes(1);
    expect(state.startGround).toHaveBeenCalledWith(
      expect.objectContaining({
        route: walkingRoute,
        journey,
        continuesTrip: true,
        routeOptions: walkingOptions,
        routeProvider: "openroute",
        mode: "walking",
        destinationWaypoints: [
          [10.01, 50.01],
          [10.02, 50.02],
        ],
      }),
    );
  });

  it("does not start a continuation if completing the arrived session fails", async () => {
    useNavigationStore.setState({ parkingLeg: true, journey: museumJourney });
    state.completeArrival.mockResolvedValue(false);
    fetchDirections.mockResolvedValue({ routes: [walkingRoute], provider: "openroute" });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await waitFor(() => expect(result.current.walkingRoute).toEqual(walkingRoute));

    await expect(act(() => result.current.handleStartWalking())).resolves.toBe(false);
    expect(state.startGround).not.toHaveBeenCalled();
  });

  it("converts a rejected walking start into a failed handoff result", async () => {
    useNavigationStore.setState({ parkingLeg: true, journey: museumJourney });
    fetchDirections.mockResolvedValue({ routes: [walkingRoute] });
    state.startGround.mockRejectedValue(new Error("start failed"));
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await waitFor(() => expect(result.current.walkingRoute).toEqual(walkingRoute));

    await expect(act(() => result.current.handleStartWalking())).resolves.toBe(false);
  });

  it("guards two same-tick walking actions synchronously", async () => {
    useNavigationStore.setState({ parkingLeg: true, journey: museumJourney });
    fetchDirections.mockResolvedValue({ routes: [walkingRoute] });
    let releaseCompletion!: (value: boolean) => void;
    state.completeArrival.mockReturnValue(
      new Promise<boolean>((resolve) => {
        releaseCompletion = resolve;
      }),
    );
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await waitFor(() => expect(result.current.walkingRoute).toEqual(walkingRoute));

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.handleStartWalking();
      second = result.current.handleStartWalking();
    });
    await expect(second).resolves.toBe(false);
    releaseCompletion(true);
    await expect(first).resolves.toBe(true);
    expect(state.completeArrival).toHaveBeenCalledTimes(1);
    expect(state.startGround).toHaveBeenCalledTimes(1);
  });

  it("uses journey preferences and current closure settings for parking", async ({
    onTestFinished,
  }) => {
    const { avoidIncidents } = useSettingsStore.getState();
    onTestFinished(() => useSettingsStore.setState({ avoidIncidents }));
    const preferences = { avoidHighways: true, avoidTolls: true, avoidFerries: true };
    const journey = { ...museumJourney, ...preferences };
    useNavigationStore.setState({ journey });
    useSettingsStore.setState({ avoidIncidents: true });
    offerParkingSource({ data: [site("garage", 1)] });
    fetchDirections.mockResolvedValue({ routes: [drivingRoute] });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await act(() => result.current.handleDriveToParking(nth(result.current.nearbyParking, 0)));

    const routeOptions = { ...preferences, avoidClosures: true };
    const drive = expect.objectContaining({ mode: "driving", ...routeOptions });
    expect(fetchDirections).toHaveBeenCalledWith(
      drive,
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetchDirections).toHaveBeenCalledWith(drive);
    expect(state.startGround).toHaveBeenCalledWith(
      expect.objectContaining({ journey, parkingLeg: true, routeOptions }),
    );
  });

  it("leaves a trip alone that began while the way to the car park was planned", async () => {
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    const planned = Promise.withResolvers<{ routes: Route[] }>();
    fetchDirections.mockReturnValue(planned.promise);
    const garage = { id: "p1", name: "Garage", coordinates: [10.015, 50.015] as [number, number] };
    let handoff: Promise<boolean> | undefined;
    act(() => {
      handoff = result.current.handleDriveToParking(garage);
      showGroundTrip(walkingRoute, { sessionId: "another-trip" });
    });
    planned.resolve({ routes: [drivingRoute] });
    await act(async () => expect(await handoff).toBe(false));
    expect(state.completeArrival).not.toHaveBeenCalled();
    expect(state.startGround).not.toHaveBeenCalled();
  });

  it("keeps the original endpoint of a coordinate-only route on a parking handoff", async () => {
    fetchDirections.mockResolvedValue({ routes: [drivingRoute] });
    const { result } = renderHook(() => useArrivalHandoff({ onClose: vi.fn() }));
    await act(() =>
      result.current.handleDriveToParking({
        id: "p1",
        name: "Garage",
        coordinates: [10.015, 50.015],
      }),
    );
    expect(state.startGround).toHaveBeenCalledWith(
      expect.objectContaining({
        parkingLeg: true,
        journey: expect.objectContaining({
          waypoints: [expect.anything(), expect.objectContaining({ lng: 10.01, lat: 50.01 })],
        }),
      }),
    );
  });

  it("routes motorcycles to parking as motorcycles and preserves the final destination", async () => {
    act(() =>
      useNavigationStore.setState({
        mode: "motorcycle",
        journey: {
          ...museumJourney,
          mode: "motorcycle",
          waypoints: [
            { lng: 10, lat: 50 },
            { lng: 10.01, lat: 50.01, label: "Museum" },
          ],
        },
      }),
    );
    const parkingRoute = {
      ...drivingRoute,
      mode: "motorcycle" as const,
      geometry: [
        [10.01, 50.01],
        [10.015, 50.015],
      ] as LngLat[],
    };
    state.startGround.mockImplementationOnce(async () => {
      showGroundTrip(parkingRoute, { sessionId: "trip-2", routeProvider: "valhalla" });
      return { ok: true };
    });
    fetchDirections.mockResolvedValue({ routes: [parkingRoute], provider: "valhalla" });
    const parking: CategoryPlace = {
      id: "p1",
      name: "Garage",
      coordinates: [10.015, 50.015],
    };
    const { result } = renderHook(() =>
      useArrivalHandoff({ onClose: vi.fn(), destinationName: "Museum" }),
    );
    await act(() => result.current.handleDriveToParking(parking));
    expect(fetchDirections).toHaveBeenCalledWith(expect.objectContaining({ mode: "motorcycle" }));
    expect(state.completeArrival).toHaveBeenCalledTimes(1);
    expect(state.startGround).toHaveBeenCalledWith(
      expect.objectContaining({
        parkingLeg: true,
        journey: expect.objectContaining({
          waypoints: expect.arrayContaining([
            expect.objectContaining({ label: "Museum", lng: 10.01, lat: 50.01 }),
          ]),
        }),
      }),
    );
    expect(state.startGround).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "motorcycle", route: parkingRoute }),
    );
  });

  it("closes the arrival card on Done", () => {
    const onClose = vi.fn();
    useNavigationStore.setState({ parkingLeg: true, journey: museumJourney });
    const { result } = renderHook(() => useArrivalHandoff({ onClose }));
    act(() => result.current.handleDone());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
