/**
 * Shared by endpoint health resolution and the client; safe in browser bundles.
 * `utils/platform-endpoints.ts` imports this module, so it imports nothing.
 */
const COOLDOWN_MS = 60_000;
const unavailableUntil = new Map<string, number>();
export function markOsmQueryEngineUnavailable(serviceId: string): void {
  unavailableUntil.set(serviceId, Date.now() + COOLDOWN_MS);
}
export function isOsmQueryEngineCoolingDown(serviceId: string): boolean {
  const until = unavailableUntil.get(serviceId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  unavailableUntil.delete(serviceId);
  return false;
}
/** Tests only: forget every cooldown. */
export function clearOsmQueryEngineCooldowns(): void {
  unavailableUntil.clear();
}

export type OverpassFallbackReason =
  | "unavailable"
  | "rate-limited"
  | "unsupported-query"
  | "cooldown"
  | "redirect";
type FallbackReporter = (from: string, to: string, reason: OverpassFallbackReason) => void;
let reporter: FallbackReporter | undefined;
/** The API installs one that logs and counts each hop; no query text reaches it. */
export function setOverpassFallbackReporter(next?: FallbackReporter): void {
  reporter = next;
}
export function reportOverpassFallback(
  from: string,
  to: string,
  reason: OverpassFallbackReason,
): void {
  try {
    reporter?.(from, to, reason);
  } catch {
    // Reporting is a side channel: a failing reporter must not stop the query.
  }
}
