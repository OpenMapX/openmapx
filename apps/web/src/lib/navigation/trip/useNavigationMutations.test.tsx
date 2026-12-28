import type { NavProgress, Route, TripSnapshot } from "@openmapx/core";
import { useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";
import { showGroundTrip } from "@/test/trips";

const runtime = vi.hoisted(() => ({
  commands: null as null | {
    stop: ReturnType<typeof vi.fn>;
    requestSnapshot: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("../../mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { useNavRecordingStore } from "../navRecordingStore";
import { useNavSimStore } from "../navSimStore";
import { CommandError } from "./tripCommands";
import { useTripEndFailure } from "./tripEndFailure";
import { useNavigationMutations } from "./useNavigationMutations";
import { useWalkOffer } from "./walkOffer";

const answering = (stop: () => Promise<void>) => {
  runtime.commands = { stop: vi.fn(stop), requestSnapshot: vi.fn(async () => undefined) };
  return runtime.commands;
};
const refusing = (error: Error) =>
  answering(async () => {
    throw error;
  });

const mutations = () => renderHook(() => useNavigationMutations()).result.current;
const isShown = () => useNavigationStore.getState().tripSessionId !== null;

beforeEach(() => {
  runtime.commands = null;
  useTripEndFailure.getState().dismiss();
  showGroundTrip({ mode: "driving", distance: 1, geometry: [] } as unknown as Route);
});

describe("ending a trip", () => {
  it.each([
    ["endNavigation", false],
    ["completeArrival", true],
  ] as const)("%s hides the trip once its session has ended it", async (how, arrived) => {
    const commands = answering(async () => {});
    const { [how]: end } = mutations();
    await expect(act(end)).resolves.toBe(true);
    expect(commands.stop).toHaveBeenCalledWith(arrived);
    expect(isShown()).toBe(false);
    expect(useTripEndFailure.getState().failure).toBeNull();
  });

  it.each(["endNavigation", "completeArrival"] as const)(
    "%s says so and asks how the trip stands when it is refused",
    async (how) => {
      const commands = refusing(new Error("refused"));
      const { [how]: end } = mutations();
      await expect(act(end)).resolves.toBe(false);
      expect(useTripEndFailure.getState().failure).toMatchObject({ kind: "refused" });
      expect(commands.requestSnapshot).toHaveBeenCalledTimes(1);
      expect(isShown()).toBe(true);
    },
  );

  it("does not hide a trip that is shown by the time the one before has ended", async () => {
    const next = { mode: "walking", distance: 1, geometry: [] } as unknown as Route;
    answering(async () => showGroundTrip(next, { sessionId: "another-trip" }));
    const { endNavigation } = mutations();
    await act(() => endNavigation());
    expect(useNavigationStore.getState().tripSessionId).toBe("another-trip");
  });

  it("is unconfirmed, not refused, when there was no answer", async () => {
    refusing(new CommandError("timeout"));
    const { endNavigation } = mutations();
    await act(() => endNavigation());
    await act(() => endNavigation());
    expect(useTripEndFailure.getState().failure).toEqual({ id: 2, kind: "unconfirmed" });
  });

  it("does not happen without a way to the session", async () => {
    const { completeArrival } = mutations();
    await expect(act(completeArrival)).resolves.toBe(false);
    expect(isShown()).toBe(true);
  });
});

describe("the walk offered when a drive ends short of its destination", () => {
  const journeyFrom = (lat: number) => ({
    version: 2 as const,
    mode: "driving" as const,
    waypoints: [
      { lng: 10, lat },
      { lng: 10, lat: 50.02, label: "Museum" },
    ],
  });
  const at = (lat: number) => ({ snapped: [10, lat] }) as unknown as NavProgress;
  // It was planned anew on the way, so it starts close to where the car stands.
  const route = {
    mode: "driving",
    distance: 400,
    geometry: [
      [10, 50.0165],
      [10, 50.02],
    ],
  } as unknown as Route;
  const nearlyThere = { journey: journeyFrom(50), progress: at(50.0168) };

  const offerAfterEnding = async (trip: Partial<TripSnapshot> = {}, followed = route) => {
    showGroundTrip(followed, { ...nearlyThere, ...trip });
    const { endNavigation } = mutations();
    await act(() => endNavigation());
    return useWalkOffer.getState().offer;
  };

  beforeEach(() => {
    answering(async () => {});
    useWalkOffer.getState().dismiss();
    return () => {
      useNavSimStore.setState({ enabled: false });
      useNavRecordingStore.setState({ replay: null });
    };
  });

  it("leads from the car to the destination of the journey", async () => {
    const walk = {
      from: [10, 50.0168],
      to: [10, 50.02],
      journey: nearlyThere.journey,
      mode: "driving",
    };
    await expect(offerAfterEnding()).resolves.toEqual(walk);
    await expect(offerAfterEnding({ mode: "motorcycle" })).resolves.toEqual({
      ...walk,
      mode: "motorcycle",
    });
    // The route to a car park ends there and not at the destination.
    const toCarPark = { ...route, geometry: [...route.geometry.slice(0, 1), [10, 50.0175]] };
    await expect(offerAfterEnding({ parkingLeg: true }, toCarPark as Route)).resolves.toEqual(walk);
  });

  it("leads from where the car stands beside the route to the entrance of the destination", async () => {
    const [start, museum] = nearlyThere.journey.waypoints;
    const place = { placeId: "osm:way/1", routingEntrance: [10.001, 50.02] as [number, number] };
    const strayed = { coords: [10.002, 50.017] as [number, number], heading: null };
    const offer = await offerAfterEnding({
      journey: { ...nearlyThere.journey, waypoints: [start, { ...museum, place }] } as never,
      progress: { ...at(50.0168), strayed } as unknown as NavProgress,
    });
    expect(offer).toMatchObject({ from: [10.002, 50.017], to: [10.001, 50.02] });
  });

  it("goes by the ends of the route when the trip has no journey", async () => {
    const whole = { ...route, geometry: [[10, 50], ...route.geometry] } as Route;
    await expect(offerAfterEnding({ journey: null }, whole)).resolves.toEqual({
      from: [10, 50.0168],
      to: [10, 50.02],
      journey: null,
      mode: "driving",
    });
  });

  it.each<[string, Partial<TripSnapshot>]>([
    ["has arrived", { status: "arrived" }],
    ["went by bike", { mode: "cycling" }],
    ["went by public transport", { kind: "transit" }],
    ["has no position yet", { progress: null }],
    ["is at the destination", { progress: at(50.0199) }],
    ["is more than a kilometre away", { progress: at(50.0105) }],
    ["is still nearer to its start", { journey: journeyFrom(50.0166) }],
  ])("is not offered when the trip %s", async (_, trip) => {
    await expect(offerAfterEnding()).resolves.not.toBeNull();
    await expect(offerAfterEnding(trip)).resolves.toBeNull();
  });

  it("is not offered for a simulated or replayed drive", async () => {
    await expect(offerAfterEnding()).resolves.not.toBeNull();
    useNavSimStore.setState({ enabled: true });
    await expect(offerAfterEnding()).resolves.toBeNull();
    useNavSimStore.setState({ enabled: false });
    useNavRecordingStore.setState({ replay: new AbortController() });
    await expect(offerAfterEnding()).resolves.toBeNull();
  });

  it("is not offered while the trip goes on or another one is shown", async () => {
    refusing(new Error("refused"));
    await expect(offerAfterEnding()).resolves.toBeNull();
    // As the page does when somebody else signs in.
    answering(async () => useWalkOffer.getState().dismiss());
    await expect(offerAfterEnding()).resolves.toBeNull();
    answering(async () => showGroundTrip(route, { sessionId: "another-trip" }));
    await expect(offerAfterEnding()).resolves.toBeNull();
    useNavigationStore.getState().clearTrip();
    answering(async () => {});
    await expect(offerAfterEnding()).resolves.not.toBeNull();
  });
});
