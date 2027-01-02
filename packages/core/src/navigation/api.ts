// The network surface a native navigation session is allowed to reach.
//
// Kept out of the headless navigation barrel on purpose. The barrel's promise is
// that everything in it runs in a background callback with no browser and no
// network; these functions need one, and a caller reaching for them should have
// to say so. `mobile:bundle:check` proves the resulting graph is still
// headless-safe.
export {
  ApiClient,
  type ApiClientConfig,
  ApiClientError,
  ApiRequestAbortedError,
  type ApiRequestOptions,
  apiClient,
  createApiClient,
  isApiClientError,
  isApiRequestAbortedError,
} from "../api/client";
export {
  nativeGeocodeResponseSchema,
  type TripProgress,
  type TripProgressUpdate,
} from "../api/contracts/native-client/schemas";
export { type FetchDirectionsParams, fetchDirections } from "../api/directions";
export { fetchCountry } from "../api/geocodeCountry";
export { fetchGeocode, type GeocodeParams } from "../api/geocoding";
export { fetchNavigationLandmarks } from "../api/navigationLandmarks";
export { fetchRoadAlerts, type RawRoadAlert } from "../api/roadAlerts";
export { fetchRoadConditionsWithStatus } from "../api/roadConditions";
export { fetchRouteMatchWindow } from "../api/routeAttributes";
export { serverNow } from "../api/serverClock";
export {
  fetchReferencedTransitPlan,
  fetchTransitPlan,
  fetchTransitStopArea,
  fetchVehicleJourney,
  refreshTransitItinerary,
  type TransitPlanParams,
  type TransitPlanQuery,
  type TransitReferenceParams,
  type TransitRefreshResult,
  type TransitStopAreaRequest,
  transitPlanQueryKey,
  type VehicleJourneyParams,
} from "../api/transit";
export { endSharedTrip, sendTripProgress } from "../api/tripProgress";
export {
  type BikeRoutingOptions,
  bicycleOptions,
  validBikeRoutingOptions,
} from "../routing/bicycleOptions";
export { createTravelPlanPort } from "../travel-plans/apiPort";
export { resolveSharedTravelPlan, TravelPlanResolutionError } from "../travel-plans/resolve";
// The capture builder travels with the fetches that feed it: a caller preparing
// a transit start needs both, and needing them together is the whole reason this
// module exists.
export {
  type BuildTransitPackageInput,
  type BuildTransitPackageResult,
  buildTransitNavigationPackage,
  transitItineraryFingerprint,
} from "./transitPackage";
export {
  type JourneyOccupancy,
  type JourneyStopLike,
  journeyOccupancy,
  journeyStopsWithContributors,
} from "./transitStops";
