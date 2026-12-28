import {
  type ApiClient,
  type JourneyIntent,
  type Route,
  useDirectionsStore,
  useSettingsStore,
} from "@openmapx/core";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";

const owner = { data: { user: { id: "owner" } } };
/** What the auth client knows by now of the account that React has rendered. */
const auth = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSession: () => owner,
  authClient: {
    $store: {
      atoms: {
        session: {
          get value() {
            return auth.current;
          },
        },
      },
    },
  },
}));

const runtime = vi.hoisted(() => ({
  state: "browser",
  commands: { start: vi.fn() },
  pageTrip: {
    load: vi.fn(async () => {}),
    belongsTo: vi.fn(async (_ownerId: string | null | undefined) => {}),
  },
}));

vi.mock("../../mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { providerPlanSelection } from "../../../../../../packages/core/src/travel-plans/__fixtures__/providerPlan";
import { NavigationViewLoadersContext } from "../navigationViewLoaders";
import { CommandError, type TripCommands } from "./tripCommands";
import { useStartNavigation } from "./useStartNavigation";

const route = {
  distance: 1_000,
  duration: 120,
  geometry: [
    [8.68, 50.11],
    [8.69, 50.12],
    [8.7, 50.13],
  ],
  steps: [],
  legs: [],
  mode: "driving",
} as unknown as Route;

const trip = {
  route,
  mode: "driving" as const,
  destinationWaypoints: [[8.7, 50.13]] as [number, number][],
  routeSelectionIntent: "automatic" as const,
  routeOptions: {} as never,
  locale: "en" as const,
  units: "metric" as const,
};
type StartOptions = NonNullable<Parameters<TripCommands["start"]>[1]>;
const started = () => runtime.commands.start.mock.calls.at(-1)?.[0];

beforeEach(() => {
  runtime.state = "browser";
  auth.current = owner;
  runtime.commands.start
    .mockReset()
    .mockImplementation(async (_startPackage: unknown, { wanted, prepared }: StartOptions) => {
      expect(runtime.pageTrip.belongsTo).not.toHaveBeenCalled();
      if (!wanted?.()) throw new CommandError("aborted");
      await prepared?.();
      return "trip";
    });
  runtime.pageTrip.belongsTo.mockClear();
  runtime.pageTrip.load.mockReset().mockResolvedValue(undefined);
});

describe("starting a road trip", () => {
  const mount = (ground: () => Promise<unknown>) =>
    renderHook(() => useStartNavigation(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <NavigationViewLoadersContext.Provider value={{ ground, transit: async () => {} }}>
          {children}
        </NavigationViewLoadersContext.Provider>
      ),
    });

  it("fetches the trip's screen before Start is pressed and starts once it is there", async () => {
    const screenLoad = Promise.withResolvers<void>();
    const ground = vi.fn(() => screenLoad.promise);
    const { result } = mount(ground);
    expect(ground).toHaveBeenCalled();

    const starting = result.current.startGround(trip);
    await Promise.resolve();
    expect(runtime.commands.start).not.toHaveBeenCalled();
    screenLoad.resolve();
    await act(async () => expect(await starting).toEqual({ ok: true }));
    expect(runtime.commands.start).toHaveBeenCalledTimes(1);
  });

  it("does not start a trip whose screen cannot be fetched", async () => {
    const { result } = mount(() => Promise.reject(new Error("offline")));
    await act(async () =>
      expect(await result.current.startGround(trip)).toEqual({ ok: false, code: "unavailable" }),
    );
    expect(runtime.commands.start).not.toHaveBeenCalled();
  });

  it("fetches the trip session before Start is pressed", () => {
    renderHook(() => useStartNavigation());
    expect(runtime.pageTrip.load).toHaveBeenCalledOnce();
  });

  it("does not start a trip whose session cannot be fetched", async () => {
    runtime.pageTrip.load.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useStartNavigation());
    await expect(result.current.startGround(trip)).resolves.toEqual({
      ok: false,
      code: "unavailable",
    });
    expect(runtime.commands.start).not.toHaveBeenCalled();
  });

  it("does not start for an account that has signed out before the trip had its turn", async () => {
    const { result } = renderHook(() => useStartNavigation());
    auth.current = { data: null };
    await expect(result.current.startGround(trip)).resolves.toEqual({ ok: false, code: "aborted" });
    expect(runtime.pageTrip.belongsTo).not.toHaveBeenCalled();

    // While it is looked up again, nothing says that it has changed.
    auth.current = { data: null, isPending: true };
    await expect(result.current.startGround(trip)).resolves.toEqual({ ok: true });
  });

  it("leaves the next leg of a trip with whoever started the first", async () => {
    const { result } = renderHook(() => useStartNavigation());
    await act(() => result.current.startGround({ ...trip, continuesTrip: true }));
    expect(runtime.commands.start).toHaveBeenCalledTimes(1);
    expect(runtime.pageTrip.belongsTo).not.toHaveBeenCalled();

    await act(() => result.current.startGround(trip));
    expect(runtime.pageTrip.belongsTo).toHaveBeenCalledWith("owner");
  });

  it("uses the guidance settings of the traveller", async ({ onTestFinished }) => {
    const settings = useSettingsStore.getState();
    onTestFinished(() => settings.setVoiceGuidanceTiming(settings.voiceGuidanceTiming));
    settings.setVoiceGuidanceTiming("late");
    const { result } = renderHook(() => useStartNavigation());
    await act(() => result.current.startGround(trip));
    expect(started()).toMatchObject({ settings: { voiceTiming: "late" } });
  });

  it.each([
    ["pending", "unavailable"],
    ["native-incompatible", "incompatible"],
  ])("does not begin while the app around the page is %s", async (state, code) => {
    runtime.state = state;
    const { result } = renderHook(() => useStartNavigation());
    await expect(result.current.startGround(trip)).resolves.toEqual({ ok: false, code });
  });

  it("says why it was refused", async () => {
    runtime.commands.start.mockRejectedValue(new CommandError("permission-denied"));
    const { result } = renderHook(() => useStartNavigation());
    await expect(result.current.startGround(trip)).resolves.toEqual({
      ok: false,
      code: "permission-denied",
    });
  });
});

