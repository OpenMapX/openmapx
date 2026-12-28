import { parseContributors } from "@openmapx/mobility-core/contributors";
import { parseGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import { z } from "zod";
import { journeyIntentSchema } from "../routing/journeyIntent";
import { groundNavigationSettingsSchema } from "./groundSettings";
import {
  ARCHIVE_CHUNK_BYTES,
  archiveBase64Schema,
  archiveChunkSchema,
  archiveGlyphChunkSchema,
  archiveGlyphVersionSchema,
  archivePackageIdSchema,
  archivePackageRecordSchema,
  archiveRecordEntrySchema,
  archiveSha256Schema,
  archiveStageSchema,
  archiveStoredSchema,
  archiveUnavailableSchema,
  archiveVerifyReasonSchema,
  decodedBase64ByteLength,
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_RECORDS,
  MAX_GLYPH_ASSET_BYTES,
} from "./nativeArchive";
import { MAX_SAVED_FILE_BYTES } from "./nativeFile";
import {
  INTAKE_CHUNK_BYTES,
  intakeChunkSchema,
  intakeIdSchema,
  intakeItemSchema,
  MAX_INTAKE_FILE_BYTES,
} from "./nativeIntake";
import { nativeSnapshotWireSchema } from "./nativeSnapshot";

/**
 * The complete wire contract between the OpenMapX web UI and the installed
 * mobile shell.
 *
 * Three properties matter more than convenience here:
 *
 *  - **There is no escape hatch.** No `invokeNative(method, args)`, no URL to
 *    fetch, no JavaScript to evaluate, no SQL, no file path, and no command to
 *    speak or notify a text. Prompts and reminders are sentences the session
 *    builds; the names and turn instructions in them come with the trip the page
 *    starts and are bounded. A same-origin XSS in the page can reach whatever
 *    this protocol exposes, so it exposes only bounded navigation and shell
 *    commands.
 *  - **Bounds are checked before side effects.** Byte size first, then JSON,
 *    then a closed schema, then aggregate route limits. A message that fails any
 *    stage produces a typed error and changes nothing. Fields the schema does not
 *    name are dropped, so a newer sender's additions never reach the receiver.
 *  - **Errors carry no input.** Codes are stable and enumerable; the offending
 *    payload, coordinates, geometry and tokens never appear in an error, a log
 *    or a diagnostic.
 *
 * The web app deploys independently of the store binary, so versions are
 * negotiated rather than assumed.
 */

// Limits.

/** Serialized message ceiling. Larger input is refused before it is parsed. */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** Aggregate coordinates across every geometry in one message. */
export const MAX_TOTAL_COORDINATES = 100_000;
/** Aggregate navigation steps across every route in one message. */
export const MAX_TOTAL_STEPS = 10_000;
/** Legs in a single itinerary or route set. */
export const MAX_LEGS = 512;
/** How far a message timestamp may sit from the receiver's clock. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 512;

// Versions.

/**
 * Both bounds are the single wire format this build speaks. A page and an
 * installed app that disagree negotiate no version, and the page identifies
 * which side needs an update.
 *
 * The same number versions the native client contract: the API routes a trip
 * calls (`nativeClientOperations` in the API contracts), which an installed app
 * reaches without a WebView.
 *
 * Within a version the contract only grows: an optional field, or a message or
 * operation the other side can do without, because it is announced by a
 * capability or its absence is handled. Receivers drop what they do not know,
 * so the page and the app keep updating independently. Everything else raises
 * both bounds: a field that is required, removed or changed, a new value of a
 * closed list, or any field in one of the few strict schemas (stored files, the
 * planned journey), which refuse what they do not know. The mobile release gate
 * accepts a raised minimum only when it equals the new maximum.
 *
 * `mobileProtocolContract.test.ts` compares the schemas with the ones the
 * version was published with and refuses a change that is not such an addition.
 */
export const MOBILE_PROTOCOL_MIN = 6;
export const MOBILE_PROTOCOL_MAX = 6;

/**
 * Every native API request names the protocol it speaks in this header. The
 * API refuses a version outside its own range with
 * `426 { code: MOBILE_PROTOCOL_UNSUPPORTED }`, which the app shows as "update
 * required". Requests without the header (the web app) are not affected.
 */
export const MOBILE_PROTOCOL_HEADER = "X-OpenMapX-Mobile-Protocol";
export const MOBILE_PROTOCOL_UNSUPPORTED = "MOBILE_PROTOCOL_UNSUPPORTED";

/** Whether a protocol header value names a version this build serves. */
export function isSupportedMobileProtocol(value: string): boolean {
  if (!/^[1-9][0-9]{0,8}$/.test(value)) return false;
  const version = Number(value);
  return version >= MOBILE_PROTOCOL_MIN && version <= MOBILE_PROTOCOL_MAX;
}

export interface ProtocolRange {
  min: number;
  max: number;
}

/**
 * Highest version both sides support, or `null` when the ranges do not overlap.
 * A null result must disable installed-app navigation start and ask for an
 * update — never silently fall back to a second navigation engine.
 */
export function negotiateMobileProtocol(web: ProtocolRange, native: ProtocolRange): number | null {
  const min = Math.max(web.min, native.min);
  const max = Math.min(web.max, native.max);
  return min <= max ? max : null;
}

// Vocabulary.

export const WEB_TO_NATIVE_TYPES = [
  "web.hello",
  "intake.list",
  "intake.read",
  "intake.complete",
  "archive.list",
  "archive.get",
  "archive.put",
  "archive.delete",
  "archive.stat",
  "archive.read",
  "archive.append",
  "archive.truncate",
  "archive.finalize",
  "archive.verify",
  "archive.estimate",
  "archive.glyph-read",
  "archive.glyph-write",
  "archive.glyph-delete",
  "export.append",
  "export.save",
  "destinations.update",
  "session.prepare",
  "session.start",
  "session.replace",
  "transit.action",
  "transit.walk-route",
  "route.offer",
  "settings.update",
  "sharing.update",
  "snapshot.request",
  "session.stop",
  "session.complete",
  "location.request",
  "settings.open",
  "auth.open",
  "voice.probe",
  "voice.start",
  "voice.stop",
  "voice.cancel",
] as const;

export const NATIVE_TO_WEB_TYPES = [
  "native.hello",
  "intake.items",
  "intake.chunk",
  "intake.completed",
  "archive.listed",
  "archive.record",
  "archive.status",
  "archive.chunk",
  "archive.written",
  "archive.finalized",
  "archive.verified",
  "archive.estimated",
  "archive.glyph-chunk",
  "archive.ok",
  "export.appended",
  "export.saved",
  "destinations.updated",
  "intake.changed",
  "session.prepared",
  "session.started",
  "session.replaced",
  "session.updated",
  "session.stopped",
  "snapshot.update",
  "native.error",
  "location.result",
  "settings.result",
  "deep-link.open",
  "auth.result",
  "voice.availability",
  "voice.event",
] as const;

/** What a person can do in the system browser for the app. A closed list, never a URL. */
export const AUTH_PURPOSES = ["sign-in", "link-provider", "add-passkey"] as const;
export type AuthPurpose = (typeof AUTH_PURPOSES)[number];

export type WebToNativeType = (typeof WEB_TO_NATIVE_TYPES)[number];
export type NativeToWebType = (typeof NATIVE_TO_WEB_TYPES)[number];

// Schemas.

const boundedId = z.string().min(1).max(MAX_ID_LENGTH);
const boundedText = z.string().min(1).max(MAX_TEXT_LENGTH);
const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** `[longitude, latitude]`, matching the shared engine's coordinate order. */
export const lngLatSchema = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);

