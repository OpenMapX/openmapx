import { configureStorage, getStorage, STORAGE_KEYS, useDirectionsStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  account: "a" as string | null,
  error: null as unknown,
  loading: false,
  scope: vi.fn(() => []),
  places: [{ id: "p", name: "Place", lng: 13, lat: 52 }],
  send: vi.fn(),
  request: vi.fn(),
  carEnabled: vi.fn(),
  runtime: {
    state: "native-compatible",
    handshake: { capabilities: { carDestinations: true } } as unknown,
  },
}));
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
  useSettingsStore: () => ({
    units: "imperial",
    voiceGuidanceTiming: "normal",
    avoidIncidents: true,
  }),
  useNavigationStore: () => ({ voiceEnabled: true, keepScreenOn: true }),
}));
vi.mock("next-intl", () => ({ useLocale: () => "de" }));
vi.mock("@/stores/recentSearchStore", () => ({
  useRecentSearchStore: () => [],
  scopeRecentDestinations: state.scope,
}));
vi.mock("./MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => ({
    ...state.runtime,
    client: { send: state.send, request: state.request },
  }),
}));

import { CarDestinationsPublisher } from "./CarDestinationsPublisher";

beforeEach(() => {
  state.account = "a";
  state.loading = false;
  state.error = null;
  state.scope.mockClear();
  state.send.mockClear();
  state.carEnabled.mockClear();
  state.runtime = {
    state: "native-compatible",
    handshake: { capabilities: { carDestinations: true } },
  };
});
it("publishes only bounded coordinates and settings, and explicitly clears on sign-out", () => {
  const view = render(<CarDestinationsPublisher />);
  expect(state.send).toHaveBeenLastCalledWith(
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
  expect(state.send).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ account: null, saved: [], recent: [] }),
  );
});

it("never fetches saved places for car destinations in an ordinary browser", () => {
  state.runtime = { state: "browser", handshake: null };
  render(<CarDestinationsPublisher />);
  expect(state.carEnabled).toHaveBeenCalledWith(false);
  expect(state.carEnabled).not.toHaveBeenCalledWith(true);
  expect(state.send).not.toHaveBeenCalled();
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
  store.applyLinkedRoutePrefs({ avoidTolls: false, avoidHighways: true });
  render(<CarDestinationsPublisher />);
  expect(state.send).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ avoidTolls: true, avoidHighways: store.avoidHighways }),
  );
  act(() => store.setAvoidTolls(false));
  expect(state.send).toHaveBeenLastCalledWith(
    "destinations.update",
    expect.objectContaining({ avoidTolls: false }),
  );
});

it("leaves recent and saved places untouched on session failure", () => {
  state.account = null;
  state.error = new TypeError("offline");
  render(<CarDestinationsPublisher />);
  expect(state.scope).not.toHaveBeenCalled();
  expect(state.send).not.toHaveBeenCalled();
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
  state.runtime.handshake = { capabilities: { carDestinations: true, carDestinationsAck: true } };
  state.request.mockResolvedValue({ type: "destinations.updated" });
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
  state.request.mockReset();
});
it("clears unknown ownership on old shells without recording unconfirmed delivery", ({
  onTestFinished,
}) => {
  const original = getStorage();
  const setString = vi.fn();
  configureStorage({ getString: () => null, setString, remove: vi.fn() });
  onTestFinished(() => configureStorage(original));
  state.loading = true;
  render(<CarDestinationsPublisher />);
  expect(state.send).toHaveBeenCalledWith(
    "destinations.update",
    expect.objectContaining({ account: "a", saved: [], recent: [] }),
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
  state.runtime.handshake = { capabilities: { carDestinations: true, carDestinationsAck: true } };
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
