// @vitest-environment jsdom

import {
  type DirectionsResult,
  type JourneyIntent,
  type NavProgress,
  type Route,
  useNavigationStore,
} from "@openmapx/core";
import { type RouteTiming, withRouteTiming } from "@openmapx/core/navigation";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { useTripStops } from "@/lib/navigation/trip/useTripStops";
import { moveTrip, showGroundTrip } from "@/test/trips";
import { TripStopsDialog } from "./TripStopsDialog";

type Point = [number, number];
const start: Point = [0, 0];
const bakery: Point = [0.01, 0];
const museum: Point = [0.02, 0];
const hotel: Point = [0.03, 0];

const METERS_PER_DEGREE = 111_195;
/** A straight road, driven at 10 m/s. */
const routeThrough = (...points: Point[]) =>
  ({
    distance: ((points.at(-1)?.[0] ?? 0) - (points[0]?.[0] ?? 0)) * METERS_PER_DEGREE,
    duration: (((points.at(-1)?.[0] ?? 0) - (points[0]?.[0] ?? 0)) * METERS_PER_DEGREE) / 10,
    geometry: points,
    legs: points.slice(1).map(() => ({ steps: [] })),
    mode: "driving",
    steps: [],
  }) as unknown as Route;

const point = ([lng, lat]: Point, label?: string) => ({ lng, lat, label });
const journey: JourneyIntent = {
  version: 2,
  mode: "driving",
  waypoints: [point(start), point(bakery, "Bakery"), point(museum), point(hotel, "Hotel")],
};

const answer = (route: Route): DirectionsResult =>
  ({ waypoints: [], activeRouteIndex: 0, provider: "routing-fixture", routes: [route] }) as never;

/** Drives past the points west of `lng`, or around those the route was not driven up to. */
const driveTo = (lng: number, visitedMeters?: number) =>
  act(() =>
    moveTrip({
      progress: {
        snapped: [lng, 0],
        alongMeters: lng * METERS_PER_DEGREE,
        visitedMeters,
        deviationMeters: 0,
        bearing: 90,
        segmentIndex: 0,
        distanceRemaining: (hotel[0] - lng) * METERS_PER_DEGREE,
        durationRemaining: ((hotel[0] - lng) * METERS_PER_DEGREE) / 10,
        etaEpochMs: Date.now() + (hotel[0] - lng) * METERS_PER_DEGREE * 100,
      } as NavProgress,
    }),
  );

const open = (props?: { open: boolean }) => (
  <TripStopsDialog open onClose={() => {}} units="metric" {...props} />
);
const rows = () => screen.getAllByRole("listitem").map((row) => row.textContent ?? "");
const remove = (row: number) =>
  within(screen.getAllByRole("listitem")[row] as HTMLElement).getByRole("button");

beforeEach(() => {
  directions.mockReset();
  // The trip follows what it is told to, and says so.
  replaceRoute.mockReset().mockImplementation(async ({ route, journey }) => {
    act(() => showGroundTrip(route, { journey, routeProvider: "routing-fixture" }));
    return true;
  });
  showGroundTrip(routeThrough(start, bakery, museum, hotel), {
    journey,
    routeProvider: "routing-fixture",
  });
});
afterEach(() => useNavigationStore.getState().clearTrip());