export const localeSchema = z.enum(["en", "de"]);
export const unitsSchema = z.enum(["metric", "imperial"]);
export const groundModeSchema = z.enum(["driving", "walking", "cycling", "motorcycle"]);

// Canonical receipt validators also copy nested publisher metadata at the wire boundary.
export const contributorSchema = z.unknown().transform((value, ctx) => {
  const receipts = parseContributors(value);
  if (receipts !== undefined) return receipts;
  ctx.addIssue({ code: "custom", message: "Invalid contributor receipts" });
  return z.NEVER;
});
export const fieldContributorSchema = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  },
  z.record(z.string(), contributorSchema),
);

export const geometryContributorSchema = z.array(
  z.object({
    startIndex: z.number().int().nonnegative(),
    endIndex: z.number().int().positive(),
    contributors: contributorSchema,
  }),
);

const routeStepSchema = z
  .object({
    contributors: contributorSchema.optional(),
    fieldContributors: fieldContributorSchema.optional(),
    instruction: z.string().max(MAX_TEXT_LENGTH).optional(),
    distance: z.number().finite().nonnegative().optional(),
    duration: z.number().finite().nonnegative().optional(),
    name: z.string().max(MAX_TEXT_LENGTH).optional(),
    geometry: z.array(lngLatSchema).optional(),
  })
  // Steps carry engine-specific extras (lanes, verbal cues, exits); passing them
  // through is intentional, but every one is size-bounded by the byte ceiling.
  .passthrough();

// Legs retain engine-specific fields while their recognized receipt tree is
// validated and copied just like top-level steps. The same schema covers alternatives.
const routeLegSchema = z
  .object({
    contributors: contributorSchema.optional(),
    fieldContributors: fieldContributorSchema.optional(),
    steps: z.array(routeStepSchema).optional(),
  })
  .passthrough();

