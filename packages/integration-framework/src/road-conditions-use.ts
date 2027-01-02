import type { BBox, DataSourcePartialReason, RoadConditionEvent } from "@openmapx/core";
import type {
  RoadConditionsProvider,
  RoadConditionsQuery,
  RoadConditionUse,
} from "./contracts/road-conditions-provider.js";

/**
 * A provider's situations for one use, and whether some may be missing. A
 * provider that tells no uses apart permits them all with what it returns.
 */
export async function roadConditionsFor(
  provider: Pick<RoadConditionsProvider, "getEvents" | "getEventsFor">,
  use: RoadConditionUse,
  bbox: BBox,
  query?: RoadConditionsQuery,
): Promise<{ events: RoadConditionEvent[]; partial?: DataSourcePartialReason }> {
  return provider.getEventsFor
    ? provider.getEventsFor(use, bbox, query)
    : { events: await provider.getEvents(bbox, query) };
}
