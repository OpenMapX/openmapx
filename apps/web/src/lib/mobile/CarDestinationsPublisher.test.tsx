import {
  configureStorage,
  getStorage,
  STORAGE_KEYS,
  useDirectionsStore,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { type CarDestination, carDestinationSchema } from "@openmapx/core/navigation";
import { act, render } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { savedSuggestion } from "@/components/search/localSuggestions";
import { resolveSearchAction } from "@/components/search/searchAction";

const state = vi.hoisted(() => ({
  account: "a" as string | null,
  error: null as unknown,
  loading: false,
  recent: [] as CarDestination[],
  scope: vi.fn((): CarDestination[] => []),
  places: [{ id: "p", name: "Place", lng: 13, lat: 52 }],
  request: vi.fn(),
  carEnabled: vi.fn(),
  runtime: {
    state: "native-compatible",
    handshake: { capabilities: { carDestinations: true } } as unknown,
  },
}));
const client = { request: state.request };
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSession: () => ({
    data: state.account ? { user: { id: state.account } } : null,
    isPending: false,
    error: state.error,
  }),
  useCarSavedPlaces: (enabled: boolean) => {
    state.carEnabled(enabled);
    return { data: enabled && !state.loading ? state.places : undefined };
  },
}));
vi.mock("next-intl", () => ({ useLocale: () => "de" }));
vi.mock("@/stores/recentSearchStore", () => ({
  useRecentSearchStore: () => state.recent,
  scopeRecentDestinations: state.scope,
}));
vi.mock("./MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => ({
    ...state.runtime,
    client,
  }),
}));

import { CarDestinationsPublisher } from "./CarDestinationsPublisher";

const initialSettings = {
  units: useSettingsStore.getState().units,
  voiceGuidanceTiming: useSettingsStore.getState().voiceGuidanceTiming,
  avoidIncidents: useSettingsStore.getState().avoidIncidents,
};
const initialNavigation = {
  voiceEnabled: useNavigationStore.getState().voiceEnabled,
  keepScreenOn: useNavigationStore.getState().keepScreenOn,
  progress: useNavigationStore.getState().progress,
};

beforeEach(() => {
  useSettingsStore.setState({ units: "imperial", avoidIncidents: true });
  useNavigationStore.setState({ voiceEnabled: true, keepScreenOn: true });
  state.account = "a";
  state.loading = false;
  state.error = null;
  state.places = [{ id: "p", name: "Place", lng: 13, lat: 52 }];
  state.scope.mockClear();
  state.recent = [];
  state.request.mockReset().mockResolvedValue({ type: "destinations.updated" });
  state.carEnabled.mockClear();
  state.runtime = {
    state: "native-compatible",
    handshake: { capabilities: { carDestinations: true } },
  };
  useSettingsStore.setState({
    units: "imperial",
    voiceGuidanceTiming: "normal",
    avoidIncidents: true,
  });
  useNavigationStore.setState({
    voiceEnabled: true,
    keepScreenOn: true,
    progress: null,
  });
});

afterEach(() => {
  useSettingsStore.setState(initialSettings);
  useNavigationStore.setState(initialNavigation);
  vi.restoreAllMocks();
});
it("publishes only bounded coordinates and settings, and explicitly clears on sign-out", () => {
  const view = render(<CarDestinationsPublisher />);
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({
      account: "a",
      locale: "de",
      units: "imperial",
      saved: [{ id: "p", label: "Place", coordinates: [13, 52] }],
    }),
  );
  state.account = null;
  view.rerender(<CarDestinationsPublisher />);
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ account: null, saved: [], recent: [], preserveSaved: false }),
  );
});

