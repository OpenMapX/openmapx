import type { ConditionsStatus } from "@openmapx/core/api-contracts";

type Feed = ConditionsStatus["feeds"][number];

/** The service keeps back the feed's polls, for a reason it names beside it. */
export const isHeld = (feed: Feed) => feed.data?.lastOutcome === "held";

/** The process that should work for the feed is not there, or cannot. */
export const withoutProcess = ({ adoption }: Feed) =>
  adoption === "absent" || adoption === "refused";

/** A selected feed that nothing is fetched for. */
export const standsStill = (feed: Feed) =>
  !feed.approved ||
  !!feed.blocked ||
  !!feed.waiting ||
  !!feed.problem ||
  withoutProcess(feed) ||
  isHeld(feed);

/** The reasons of a held poll that pass without anybody doing anything. */
const PASSES: ReadonlySet<string> = new Set(["rollups", "trial", "interval", "interrupted"]);
export const passesByItself = (feed: Feed) =>
  feed.approved && isHeld(feed) && PASSES.has(feed.data?.held?.reason ?? "");

/** One that stands still and goes on only if somebody does something, whoever stopped it. */
export const needsSomebody = (feed: Feed) =>
  standsStill(feed) &&
  !(
    passesByItself(feed) &&
    !feed.blocked &&
    !feed.waiting &&
    !feed.problem &&
    !withoutProcess(feed)
  );

/** The same without the administrator having decided so. */
export const needsAttention = (feed: Feed) =>
  needsSomebody(feed) &&
  !feed.denied &&
  feed.blocked !== "paused" &&
  feed.blocked !== "unused" &&
  feed.blocked !== "received";

/** How current what is stored of a feed is, as far as anybody can say. */
export type Currency = "current" | "expired" | "never" | "on_demand" | "unknown";
export function currencyOf({
  data,
  accessMode,
  blocked,
}: Pick<Feed, "data" | "accessMode" | "blocked">): Currency {
  // A past local poll tells us nothing about the data a peer supplies.
  if (blocked === "received") return "unknown";
  // It is asked when a read needs it: as old as the last one, which is no fault.
  if (accessMode === "on_demand") return "on_demand";
  if (!data) return "never";
  if (!data.freshUntil) return "unknown";
  return Date.parse(data.freshUntil) > Date.now() ? "current" : "expired";
}

/** How many feeds stand each way, in the given order, without those nobody stands. */
export function countBy<Key extends string>(
  feeds: readonly Feed[],
  keys: readonly Key[],
  keyOf: (feed: Feed) => Key,
): [key: Key, count: number][] {
  return keys.flatMap((key) => {
    const count = feeds.filter((feed) => keyOf(feed) === key).length;
    return count > 0 ? [[key, count] as [Key, number]] : [];
  });
}
