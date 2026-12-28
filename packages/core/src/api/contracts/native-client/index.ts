import { json } from "../../../services/data-manager/contracts/common";
import type { ApiOperation } from "../operation";
import * as s from "./schemas";

export {
  isSupportedMobileProtocol,
  MOBILE_PROTOCOL_HEADER,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
  MOBILE_PROTOCOL_UNSUPPORTED,
} from "../../../navigation/mobileProtocol";
export * from "./schemas";

const errors = {
  400: json(s.nativeErrorSchema),
  426: json(s.mobileProtocolUnsupportedSchema),
  429: json(s.nativeErrorSchema),
  500: json(s.nativeErrorSchema),
  502: json(s.nativeErrorSchema),
  503: json(s.nativeErrorSchema),
};

/**
 * The API operations a trip calls. The installed app makes these calls without
 * a WebView: from CarPlay and Android Auto, and from the headless navigation
 * task. A store binary keeps calling them for as long as it stays installed, so
 * they are versioned by `MOBILE_PROTOCOL_MAX` and every request of the app names
 * that version in `MOBILE_PROTOCOL_HEADER`. What may change without raising the
 * protocol is said beside its constants.
 */
export const nativeClientOperations = {
  geocode: {
    method: "GET",
    path: "/api/integrations/geocoding/geocode",
    auth: "public",
    request: { query: s.nativeGeocodeQuerySchema },
    responses: { ...errors, 200: json(s.nativeGeocodeResponseSchema) },
  },
  directions: {
    method: "GET",
    path: "/api/integrations/routing/directions",
    auth: "public",
    request: { query: s.nativeDirectionsQuerySchema },
    responses: {
      ...errors,
      404: json(s.nativeErrorSchema),
      200: json(s.nativeDirectionsResponseSchema),
    },
  },
  matchRoute: {
    method: "POST",
    path: "/api/integrations/routing/match",
    auth: "public",
    request: { body: s.nativeRouteMatchBodySchema },
    responses: { ...errors, 200: json(s.nativeRouteMatchResponseSchema) },
  },
  navigationLandmarks: {
    method: "POST",
    path: "/api/integrations/routing/navigation/landmarks",
    auth: "public",
    request: { body: s.nativeNavigationLandmarksBodySchema },
    responses: { ...errors, 200: json(s.nativeNavigationLandmarksResponseSchema) },
  },
  roadConditions: {
    method: "GET",
    path: "/api/integrations/road-conditions/events",
    auth: "public",
    request: { query: s.nativeRoadConditionsQuerySchema },
    responses: {
      ...errors,
      404: json(s.nativeErrorSchema),
      200: json(s.nativeRoadConditionsResponseSchema),
    },
  },
  navigationAlerts: {
    method: "GET",
    path: "/api/integrations/routing/navigation/alerts",
    auth: "public",
    request: { query: s.nativeNavigationAlertsQuerySchema },
    responses: { ...errors, 200: json(s.nativeNavigationAlertsResponseSchema) },
  },
  country: {
    method: "GET",
    path: "/api/integrations/geocoding/geocode/country",
    auth: "public",
    request: { query: s.nativeCountryQuerySchema },
    responses: { ...errors, 200: json(s.nativeCountryResponseSchema) },
  },
  refreshTransitPlan: {
    method: "POST",
    path: "/api/integrations/transit/plan/refresh",
    auth: "public",
    request: { body: s.nativeTransitPlanRefreshBodySchema },
    responses: {
      ...errors,
      409: json(s.nativeErrorSchema),
      200: json(s.nativeTransitPlanRefreshResponseSchema),
    },
  },
  vehicleJourney: {
    method: "GET",
    path: "/api/integrations/transit/vehicles/:id",
    auth: "public",
    request: { params: s.nativeVehicleJourneyParamsSchema },
    responses: {
      ...errors,
      404: json(s.nativeErrorSchema),
      200: json(s.nativeVehicleJourneyResponseSchema),
    },
  },
  recordTripProgress: {
    method: "POST",
    path: "/api/shares/trips/progress",
    auth: "public",
    request: { body: s.nativeTripProgressBodySchema },
    responses: {
      ...errors,
      404: json(s.nativeErrorSchema),
      200: json(s.nativeTripProgressResponseSchema),
    },
  },
} as const satisfies Record<string, ApiOperation>;
