/**
 * Shared by endpoint health resolution and the client; safe in browser bundles.
 * `utils/platform-endpoints.ts` imports this module, so it imports nothing.
 */
const COOLDOWN_MS = 60_000;
const unavailableUntil = new Map<string, number>();

/** Match the actual destination, including operator overrides and absolute DNS names. */
export function publicOverpassHost(url: string): string | null {
  const host = URL.parse(url)?.hostname.toLowerCase().replace(/\.+$/, "");
  return host &&
    ["overpass-api.de", "overpass.kumi.systems", "private.coffee"].some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    )
    ? host
    : null;
}

function cooldownKey(serviceId: string, url: string): string {
  return `${serviceId}\0${url}`;
}

export function markOsmQueryEngineUnavailable(serviceId: string, url: string): void {
  const now = Date.now();
  // Retired URLs may never be looked up again.
  for (const [key, until] of unavailableUntil) if (until <= now) unavailableUntil.delete(key);
  unavailableUntil.set(cooldownKey(serviceId, url), now + COOLDOWN_MS);
}
export function isOsmQueryEngineCoolingDown(serviceId: string, url: string): boolean {
  return (unavailableUntil.get(cooldownKey(serviceId, url)) ?? 0) > Date.now();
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
  | "redirect"
  | "outside-coverage"
  | "partial-coverage";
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