it("publishes the public destination name after opening a private saved suggestion", () => {
  const [row] = savedSuggestion(
    {
      id: "row",
      label: "work",
      name: "Museum",
      icon: null,
      placeId: "osm:node/42",
      address: null,
      lng: 6,
      lat: 50,
    },
    "Work",
    "work",
  );
  if (!row) throw new Error("Missing suggestion");
  const action = resolveSearchAction(row, {
    query: "work",
    recordHistory: true,
    stopSearch: false,
    dataSourceCategoryIds: [],
  });
  if (action.kind !== "select" || !action.history) throw new Error("Missing history");
  state.recent = [carDestinationSchema.parse(action.history.destination)];
  state.scope.mockReturnValueOnce(state.recent);
  render(<CarDestinationsPublisher />);
  expect(state.request).toHaveBeenCalledWith(
    "destinations.update",
    expect.objectContaining({
      recent: [{ id: "osm:node/42", label: "Museum", coordinates: [6, 50] }],
    }),
  );
});

it("publishes how a trip from the car is guided, and each change of it", () => {
  const sent = (settings: object) =>
    expect(state.request).toHaveBeenLastCalledWith(
      "destinations.update",
      expect.objectContaining({ settings: expect.objectContaining(settings) }),
    );
  render(<CarDestinationsPublisher />);
  sent({ voiceEnabled: true, keepScreenOn: true, voiceTiming: "normal", avoidIncidents: true });
  act(() => useNavigationStore.setState({ voiceEnabled: false }));
  sent({ voiceEnabled: false });
  act(() => useSettingsStore.setState({ avoidIncidents: false }));
  sent({ avoidIncidents: false });
});

it("never fetches saved places for car destinations in an ordinary browser", () => {
  state.runtime = { state: "browser", handshake: null };
  render(<CarDestinationsPublisher />);
  expect(state.carEnabled).toHaveBeenCalledWith(false);
  expect(state.carEnabled).not.toHaveBeenCalledWith(true);
  expect(state.request).not.toHaveBeenCalled();
});

it("publishes saved defaults to the car even while viewing a shared route", ({
  onTestFinished,
}) => {
  const store = useDirectionsStore.getState();
  const original = getStorage();
  const memory = new Map<string, string>();
  configureStorage({
    getString: (key) => memory.get(key) ?? null,
    setString: (key, value) => memory.set(key, value),
    remove: (key) => memory.delete(key),
  });
  onTestFinished(() => {
    store.close();
    configureStorage(original);
    store.hydrateRoutePrefs();
  });
  store.setAvoidTolls(true);
  store.openJourney({
    mode: "driving",
    waypoints: store.waypoints,
    avoidTolls: false,
    avoidHighways: true,
  });
  render(<CarDestinationsPublisher />);
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ avoidTolls: true, avoidHighways: store.avoidHighways }),
  );
  act(() => store.setAvoidTolls(false));
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ avoidTolls: false }),
  );
});

it("leaves recent and saved places untouched on session failure", () => {
  state.account = null;
  state.error = new TypeError("offline");
  render(<CarDestinationsPublisher />);
  expect(state.scope).not.toHaveBeenCalled();
  expect(state.request).not.toHaveBeenCalled();
});
it("asks native to retain only a confirmed matching account during loading", ({
  onTestFinished,
}) => {
  const original = getStorage();
  const memory = new Map<string, string>();
  configureStorage({
    getString: (key) => memory.get(key) ?? null,
    setString: (key, value) => memory.set(key, value),
    remove: (key) => memory.delete(key),
  });
  onTestFinished(() => configureStorage(original));
  memory.set(STORAGE_KEYS.carDestinationsAccount.key, "a");
  state.loading = true;
  render(<CarDestinationsPublisher />).unmount();
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ account: "a", preserveSaved: true }),
  );
  state.account = "b";
  render(<CarDestinationsPublisher />).unmount();
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ account: "b", saved: [], preserveSaved: false }),
  );
});
it("clears unknown ownership before recording confirmed delivery", ({ onTestFinished }) => {
  const original = getStorage();
  const setString = vi.fn();
  configureStorage({ getString: () => null, setString, remove: vi.fn() });
  onTestFinished(() => configureStorage(original));
  state.loading = true;
  state.request.mockReturnValueOnce(new Promise(() => {}));
  render(<CarDestinationsPublisher />);
  expect(state.request).toHaveBeenCalledWith(
    "destinations.update",
    expect.objectContaining({ account: "a", saved: [], recent: [], preserveSaved: false }),
  );
  expect(setString).not.toHaveBeenCalled();
});
it("retries a failed native write and records only confirmed ownership", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  const original = getStorage();
  const setString = vi.fn();
  configureStorage({ getString: () => null, setString, remove: vi.fn() });
  onTestFinished(() => {
    configureStorage(original);
    vi.useRealTimers();
  });
  state.request
    .mockRejectedValueOnce(new Error("write failed"))
    .mockResolvedValueOnce({ type: "destinations.updated" });
  const view = render(<CarDestinationsPublisher />);
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(setString).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(state.request).toHaveBeenCalledTimes(2);
  expect(setString).toHaveBeenCalledWith(STORAGE_KEYS.carDestinationsAccount.key, "a");
  view.unmount();
});

