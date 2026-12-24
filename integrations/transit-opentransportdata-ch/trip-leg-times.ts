import type { OjpTripLeg, OjpTripResult } from "@openmapx/mobility-formats";

export interface TimedOjpLeg {
  leg: OjpTripLeg;
  startTime: string;
  endTime: string;
}

type PartlyTimedOjpLeg = Pick<TimedOjpLeg, "leg"> & Partial<TimedOjpLeg>;

function shift(time: string, seconds: number): string {
  return new Date(Date.parse(time) + seconds * 1000).toISOString();
}

/** A time the supplier states, unless it cannot be read. */
function readable(time: string | undefined): string | undefined {
  return time && Number.isFinite(Date.parse(time)) ? time : undefined;
}

function legDuration(leg: OjpTripLeg): number | undefined {
  return leg.durationSeconds ?? leg.walkDurationSeconds;
}

/** What OJP says about a leg itself. Walks and transfers usually state a length only. */
function withStatedTimes(leg: OjpTripLeg): PartlyTimedOjpLeg {
  if (leg.kind === "timed") {
    return {
      leg,
      startTime:
        readable(leg.boardCall?.departureEstimated) ?? readable(leg.boardCall?.departureTimetabled),
      endTime:
        readable(leg.alightCall?.arrivalEstimated) ?? readable(leg.alightCall?.arrivalTimetabled),
    };
  }
  return {
    leg,
    startTime: readable(leg.timeWindowStart),
    // A window can be longer than the walk that has to fit into it.
    endTime: legDuration(leg) == null ? readable(leg.timeWindowEnd) : undefined,
  };
}

function isTimed(entry: PartlyTimedOjpLeg): entry is TimedOjpLeg {
  return Boolean(entry.startTime && entry.endTime);
}

/**
 * The legs of a trip, in order, each with a start and an end.
 *
 * OJP times the rides and gives walks and transfers a duration, so a walk is
 * placed right after the leg before it, and one that opens the trip at the
 * trip's start or, without that, right before the first ride. Null when the trip
 * states no time to place its legs by.
 */
export function timeTripLegs(trip: OjpTripResult): TimedOjpLeg[] | null {
  const entries = trip.legs.map(withStatedTimes);

  let previousEnd = readable(trip.startTime);
  for (const entry of entries) {
    entry.startTime ??= previousEnd;
    const duration = legDuration(entry.leg);
    if (entry.startTime && duration != null) entry.endTime ??= shift(entry.startTime, duration);
    previousEnd = entry.endTime;
  }

  let nextStart = readable(trip.endTime);
  for (const entry of entries.toReversed()) {
    entry.endTime ??= nextStart ?? entry.startTime;
    if (entry.endTime) entry.startTime ??= shift(entry.endTime, -(legDuration(entry.leg) ?? 0));
    nextStart = entry.startTime;
  }

  return entries.every(isTimed) ? entries : null;
}
