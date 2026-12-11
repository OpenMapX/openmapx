/** Shared by endpoint health resolution and the client; safe in browser bundles. */
const unavailableUntil = new Map<string, number>();
export function markOsmQueryEngineUnavailable(serviceId: string): void {
  unavailableUntil.set(serviceId, Date.now() + 60_000);
}
export function isOsmQueryEngineCoolingDown(serviceId: string): boolean {
  const until = unavailableUntil.get(serviceId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  unavailableUntil.delete(serviceId);
  return false;
}
