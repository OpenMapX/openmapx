export { dataSourceToAttribution } from "@openmapx/mobility-core/contributors";
export { bboxAroundPoint, bboxCacheKey, geoJsonBBox, snapBboxOutward } from "./bbox";
export { isBuildingStyleLayer } from "./buildingStyle";
export { AVERAGE_CAR_CO2_GRAMS_PER_KM, estimateDrivingCo2Grams } from "./co2";
export { haversineDistance } from "./coordinates";
export { applyClientSideFilters, splitFilters } from "./dataSourceFilters";
export {
  DATA_SOURCE_MATCH_METERS,
  type DataSourceMatchCandidate,
  type DataSourceMatchTarget,
  matchDataSourceResults,
} from "./dataSourceMatch";
export {
  type CalendarDateOptions,
  type ClockTimeOptions,
  type DateFormat,
  formatCalendarDate,
  formatClockTime,
  formatDateAndTime,
  formatRecentOrDateTime,
  formatRelativeTime,
  type RecentOrDateOptions,
  type RelativeTimeOptions,
  type TimeFormat,
  usesTwelveHourClock,
} from "./dateTimeFormat";
export {
  buildElevationProfile,
  buildElevationProfileFromApi,
  computeElevationStats,
  computeGrades,
  downsampleLTTB,
  measureTrack,
} from "./elevation";
export { ConfigurationError } from "./errors";
export { beforeFirst, escapeHtml, isSafeHttpUrl, safeHref, sanitizeUrl } from "./format";
export {
  formatArea,
  formatDecimal,
  formatDuration,
  formatMeasurementDistance,
  formatOverviewDistance,
  getInitials,
  type MeasurementDistanceParts,
  measurementDistanceParts,
} from "./formatting";
export {
  FPTF_PRODUCT_MODE,
  fptfLineName,
  mapFptfLoadFactor,
  mapProducts,
  normalizeFptfDeparture,
  normalizeRemarks,
  productToMode,
} from "./fptf";
export {
  bboxContains,
  diceSimilarity,
  haversineKm,
  haversineMeters,
  mergeAttributions,
  nameSimilarity,
  normalizeName,
  normalizePhone,
  normalizeStreet,
  osmAddressKey,
  overtureAddressKey,
  parsePhones,
  websiteDomain,
} from "./geo-server";
export { estimateFlightMinutes, greatCircleArc } from "./greatCircle";
export {
  bearingDelta,
  dominantGridBearing,
  type GridOrientation,
  nearestGridBearing,
  type WeightedBearing,
} from "./gridOrientation";
export { lerpHex } from "./hexColor";
export { indexAt } from "./indexAt";
export { itemAt } from "./itemAt";
export {
  douglasFromWaveHeight,
  MARINE_REVISION,
  MARINE_SOURCES,
  marineFieldProducts,
  parseMarineWeather,
} from "./marineWeather";
export {
  cameraMatrix,
  EARTH_CIRCUMFERENCE_M,
  instanceMatrix,
  type Matrix4,
  type MercatorOrigin,
  mercatorOrigin,
  multiply4,
  objectMatrix,
  scaling4,
  translation4,
} from "./mercatorFrame";
export { numberAt } from "./numberAt";
export { validObservedAt } from "./observationTime";
export { parseCoordinateInput } from "./parseCoordinates";
export { placeTimeZone } from "./placeTimeZone";
export {
  ENDPOINT_URL_TEMPLATE,
  getOsmQueryEngineState,
  isPlatformEndpointId,
  PLATFORM_ENDPOINTS,
  type PlatformEndpointDefinition,
  type PlatformEndpointInputs,
  platformEndpointServiceId,
  type ResolvedPlatformEndpoint,
  resolvePlatformEndpoint,
} from "./platform-endpoints";
export {
  computePlusCode,
  decodePlusCode,
  decodeShortPlusCode,
  detectShortPlusCodeCity,
  parsePlusCodeInput,
  plusCodeUrl,
  shortenPlusCode,
} from "./plusCode";
export { pointInIsochroneGeometry } from "./pointInPolygon";
export { decodePolyline, encodePolyline } from "./polyline";
export { honoursRoadAvoidance } from "./roadAvoidance";
export {
  isSystemSavedList,
  MAX_SAVED_LISTS_PER_USER,
  MAX_SAVED_NAME_LENGTH,
  MAX_SAVED_PLACES_PER_USER,
} from "./savedLists";
export { sectionSlug } from "./sectionSlug";
export {
  antisolarPoint,
  type ContourBranch,
  type DarkRegionProperties,
  darkRegion,
  normalizeLongitude,
  type SolarPosition,
  solarAltitudeDeg,
  solarAzimuthDeg,
  solarNoon,
  solarPosition,
  subsolarPoint,
  sunAbove,
  type TwilightBandOptions,
  type TwilightBandProperties,
  twilightBands,
} from "./solar";
export {
  clusterSpatialItems,
  type SpatialClusteringOptions,
} from "./spatialClustering";
export {
  bilinear,
  sampleTerrainGrid,
  type TerrainProbe,
  type TerrainSample,
} from "./terrainProbe";
export type { TideExtremaOptions, TideExtreme, TideSample } from "./tideExtrema";
export { despikeSeries, findTideExtrema } from "./tideExtrema";
export { isTimedGroundMode } from "./timedGroundMode";
export {
  formatInTimeZone,
  isoWithOffsetInZone,
  localDateInZone,
  timeZoneAt,
  tzDiffMinutes,
  tzOffsetLabel,
  tzOffsetMinutes,
  viewerTimeZone,
  zonedWallClockToInstant,
} from "./timezone";
export { transitItineraryKey } from "./transitItineraryKey";
export { itineraryMatchesTransitReference } from "./transitTripReference";
export {
  weatherCodeToDescription,
  weatherCodeToIcon,
  weatherIconIsDay,
} from "./weatherCodes";
