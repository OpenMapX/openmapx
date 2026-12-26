/**
 * The position cadence a trip asks for. What each one means to the operating
 * system is the platform's: the app maps them to its location drivers, the
 * browser has one stream for all.
 */
export const LOCATION_PROFILE_KINDS = [
  "driving",
  "motorcycle",
  "cycling",
  "walking",
  "transit-cruise",
  "transit-near-event",
] as const;

export type LocationProfileKind = (typeof LOCATION_PROFILE_KINDS)[number];
