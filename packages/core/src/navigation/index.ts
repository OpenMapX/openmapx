// The curated headless navigation surface.
//
// Everything exported here must be safe to run inside a background TaskManager
// callback: no React, no Zustand, no auth client, no browser storage, no DOM.
// `headlessBoundary.test.ts` bundles this barrel and fails on any of those, and
// `pnpm mobile:bundle:check` repeats the check against the real Metro graph.

export { encodeJourneyIntent, MAX_DIRECTIONS_WAYPOINTS } from "../routing/journeyIntent";
export type { LngLat } from "../types/geometry";
export type { Route } from "../types/routing";
// Guidance distance rounding, here so the mobile shell needn't load the core root.
export {
  formatDuration,
  formatMeasurementDistance,
  type MeasurementDistanceParts,
  measurementDistanceParts,
} from "../utils/formatting";
export {
  type ActiveAlert,
  ALERT_LABEL_KEY,
  brakingDistanceMeters,
  CAMERA_RESTRICTED_COUNTRIES,
  isRoadAlertType,
  type RoadAlert,
  type RoadAlertType,
  SILENT_ALERT_TYPES,
  selectActiveAlert,
  shouldWarnCamera,
} from "./alerts";
export { approachWayIdsFromWindow } from "./approachWays";
export {
  angularDifference,
  bearingBetween,
  COMPASS_POINTS,
  type CompassPoint,
  compassPoint,
  routeBearingAt,
  turnBetween,
} from "./bearing";
export {
  type CarCamera,
  type CarNativeToWebMessage,
  type CarPosition,
  type CarPreview,
  type CarSurfaceMessage,
  type CarViewport,
  type CarWebToNativeMessage,
  carCameraSchema,
  carNativeToWebSchema,
  carPositionSchema,
  carPreviewSchema,
  carSurfaceMessageSchema,
  carViewportSchema,
  carWebToNativeSchema,
  parseCarSurfaceMessage,
} from "./carSurfaceProtocol";
export { type CoastOptions, type CoastResult, coastState } from "./coast";
export {
  cumulativeDistances,
  type DeadReckonOptions,
  type DeadReckonTarget,
  positionAt,
  stepDeadReckon,
} from "./deadReckon";
export { eta } from "./eta";
export {
  compareWithRouteAhead,
  type DivergentRoute,
  FASTER_ROUTE_DEFAULTS,
  type FasterRouteCandidate,
  type FasterRouteOptions,
  pointAheadAwayFrom,
  type RouteAheadComparison,
  selectFasterRoute,
} from "./fasterRoute";
export {
  flowSeverityRank,
  type ProjectFlowOptions,
  projectFlowToRoute,
  routeFingerprint,
} from "./flowProjection";
export type {
  BuildGroundPackageInput,
  BuildGroundPackageResult,
  GroundPackageError,
} from "./groundPackage";
export { buildGroundNavigationPackage, fittingAlternatives } from "./groundPackage";
export {
  COAST_START_DELAY_MS,
  type CoastAnchor,
  canRequestReroute,
  coastedFix,
  EMPTY_REROUTE_CHURN,
  groundSpeedLimit,
  MAX_COAST_METERS,
  MAX_COAST_MS,
  mayCoast,
  onBackOnRoute,
  onRerouteFailed,
  onRerouteOffline,
  onRerouteRequested,
  onRerouteSucceeded,
  onStillOffRoute,
  REROUTE_CHURN_COOLDOWN_MS,
  REROUTE_CHURN_LIMIT,
  REROUTE_CHURN_WINDOW_MS,
  REROUTE_FAILURES_REPORTED,
  REROUTE_IN_FLIGHT_STALE_MS,
  REROUTE_REQUEST_TIMEOUT_MS,
  REROUTE_RETRY_DELAYS_MS,
  REROUTE_RETRY_JITTER_MS,
  REROUTE_UPDATE_REQUIRED,
  type RerouteDecision,
  type RerouteStatus,
  recordRerouteSuccess,
  rerouteCandidate,
  rerouteRetryDelayMs,
  type SpeedLimitRoute,
  VOICE_TIMING_MULTIPLIER,
  type VoiceTiming,
  withheldReroute,
} from "./groundSessionPolicy";
export { type GroundNavigationSettings, groundNavigationSettingsSchema } from "./groundSettings";
export {
  type GuidanceIconName,
  type GuidanceLaneArrow,
  type GuidanceLaneCell,
  laneArrowStemShift,
  laneIndicationIconName,
  maneuverIconName,
  normalizeLaneToken,
  presentGuidanceLanes,
  unmarkedLaneIconName,
} from "./guidanceIcons";
export {
  formatIncidentAnnouncement,
  incidentTypeLabelKey,
  labelledIncidentType,
} from "./incidentAnnounce";
export { type IncidentImpact, incidentAt } from "./incidentImpact";
export {
  type IncidentAlert,
  type ProjectEventsOptions,
  projectEventsToRoute,
} from "./incidentProjection";
export { needsTrainSectionCheck } from "./interline";
export {
  findJunctionCandidates,
  findJunctionDecisionPoints,
  sameJunction,
} from "./junctionDetect";
export { junctionLookupPoints } from "./junctionLookup";
export {
  eligibleLandmarkManeuvers,
  type LandmarkCandidate,
  type LandmarkCandidateCategory,
  type LandmarkManeuver,
  landmarkManeuverAt,
  selectLandmark,
} from "./landmarks";
export { LANE_ENTRY_M, type LanePath, laneOffsetAt, offsetLngLat } from "./lanePath";
export {
  guidanceApproachMeters,
  guidanceLanesForStep,
  type LaneStep,
  narrowForNextManeuver,
  type ResolvedLaneGuidance,
  resolveGuidanceLanes,
  resolveLaneGuidance,
  resolveRecommendedLanes,
  shouldPreviewNextStep,
} from "./lanes";
export {
  type ApproachLaneGuidance,
  laneDestinationsAt,
  resolveApproachLaneGuidance,
  selectApproachWay,
  selectRampWay,
} from "./laneTags";
export { isLiveNavigationStatus } from "./liveStatus";
export {
  ARROW_HEAD_M,
  laneRejoinAlong,
  laneShiftedArrowLine,
  type ManeuverArrowSpans,
  maneuverArrowLine,
  maneuverArrowSpans,
  maneuverArrowTipBearing,
  raisedArrowPolygon,
  smoothArrowLine,
} from "./maneuverArrow";
export {
  type ManeuverPositions,
  maneuverStartMeters,
  prepareManeuverPositions,
} from "./maneuverPosition";
export {
  AUTH_PURPOSES,
  type AuthPurpose,
  type CarDestination,
  type CarDestinations,
  carDestinationSchema,
  carDestinationsSchema,
  enforceAggregateBounds,
  type GroundNavigationStartPackage,
  groundStartPackageSchema,
  isSupportedMobileProtocol,
  lngLatSchema,
  MAX_LEGS,
  MAX_MESSAGE_BYTES,
  MAX_TOTAL_COORDINATES,
  MAX_TOTAL_STEPS,
  MOBILE_PROTOCOL_HEADER,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
  MOBILE_PROTOCOL_UNSUPPORTED,
  type MobileBridgeMessage,
  mobileBridgeMessageSchema,
  NATIVE_TO_WEB_TYPES,
  type NativeCapabilities,
  type NativeToWebMessage,
  type NativeToWebPayload,
  type NativeToWebType,
  type NavigationStartPackage,
  nativeToWebSchema,
  navigationRouteSchema,
  navigationStartPackageSchema,
  negotiateMobileProtocol,
  type ParseErrorCode,
  type ParseResult,
  parseMobileBridgeMessage,
  permissionStateSchema,
  type TransitLegCapture,
  type TransitNavigationStartPackage,
  transitStartPackageSchema,
  transitStopAreaSchema,
  type VoiceEvent,
  voiceEventSchema,
  WEB_TO_NATIVE_TYPES,
  type WebToNativeMessage,
  type WebToNativePayload,
  type WebToNativeType,
  webToNativeSchema,
} from "./mobileProtocol";
export {
  appendToLedger,
  type GroundMobileSession,
  type GuidedRoute,
  isMobileSessionExpired,
  MOBILE_NAVIGATION_SESSION_MAX_AGE_MS,
  MOBILE_NAVIGATION_SESSION_SCHEMA_VERSION,
  MOBILE_SESSION_LEDGER_LIMIT,
  type MobileNavigationSession,
  type MobileTerminalAck,
  mobileNavigationSessionSchema,
  mobileTerminalAckSchema,
  parseMobileSession,
  parseMobileSessionState,
  type RoadHazards,
  type RouteOffer,
  type SessionParseResult,
  type TransitMobileSession,
} from "./mobileSession";
export * from "./nativeArchive";
export * from "./nativeFile";
export * from "./nativeIntake";
export {
  type ActiveRouteAlert,
  type GroundFullSnapshot,
  type GroundProgressSnapshot,
  type GroundSnapshotWire,
  groundFullSnapshotSchema,
  groundProgressSnapshotSchema,
  groundSnapshotWireSchema,
  type MeasuredSpeed,
  type NativeSnapshot,
  type NativeSnapshotWire,
  nativeSnapshotWireSchema,
  type TransitFullSnapshot,
  type TransitProgressSnapshot,
  type TransitSnapshotWire,
  transitFullSnapshotSchema,
  transitProgressSnapshotSchema,
  transitSnapshotWireSchema,
} from "./nativeSnapshot";
export {
  approachTargetZoom,
  type JunctionFitInput,
  junctionFitZoom,
  lookAheadBearing,
  lookAheadMeters,
  NAV_CAMERA_PROFILE,
  type NavCameraProfile,
  type NavCameraProfileName,
  speedZoom,
} from "./navCameraFraming";
export { navOptionsForMode } from "./options";
export { processFix } from "./processFix";
export {
  DEFAULT_TRANSIT_TICK_OPTIONS,
  freshTransitTickState,
  processTransitFix,
  TRANSIT_UNDO_WINDOW_MS,
  type TransitConfidence,
  type TransitNavigationEvent,
  type TransitPhase,
  type TransitRiderAction,
  type TransitTickInput,
  type TransitTickOptions,
  type TransitTickResult,
  type TransitTickState,
  transitProgressFromTick,
} from "./processTransitFix";
export {
  computeProgress,
  travellerHeading,
  travellerPosition,
  upcomingManeuverIndex,
} from "./progress";
export {
  extractTimeline,
  freshNavTickState,
  NAV_RECORDING_VERSION,
  type NavRecording,
  type RecordedReroute,
  type ReplayStep,
  replayRecording,
  SIGNAL_LOST_GAP_MS,
  type TimelineEvent,
  type TimelineEventType,
} from "./recording";
export {
  type ChooseReferenceInput,
  type CueReference,
  chooseReference,
  type LandmarkReference,
  type SpokenLandmarkCategory,
  trafficLightReference,
} from "./references";
export {
  remainingWaypoints,
  shouldReroute,
  shouldRerouteForClosure,
  updateOffRouteScore,
  visitedRouteMeters,
} from "./reroute";
export { projectRoadAlertsOntoRoute } from "./roadAlertProjection";
export {
  type GuidanceGlyph,
  type RoundaboutCirculation,
  type RoundaboutStep,
  type RoundaboutTurn,
  roundaboutGlyph,
  roundaboutRole,
  roundaboutTurnAt,
} from "./roundabout";
export { isNearRoute, ROUTE_CORRIDOR_METERS } from "./routeCorridor";
export {
  appendCountrySpans,
  countriesBetweenMeters,
  countryAtMeters,
  matchCountriesByPoint,
  type RouteCountrySpan,
} from "./routeCountries";
export {
  asRouteMatcher,
  type PreparedRouteMatcher,
  prepareRouteMatcher,
  type RouteMatcherCounters,
  type RouteMatcherInput,
  readRouteMatcherCounters,
  resetRouteMatcherCounters,
  routeMatcherFor,
  setRouteMatcherCounting,
  snapPreparedRoute,
} from "./routeMatcher";
export {
  type EvaluateRouteStopsInput,
  evaluateRouteStopDetours,
  insertRouteStop,
  ROUTE_STOP_CACHE_MS,
  ROUTE_STOP_CONCURRENCY,
  ROUTE_STOP_LIMIT,
  ROUTE_STOP_PROGRESS_METERS,
  type RouteStopCandidate,
  type RouteStopDetour,
  type RouteStopRequest,
  type RouteStopWaypointPosition,
  remainingRouteStopWaypoints,
  routeStopAccess,
  routeStopInsertIndex,
  routeStopWaypointPositions,
} from "./routeStopDetours";
export {
  type RouteTiming,
  routeTimingFrom,
  timedDurationRemaining,
  withRouteTiming,
} from "./routeTiming";
export { metresToPixels, type RouteWidthExpression, routeWidthExpression } from "./routeWidth";
export {
  type AlongRouteOptions,
  type AlongRoutePoi,
  DEFAULT_CORRIDOR_PAD_METERS,
  filterRoutePois,
  PROGRESS_BUCKET_METERS,
  type ProjectedRoutePoi,
  paddedRouteAheadBounds,
  poiAlongRoute,
  progressBucket,
  progressBucketStartMeters,
  projectRoutePois,
  ROUTE_SEARCH_CORRIDOR_METERS,
  type RouteSearchChunk,
  type RouteSearchChunks,
  routeAheadBounds,
  routeSearchChunks,
  routeSearchReach,
} from "./searchAlongRoute";
export type { SharedLink } from "./sharedLink";
export {
  cleanSignTexts,
  exitNumberLabel,
  refKind,
  signHeadline,
  visibleToward,
} from "./signFormat";
export { simulatePositions } from "./simulatePositions";
export { isOverSpeed, OVER_SPEED_TOLERANCE_KMH } from "./speedAlert";
export { matchSpeedLimitsByPoint, pickSpeedLimit } from "./speedLimits";
export { spokenInstructionFor } from "./spokenInstruction";
export {
  extractTrafficSignals,
  type GeometryWindow,
  signalAlongDistances,
  signalCoordKey,
  windowGeometry,
} from "./trafficSignals";
export { transitAlternativeOrigin } from "./transitAlternatives";
export { capturedLegTime, expectedArrivalMs, itineraryTimeMs, parseTimeMs } from "./transitArrival";
export {
  type ConnectionRisk,
  type ConnectionRiskLevel,
  changedFromPlatform,
  collectActiveAlerts,
  connectionRisk,
  continuingRideFor,
  itineraryTransferRisk,
  liveTransferFor,
  nextTransferFor,
  onwardConnection,
  SEVERITY_PRIORITY,
  skippedRideStop,
  type TransitTransfer,
  upcomingSkippedRide,
} from "./transitConnection";
export {
  type BuildTransitPackageInput,
  type BuildTransitPackageResult,
  buildTransitNavigationPackage,
  stripTransitSecretsForSnapshot,
  type TransitPackageError,
  transitItineraryFingerprint,
} from "./transitPackage";
export {
  currentRideClockMs,
  isApproachingTransitAlight,
  type PreparedTransitProgress,
  prepareTransitProgress,
  type TransitProgress,
} from "./transitProgress";
export { type TransitPrompt, transitAlightPrompt, transitRidePrompt } from "./transitPrompt";
export { mergeTransitRefresh } from "./transitRefresh";
export {
  convexHull,
  DESTINATION_RADIUS_METERS,
  defaultStopAreaShape,
  isTransitRide,
  isWithinStopArea,
  resolveTransitLegTargets,
  spanMeters,
  stopAreaDistance,
  stopAreaShapeDistance,
  stopAreaTolerance,
  type TransitLegTargets,
  type TransitStopAreaIndex,
  type TransitStopAreaNeed,
  transitStopAreaKey,
  transitStopsNeedingAreas,
} from "./transitStopAreas";
export {
  type CapturableLeg,
  captureTransitLegStops,
  JOURNEY_OCCUPANCY_MAX_AGE_MS,
  type JourneyStopLike,
  journeyStopsWithContributors,
  refreshTransitCaptures,
  selectLegPlatform,
  sliceJourneyToLeg,
} from "./transitStops";
export {
  composeWalkInstruction,
  nextWalkManeuver,
  type TransitWalkManeuver,
  transitWalkVoiceCue,
  type WalkStepInfo,
  walkLegStepProgress,
  walkStepInfo,
} from "./transitWalk";
export { repairTransitWalk, type WalkRoute, type WalkRouteStep } from "./transitWalkRepair";
export { tripArrival } from "./tripArrival";
export { planTripStops, type TripStopArrival, tripStopsAhead } from "./tripStops";
export type {
  CameraMode,
  CueTier,
  FixInput,
  NavProgress,
  NavStatus,
  NavTickOptions,
  NavTickResult,
  NavTickState,
  ProgressResult,
  RerouteOpts,
  SnapResult,
  VoiceCue,
  VoiceScheduleConfig,
} from "./types";
export { nextVoiceCue } from "./voiceCue";
