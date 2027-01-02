import { type IncidentAlert, useNavigationStore, useUnexpired } from "@openmapx/core";

const NONE: readonly IncidentAlert[] = [];
const deadlineOf = ({ expiresAtMs }: IncidentAlert) => expiresAtMs;
// The trip keeps deadlines by this device's clock.
const now = () => Date.now();

/** The trip's incidents, each until its deadline, also while no new position or answer comes. */
export function useRouteIncidents(): readonly IncidentAlert[] {
  return useUnexpired(useNavigationStore((s) => s.routeIncidents) ?? NONE, deadlineOf, now);
}
