import type { RoadConditionEvent } from "../types/roadConditions";

/**
 * The instant, on the server's clock, from which a situation may no longer be
 * shown or used: its source's permission or confirmation ends there, and only
 * another answer can renew it. Undefined when none is stated.
 */
export function roadConditionDeadline({
  expiresAt,
}: Pick<RoadConditionEvent, "expiresAt">): number | undefined {
  const deadlineMs = Date.parse(expiresAt ?? "");
  return Number.isFinite(deadlineMs) ? deadlineMs : undefined;
}

/** Whether a situation's deadline has passed at `atMs` on the server's clock (`serverNow()`). */
export function roadConditionExpired(
  event: Pick<RoadConditionEvent, "expiresAt">,
  atMs: number,
): boolean {
  const deadlineMs = roadConditionDeadline(event);
  return deadlineMs !== undefined && deadlineMs <= atMs;
}
