import type { ConditionsStatus } from "@openmapx/core/api-contracts";

type Feed = ConditionsStatus["feeds"][number];

/** The service has no room for what the feed would bring. */
export const noRoom = (feed: Feed) => feed.data?.lastOutcome === "held";

/** A selected feed that nothing is fetched for. */
export const standsStill = (feed: Feed) =>
  !feed.approved || !!feed.blocked || !!feed.waiting || !!feed.problem || noRoom(feed);

/** One that stands still without the administrator having decided so. */
export const needsAttention = (feed: Feed) =>
  standsStill(feed) && feed.blocked !== "paused" && feed.blocked !== "unused";
