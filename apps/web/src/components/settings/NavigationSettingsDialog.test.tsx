import {
  type DirectionsResult,
  type JourneyIntent,
  type Route,
  useDirectionsStore,
  useNavigationStore,
} from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { act, fireEvent, render, screen, waitFor } from "@/test";
import { createNativeShellScope } from "@/test/nativeShell";
import { moveTrip, showGroundTrip } from "@/test/trips";
import { NavigationSettingsDialog } from "./NavigationSettingsDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
const directions = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  fetchDirections: directions,
}));
const replaceRoute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/trip/useGroundRouteChange", () => ({
  useGroundRouteChange: () => ({ replaceRoute }),
}));

const dialog = (scope: unknown, open = true) => (
  <MobileRuntimeProvider webBuildId="web-build-1" scope={scope}>
    <NavigationSettingsDialog open={open} onClose={() => {}} />
  </MobileRuntimeProvider>
);
const show = (scope: unknown) => render(dialog(scope));

describe("NavigationSettingsDialog", () => {
  it("offers the browser's voices and a test in a browser", () => {
    show({});
    expect(screen.getByText("navigationSettings.voice")).toBeInTheDocument();
    expect(screen.getByText("navigationSettings.voiceTest")).toBeInTheDocument();
  });

  it("leaves them out in the installed app, which speaks with the phone's voice", () => {
    show(createNativeShellScope(() => undefined).scope);
    expect(screen.getByText("navigationSettings.voiceGuidance")).toBeInTheDocument();
    expect(screen.queryByText("navigationSettings.voice")).toBeNull();
    expect(screen.queryByText("navigationSettings.voiceTest")).toBeNull();
  });
});