/** One route as the shell accepts it, from the page or from the directions API. */
export const navigationRouteSchema = z
  .object({
    contributors: contributorSchema.optional(),
    fieldContributors: fieldContributorSchema.optional(),
    geometryContributors: geometryContributorSchema.optional(),
    distance: z.number().finite().nonnegative(),
    duration: z.number().finite().nonnegative(),
    geometry: z.array(lngLatSchema).min(2),
    steps: z.array(routeStepSchema),
    legs: z.array(routeLegSchema).max(MAX_LEGS).optional(),
    mode: z.string().max(64),
    segmentSpeedLimits: z.array(z.number().finite().nonnegative().nullable()).optional(),
    summary: z.string().max(MAX_TEXT_LENGTH).optional(),
  })
  .passthrough()
  .refine(
    (route) =>
      route.geometryContributors === undefined ||
      parseGeometryContributors(route.geometryContributors, route.geometry.length) !== undefined,
    { message: "Invalid geometry contributor spans" },
  );

const roadConditionImpactSchema = z.object({
  availability: z.enum(["current", "limited", "unsupported", "unavailable", "expired"]),
  evaluatedAt: z.string().max(64),
  validUntil: z.string().max(64).nullable(),
  reasons: z.array(z.string().max(MAX_TEXT_LENGTH)).max(64),
});

export const groundStartPackageSchema = z.object({
  kind: z.literal("ground"),
  route: navigationRouteSchema,
  alternatives: z.array(navigationRouteSchema).max(8).default([]),
  journey: journeyIntentSchema.optional(),
  parkingLeg: z.boolean().optional(),
  /** The route is a track from the user's own file: nothing is planned again or asked of the server. */
  followsTrack: z.boolean().optional(),
  mode: groundModeSchema,
  destinationWaypoints: z.array(lngLatSchema).min(1).max(64),
  routeProvider: z.string().max(64).optional(),
  routeSelectionIntent: z.enum(["automatic", "userSelected"]),
  routeOptions: z.record(z.string(), z.unknown()).default({}),
  /** What the server said about road conditions on `route` when it planned it. */
  roadConditionImpact: roadConditionImpactSchema.optional(),
  locale: localeSchema,
  units: unitsSchema,
  settings: groundNavigationSettingsSchema,
});

const transitPlatformEvidenceSchema = z.object({
  code: z.string().min(1).max(64),
  scheduledCode: z.string().max(64).optional(),
  kind: z.enum(["schedule", "correction", "realtime"]),
  sourceId: z.string().min(1).max(128),
  recordedAt: z.string().max(64).optional(),
  fetchedAt: z.string().max(64).optional(),
});

export const transitLegCaptureSchema = z.object({
  legIndex: z.number().int().nonnegative().max(MAX_LEGS),
  tripId: z.string().max(MAX_ID_LENGTH),
  capturedAtMs: safeInteger,
  status: z.enum(["captured", "missing"]),
  occupancy: z
    .object({
      level: z.enum(["low", "medium", "high", "overcrowded"]),
      observedAtMs: safeInteger,
      contributors: contributorSchema,
    })
    .optional(),
  stops: z
    .array(
      z.object({
        contributors: contributorSchema.optional(),
        fieldContributors: fieldContributorSchema.optional(),
        stopId: z.string().max(MAX_ID_LENGTH),
        name: z.string().max(MAX_TEXT_LENGTH),
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
        platform: z.string().max(64).optional(),
        scheduledPlatform: z.string().max(64).optional(),
        arrivalPlatform: transitPlatformEvidenceSchema.optional(),
        departurePlatform: transitPlatformEvidenceSchema.optional(),
        scheduledArrival: z.string().max(64).optional(),
        scheduledDeparture: z.string().max(64).optional(),
        expectedArrival: z.string().max(64).optional(),
        expectedDeparture: z.string().max(64).optional(),
        delaySeconds: z.number().finite().optional(),
        canceled: z.boolean().optional(),
        departed: z.boolean().optional(),
      }),
    )
    .max(2_000),
});

const stopAreaBufferSchema = z.number().finite().nonnegative().max(500);

const stopAreaShapeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("point"),
    coordinates: lngLatSchema,
    bufferMeters: stopAreaBufferSchema,
  }),
  z.object({
    type: z.literal("line"),
    coordinates: z.array(lngLatSchema).min(2).max(2_000),
    bufferMeters: stopAreaBufferSchema,
  }),
  z.object({
    type: z.literal("polygon"),
    coordinates: z.array(lngLatSchema).min(3).max(2_000),
    bufferMeters: stopAreaBufferSchema,
  }),
]);

export const transitStopAreaSchema = z.object({
  stopId: z.string().max(MAX_ID_LENGTH),
  platform: z.array(stopAreaShapeSchema).max(64),
  station: z.array(stopAreaShapeSchema).max(64),
  source: z.enum(["osm", "feed"]),
});

export const transitStartPackageSchema = z.object({
  kind: z.literal("transit"),
  journey: journeyIntentSchema.optional(),
  itinerary: z.record(z.string(), z.unknown()),
  captures: z.array(transitLegCaptureSchema).max(MAX_LEGS).default([]),
  /** The shapes of the trip's stops, captured with the journeys; absent ones are circles. */
  // Keyed by stop id and platform (`transitStopAreaKey`).
  stopAreas: z.record(z.string().max(MAX_ID_LENGTH + 65), transitStopAreaSchema).optional(),
  replanOptions: z.record(z.string(), z.unknown()).optional(),
  locale: localeSchema,
  units: unitsSchema,
  settings: z.object({
    voiceEnabled: z.boolean(),
    keepScreenOn: z.boolean(),
  }),
  itineraryFingerprint: boundedId,
});

