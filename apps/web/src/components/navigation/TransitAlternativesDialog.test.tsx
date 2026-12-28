import { apiClient, type JourneyIntent, useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { moveTrip, sentToPageTrip, showTransitTrip } from "@/test/trips";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/lib/navigation/trip/pageTripChannel", async () =>
  (await import("@/test/trips")).mockPageTripChannel(),
);
const capture = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("@/lib/navigation/trip/transitCapture", async (original) => ({
  ...(await original<typeof import("@/lib/navigation/trip/transitCapture")>()),
  prepareTransitStart: capture.prepare,
}));

import { TransitAlternativesDialog } from "./TransitAlternativesDialog";

const trip = (): TripItinerary => ({
  duration: 600,
  startTime: "2026-11-04T10:00:00Z",
  endTime: "2026-11-04T10:10:00Z",
  transfers: 0,
  walkDistance: 0,
  legs: [
    {
      mode: "bus",
      tripId: "selected",
      route: { shortName: "12", longName: "Bus 12" },
      startTime: "2026-11-04T10:00:00Z",
      endTime: "2026-11-04T10:10:00Z",
      from: { name: "A", lat: 0, lng: 0 },
      to: { name: "B", lat: 0, lng: 0.02 },
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [0.02, 0],
        ],
      },
    },
  ],
});
const waiting = () => ({
  currentLegIndex: 0,
  phase: "waiting-to-board" as const,
  snapped: [0, 0] as [number, number],
  position: [0, 0] as [number, number],
  positionTimestampMs: Date.now(),
  fractionAlongLeg: 0,
  deviationMeters: 0,
  arrived: false,
});
function start(journey?: JourneyIntent) {
  showTransitTrip(trip(), {
    journey,
    transitReplanOptions: { wheelchairRequired: true, modes: ["BUS"] },
    transitProgress: waiting(),
  });
}
function openDialog(onClose = () => {}) {
  render(
    <MobileRuntimeProvider webBuildId="web-build-1" scope={{}}>
      <TransitAlternativesDialog open onClose={onClose} />
    </MobileRuntimeProvider>,
  );
}
afterEach(() => {
  useNavigationStore.getState().clearTrip();
  sentToPageTrip.length = 0;
  vi.restoreAllMocks();
  capture.prepare.mockReset();
});
it("retains the chosen place when a replan ends at a different station", async () => {
  const destination = { lng: 0.023, lat: 0, label: "Museum", place: { placeId: "osm:node/9" } };
  const journey: JourneyIntent = {
    version: 2,
    mode: "transit",
    waypoints: [{ lng: 0, lat: 0 }, destination],
  };
  start(journey);
  const { tripPlanId } = useNavigationStore.getState();
  const alternative = { ...trip(), id: "alternative" };
  const get = vi
    .spyOn(apiClient, "get")
    .mockResolvedValue({ data: { itineraries: [alternative] } });
  const startPackage = { kind: "transit" };
  capture.prepare.mockResolvedValue({ ok: true, startPackage });
  const onClose = vi.fn();
  openDialog(onClose);
  fireEvent.click(await screen.findByRole("button", { name: "navigation.useTransitJourney" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(get.mock.calls[0])).toContain("0.023");
  expect(capture.prepare).toHaveBeenCalledWith(
    expect.objectContaining({ journey, itinerary: alternative }),
  );
  expect(sentToPageTrip).toEqual([
    {
      type: "session.replace",
      payload: { startPackage, replaces: tripPlanId },
    },
  ]);
});
it("keeps the selected journey while querying and displaying alternatives", async () => {
  start();
  const original = useNavigationStore.getState().itinerary;
  vi.spyOn(apiClient, "get").mockResolvedValue({ data: { itineraries: [trip()] } });
  openDialog();
  await screen.findByRole("button", { name: "navigation.useTransitJourney" });
  expect(useNavigationStore.getState().itinerary).toBe(original);
  expect(capture.prepare).not.toHaveBeenCalled();
  expect(sentToPageTrip).toEqual([]);
});
it("previews connections from the forecast arrival at the alighting stop", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-04T10:05:00Z"));
  const expectedArrival = "2026-11-04T10:18:00.000Z";
  showTransitTrip(trip(), {
    journey: {
      version: 2,
      mode: "transit",
      waypoints: [
        { lng: 0, lat: 0 },
        { lng: 0.04, lat: 0 },
      ],
    },
    transitProgress: { ...waiting(), phase: "riding" },
    transitCaptures: [
      {
        legIndex: 0,
        tripId: "selected",
        status: "captured",
        capturedAtMs: Date.now(),
        stops: [
          { stopId: "a", name: "A", lat: 0, lng: 0 },
          { stopId: "b", name: "B", lat: 0, lng: 0.02, expectedArrival },
        ],
      },
    ],
  });
  const get = vi.spyOn(apiClient, "get").mockResolvedValue({ data: { itineraries: [trip()] } });
  openDialog();
  expect(
    await screen.findByRole("button", { name: "navigation.useTransitJourney" }),
  ).toBeDisabled();
  expect(get.mock.calls[0]?.[1]).toMatchObject({
    from_lng: "0.02",
    to_lng: "0.04",
    time: expectedArrival,
  });
});
it("withdraws an open preview when its stop is skipped and waits for a new origin", async () => {
  const itinerary = trip();
  const ride = itinerary.legs[0];
  if (!ride) throw new Error("Missing ride");
  ride.to.stopId = "b";
  const progress = { ...waiting(), phase: "riding" as const };
  const get = vi.spyOn(apiClient, "get").mockResolvedValue({ data: { itineraries: [trip()] } });
  showTransitTrip(itinerary, { transitProgress: progress });
  openDialog();
  await screen.findByText("navigation.transitAlternativesPreview");
  const skipped = {
    transitProgress: progress,
    transitCaptures: [
      {
        legIndex: 0,
        tripId: "selected",
        status: "captured" as const,
        capturedAtMs: 0,
        stops: [{ stopId: "b", name: "B", lat: 0, lng: 0.02, canceled: true }],
      },
    ],
  };
  act(() => showTransitTrip(itinerary, skipped));
  expect(await screen.findByText("navigation.transitAlternativesSkipped")).toBeInTheDocument();
  expect(screen.queryByText("navigation.transitAlternativesPreview")).toBeNull();
  expect(screen.queryByRole("button", { name: "navigation.useTransitJourney" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "navigation.refreshTransitAlternatives" }),
  ).toBeNull();
  expect(get).toHaveBeenCalledTimes(1);
  act(() =>
    showTransitTrip(itinerary, { ...skipped, transitProgress: { ...waiting(), phase: "walking" } }),
  );
  expect(await screen.findByRole("button", { name: "navigation.useTransitJourney" })).toBeEnabled();
  expect(get).toHaveBeenCalledTimes(2);
});

it("offers only connections with something to ride, however late they come in the answer", async () => {
  start();
  const onFoot = trip();
  onFoot.legs = onFoot.legs.map(({ route: _, tripId: _trip, ...leg }) => ({
    ...leg,
    mode: "walking",
  }));
  vi.spyOn(apiClient, "get").mockResolvedValue({
    data: { itineraries: [...Array.from({ length: 5 }, () => onFoot), trip()] },
  });
  openDialog();
  await screen.findByRole("button", { name: "navigation.useTransitJourney" });
  expect(screen.getAllByRole("button", { name: "navigation.useTransitJourney" })).toHaveLength(1);
});
it("asks for a drive only while the traveller is still in the car", async () => {
  const get = vi.spyOn(apiClient, "get").mockResolvedValue({ data: { itineraries: [trip()] } });
  const drive = { ...trip().legs[0], mode: "driving", route: undefined, tripId: undefined };
  const ask = async (currentLegIndex: number) => {
    const itinerary = { ...trip(), legs: [drive, ...trip().legs] } as TripItinerary;
    showTransitTrip(itinerary, {
      transitReplanOptions: { preTransitModes: ["CAR_PARKING"], directModes: ["CAR"] },
      transitProgress: { ...waiting(), currentLegIndex },
    });
    get.mockClear();
    openDialog();
    await screen.findByRole("button", { name: "navigation.useTransitJourney" });
    cleanup();
    return JSON.stringify(get.mock.calls[0]);
  };
  expect(await ask(0)).toContain("CAR_PARKING");
  expect(await ask(1)).not.toContain("CAR");
});
it("does not adopt a captured alternative after the actual location becomes stale", async () => {
  start();
  vi.spyOn(apiClient, "get").mockResolvedValue({
    data: { itineraries: [{ ...trip(), id: "alternative" }] },
  });
  let finish: (v: unknown) => void = () => {};
  capture.prepare.mockImplementation(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  openDialog();
  fireEvent.click(await screen.findByRole("button", { name: "navigation.useTransitJourney" }));
  await waitFor(() => expect(capture.prepare).toHaveBeenCalledTimes(1));
  act(() =>
    moveTrip({
      transitProgress: { ...waiting(), positionTimestampMs: Date.now() - 31000 },
    }),
  );
  await act(async () => finish({ ok: true, startPackage: { captures: [] } }));
  expect(sentToPageTrip).toEqual([]);
  expect(screen.getByText("navigation.transitAlternativesFailed")).toBeInTheDocument();
});
