import { z } from "zod";
import { journeyIntentSchema } from "../routing/journeyIntent";
import { sharedLinkSchema } from "./sharedLink";

/**
 * What a trip session tells the page about itself: a full snapshot that a
 * page can render from scratch, or a progress snapshot carrying only the values
 * that change as the user moves. Neither repeats the settings or the language,
 * which a page knows. The bundled map has no settings of its own, so a full ground
 * snapshot names the units.
 *
 * Each shape has two schemas, because the two sides are held to different
 * standards. The app and the page update independently (store releases on one
 * side, a self-hosted server's deploys on the other), so either may be the
 * newer one.
 *
 *  - The **produced** schemas are what this build's session must emit:
 *    complete, strict and with every vocabulary closed. The snapshot builders
 *    are typed from them, so a renamed field fails to compile, and a field that
 *    must never reach the page (a refresh token, the points a reroute goes
 *    through) fails the strict parse in the builders' tests.
 *  - The **wire** schemas are what the page accepts. They require only the
 *    identity a page needs to place a snapshot (its kind, type, session, revision
 *    and route or itinerary) and check the type of every value they
 *    name, but leave the vocabularies open and let unknown fields through. An
 *    app newer than the page can add a field or a status without the page
 *    refusing everything it sends; the page ignores what it does not know.
 */

const boundedId = z.string().min(1).max(128);
const revisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const indexSchema = z.number().int().nonnegative().max(10_000);
const shortText = z.string().max(64);
const recordSchema = z.record(z.string(), z.unknown());

const sessionStatusSchema = z.enum([
  "preparing",
  "active",
  "arrived",
  "stopped",
  "expired",
  "error",
]);
const connectivitySchema = z.enum(["online", "offline", "unknown"]);

/** The one approach alert to show now, with the distance left to it. */
export const activeAlertSchema = z.object({
  id: z.string().min(1),
  type: z.enum([
    "traffic_incident",
    "speed_camera",
    "railway_crossing",
    "stop",
    "give_way",
    "pedestrian_crossing",
    "traffic_calming",
    "tunnel",
  ]),
  distanceMeters: z.number().finite().nonnegative(),
  /** Whether it calls for action now, such as braking for a camera. */
  warn: z.boolean(),
  /** An incident that somebody reported and nobody confirmed. */
  unconfirmed: z.boolean().optional(),
  /** The kind of incident and the delay it causes, when the alert is one. */
  eventType: shortText.optional(),
  delaySeconds: z.number().finite().nonnegative().optional(),
});

/** A stretch of a route in one country, null where the map-match found none. */
export const countrySpanSchema = z.object({
  fromMeters: z.number().finite(),
  toMeters: z.number().finite(),
  countryCode: z.string().max(8).nullable(),
});

/** How long a route takes by a newer answer; see `RouteTiming`. */
export const routeTimingSchema = z.object({
  fromMeters: z.number().finite().nonnegative(),
  remaining: z.array(z.tuple([z.number().finite(), z.number().finite()])),
});

const groundRerouteSchema = z
  .object({
    status: z.enum(["idle", "pending", "in-flight", "unavailable", "failed"]),
    nextAttemptAtMs: revisionSchema.optional(),
    lastFailureCode: shortText.optional(),
  })
  .strict();

/** The faster route on offer. */
const offerSchema = z.object({
  offerId: boundedId,
  route: recordSchema,
  savedSeconds: z.number().finite().nonnegative(),
});

/** The speed the receiver itself reported last, and when it took it. */
const measuredSpeedSchema = z.object({
  mps: z.number().finite().nonnegative(),
  atMs: revisionSchema,
});

const groundProgressFields = {
  kind: z.literal("ground"),
  sessionId: boundedId,
  revision: revisionSchema,
  routeId: boundedId,
  status: sessionStatusSchema,
  progress: recordSchema.nullable(),
  weakGps: z.boolean(),
  offRoute: z.boolean(),
  coasting: z.boolean(),
  currentSpeedLimit: z.number().finite().positive().nullable(),
  measuredSpeed: measuredSpeedSchema.strict().nullable(),
  activeAlert: activeAlertSchema.strict().nullable(),
  connectivity: connectivitySchema,
  /** Incidents, traffic signals or speed limits are missing or not current. */
  liveDataUnavailable: z.boolean(),
  reroute: groundRerouteSchema,
  sharing: sharedLinkSchema.strict().optional(),
};

export const groundProgressSnapshotSchema = z
  .object({ ...groundProgressFields, type: z.literal("progress") })
  .strict();

export const groundFullSnapshotSchema = z
  .object({
    ...groundProgressFields,
    type: z.literal("full"),
    mode: z.enum(["driving", "walking", "cycling", "motorcycle"]),
    units: z.enum(["metric", "imperial"]),
    route: recordSchema,
    alternatives: z.array(recordSchema),
    routeProvider: shortText.optional(),
    parkingLeg: z.boolean().optional(),
    followsTrack: z.boolean().optional(),
    journey: journeyIntentSchema.optional(),
    routeSelectionIntent: z.enum(["automatic", "userSelected"]),
    roadConditionImpact: recordSchema.optional(),
    /** Traffic signals along the route, as far as they are known. */
    signalsAlong: z.array(z.number()).optional(),
    /** The countries the route passes through, as far as they are known. */
    routeCountries: z.array(countrySpanSchema).optional(),
    /** The way each manoeuvre is approached on, by step index. */
    approachWayIds: z.record(z.string(), z.number()).optional(),
    /** Whether prompts name landmarks, whose source is then credited. */
    namesLandmarks: z.boolean(),
    /** How long the route takes in the current traffic. */
    timing: routeTimingSchema.optional(),
    /** Situations on the route ahead, as the server's road-condition sources report them. */
    hazards: z
      .object({
        incidents: z.array(recordSchema),
      })
      .strict()
      .optional(),
    offer: offerSchema.strict().optional(),
    /** How many stops the route visits, the destination included. */
    stopCount: indexSchema,
  })
  .strict();