export const navigationStartPackageSchema = z.discriminatedUnion("kind", [
  groundStartPackageSchema,
  transitStartPackageSchema,
]);

export type GroundNavigationStartPackage = z.infer<typeof groundStartPackageSchema>;
export type TransitNavigationStartPackage = z.infer<typeof transitStartPackageSchema>;
export type NavigationStartPackage = z.infer<typeof navigationStartPackageSchema>;
export type TransitLegCapture = z.infer<typeof transitLegCaptureSchema>;

/** What the shell tells the page about itself. Deliberately not a capability grant. */
export const nativeCapabilitiesSchema = z.object({
  groundNavigation: z.boolean(),
  transitNavigation: z.boolean(),
  transitActions: z.boolean().optional(),
  /** An app without it would plan a new route for whoever leaves a track. */
  followsTracks: z.boolean().optional(),
  backgroundLocation: z.boolean(),
  localNotifications: z.boolean(),
  speech: z.boolean(),
  nativeIntake: z.boolean().optional(),
  nativeArchiveStore: z.boolean().optional(),
  fileSave: z.boolean().optional(),
  carDestinations: z.boolean().optional(),
  tripSharing: z.boolean().optional(),
});

export type NativeCapabilities = z.infer<typeof nativeCapabilitiesSchema>;

export const permissionStateSchema = z.enum([
  "not-determined",
  "foreground",
  "background",
  "denied",
  "limited",
]);

const envelope = <TType extends string, TPayload extends z.ZodTypeAny>(
  type: TType,
  payload: TPayload,
) =>
  z.object({
    protocolVersion: z.number().int().min(1).max(64),
    type: z.literal(type),
    messageId: boundedId,
    channelNonce: boundedId,
    sessionId: boundedId.optional(),
    sentAtMs: safeInteger,
    payload,
  });

/** A shared trip: the key it writes its progress with, the link's token, and whose share it is. */
export const tripSharingSchema = z.object({
  publishKey: boundedId,
  token: boundedId,
  ownerId: boundedId,
});

export const carDestinationSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(160),
  coordinates: z.tuple([
    z.number().finite().min(-180).max(180),
    z.number().finite().min(-90).max(90),
  ]),
});
export const carDestinationsSchema = z.object({
  account: z.string().min(1).max(128).nullable(),
  recent: z.array(carDestinationSchema).max(20),
  saved: z.array(carDestinationSchema).max(50),
  locale: z.enum(["en", "de"]),
  units: z.enum(["metric", "imperial"]),
  avoidHighways: z.boolean(),
  avoidTolls: z.boolean(),
  avoidFerries: z.boolean(),
  /** What a trip started from the car is guided with. */
  settings: groundNavigationSettingsSchema,
});
export type CarDestination = z.infer<typeof carDestinationSchema>;
export type CarDestinations = z.infer<typeof carDestinationsSchema>;

// Keep the hello fields readable across releases. A peer can outgrow
// this build's version ceiling, but only a refusal may use that wider range.
const peerVersion = z.number().int().positive();
const peerRange = { minProtocolVersion: peerVersion, maxProtocolVersion: peerVersion };

// Only a disjoint hello may discard fields added by a different version.
// Preserve the envelope, range and correlation checks even on a refusal.
function incompatibleHello({
  protocolVersion,
  payload,
}: {
  protocolVersion: number;
  payload: { minProtocolVersion: number; maxProtocolVersion: number };
}) {
  const { minProtocolVersion: min, maxProtocolVersion: max } = payload;
  return (
    min <= protocolVersion &&
    protocolVersion <= max &&
    (max < MOBILE_PROTOCOL_MIN || min > MOBILE_PROTOCOL_MAX)
  );
}

const webHello = envelope(
  "web.hello",
  z.object({
    webBuildId: boundedId,
    minProtocolVersion: z.number().int().min(1).max(64),
    maxProtocolVersion: z.number().int().min(1).max(64),
  }),
);

