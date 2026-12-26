import { apiClient, type TransitProgress, useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { nth } from "@/test";

vi.mock("next-intl", () => ({ useLocale: () => "en" }));
vi.mock("./trip/pageTripChannel", async () => (await import("@/test/trips")).mockPageTripChannel());

import { moveTrip, sentToPageTrip, showTransitTrip } from "@/test/trips";
import { MobileRuntimeProvider } from "../mobile/MobileRuntimeProvider";
import { useTransitWalkRepair } from "./useTransitWalkRepair";

const repair = () =>
  renderHook(() => useTransitWalkRepair(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <MobileRuntimeProvider webBuildId="web-build-1" scope={{}}>
        {children}
      </MobileRuntimeProvider>
    ),
  });

function start(wheelchair = false) {
  const trip = {
    duration: 1000,
    startTime: "",
    endTime: "",
    transfers: 0,
    walkDistance: 200,
    legs: [
      {
        mode: "walking",
        from: { name: "Here", lat: 0, lng: 0 },
        to: { name: "Board", lat: 0, lng: 0.002 },
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0.002, 0],
          ],
        },
      },
      {
        mode: "bus",
        tripId: "chosen",
        route: { shortName: "12" },
        from: { name: "Board", lat: 0, lng: 0.002 },
        to: { name: "End", lat: 0, lng: 0.02 },
      },
    ],
  } as TripItinerary;
  showTransitTrip(trip, {
    transitReplanOptions: { wheelchairRequired: wheelchair },
    transitProgress: {
      currentLegIndex: 0,
      phase: "walking",
      position: [0.001, 0.001],
      positionTimestampMs: Date.now() - 5000,
      snapped: [0.001, 0],
      deviationMeters: 100,
      fractionAlongLeg: 0.5,
      arrived: false,
    },
  });
}
/** Moves the trip shown on by one position. */
function next(change: Partial<TransitProgress> = {}) {
  const { transitProgress } = useNavigationStore.getState();
  if (!transitProgress) throw Error("Expected walking progress");
  act(() =>
    moveTrip({
      transitProgress: { ...transitProgress, positionTimestampMs: Date.now(), ...change },
    }),
  );
}
afterEach(() => {
  useNavigationStore.getState().clearTrip();
  sentToPageTrip.length = 0;
  vi.restoreAllMocks();
});
it("repairs walking to the same stop without replacing the selected bus", async () => {
  start();
  const { tripFingerprint } = useNavigationStore.getState();
  const route = {
    mode: "walking",
    geometry: [
      [0.001, 0.001],
      [0.002, 0],
    ],
    steps: [
      {
        instruction: "Continue",
        distance: 200,
        duration: 150,
        coordinates: [
          [0.001, 0.001],
          [0.002, 0],
        ],
      },
    ],
    distance: 200,
    duration: 150,
  };
  const get = vi.spyOn(apiClient, "get").mockResolvedValue({ routes: [route] });
  const { result } = repair();
  next();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(sentToPageTrip).toHaveLength(1));
  expect(sentToPageTrip).toEqual([
    {
      type: "transit.walk-route",
      payload: { itineraryFingerprint: tripFingerprint, legIndex: 0, route },
    },
  ]);
  await waitFor(() => expect(result.current).toBe("idle"));
  expect(nth(get.mock.calls, 0)[1]).toMatchObject({
    mode: "walking",
    waypoints: "0.001,0.001;0.002,0",
  });
});
it("keeps an accessibility requirement rather than querying a provider without that contract", () => {
  start(true);
  const get = vi.spyOn(apiClient, "get");
  const { result } = repair();
  next();
  expect(get).not.toHaveBeenCalled();
  expect(result.current).toBe("accessibility");
});
it("drops a walking repair once the rider has boarded", async () => {
  start();
  let finish: (v: unknown) => void = () => {};
  const get = vi.spyOn(apiClient, "get").mockImplementation(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  repair();
  next();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  next({ phase: "riding", currentLegIndex: 1 });
  await act(async () =>
    finish({
      routes: [
        {
          mode: "walking",
          geometry: [
            [0.001, 0.001],
            [0.002, 0],
          ],
          steps: [],
          distance: 200,
          duration: 150,
        },
      ],
    }),
  );
  expect(sentToPageTrip).toEqual([]);
});
