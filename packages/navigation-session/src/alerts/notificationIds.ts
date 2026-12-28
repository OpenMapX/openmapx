/**
 * Stable identifiers for locally scheduled alerts.
 *
 * An identifier has to survive a process restart so the shell can reconcile what
 * it believes is scheduled against what the operating system actually holds:
 * otherwise a recovered session either duplicates its alerts or silently loses
 * them.
 *
 * It also has to carry nothing. Both platforms surface request identifiers to
 * debugging tools and, on Android, to anything reading the notification, so a
 * stop name or a cue embedded here would leak a route. The identifier is derived
 * from opaque ids by a hash, and the hash is one-way in the only sense that
 * matters: the name never enters it.
 */

/** Both platforms accept far longer, but a short fixed width keeps logs uniform. */
export const MAX_NOTIFICATION_ID_LENGTH = 48;

export type NotificationCategory = "alight" | "transfer" | "departure" | "critical";

/**
 * FNV-1a, 32-bit, run twice with different offsets.
 *
 * Not a security primitive and not claimed to be one. It exists to spread
 * inputs across the identifier space so two sessions do not collide. Nothing
 * secret is hashed, so collision resistance is the only property needed.
 */
function fnv1a(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0");
}

function digest(input: string): string {
  return `${fnv1a(input, 0x811c9dc5)}${fnv1a(input, 0x9e3779b9)}`;
}

/**
 * Derives the identifier for one alert.
 *
 * The same session, category and event always produce the same value, on both
 * platforms and across restarts.
 */
export function notificationIdFor(
  sessionId: string,
  category: NotificationCategory,
  eventKey: string,
): string {
  if (!sessionId || !eventKey) throw new Error("notification id needs a session and an event key");
  const id = `omx-${category}-${digest(`${sessionId}\u0000${category}\u0000${eventKey}`)}`;
  return id.slice(0, MAX_NOTIFICATION_ID_LENGTH);
}

/** Matches every identifier this module can produce, and nothing else. */
export const NOTIFICATION_ID_PATTERN = /^omx-(alight|transfer|departure|critical)-[0-9a-z]{14}$/;

export function isOpenMapXNotificationId(value: string): boolean {
  return NOTIFICATION_ID_PATTERN.test(value);
}
