import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { expect, it } from "vitest";
import { transitAlternativeOrigin } from "./transitAlternatives";
import type { TransitProgress } from "./transitProgress";

const riding: TransitProgress = {
  phase: "riding",
  currentLegIndex: 0,
  snapped: [0, 0],
  fractionAlongLeg: 0,
  deviationMeters: 0,
  arrived: false,
  position: [1, 1],
  positionTimestampMs: 1000,
};

it("uses a future alight time for onboard alternatives instead of GPS on a moving vehicle", () => {
  const itinerary = {
    legs: [{ to: { name: "Station", lng: 8, lat: 50 }, endTime: new Date(100000).toISOString() }],
  } as TripItinerary;
  const result = transitAlternativeOrigin(riding, itinerary, 50000);
  expect(result).toEqual({
    origin: [8, 50],
    time: new Date(100000).toISOString(),
    preview: true,
    name: "Station",
  });
  expect(transitAlternativeOrigin(riding, itinerary, 120000)?.time).toBe(
    new Date(120000).toISOString(),
  );
});

it("looks past a line change on the same vehicle, stopping before a cancelled continuation", () => {
  const result = transitAlternativeOrigin(
    riding,
    {
      legs: [
        { to: { name: "Junction", lng: 8, lat: 50 }, endTime: new Date(50000).toISOString() },
        {
          interlineWithPrevious: true,
          to: { name: "Central", lng: 9, lat: 51 },
          endTime: new Date(90000).toISOString(),
        },
        { interlineWithPrevious: true, cancelled: true, to: { name: "Airport", lng: 10, lat: 52 } },
      ],
    } as TripItinerary,
    60000,
  );
  expect(result).toEqual({
    origin: [9, 51],
    time: new Date(90000).toISOString(),
    preview: true,
    name: "Central",
  });
});

it("cannot plan from stale or absent actual location off vehicle", () => {
  expect(transitAlternativeOrigin(null, { legs: [] } as never, 100000)).toBeNull();
  expect(
    transitAlternativeOrigin(
      {
        phase: "walking",
        currentLegIndex: 0,
        snapped: [0, 0],
        fractionAlongLeg: 0,
        deviationMeters: 0,
        arrived: false,
        position: [1, 1],
        positionTimestampMs: 1,
      },
      { legs: [] } as never,
      100000,
    ),
  ).toBeNull();
});