const webToNativeMessages = z.discriminatedUnion("type", [
  envelope("intake.list", z.object({})),
  envelope(
    "intake.read",
    z.object({
      id: intakeIdSchema,
      offset: z
        .number()
        .int()
        .nonnegative()
        .max(MAX_INTAKE_FILE_BYTES)
        .refine((n) => n % INTAKE_CHUNK_BYTES === 0),
    }),
  ),
  envelope(
    "intake.complete",
    z.object({ id: intakeIdSchema, disposition: z.enum(["opened", "discarded"]) }),
  ),
  envelope("archive.list", z.object({})),
  envelope("archive.get", z.object({ packageId: archivePackageIdSchema })),
  envelope(
    "archive.put",
    z.object({ record: archivePackageRecordSchema, reconcileFrom: safeInteger.optional() }),
  ),
  envelope(
    "archive.delete",
    // Strict, because a condition the app does not know must not be dropped here.
    z
      .strictObject({
        packageId: archivePackageIdSchema,
        unavailable: archiveUnavailableSchema.optional(),
      })
      .refine(({ packageId, unavailable }) => !unavailable || unavailable.packageId === packageId),
  ),
  envelope(
    "archive.stat",
    z.object({ packageId: archivePackageIdSchema, stage: archiveStageSchema }),
  ),
  envelope(
    "archive.read",
    z.object({
      packageId: archivePackageIdSchema,
      stage: archiveStageSchema,
      offset: safeInteger.max(MAX_ARCHIVE_BYTES),
      length: z.number().int().min(1).max(ARCHIVE_CHUNK_BYTES),
    }),
  ),
  envelope(
    "archive.append",
    z
      .object({
        packageId: archivePackageIdSchema,
        data: archiveBase64Schema,
        byteLength: z.number().int().min(1).max(ARCHIVE_CHUNK_BYTES),
      })
      .refine((payload) => decodedBase64ByteLength(payload.data) === payload.byteLength, {
        message: "base64 byteLength mismatch",
      }),
  ),
  envelope(
    "archive.truncate",
    z.object({
      packageId: archivePackageIdSchema,
      size: safeInteger.max(MAX_ARCHIVE_BYTES),
    }),
  ),
  envelope("archive.finalize", z.object({ packageId: archivePackageIdSchema })),
  envelope("archive.verify", z.object({ packageId: archivePackageIdSchema })),
  envelope("archive.estimate", z.object({})),
  envelope(
    "archive.glyph-read",
    z.object({
      version: archiveGlyphVersionSchema,
      assetKey: archiveSha256Schema,
      offset: safeInteger.max(MAX_GLYPH_ASSET_BYTES),
    }),
  ),
  envelope(
    "archive.glyph-write",
    z
      .object({
        version: archiveGlyphVersionSchema,
        assetKey: archiveSha256Schema,
        offset: safeInteger.max(MAX_GLYPH_ASSET_BYTES),
        data: archiveBase64Schema,
        byteLength: z.number().int().min(0).max(ARCHIVE_CHUNK_BYTES),
        eof: z.boolean(),
      })
      .refine((payload) => decodedBase64ByteLength(payload.data) === payload.byteLength, {
        message: "base64 byteLength mismatch",
      })
      .refine((payload) => payload.offset + payload.byteLength <= MAX_GLYPH_ASSET_BYTES, {
        message: "glyph asset exceeds size limit",
      }),
  ),
  envelope(
    "archive.glyph-delete",
    z.object({
      version: archiveGlyphVersionSchema,
      assetKey: archiveSha256Schema.optional(),
    }),
  ),
  // One file at a time. An append at offset 0 starts a new one.
  envelope(
    "export.append",
    z
      .object({
        offset: safeInteger,
        data: archiveBase64Schema,
        byteLength: z.number().int().min(1).max(ARCHIVE_CHUNK_BYTES),
      })
      .refine((payload) => decodedBase64ByteLength(payload.data) === payload.byteLength, {
        message: "base64 byteLength mismatch",
      })
      .refine((payload) => payload.offset + payload.byteLength <= MAX_SAVED_FILE_BYTES, {
        message: "file exceeds size limit",
      }),
  ),
  envelope(
    "export.save",
    z.object({
      /** A suggestion for the system's dialog, never a path. */
      name: boundedText,
      byteLength: z.number().int().min(1).max(MAX_SAVED_FILE_BYTES),
    }),
  ),
  envelope("destinations.update", carDestinationsSchema.extend({ preserveSaved: z.boolean() })),
  envelope("voice.probe", z.object({})),
  envelope(
    "voice.start",
    z.object({
      requestId: boundedId,
      locale: z
        .string()
        .max(35)
        // BCP 47 subtags are 1–8 alphanumerics; singletons ("u", "x")
        // introduce extensions, as in a WebView's "de-DE-u-nu-latn".
        .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{1,8})*$/),
    }),
  ),
  envelope("voice.stop", z.object({ requestId: boundedId })),
  envelope("voice.cancel", z.object({ requestId: boundedId })),
  webHello,
  envelope("session.prepare", z.object({ startPackage: navigationStartPackageSchema })),
  envelope("session.start", z.object({})),
  envelope(
    "transit.walk-route",
    z.object({
      itineraryFingerprint: boundedId,
      legIndex: z.number().int().min(0).max(511),
      route: navigationRouteSchema,
    }),
  ),
  envelope(
    "transit.action",
    z.object({
      actionId: boundedId,
      itineraryFingerprint: boundedId,
      expectedPhase: z.enum(["walking", "waiting-to-board", "riding", "transferring", "arrived"]),
      type: z.enum(["board", "alight", "continue", "undo"]),
      legIndex: z.number().int().min(0).max(511),
    }),
  ),
  envelope(
    "session.replace",
    z.object({
      startPackage: navigationStartPackageSchema,
      // The `routeId` or `itineraryFingerprint` that the trip must still follow.
      replaces: boundedId,
    }),
  ),
  envelope(
    "route.offer",
    // The answer to an offer the trip made, never a route: the trip has it.
    // `switch` is the page taking it for a driver who lets it do so.
    z.object({ offerId: boundedId, answer: z.enum(["accept", "switch", "dismiss"]) }),
  ),
  envelope(
    "settings.update",
    z.object({
      ...groundNavigationSettingsSchema.partial().shape,
      locale: localeSchema.optional(),
      units: unitsSchema.optional(),
    }),
  ),
  /** `end` names the link, so that it never touches a newer one. */
  envelope(
    "sharing.update",
    z.discriminatedUnion("action", [
      z.object({ action: z.literal("start"), sharing: tripSharingSchema }),
      z.object({ action: z.literal("end"), token: boundedId }),
    ]),
  ),
  envelope("snapshot.request", z.object({})),
  envelope("session.stop", z.object({})),
  envelope("session.complete", z.object({})),
  envelope(
    "location.request",
    z.object({
      requestId: boundedId,
      // No continuous-watch option on purpose. A page that could ask for a
      // stream could be talked into asking for one, and there is already
      // exactly one location producer.
      accuracy: z.enum(["balanced", "precise"]),
      timeoutMs: z.number().int().min(1_000).max(30_000),
      /** How old an already-known fix may be before a new one is required. */
      maxAgeMs: z.number().int().min(0).max(120_000),
    }),
  ),
  envelope(
    "settings.open",
    // A closed enum, never a URI: an arbitrary settings URI is an arbitrary
    // intent, and the shell is not a browser for the page to steer.
    z.object({ target: z.enum(["location", "notifications", "application"]) }),
  ),
  envelope(
    "auth.open",
    z.object({
      requestId: boundedId,
      /**
       * Which reviewed operation, not which URL.
       *
       * The PKCE verifier, challenge and state are deliberately absent: the
       * shell generates all three itself. A page-supplied verifier would be a
       * verifier that had left the device, which defeats the point of having
       * one.
       */
      purpose: z.enum(AUTH_PURPOSES),
    }),
  ),
]);

