import { configureStorage, getStorage, useDirectionsStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  account: "a" as string | null,
  places: [{ id: "p", name: "Place", lng: 13, lat: 52 }],
  send: vi.fn(),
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
  }),
  useCarSavedPlaces: (enabled: boolean) => {
    state.carEnabled(enabled);
    return { data: enabled ? state.places : undefined };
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
  scopeRecentDestinations: () => [],
}));
vi.mock("./MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => ({ ...state.runtime, client: { send: state.send } }),
}));

import { CarDestinationsPublisher } from "./CarDestinationsPublisher";

beforeEach(() => {
  state.account = "a";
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
