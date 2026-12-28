import {
  PANEL,
  transitPlanningCapabilitiesQueryOptions,
  transitPlanQueryKey,
  useDirectionsStore,
  useSidebarStore,
} from "@openmapx/core";
import {
  createTravelPlanPort,
  resolveSharedTravelPlan,
  TravelPlanResolutionError,
} from "@openmapx/core/navigation/api";
import type { QueryClient } from "@tanstack/react-query";
import { transitPlanningMetadata } from "./useTransitPlanRequest";

type ResolvedTrip = Awaited<ReturnType<typeof resolveSharedTravelPlan>>;

/** Finds a shared connection in the timetable. Check `signal` again before opening the result. */
export async function findSharedTrip(
  plan: Parameters<typeof resolveSharedTravelPlan>[0],
  queryClient: QueryClient,
  signal: AbortSignal,
): Promise<ResolvedTrip> {
  const capabilities = await queryClient.ensureQueryData(transitPlanningCapabilitiesQueryOptions());
  const { wheelchairRequired, requireBikeTransport } = useDirectionsStore.getState();
  const trip = await resolveSharedTravelPlan(plan, createTravelPlanPort(), signal, {
    wheelchairRequired,
    requireBikeTransport,
    bikeHillPreference: "default",
    capabilityEpoch: transitPlanningMetadata(capabilities)?.datasetEpoch || undefined,
  });
  await queryClient.cancelQueries({ queryKey: transitPlanQueryKey(trip.query), exact: true });
  return trip;
}

/** Shows a found connection in the directions panel. */
export function openSharedTrip(trip: ResolvedTrip, queryClient: QueryClient): void {
  queryClient.setQueryData(transitPlanQueryKey(trip.query), trip.plan);
  if (!useDirectionsStore.getState().openTransitSelection(trip))
    throw new TravelPlanResolutionError("unavailable");
  useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
}