export const webToNativeSchema = webToNativeMessages.or(
  webHello
    .extend({
      protocolVersion: peerVersion,
      payload: webHello.shape.payload.extend(peerRange),
    })
    .refine(incompatibleHello),
);

export const voiceEventSchema = z
  .object({
    requestId: boundedId,
    state: z.enum(["listening", "partial", "final", "ended", "error"]),
    text: z.string().max(512).optional(),
    error: z
      .enum([
        "not-allowed",
        "language-not-supported",
        "no-speech",
        "audio-capture",
        "busy",
        "unavailable",
        "aborted",
        "generic",
      ])
      .optional(),
  })
  .refine(
    (event) => event.text === undefined || event.state === "partial" || event.state === "final",
    { message: "Text requires a transcript state" },
  );

export type VoiceEvent = z.infer<typeof voiceEventSchema>;

const nativeHello = envelope(
  "native.hello",
  z.object({
    shellVersion: boundedId,
    shellBuild: boundedId,
    selectedProtocolVersion: z.number().int().min(1).max(64).nullable(),
    minProtocolVersion: z.number().int().min(1).max(64),
    maxProtocolVersion: z.number().int().min(1).max(64),
    platform: z.enum(["ios", "android"]),
    capabilities: nativeCapabilitiesSchema,
    permission: permissionStateSchema,
    locationDriver: z.enum(["expo", "native"]),
    activeSession: z
      .object({
        sessionId: boundedId,
        revision: safeInteger,
        kind: z.enum(["ground", "transit"]),
      })
      .nullable(),
    forMessageId: boundedId,
  }),
);

const sessionReplySchema = z.object({
  sessionId: boundedId,
  revision: safeInteger,
  forMessageId: boundedId,
});