describe("what routes avoid", () => {
  type Point = [number, number];
  const start: Point = [0, 0];
  const bakery: Point = [0.01, 0];
  const hotel: Point = [0.03, 0];
  const routeThrough = (mode: "driving" | "walking", ...points: Point[]) =>
    ({
      distance: 3000,
      duration: 300,
      geometry: points,
      legs: points.slice(1).map(() => ({ steps: [] })),
      mode,
      steps: [],
    }) as unknown as Route;
  const point = ([lng, lat]: Point) => ({ lng, lat });
  const journey: JourneyIntent = {
    version: 2,
    mode: "driving",
    waypoints: [point(start), point(bakery), point(hotel)],
    avoidFerries: true,
  };
  const answer = (route: Route) =>
    ({ provider: "routing-fixture", routes: [route] }) as unknown as DirectionsResult;
  const choice = (name: string) => screen.getByRole("switch", { name: new RegExp(`\\.${name}$`) });
  const saved = () => {
    const { avoidHighways, avoidTolls, avoidFerries } = useDirectionsStore.getState();
    return { avoidHighways, avoidTolls, avoidFerries };
  };
  const nothing = { avoidHighways: false, avoidTolls: false, avoidFerries: false };

  beforeEach(() => {
    useDirectionsStore.setState(nothing);
    directions.mockReset();
    replaceRoute.mockReset().mockImplementation(async ({ route, journey }) => {
      act(() => showGroundTrip(route, { journey, routeProvider: "routing-fixture" }));
      return true;
    });
  });
  afterEach(() => act(() => useNavigationStore.getState().clearTrip()));

  const drive = () =>
    showGroundTrip(routeThrough("driving", start, bakery, hotel), {
      journey,
      routeProvider: "routing-fixture",
    });

  it("is saved for the next route while no trip is under way", () => {
    show({});
    fireEvent.click(choice("avoidTolls"));
    expect(choice("avoidTolls")).toBeChecked();
    expect(saved()).toEqual({ ...nothing, avoidTolls: true });
    expect(directions).not.toHaveBeenCalled();
  });

  it("plans the rest of the trip under way anew", async () => {
    drive();
    moveTrip({
      progress: { snapped: [0.02, 0], alongMeters: 2224, bearing: 90 } as never,
    });
    const tollFree = routeThrough("driving", [0.02, 0], [0.02, 0.01], hotel);
    let finish!: (result: DirectionsResult) => void;
    directions.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = show({});
    // The trip was started without ferries, whatever is saved.
    expect(choice("avoidFerries")).toBeChecked();

    fireEvent.click(choice("avoidTolls"));
    expect(directions.mock.calls[0]?.[0]).toMatchObject({
      waypoints: [[0.02, 0], hotel],
      heading: 90,
      avoidTolls: true,
      avoidHighways: false,
      avoidFerries: true,
    });
    expect(choice("avoidTolls")).toBeChecked();
    expect(choice("avoidMotorways")).toHaveAttribute("aria-disabled", "true");
    expect(saved()).toEqual(nothing);

    // Closing the settings does not call the change off.
    rerender(dialog({}, false));
    await act(async () => finish(answer(tollFree)));
    expect(replaceRoute.mock.calls[0]?.[0]).toMatchObject({
      destinationWaypoints: [[0.02, 0], hotel],
      routeOptions: { avoidTolls: true, avoidHighways: false, avoidFerries: true },
      journey: { ...journey, avoidTolls: true },
      // Nobody picked this route among others: a faster one may still take its place by itself.
      routeSelectionIntent: "automatic",
    });
    expect(useNavigationStore.getState().route).toBe(tollFree);
    expect(saved()).toEqual({ ...nothing, avoidTolls: true });
  });

  it("starts from where the traveller is after leaving the route", async () => {
    drive();
    const strayed = { coords: [0.02, 0.003] as Point, heading: 10 };
    moveTrip({
      progress: { snapped: [0.02, 0], alongMeters: 2224, bearing: 90, strayed } as never,
    });
    directions.mockResolvedValue(answer(routeThrough("driving", strayed.coords, hotel)));
    show({});
    fireEvent.click(choice("avoidTolls"));
    await waitFor(() => expect(replaceRoute).toHaveBeenCalled());
    expect(directions.mock.calls[0]?.[0]).toMatchObject({
      waypoints: [strayed.coords, hotel],
      heading: 10,
    });
  });

  it.each([
    ["has visited a stop", { progress: { snapped: [0.012, 0], alongMeters: 1334 } as never }],
    ["has left the route", { status: "rerouting" as const, offRoute: true }],
  ])("does not lead a trip back that %s since", async (_what, position) => {
    drive();
    moveTrip({ progress: { snapped: [0.009, 0], alongMeters: 1001 } as never });
    directions.mockImplementation(async (_params, _fetch, { signal }) => {
      act(() => moveTrip(position));
      signal.throwIfAborted();
      return answer(routeThrough("driving", [0.009, 0], bakery, hotel));
    });
    show({});
    fireEvent.click(choice("avoidTolls"));
    expect(await screen.findByText("navigationSettings.routeNotChanged")).toBeInTheDocument();
    expect(replaceRoute).not.toHaveBeenCalled();
    expect(saved()).toEqual(nothing);
  });

  it("stays as it was, and says so, when the trip keeps its route", async () => {
    drive();
    useDirectionsStore.setState({ avoidFerries: true });
    directions.mockRejectedValue(new Error("offline"));
    show({});
    fireEvent.click(choice("avoidFerries"));
    expect(await screen.findByText("navigationSettings.routeNotChanged")).toBeInTheDocument();
    await waitFor(() => expect(choice("avoidFerries")).toBeChecked());
    expect(saved()).toEqual({ ...nothing, avoidFerries: true });
    expect(useNavigationStore.getState().journey).toBe(journey);
  });

  it("leaves a trip alone that no journey was planned for, such as a recorded one", () => {
    showGroundTrip(routeThrough("driving", start, hotel));
    show({});
    fireEvent.click(choice("avoidTolls"));
    expect(saved()).toEqual({ ...nothing, avoidTolls: true });
    expect(directions).not.toHaveBeenCalled();
  });

  it("leaves a trip on foot alone when motorways are to be avoided", () => {
    showGroundTrip(routeThrough("walking", start, bakery, hotel), {
      journey: { ...journey, mode: "walking" },
    });
    show({});
    fireEvent.click(choice("avoidMotorways"));
    expect(saved()).toEqual({ ...nothing, avoidHighways: true });
    expect(directions).not.toHaveBeenCalled();
  });
});
