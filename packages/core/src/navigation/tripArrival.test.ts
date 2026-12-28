import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { expect, it } from "vitest";
import type { TransitLegCapture } from "./mobileProtocol";
import type { TransitProgress } from "./transitProgress";
import { tripArrival } from "./tripArrival";

const at = (minutes: number) => new Date(Date.UTC(2026, 5, 18, 12, minutes)).toISOString();
const ride = { route: { shortName: "S1" }, endTime: at(20) };
/** The first ride of the trip as its stops are known now, three minutes late. */
const late = {
  legIndex: 0,
  tripId: "s1",
  capturedAtMs: Date.parse(at(6)),
  status: "captured",
  stops: [{ stopId: "a" }, { stopId: "b", expectedArrival: at(23) }],
} as TransitLegCapture;

/** The end and the delay, in minutes, of a trip planned to end at 12:25. */
function arrival(
  legs: object[],
  captures: TransitLegCapture[] = [],
  progress?: Pick<
    TransitProgress,
    "currentLegIndex" | "phase" | "walkRevision" | "repairedWalkLegIndex"
  >,
) {
  const itinerary = { plannedAt: at(0), refreshedAt: at(5), endTime: at(25), legs };
  const estimate = tripArrival(itinerary as unknown as TripItinerary, captures, progress);
  if (!estimate) return null;
  const { arrivalMs, delayMs } = estimate;
  return [(arrivalMs - Date.parse(at(0))) / 60_000, delayMs / 60_000];
}

it("moves the end of the trip by the delay of its last vehicle", () => {
  expect(arrival([ride, { endTime: at(25) }], [late])).toEqual([28, 3]);
  // The delay of an earlier vehicle says nothing about the arrival.
  expect(arrival([ride, ride, { endTime: at(25) }], [late])).toEqual([25, 0]);
});

it("keeps the planned end of a walk, and of a ride that nothing is known about", () => {
  expect(arrival([{ endTime: at(25) }])).toEqual([25, 0]);
  expect(arrival([{ ...ride, endTime: "" }])).toEqual([25, 0]);
});

it("withholds the old end of a repaired final walk while keeping estimates before a ride", () => {
  const walk = { mode: "walking", startTime: at(20), endTime: at(25), durationSeconds: 2400 };
  const progress = {
    currentLegIndex: 1,
    phase: "walking",
    walkRevision: 1,
    repairedWalkLegIndex: 1,
  } as const;
  expect(arrival([ride, walk], [], progress)).toBeNull();
  expect(arrival([ride, walk, ride], [], progress)).toEqual([25, 0]);
  // An equal duration does not make the old clock times reliable after rerouting.
  expect(arrival([ride, { ...walk, durationSeconds: 300 }], [], progress)).toBeNull();
});

it("keeps a buffered final walk after repairing the access walk", () => {
  const walk = { mode: "walking", startTime: at(20), endTime: at(25), durationSeconds: 240 };
  const progress = {
    currentLegIndex: 2,
    phase: "walking",
    walkRevision: 1,
    repairedWalkLegIndex: 0,
  } as const;
  expect(arrival([walk, ride, walk], [], progress)).toEqual([25, 0]);
  expect(arrival([walk, ride, { ...walk, durationSeconds: undefined }], [], progress)).toEqual([
    25, 0,
  ]);
});

it("withholds the estimate for a cancelled ride only while the rider still needs it", () => {
  const cancelled = { ...ride, cancelled: true };
  const riding = { currentLegIndex: 1, phase: "riding" } as const;
  expect(arrival([cancelled, ride])).toBeNull();
  expect(arrival([ride, cancelled], [], riding)).toBeNull();
  expect(arrival([cancelled, ride], [], riding)).toEqual([25, 0]);
  expect(arrival([ride, { ...cancelled, interlineWithPrevious: true }])).toBeNull();
});

it("needs the boarding stop until on board and the alighting stop until off", () => {
  const leg = { ...ride, tripId: "s1", from: { stopId: "a" }, to: { stopId: "b" } };
  const skip = (id: string) => ({
    ...late,
    stops: late.stops.map((stop) => ({ ...stop, canceled: stop.stopId === id })),
  });
  const riding = { currentLegIndex: 0, phase: "riding" } as const;
  expect(arrival([leg], [skip("a")])).toBeNull();
  expect(arrival([leg], [skip("a")], riding)).toEqual([28, 3]);
  expect(arrival([leg], [skip("b")], riding)).toBeNull();
  expect(arrival([leg], [{ ...skip("b"), capturedAtMs: Date.parse(at(4)) }])).toBeNull();
  // A through train can skip the point where its number changes.
  const onward = { ...leg, tripId: "s2", interlineWithPrevious: true };
  expect(arrival([leg, onward], [skip("b"), { ...skip("a"), tripId: "s2", legIndex: 1 }])).toEqual([
    28, 3,
  ]);
});