const nativeToWebMessages = z.discriminatedUnion("type", [
  envelope(
    "intake.items",
    z.object({
      items: z.array(intakeItemSchema).max(10),
      canApply: z.boolean(),
      scheme: z.string().regex(/^[a-z][a-z0-9+.-]{0,100}$/),
      forMessageId: boundedId,
    }),
  ),
  envelope("intake.chunk", intakeChunkSchema.extend({ forMessageId: boundedId })),
  envelope("intake.completed", z.object({ id: intakeIdSchema, forMessageId: boundedId })),
  envelope(
    "archive.listed",
    z.object({
      records: z.array(archiveRecordEntrySchema).max(MAX_ARCHIVE_RECORDS),
      forMessageId: boundedId,
    }),
  ),
  envelope(
    "archive.record",
    z.union([
      archiveStoredSchema.extend({ forMessageId: boundedId }),
      archiveUnavailableSchema.extend({ forMessageId: boundedId }),
      z.strictObject({
        record: z.null(),
        readyBytes: z.null(),
        partialBytes: z.null(),
        forMessageId: boundedId,
      }),
    ]),
  ),
  envelope(
    "archive.status",
    z.object({
      exists: z.boolean(),
      byteLength: safeInteger.max(MAX_ARCHIVE_BYTES),
      forMessageId: boundedId,
    }),
  ),
  envelope("archive.chunk", archiveChunkSchema.extend({ forMessageId: boundedId })),
  envelope(
    "archive.written",
    z.object({ byteLength: safeInteger.max(MAX_ARCHIVE_BYTES), forMessageId: boundedId }),
  ),
  envelope(
    "archive.finalized",
    z.object({
      byteLength: safeInteger.max(MAX_ARCHIVE_BYTES),
      sha256: archiveSha256Schema,
      forMessageId: boundedId,
    }),
  ),
  envelope(
    "archive.verified",
    z.object({
      ok: z.boolean(),
      byteLength: safeInteger.max(MAX_ARCHIVE_BYTES),
      reason: archiveVerifyReasonSchema.optional(),
      forMessageId: boundedId,
    }),
  ),
  envelope(
    "archive.estimated",
    z.object({
      usage: safeInteger.max(MAX_ARCHIVE_BYTES),
      available: safeInteger.optional(),
      forMessageId: boundedId,
    }),
  ),
  envelope("archive.glyph-chunk", archiveGlyphChunkSchema.extend({ forMessageId: boundedId })),
  envelope("archive.ok", z.object({ forMessageId: boundedId })),
  envelope("export.appended", z.object({ forMessageId: boundedId })),
  envelope(
    "export.saved",
    z.object({ status: z.enum(["saved", "cancelled"]), forMessageId: boundedId }),
  ),
  envelope("destinations.updated", z.object({ forMessageId: boundedId })),
  envelope("intake.changed", z.object({ pendingCount: z.number().int().min(0).max(10) })),
  envelope("voice.availability", z.object({ forMessageId: boundedId, available: z.boolean() })),
  envelope("voice.event", voiceEventSchema),
  nativeHello,
  // What a command came to. What it changed follows in a snapshot of its own.
  envelope("session.prepared", sessionReplySchema),
  envelope("session.started", sessionReplySchema),
  envelope("session.replaced", sessionReplySchema),
  envelope("session.updated", sessionReplySchema),
  envelope(
    "session.stopped",
    z.object({
      sessionId: boundedId,
      finalStatus: z.enum(["arrived", "stopped", "expired", "error"]),
      revision: safeInteger,
      forMessageId: boundedId.optional(),
    }),
  ),
  envelope(
    "snapshot.update",
    z.object({
      snapshot: nativeSnapshotWireSchema,
      forMessageId: boundedId.optional(),
    }),
  ),
  envelope(
    "location.result",
    z.object({
      requestId: boundedId,
      status: z.enum(["ok", "denied", "unavailable", "timeout"]),
      forMessageId: boundedId,
      fix: z
        .object({
          lat: z.number().finite().min(-90).max(90),
          lng: z.number().finite().min(-180).max(180),
          accuracy: z.number().finite().nonnegative().max(100_000).optional(),
          heading: z.number().finite().min(0).max(360).optional(),
          speed: z.number().finite().nonnegative().max(1_000).optional(),
          timestampMs: safeInteger,
        })
        .optional(),
    }),
  ),
  envelope(
    "settings.result",
    z.object({
      target: z.enum(["location", "notifications", "application"]),
      status: z.enum(["opened", "unavailable", "cancelled"]),
      forMessageId: boundedId,
    }),
  ),
  envelope(
    "deep-link.open",
    // Either a root-relative query on the compiled origin, or the internal
    // "show me the running trip" intent. Never a URL the shell was handed.
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("map"), query: z.string().max(2_048) }),
      z.object({ kind: z.literal("active-navigation") }),
    ]),
  ),
  envelope(
    "auth.result",
    z.object({
      requestId: boundedId,
      /** `unsupported`: this device cannot complete the handoff, so retrying cannot help. */
      status: z.enum(["ok", "cancelled", "failed", "unsupported"]),
      /** Opaque, single-use, and exchanged by the page — never a token. */
      handoffCode: boundedId.optional(),
      state: boundedId.optional(),
      /**
       * The verifier the shell generated for this one attempt.
       *
       * It crosses only here, only to the compatible top-level document, and
       * only alongside the code it unlocks — the page needs both to redeem,
       * and neither is a credential on its own.
       */
      codeVerifier: boundedId.optional(),
      forMessageId: boundedId,
    }),
  ),
  envelope("native.error", z.object({ code: boundedText, forMessageId: boundedId })),
]);

export const nativeToWebSchema = nativeToWebMessages.or(
  nativeHello
    .extend({
      protocolVersion: peerVersion,
      payload: nativeHello.shape.payload.extend({
        ...peerRange,
        selectedProtocolVersion: z.null(),
      }),
    })
    .refine(incompatibleHello),
);

