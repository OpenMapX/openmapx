import {
  closesRoadForCars,
  effectStatusInForce,
  effectValidity,
  lifecycleInForce,
  type RoadConditionEffect,
  validityWindowHoldsAt,
} from "../road-conditions/roadConditionEffects";
import { isUnconfirmedCrowd, mayConcern, type Traveller } from "../road-conditions/travellerRules";
import type { RoadConditionEvent, RoadConditionValidity } from "../types/roadConditions";
import type { TravelMode } from "../types/routing";
import type { IncidentAlert } from "./incidentProjection";

/**
 * One thing a situation does to the traveller and the hours it does it in. Its
 * lifecycle was weighed when the answer came; the hours are for the trip to
 * judge, which outlasts the answer.
 */
export interface IncidentImpact {
  validity: Pick<RoadConditionValidity, "start" | "end" | "periods" | "exceptions">;
  closesRoad: boolean;
  delaySeconds?: number;
}

const TRAVELLERS: Partial<Record<TravelMode, Traveller>> = {
  motorcycle: "motorcycle",
  cycling: "bicycle",
  walking: "pedestrian",
};

/** Kinds that are a rule and nothing beside it: without one in force there is nothing to warn of. */
const RULES = new Set(["closure", "restriction"]);
/** What accompanies a rule without being one. */
const BESIDE_A_RULE = new Set<RoadConditionEffect["kind"]>(["detour", "advisory"]);

const isClosure = (effect: RoadConditionEffect) =>
  effect.kind === "closure" ||
  (effect.kind === "lane_restriction" && effect.vehicleImpact === "all_lanes_closed");

/** The effects a situation is named by: a closure by what it closes, not by the speed limit beside it. */
function namingEffects({ kind, effects }: RoadConditionEvent): RoadConditionEffect[] {
  if (!RULES.has(kind)) return effects;
  const closures = kind === "closure" ? effects.filter(isClosure) : [];
  if (closures.length > 0) return closures;
  const rules = effects.filter((effect) => !BESIDE_A_RULE.has(effect.kind));
  return rules.length > 0 ? rules : effects;
}

function windowOf({ start, end, periods, exceptions }: RoadConditionValidity) {
  return {
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(periods ? { periods } : {}),
    ...(exceptions ? { exceptions } : {}),
  };
}

/**
 * What a situation does to somebody travelling in `mode`, as far as its source
 * vouches for it at the wall clock `clock`. An accident or works are there
 * whatever they do to whom; a closure or a restriction is there only through
 * an effect that concerns the traveller. An unconfirmed report does nothing
 * that could be relied on, so it closes no road and causes no delay.
 */
export function incidentImpacts(
  event: RoadConditionEvent,
  mode: TravelMode,
  clock: Date,
): IncidentImpact[] {
  const traveller = TRAVELLERS[mode] ?? "car";
  const reported = isUnconfirmedCrowd(event);
  // Only a report whose evidence was weighed here may turn a trip around.
  const mayClose = event.origin !== "crowd" || event.evidence?.routingEligible === true;
  const impacts = namingEffects(event)
    .filter((effect) => mayConcern(effect, traveller) && effectStatusInForce(event, effect, clock))
    .map(
      (effect): IncidentImpact => ({
        validity: windowOf(effectValidity(event, effect)),
        closesRoad: mayClose && closesRoadForCars(effect),
        ...(!reported && effect.kind === "delay" && effect.delay?.unit === "s"
          ? { delaySeconds: effect.delay.value }
          : {}),
      }),
    );
  const standsAlone = !RULES.has(event.kind) || event.effects.length === 0;
  if (standsAlone && lifecycleInForce(event.validity, clock))
    impacts.push({ validity: windowOf(event.validity), closesRoad: false });
  // Announced for later without saying when: no hour can be taken for its beginning.
  return event.temporality === "scheduled"
    ? impacts.filter(({ validity }) => validity.start || validity.periods)
    : impacts;
}

/**
 * The alert as it is at an instant of this device's clock, or null when it is
 * nothing to warn of then: before or after the hours of everything it does to
 * the traveller, or past its deadline. Judge every alert by this whenever it is
 * spoken, shown or weighed; a trip outlives the answer it came with.
 */
export function incidentAt(alert: IncidentAlert, atMs: number): IncidentAlert | null {
  if (alert.expiresAtMs !== undefined && alert.expiresAtMs <= atMs) return null;
  if (!alert.impacts) return alert;
  const at = new Date(atMs);
  const held = alert.impacts.filter(({ validity }) => validityWindowHoldsAt(validity, at));
  if (held.length === 0) return null;
  const { delaySeconds: _before, ...rest } = alert;
  const delay = held.find(({ delaySeconds }) => delaySeconds !== undefined)?.delaySeconds;
  return {
    ...rest,
    closesRoad: held.some(({ closesRoad }) => closesRoad),
    ...(delay !== undefined ? { delaySeconds: delay } : {}),
  };
}