describe("TripStopsDialog", () => {
  it("lists the stops ahead and lets every one but the destination go", () => {
    render(open());
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toContain("Bakery");
    expect(rows()[1]).toContain("directions.stopNumber");
    expect(rows()[2]).toContain("Hotel");
    expect(screen.getAllByRole("button", { name: /removeStop/ })).toHaveLength(2);

    driveTo(0.015);
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("directions.stopNumber");
  });

  it("counts the stay planned at a stop in the arrivals after it", () => {
    useNavigationStore.setState({
      journey: { ...journey, schedules: [null, { dwellSeconds: 1800 }, null, null] },
    });
    const { result } = renderHook(() => useTripStops());
    const minutesAway = () =>
      result.current.map((stop) => Math.round((stop.arrivalMs - Date.now()) / 60_000));
    // About two minutes from point to point, and half an hour at the bakery.
    expect(minutesAway()).toEqual([2, 34, 36]);

    // Behind the stop, its stay no longer counts.
    driveTo(0.015);
    expect(minutesAway()).toEqual([1, 3]);
  });

  it("keeps a stop the driver went around, and can drop it", async () => {
    render(open());
    const { result } = renderHook(() => useTripStops());
    driveTo(0.015, 0.008 * METERS_PER_DEGREE);
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toContain("Bakery");
    expect(result.current[0]?.distanceMeters).toBe(0);
    expect(result.current[0]?.arrivalMs).toBeCloseTo(Date.now(), -4);

    directions.mockResolvedValue(answer(routeThrough([0.015, 0], museum, hotel)));
    fireEvent.click(remove(0));
    await waitFor(() => expect(directions).toHaveBeenCalledOnce());
    expect(directions.mock.calls[0]?.[0]).toMatchObject({
      waypoints: [[0.015, 0], museum, hotel],
    });
    await waitFor(() => expect(rows()).toHaveLength(2));
  });

  it("counts a jam only towards the arrivals behind it", () => {
    driveTo(0);
    const whole = useNavigationStore.getState().route?.duration ?? 0;
    // Half an hour more between the museum and the hotel.
    const remaining: RouteTiming["remaining"] = [
      [0, whole + 1800],
      [2 / 3, whole / 3 + 1800],
      [1, 0],
    ];
    const routeTiming: RouteTiming = { fromMeters: 0, remaining };
    const { route, progress } = useNavigationStore.getState();
    if (!route || !progress) throw new Error("no trip is under way");
    act(() =>
      showGroundTrip(route, {
        journey,
        progress: withRouteTiming(progress, route, routeTiming),
        routeTiming,
      }),
    );
    const { result } = renderHook(() => useTripStops());
    expect(
      result.current.map((stop) => Math.round((stop.arrivalMs - Date.now()) / 60_000)),
    ).toEqual([2, 4, 36]);
  });

  it("drives on without the stop, from where the driver is", async () => {
    const without = routeThrough([0.015, 0], hotel);
    const roadConditionImpact = { availability: "current", reasons: [] } as never;
    directions.mockResolvedValue({ ...answer(without), roadConditionImpact });
    render(open());
    driveTo(0.015);
    fireEvent.click(remove(0));
    await waitFor(() => expect(useNavigationStore.getState().route).toBe(without));

    expect(directions.mock.calls[0]?.[0]).toMatchObject({
      waypoints: [[0.015, 0], hotel],
      heading: 90,
    });
    const trip = useNavigationStore.getState();
    expect(trip.status).toBe("navigating");
    expect(replaceRoute.mock.calls[0]?.[0]).toMatchObject({
      destinationWaypoints: [[0.015, 0], hotel],
      roadConditionImpact,
    });
    // The bakery is behind the driver, and stays part of the journey.
    expect(trip.journey?.waypoints).toEqual([
      journey.waypoints[0],
      journey.waypoints[1],
      journey.waypoints[3],
    ]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("Hotel");
  });

  it.each([
    ["in the direction of travel", 10],
    ["in any direction while standing", null],
  ])("starts beside the route after leaving it, %s", async (_direction, heading) => {
    render(open());
    driveTo(0.005);
    const { progress } = useNavigationStore.getState();
    const strayed = { coords: [0.005, 0.004] as Point, heading };
    act(() => moveTrip({ progress: { ...progress, strayed } as NavProgress }));
    directions.mockResolvedValue(answer(routeThrough(strayed.coords, museum, hotel)));

    fireEvent.click(remove(0));
    await waitFor(() => expect(replaceRoute).toHaveBeenCalled());
    const asked = directions.mock.calls[0]?.[0];
    expect(asked.waypoints).toEqual([strayed.coords, museum, hotel]);
    expect(asked.heading).toBe(heading ?? undefined);
  });

  it("keeps the stop and says so when no route comes back", async () => {
    directions.mockRejectedValue(new Error("offline"));
    render(open());
    fireEvent.click(remove(0));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(rows()).toHaveLength(3);
    expect(useNavigationStore.getState()).toMatchObject({ status: "navigating", journey });
  });

  it("finishes the change after the list is closed", async () => {
    let finish!: (result: DirectionsResult) => void;
    directions.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(open());
    fireEvent.click(remove(0));
    rerender(open({ open: false }));
    await waitFor(() => expect(screen.queryAllByRole("listitem")).toHaveLength(0));
    const without = routeThrough(start, museum, hotel);
    await act(async () => finish(answer(without)));
    expect(useNavigationStore.getState().route).toBe(without);
  });

  it("says so when the trip keeps its route", async () => {
    directions.mockResolvedValue(answer(routeThrough(start, museum, hotel)));
    replaceRoute.mockResolvedValue(false);
    render(open());
    fireEvent.click(remove(0));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(rows()).toHaveLength(3);
  });

  it("knows the stops left on a route that began behind one", async () => {
    showGroundTrip(routeThrough([0.012, 0], museum, hotel), { journey });
    directions.mockResolvedValue(answer(routeThrough([0.012, 0], hotel)));
    render(open());
    expect(rows()).toHaveLength(2);
    fireEvent.click(remove(0));
    await waitFor(() => expect(replaceRoute).toHaveBeenCalledOnce());
    expect(replaceRoute.mock.calls[0]?.[0]).toMatchObject({
      destinationWaypoints: [[0.012, 0], hotel],
      journey: {
        waypoints: [journey.waypoints[0], journey.waypoints[1], journey.waypoints[3]],
      },
    });
  });
});
