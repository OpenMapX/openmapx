import type { RoadConditionEvent } from "../types/roadConditions";
import type { RoadConditionEffect, VehicleApplicability } from "./roadConditionEffects";

/** Who travels, as the vehicle rules of a situation see them. */
export type Traveller = "car" | "motorcycle" | "bicycle" | "pedestrian";

/** The vehicle classes a rule can name that take a traveller in. */
const NAMED_BY: Readonly<Record<Traveller, ReadonlySet<string>>> = {
  car: new Set(["car", "motor_vehicle"]),
  motorcycle: new Set(["motorcycle", "motor_vehicle"]),
  bicycle: new Set(["bicycle"]),
  pedestrian: new Set(["pedestrian"]),
};

/**
 * The largest a vehicle driven as a car gets, a camper van included, in
 * kilograms and metres. A limit at or above it binds lorries and special
 * transports alone.
 */
const LARGEST_CAR: Readonly<Record<string, number>> = {
  gross_weight: 3_500,
  laden_weight: 3_500,
  axle_load: 2_000,
  height: 3.5,
  width: 2.55,
  length: 7.5,
};
const BASE_UNITS: Readonly<Record<string, number>> = { kg: 1, t: 1_000, m: 1, cm: 0.01 };

/** Whether a car may be larger than a limit; true where the limit cannot be compared. */
function mayExceed(dimension: string, { value, unit }: { value: number; unit: string }): boolean {
  const largest = LARGEST_CAR[dimension];
  const factor = BASE_UNITS[unit];
  return largest === undefined || factor === undefined || value * factor < largest;
}

type Selector = NonNullable<VehicleApplicability["include"]>[number];

const maySelect = (traveller: Traveller) => (selector: Selector) =>
  (selector.class === undefined || NAMED_BY[traveller].has(selector.class)) &&
  selector.hazmat === undefined &&
  (selector.when ?? []).every(
    ({ dimension, operator, value }) =>
      (operator !== "gt" && operator !== "gte") || mayExceed(dimension, value),
  );

const excepts = (traveller: Traveller) => (selector: Selector) =>
  selector.class !== undefined &&
  NAMED_BY[traveller].has(selector.class) &&
  Object.keys(selector).every((key) => key === "class" || key === "raw");

/** The closure scopes that are no part of the road, and whom each one concerns. */
const BESIDE_THE_ROAD: Readonly<Record<string, Traveller | null>> = {
  sidewalk: "pedestrian",
  cycleway: "bicycle",
  rest_area: null,
  facility: null,
};

/**
 * Whether an effect may concern a traveller. Only what its source says decides
 * against it: a rule that names other vehicles, a limit no car reaches, a closed
 * lay-by. A rule whose vehicles are not stated may concern anybody.
 */
export function mayConcern(effect: RoadConditionEffect, traveller: Traveller): boolean {
  if (effect.kind === "hazmat") return false;
  if (effect.kind === "dimension_limit" && !mayExceed(effect.dimension, effect.value)) return false;
  if (effect.kind === "closure" && Object.hasOwn(BESIDE_THE_ROAD, effect.scope))
    return BESIDE_THE_ROAD[effect.scope] === traveller;
  const { kind, include, except } = effect.applicability;
  if (except?.some(excepts(traveller))) return false;
  return kind !== "classes" || !include || include.some(maySelect(traveller));
}

/**
 * Whether a situation is an unconfirmed crowd report: one a user sent and no
 * official source resolved. It is shown and announced as a report, never as a
 * fact.
 */
export function isUnconfirmedCrowd(
  event: Pick<RoadConditionEvent, "origin" | "evidence">,
): boolean {
  return event.origin === "crowd" && event.evidence?.state !== "externally_resolved";
}
