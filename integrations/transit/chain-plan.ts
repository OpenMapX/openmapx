import type { ChainedTripPlan, ChainedTripSegment, ChainPlanWarning } from "@openmapx/core";
import {
  arrivalBefore,
  departureAfter,
  fidelityFor,
  itemAt,
  onwardAccessModes,
  planScheduledTrip,
  requiredTemporalSemantics,
  resolveScheduleConstraints,
  type ScheduleAnchor,
  type TemporalCapabilities,
  type TripSchedule,
  type WaypointSchedule,
  worstSupport,
} from "@openmapx/core";
import type { TripPlanRequest } from "@openmapx/integration-framework";
import {
  contributorsForField,
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type { TripItinerary, TripPlan } from "@openmapx/mobility-core/transit";
import { captureTransitContributors } from "@openmapx/mobility-core/transit-contributors";
import { composeBackwardTransitSchedule } from "./backward-chain-schedule.js";

export class TransitChainUnavailableError extends Error {}

export interface PlanTransitChainArgs {
  waypoints: { lat: number; lng: number }[];
  schedules: (WaypointSchedule | null)[];
  anchor: ScheduleAnchor;
  /** Everything the caller wants on every segment: modes, wheelchair, buffers. */
  baseRequest: Omit<TripPlanRequest, "from" | "to" | "departureTime" | "arrivalTime">;
  planTrip: (request: TripPlanRequest) => Promise<MobilityResult<TripPlan | null>>;
  capabilities: TemporalCapabilities;
  numItinerariesPerSegment?: number;
}

/**
 * Pick the itinerary to ride for one segment. Providers already order their
 * results best-first, so the first option wins unless a deadline rules it out;
 * when nothing meets the deadline the earliest arrival is the least-bad answer
 * and the caller reports the shortfall as a violation.
 */
export function selectItinerary(
  itineraries: TripItinerary[],
  deadlineMs: number | null,
): TripItinerary | null {
  const [first] = itineraries;
  if (!first) return null;
  if (deadlineMs === null) return first;
  const inTime = itineraries.find((option) => Date.parse(option.endTime) <= deadlineMs);
  if (inTime) return inTime;
  return itineraries.reduce((earliest, option) =>
    Date.parse(option.endTime) < Date.parse(earliest.endTime) ? option : earliest,
  );
}

/** Realtime arrival minus scheduled arrival, from the last leg that reports both. */
function arrivalDelaySeconds(itinerary: TripItinerary): number {
  for (const leg of [...itinerary.legs].reverse()) {
    if (leg.scheduledEndTime === undefined) continue;
    return Math.round((Date.parse(leg.endTime) - Date.parse(leg.scheduledEndTime)) / 1000);
  }
  return 0;
}

export async function planTransitChain(args: PlanTransitChainArgs): Promise<ChainedTripPlan> {
  const resolved = resolveScheduleConstraints({
    waypoints: args.waypoints.map((point, index) => ({
      coords: [point.lng, point.lat] as [number, number],
      schedule: args.schedules[index] ?? undefined,
    })),
    anchor: args.anchor,
    anchorInstantMs:
      args.anchor.kind !== "now" && /(?:Z|[+-]\d{2}:\d{2})$/.test(args.anchor.wallClock)
        ? Date.parse(args.anchor.wallClock)
        : undefined,
  });

  const finalStop = resolved.stops.at(-1);
  if (resolved.stops.length < 2 || !finalStop) {
    throw new Error("Transit chains require at least two stops");
  }

  const level = worstSupport(
    requiredTemporalSemantics(resolved).map((semantic) => args.capabilities[semantic]),
  );
  const warnings: ChainPlanWarning[] = [];
  const segments: (ChainedTripSegment | undefined)[] = new Array(
    Math.max(0, args.waypoints.length - 1),
  ).fill(undefined);
  let provider: string | undefined;
  let partial = false;

  const runSegment = async (
    segmentIndex: number,
    instantMs: number,
    pinArrival: boolean,
  ): Promise<ChainedTripSegment | null> => {
    const from = itemAt(args.waypoints, segmentIndex, "segment start waypoint");
    const to = itemAt(args.waypoints, segmentIndex + 1, "segment end waypoint");
    const access = segmentIndex > 0 ? onwardAccessModes(args.baseRequest) : args.baseRequest;
    const request: TripPlanRequest = {
      ...args.baseRequest,
      preTransitModes: access.preTransitModes,
      // Two stops can be so close that walking is the only connection.
      directModes: access.directModes ?? ["WALK"],
      from,
      to,
      ...(pinArrival
        ? { arrivalTime: new Date(instantMs).toISOString() }
        : { departureTime: new Date(instantMs).toISOString() }),
      ...(args.numItinerariesPerSegment ? { numItineraries: args.numItinerariesPerSegment } : {}),
    };

    const result = await args.planTrip(request);
    if (!result.data) throw new TransitChainUnavailableError();
    provider ??= result.data.provider;
    partial ||= result.freshness.isPartial === true;
    const options = captureTransitContributors(result.data.itineraries, result.attributions);
    const itineraries = pinArrival
      ? options.filter((option) => {
          const start = Date.parse(option.startTime);
          const end = Date.parse(option.endTime);
          return Number.isFinite(start) && Number.isFinite(end) && end >= start;
        })
      : options;
    const deadline = pinArrival
      ? instantMs
      : itemAt(resolved.stops, segmentIndex + 1, "resolved stop").latestArrivalMs;
    const chosen = selectItinerary(itineraries, deadline);
    // No connection is an answer: the walk reports the segment unreachable.
    // A planner failure rejects instead and fails the chain.
    if (!chosen) {
      warnings.push({ kind: "no-connection", segmentIndex });
      return null;
    }

    if (chosen.legs.some((leg) => leg.cancelled)) {
      warnings.push({ kind: "cancelled-leg", segmentIndex });
    }
    if (chosen.invalidRequirements && chosen.invalidRequirements.length > 0) {
      warnings.push({
        kind: "unmet-requirement",
        segmentIndex,
        requirements: chosen.invalidRequirements,
      });
    }

    const startMs = Date.parse(chosen.startTime);
    const boardingWaitSeconds = pinArrival
      ? 0
      : Math.max(0, Math.round((startMs - instantMs) / 1000));

    const segment: ChainedTripSegment = {
      contributors: snapshotContributors(chosen.contributors ?? []),
      fieldContributors: {
        itinerary: snapshotContributors(chosen.contributors ?? []),
        boardingWaitSeconds: contributorsForField(chosen, "startTime"),
        delaySeconds: (() => {
          const arrival = [...chosen.legs]
            .reverse()
            .find((leg) => leg.scheduledEndTime !== undefined);
          return arrival
            ? snapshotContributors(
                contributorsForField(arrival, "endTime"),
                contributorsForField(arrival, "scheduledEndTime"),
              )
            : [];
        })(),
      },
      fromIndex: segmentIndex,
      toIndex: segmentIndex + 1,
      itinerary: chosen,
      alternatives: itineraries.filter((option) => option !== chosen),
      boardingWaitSeconds,
      delaySeconds: arrivalDelaySeconds(chosen),
    };
    segments[segmentIndex] = segment;
    return segment;
  };

  let schedule: TripSchedule;
  if (resolved.direction === "backward") {
    let deadline = Math.min(resolved.anchorMs, finalStop.latestArrivalMs ?? resolved.anchorMs);
    const violations = [...resolved.violations];
    for (let index = resolved.stops.length - 2; index >= 0; index -= 1) {
      const segment = await runSegment(index, deadline, true);
      if (!segment) {
        violations.push({ kind: "unreachable", fromIndex: index, toIndex: index + 1 });
        break;
      }
      deadline = arrivalBefore(
        itemAt(resolved.stops, index, "resolved stop"),
        Date.parse(segment.itinerary.startTime),
      );
    }
    const retained = segments.filter(
      (segment): segment is ChainedTripSegment => segment !== undefined,
    );
    for (const [index, segment] of retained.entries()) {
      const previous = retained[index - 1];
      if (!previous) continue;
      const ready = departureAfter(
        itemAt(resolved.stops, segment.fromIndex, "resolved stop"),
        Date.parse(previous.itinerary.endTime),
      );
      segment.boardingWaitSeconds = Math.max(
        0,
        Math.round((Date.parse(segment.itinerary.startTime) - ready) / 1000),
      );
    }
    schedule = composeBackwardTransitSchedule({ resolved, segments: retained, violations });
  } else {
    const planned = await planScheduledTrip({
      resolved,
      forward: async (segmentIndex, departureMs) => {
        const segment = await runSegment(segmentIndex, departureMs, false);
        if (!segment) return null;
        // Forward cost still includes waiting from the requested departure.
        return {
          seconds: Math.round((Date.parse(segment.itinerary.endTime) - departureMs) / 1000),
          payload: segment,
        };
      },
      providerId: provider,
    });
    schedule = planned.schedule;
  }

  const solved = segments.filter((segment): segment is ChainedTripSegment => segment !== undefined);

  // Waiting depends on both the selected departure and the prior selected arrival.
  // Alternatives are retained separately and never certify the selected chain.
  for (const [index, segment] of solved.entries()) {
    const previous = solved[index - 1];
    const boardingWaitSeconds = snapshotContributors(
      contributorsForField(segment.itinerary, "startTime"),
      previous ? contributorsForField(previous.itinerary, "endTime") : [],
    );
    segment.fieldContributors = { ...segment.fieldContributors, boardingWaitSeconds };
    segment.contributors = snapshotContributors(
      segment.itinerary.contributors ?? [],
      boardingWaitSeconds,
      segment.fieldContributors.delaySeconds ?? [],
    );
  }

  // Guard the composed chain rather than trusting the provider: an itinerary
  // that starts before the previous segment lands is a real missed connection,
  // whatever departure time it was asked for.
  for (const [index, current] of solved.entries()) {
    const next = solved[index + 1];
    if (!next) continue;
    const lands = Date.parse(current.itinerary.endTime);
    const leaves = Date.parse(next.itinerary.startTime);
    if (leaves < lands) {
      warnings.push({
        kind: "missed-connection",
        afterSegmentIndex: current.fromIndex,
        overlapSeconds: Math.round((lands - leaves) / 1000),
      });
    }
  }

  return {
    contributors: contributorsForRecords(solved),
    fieldContributors: {
      schedule: snapshotContributors(
        ...solved.flatMap((segment) => [
          contributorsForField(segment.itinerary, "startTime"),
          contributorsForField(segment.itinerary, "endTime"),
        ]),
      ),
    },
    ...(partial ? { partial: "area" as const } : {}),
    segments: solved,
    schedule,
    fidelity: fidelityFor(level),
    warnings,
    ...(provider ? { provider } : {}),
  };
}
