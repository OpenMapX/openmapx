import type { Leg } from "@motis-project/motis-client";
import { decodePolyline } from "@openmapx/core";
import {
  bearingBetween,
  cumulativeDistances,
  positionAt,
  turnBetween,
} from "@openmapx/core/navigation";
import type { TransitStep } from "@openmapx/mobility-core/transit";

/** Distance over which a heading is measured, so a kerb or a short crossing is no turn. */
const HEADING_SPAN_M = 10;
/** A way that bends less carries straight on. */
const MIN_TURN_DEG = 35;
/** A shorter stretch straight ahead belongs to the one before it, whatever its name. */
const SHORT_STRETCH_M = 25;

function turnInstruction(turn: number): string {
  const angle = Math.abs(turn);
  const side = turn < 0 ? "LEFT" : "RIGHT";
  if (angle < MIN_TURN_DEG) return "CONTINUE";
  if (angle < 60) return `SLIGHTLY_${side}`;
  if (angle < 135) return side;
  if (angle < 165) return `HARD_${side}`;
  return `UTURN_${side}`;
}

/**
 * The turn into each step in degrees, right is positive. A corner that several
 * steps meet at counts once, where it is sharpest.
 */
function turnsInto(lines: [number, number][][]): number[] {
  const path = lines.flat();
  const along = cumulativeDistances(path);
  const length = along.at(-1) ?? 0;
  const point = (metres: number) => positionAt(path, along, metres).point;
  let vertex = 0;
  const joints = lines.map((line) => {
    const at = along[vertex] ?? length;
    vertex += line.length;
    if (at < 1 || length - at < 1) return { at, turn: 0 };
    const before = bearingBetween(point(at - HEADING_SPAN_M), point(at));
    const after = bearingBetween(point(at), point(at + HEADING_SPAN_M));
    return { at, turn: turnBetween(before, after) };
  });
  return joints.map(({ at, turn }, index) => {
    const sharperNearby = joints.some(
      (other, otherIndex) =>
        Math.abs(other.at - at) < HEADING_SPAN_M &&
        other.turn * turn > 0 &&
        (Math.abs(other.turn) > Math.abs(turn) || (other.turn === turn && otherIndex < index)),
    );
    return sharperNearby ? 0 : turn;
  });
}

function joinSteps(
  steps: TransitStep[],
  carriesOn: (previous: TransitStep, step: TransitStep) => boolean,
): TransitStep[] {
  const joined: TransitStep[] = [];
  for (const step of steps) {
    const previous = joined.at(-1);
    if (
      !previous ||
      previous.stairs !== step.stairs ||
      previous.elevator !== step.elevator ||
      previous.accessRestriction !== step.accessRestriction ||
      !(
        step.stairs ||
        step.elevator ||
        (step.instruction === "CONTINUE" && carriesOn(previous, step))
      )
    ) {
      joined.push(step);
      continue;
    }
    joined[joined.length - 1] = {
      ...previous,
      streetName: previous.streetName ?? step.streetName,
      coordinates: [...(previous.coordinates ?? []), ...(step.coordinates ?? [])],
      toLevel: step.toLevel,
      distanceMeters: previous.distanceMeters + step.distanceMeters,
      ascentMeters: (previous.ascentMeters ?? 0) + (step.ascentMeters ?? 0),
      descentMeters: (previous.descentMeters ?? 0) + (step.descentMeters ?? 0),
    };
  }
  return joined;
}

/**
 * The directions of a leg on foot, by bike or by car. MOTIS sends a step for
 * every piece of its map, often a few metres long, and calls each one
 * "continue". The turns come from the line instead, and what lies between two
 * of them becomes one step.
 */
export function streetSteps(leg: Pick<Leg, "mode" | "steps">): TransitStep[] | undefined {
  const steps = leg.steps;
  if (!steps) return undefined;
  const lines = steps.map(({ polyline }) =>
    polyline?.points ? decodePolyline(polyline.points, polyline.precision ?? 6) : [],
  );
  const turns = turnsInto(lines);
  const start = leg.mode === "WALK" ? "DEPART" : "CONTINUE";
  const pieces = steps.map((step, index): TransitStep => {
    const direction = index === 0 ? start : turnInstruction(turns[index] ?? 0);
    return {
      instruction: step.relativeDirection === "CONTINUE" ? direction : step.relativeDirection,
      streetName: step.streetName || undefined,
      coordinates: lines[index]?.length ? lines[index] : undefined,
      fromLevel: step.fromLevel,
      toLevel: step.toLevel,
      distanceMeters: step.distance,
      stairs: step.relativeDirection === "STAIRS",
      elevator: step.relativeDirection === "ELEVATOR",
      accessibility: step.accessRestriction ? "restricted" : "unknown",
      accessRestriction: step.accessRestriction,
      ascentMeters: step.elevationUp,
      descentMeters: step.elevationDown,
    };
  });
  const stretches = joinSteps(pieces, (previous, step) => previous.streetName === step.streetName);
  return joinSteps(
    stretches,
    (previous, step) =>
      previous.streetName === step.streetName ||
      step.distanceMeters < SHORT_STRETCH_M ||
      (!previous.streetName && previous.distanceMeters < SHORT_STRETCH_M),
  );
}
