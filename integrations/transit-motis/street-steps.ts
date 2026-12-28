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
 * The turn into each step in degrees, right is positive. Turns to the same side
 * within a few metres are one corner: it counts where it is sharpest, with the
 * whole change of heading from before the first to after the last.
 */
function turnsInto(lines: [number, number][][]): number[] {
  const path = lines.flat();
  const along = cumulativeDistances(path);
  const length = along.at(-1) ?? 0;
  const point = (metres: number) => positionAt(path, along, metres).point;
  const headingBefore = (at: number) => bearingBetween(point(at - HEADING_SPAN_M), point(at));
  const headingAfter = (at: number) => bearingBetween(point(at), point(at + HEADING_SPAN_M));
  const turns = lines.map(() => 0);
  let vertex = 0;
  let corner: { before: number; at: number; sharpest: number; index: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const at = along[vertex] ?? length;
    vertex += line.length;
    if (at < 1 || length - at < 1) continue;
    const turn = turnBetween(headingBefore(at), headingAfter(at));
    if (Math.abs(turn) < MIN_TURN_DEG) continue;
    if (!corner || at - corner.at >= HEADING_SPAN_M || corner.sharpest * turn < 0) {
      corner = { before: headingBefore(at), at, sharpest: turn, index };
      turns[index] = turn;
      continue;
    }
    turns[corner.index] = 0;
    corner.at = at;
    if (Math.abs(turn) > Math.abs(corner.sharpest) + 1) {
      corner.sharpest = turn;
      corner.index = index;
    }
    const whole = turnBetween(corner.before, headingAfter(at));
    // More than half a circle reads as a turn to the other side.
    turns[corner.index] = whole * turn > 0 ? whole : 180 * Math.sign(turn);
  }
  return turns;
}

const climb = (step: TransitStep) => Math.sign((step.toLevel ?? 0) - (step.fromLevel ?? 0));

/** Whether a step on the same stairs, lift or street goes on from the previous one. */
function sameWay(previous: TransitStep, step: TransitStep): boolean {
  if (
    previous.stairs !== step.stairs ||
    previous.elevator !== step.elevator ||
    previous.accessRestriction !== step.accessRestriction
  ) {
    return false;
  }
  return step.stairs || step.elevator
    ? climb(previous) === climb(step)
    : step.instruction === "CONTINUE";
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
      !sameWay(previous, step) ||
      !(step.stairs || step.elevator || carriesOn(previous, step))
    ) {
      joined.push({ ...step, coordinates: step.coordinates && [...step.coordinates] });
      continue;
    }
    previous.streetName ??= step.streetName;
    if (step.coordinates) previous.coordinates?.push(...step.coordinates);
    else previous.coordinates = undefined;
    previous.toLevel = step.toLevel;
    previous.distanceMeters += step.distanceMeters;
    previous.ascentMeters = (previous.ascentMeters ?? 0) + (step.ascentMeters ?? 0);
    previous.descentMeters = (previous.descentMeters ?? 0) + (step.descentMeters ?? 0);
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