const liveStatusSchema = z
  .object({
    refresh: z.enum(["ready", "in-flight", "stale", "broken"]),
    /** Whether the itinerary itself is still refreshed, and not only the stops of its rides. */
    itineraryLive: z.boolean(),
  })
  .strict();

const transitProgressFields = {
  kind: z.literal("transit"),
  sessionId: boundedId,
  revision: revisionSchema,
  itineraryFingerprint: boundedId,
  status: sessionStatusSchema,
  transitProgress: recordSchema.nullable(),
  connectivity: connectivitySchema,
  liveStatus: liveStatusSchema,
  sharing: sharedLinkSchema.strict().optional(),
};

export const transitProgressSnapshotSchema = z
  .object({ ...transitProgressFields, type: z.literal("progress") })
  .strict();

export const transitFullSnapshotSchema = z
  .object({
    ...transitProgressFields,
    type: z.literal("full"),
    journey: journeyIntentSchema.optional(),
    itinerary: recordSchema,
    captures: z.array(recordSchema),
    transitReplanOptions: recordSchema.nullable(),
  })
  .strict();

export type ActiveRouteAlert = z.infer<typeof activeAlertSchema>;
export type MeasuredSpeed = z.infer<typeof measuredSpeedSchema>;
export type GroundFullSnapshot = z.infer<typeof groundFullSnapshotSchema>;
export type GroundProgressSnapshot = z.infer<typeof groundProgressSnapshotSchema>;
export type TransitFullSnapshot = z.infer<typeof transitFullSnapshotSchema>;
export type TransitProgressSnapshot = z.infer<typeof transitProgressSnapshotSchema>;
export type NativeSnapshot =
  GroundFullSnapshot | GroundProgressSnapshot | TransitFullSnapshot | TransitProgressSnapshot;

/** A value from an open vocabulary: what a page accepts may be newer than it knows. */
const openText = z.string().max(64);

/** What every snapshot a page accepts carries. */
const wireCommon = {
  type: z.enum(["full", "progress"]),
  sessionId: boundedId,
  revision: revisionSchema,
  status: openText.optional(),
  connectivity: openText.optional(),
  sharing: sharedLinkSchema.optional(),
};

export const groundSnapshotWireSchema = z
  .object({
    ...wireCommon,
    kind: z.literal("ground"),
    routeId: boundedId,
    mode: openText.optional(),
    units: openText.optional(),
    route: recordSchema.optional(),
    alternatives: z.array(recordSchema).optional(),
    routeProvider: openText.optional(),
    parkingLeg: z.boolean().optional(),
    followsTrack: z.boolean().optional(),
    journey: journeyIntentSchema.optional(),
    routeSelectionIntent: openText.optional(),
    roadConditionImpact: recordSchema.optional(),
    signalsAlong: z.array(z.number()).optional(),
    routeCountries: z.array(countrySpanSchema).optional(),
    approachWayIds: z.record(z.string(), z.number()).optional(),
    namesLandmarks: z.boolean().optional(),
    timing: routeTimingSchema.optional(),
    hazards: z
      .object({
        incidents: z.array(recordSchema),
      })
      .optional(),
    offer: offerSchema.optional(),
    stopCount: indexSchema.optional(),
    progress: recordSchema.nullable().optional(),
    activeAlert: activeAlertSchema.extend({ type: openText }).nullable().optional(),
    liveDataUnavailable: z.boolean().optional(),
    weakGps: z.boolean().optional(),
    offRoute: z.boolean().optional(),
    coasting: z.boolean().optional(),
    currentSpeedLimit: z.number().finite().nullable().optional(),
    measuredSpeed: measuredSpeedSchema.nullable().optional(),
    reroute: z
      .object({
        status: openText.optional(),
        nextAttemptAtMs: z.number().finite().optional(),
        lastFailureCode: openText.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const transitSnapshotWireSchema = z
  .object({
    ...wireCommon,
    kind: z.literal("transit"),
    itineraryFingerprint: boundedId,
    journey: journeyIntentSchema.optional(),
    itinerary: recordSchema.optional(),
    captures: z.array(recordSchema).optional(),
    transitReplanOptions: recordSchema.nullable().optional(),
    transitProgress: recordSchema.nullable().optional(),
    liveStatus: z
      .object({ refresh: openText.optional(), itineraryLive: z.boolean().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * The `snapshot` of a `snapshot.update`: a ground or transit snapshot, or an
 * empty object when there is no session to describe.
 */
export const nativeSnapshotWireSchema = z.union([
  groundSnapshotWireSchema,
  transitSnapshotWireSchema,
  z.object({}).strict(),
]);

export type GroundSnapshotWire = z.infer<typeof groundSnapshotWireSchema>;
export type TransitSnapshotWire = z.infer<typeof transitSnapshotWireSchema>;
export type NativeSnapshotWire = z.infer<typeof nativeSnapshotWireSchema>;