it("ignores GPS progress updates while immediately publishing voiceEnabled, keepScreenOn, and saved-place changes", () => {
  let renders = 0;
  const view = render(
    <Profiler
      id="car-dest"
      onRender={() => {
        renders += 1;
      }}
    >
      <CarDestinationsPublisher />
    </Profiler>,
  );
  expect(state.request).toHaveBeenCalledTimes(1);
  renders = 0;
  state.request.mockClear();

  act(() => {
    for (let i = 0; i < 10; i++) {
      useNavigationStore.setState({
        progress: {
          alongMeters: i * 10,
          remainingMeters: 1000 - i * 10,
          remainingSeconds: 120 - i,
          currentStepIndex: 0,
          distanceToNextManeuver: 200,
          snappedCoordinate: [13, 52],
          heading: 90,
          offRoute: false,
        } as never,
      });
    }
  });
  expect(renders).toBe(0);
  expect(state.request).not.toHaveBeenCalled();

  act(() => useNavigationStore.setState({ voiceEnabled: false }));
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({
      settings: expect.objectContaining({ voiceEnabled: false, keepScreenOn: true }),
    }),
  );

  act(() => useNavigationStore.setState({ keepScreenOn: false }));
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({
      settings: expect.objectContaining({ voiceEnabled: false, keepScreenOn: false }),
    }),
  );

  state.places = [{ id: "p2", name: "Updated", lng: 14, lat: 53 }];
  view.rerender(
    <Profiler
      id="car-dest"
      onRender={() => {
        renders += 1;
      }}
    >
      <CarDestinationsPublisher />
    </Profiler>,
  );
  expect(state.request).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({
      saved: [{ id: "p2", label: "Updated", coordinates: [14, 53] }],
    }),
  );
  view.unmount();
});

it("stops validating saved places once 50 valid car destinations have been collected", () => {
  const safeParseSpy = vi.spyOn(carDestinationSchema, "safeParse");
  state.places = [
    // Two invalid entries followed by 200 valid entries
    { id: "bad-1", name: "", lng: 999, lat: 52 },
    { id: "bad-2", name: "", lng: 13, lat: 999 },
    ...Array.from({ length: 200 }, (_, i) => ({
      id: `p-${i}`,
      name: `Place ${i}`,
      lng: 13 + i * 0.0001,
      lat: 52,
    })),
  ];
  const view = render(<CarDestinationsPublisher />);
  expect(safeParseSpy).toHaveBeenCalledTimes(52);
  expect(state.request).toHaveBeenCalledWith(
    "destinations.update",
    expect.objectContaining({
      saved: expect.arrayContaining([expect.objectContaining({ id: "p-0" })]),
    }),
  );
  const published = state.request.mock.calls[0]?.[1] as { saved: CarDestination[] };
  expect(published.saved).toHaveLength(50);
  view.unmount();
});