export const mobileBridgeMessageSchema = z.union([webToNativeSchema, nativeToWebSchema]);

export type WebToNativeMessage = z.infer<typeof webToNativeSchema>;
export type NativeToWebMessage = z.infer<typeof nativeToWebSchema>;
export type MobileBridgeMessage = z.infer<typeof mobileBridgeMessageSchema>;

type WithoutCorrelation<P> = P extends unknown ? Omit<P, "forMessageId"> : never;

/**
 * What a native sender supplies for one message type: the payload its schema
 * accepts, without the correlation id, which the bridge adds from the command
 * being answered.
 */
export type NativeToWebPayload<T extends NativeToWebType> = WithoutCorrelation<
  Extract<z.input<typeof nativeToWebSchema>, { type: T }>["payload"]
>;

/** What the page supplies for one command type: the payload its schema accepts. */
export type WebToNativePayload<T extends WebToNativeType> = Extract<
  z.input<typeof webToNativeSchema>,
  { type: T }
>["payload"];

// Parsing.

export const PARSE_ERROR_CODES = [
  "payload-too-large",
  "invalid-json",
  "prototype-pollution",
  "invalid-message",
  "wrong-channel",
  "timestamp-out-of-range",
  "too-many-coordinates",
  "too-many-steps",
  "too-many-legs",
] as const;

export type ParseErrorCode = (typeof PARSE_ERROR_CODES)[number];

export type ParseResult<T> =
  { ok: true; message: T } | { ok: false; error: { code: ParseErrorCode } };

const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Rejects prototype-polluting keys anywhere in the decoded value.
 *
 * `JSON.parse` does not assign `__proto__`, but a later structural copy or a
 * spread into an object literal can, so the key is refused outright rather than
 * relied upon to stay inert.
 */
function containsPollutingKey(value: unknown, depth = 0): boolean {
  if (depth > 64 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => containsPollutingKey(item, depth + 1));
  for (const key of Object.getOwnPropertyNames(value)) {
    if (POLLUTING_KEYS.has(key)) return true;
    if (containsPollutingKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

interface AggregateCounts {
  coordinates: number;
  steps: number;
  legs: number;
}

/** Counts geometry, steps and legs anywhere in the message. */
function countAggregates(value: unknown, counts: AggregateCounts, depth = 0): void {
  if (depth > 64 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) countAggregates(item, counts, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (key === "geometry" && Array.isArray(child)) counts.coordinates += child.length;
    else if (key === "steps" && Array.isArray(child)) counts.steps += child.length;
    else if (key === "legs" && Array.isArray(child)) counts.legs += child.length;
    countAggregates(child, counts, depth + 1);
  }
}

export function enforceAggregateBounds<T>(message: T): ParseResult<T> {
  const counts: AggregateCounts = { coordinates: 0, steps: 0, legs: 0 };
  countAggregates(message, counts);
  if (counts.coordinates > MAX_TOTAL_COORDINATES) {
    return { ok: false, error: { code: "too-many-coordinates" } };
  }
  if (counts.steps > MAX_TOTAL_STEPS) return { ok: false, error: { code: "too-many-steps" } };
  if (counts.legs > MAX_LEGS) return { ok: false, error: { code: "too-many-legs" } };
  return { ok: true, message };
}

export interface ParseOptions {
  expectedNonce?: string;
  /** Receiver clock, injected so the bound is testable. */
  nowMs?: number;
}

/**
 * The single entry point for untrusted bridge input, in both directions.
 *
 * Timestamps are bounds-checked but never used for ordering — session revisions
 * are the only ordering mechanism, because a page can set any clock it likes.
 */
export function parseMobileBridgeMessage(
  raw: string,
  options: ParseOptions = {},
): ParseResult<MobileBridgeMessage> {
  if (typeof raw !== "string") return { ok: false, error: { code: "invalid-message" } };
  if (new TextEncoder().encode(raw).byteLength > MAX_MESSAGE_BYTES) {
    return { ok: false, error: { code: "payload-too-large" } };
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { ok: false, error: { code: "invalid-json" } };
  }
  if (containsPollutingKey(decoded)) return { ok: false, error: { code: "prototype-pollution" } };

  const parsed = mobileBridgeMessageSchema.safeParse(decoded);
  // Zod's issue list echoes the received value; only the stable code escapes.
  if (!parsed.success) return { ok: false, error: { code: "invalid-message" } };

  if (
    parsed.data.type === "destinations.update" &&
    new TextEncoder().encode(raw).byteLength > 64 * 1024
  ) {
    return { ok: false, error: { code: "payload-too-large" } };
  }
  if (options.expectedNonce && parsed.data.channelNonce !== options.expectedNonce) {
    return { ok: false, error: { code: "wrong-channel" } };
  }
  if (options.nowMs !== undefined) {
    if (Math.abs(options.nowMs - parsed.data.sentAtMs) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, error: { code: "timestamp-out-of-range" } };
    }
  }
  return enforceAggregateBounds(parsed.data);
}