it("fills an imported origin only for guidance and keeps the chosen destination", async ({
  onTestFinished,
}) => {
  const planner = useDirectionsStore.getState();
  onTestFinished(() => planner.close());
  const place = { placeId: "osm:node/9" };
  planner.setWaypoint(1, [6.96, 50.94], "Museum", place);
  planner.insertWaypoint(1, [6.5, 50.9], "Cafe");
  const stops = useDirectionsStore.getState().waypoints;
  const selection = providerPlanSelection();
  expect(planner.openTransitSelection(selection)).toBe(true);
  const itinerary = selection.plan.data.itineraries[0];
  if (!itinerary) throw new Error("Missing itinerary");
  const client = { get: async () => Promise.reject(new Error("offline")) } as unknown as ApiClient;
  const { result } = renderHook(() => useStartNavigation());
  await act(() =>
    result.current.startTransit({ itinerary, client, locale: "en", units: "metric" }),
  );
  expect((started()?.journey as JourneyIntent).waypoints).toMatchObject([
    { lng: 6.091, lat: 50.768, label: "Provider Aachen" },
    { label: "Cafe" },
    { lng: 6.96, lat: 50.94, label: "Museum", place },
  ]);
  expect(useDirectionsStore.getState().waypoints).toBe(stops);
  expect(stops[0]?.coords).toBeNull();
});

it("gives up a public transport trip that is not wanted any more", async () => {
  const itinerary = providerPlanSelection().plan.data.itineraries[0];
  if (!itinerary) throw new Error("Missing itinerary");
  const client = { get: async () => Promise.reject(new Error("offline")) } as unknown as ApiClient;
  const controller = new AbortController();
  // Another connection is chosen while an earlier command holds the start up.
  runtime.commands.start.mockImplementationOnce(async (_package, { wanted }: StartOptions) => {
    expect(wanted?.()).toBe(true);
    controller.abort();
    expect(wanted?.()).toBe(false);
    throw new CommandError("aborted");
  });
  const { result } = renderHook(() => useStartNavigation());
  const { signal } = controller;
  const start = () =>
    result.current.startTransit({ itinerary, client, locale: "en", units: "metric", signal });
  await expect(start()).resolves.toEqual({ ok: false, code: "aborted" });
  await expect(start()).resolves.toEqual({ ok: false, code: "aborted" });
  expect(runtime.commands.start).toHaveBeenCalledOnce();
});
