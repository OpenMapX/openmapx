import { z } from "zod";
import {
  groundStartPackageSchema,
  lngLatSchema,
  localeSchema,
  type NavigationStartPackage,
  transitStartPackageSchema,
  unitsSchema,
} from "./mobileProtocol";
import { activeAlertSchema } from "./nativeSnapshot";

/**
 * The persisted active navigation session — native's source of truth.
 *
 * Deliberately a new schema rather than an extension of the browser's
 * ground-only `offlineSession`: transit needs stateful leg progress, a rotating
 * refresh token and scheduled alert identities, and quietly widening the browser
 * schema would make both harder to reason about.
 *
 * Three rules shape it:
 *
 *  - **No location history.** Only the last accepted fix is kept. Keys that
 *    would accumulate a track are rejected outright rather than ignored.
 *  - **Revisions are the ordering mechanism.** Every committed mutation
 *    increments by exactly one, so a stale command cannot overwrite newer state.
 *  - **It expires.** Twenty-four hours, so a forgotten session cannot keep
 *    tracking indefinitely.
 */

export const MOBILE_NAVIGATION_SESSION_SCHEMA_VERSION = 3 as const;
export const MOBILE_NAVIGATION_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Cap on each cue/event ledger, trimmed oldest-first. */
export const MOBILE_SESSION_LEDGER_LIMIT = 512;

const boundedId = z.string().min(1).max(128);
const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const fixSchema = z
  .object({
    coords: lngLatSchema,
    accuracy: z.number().finite().nonnegative(),
    heading: z.number().finite().nullish(),
    speed: z.number().finite().nullish(),
    timestampMs: safeInteger,
    coasted: z.boolean().optional(),
  })
  .strict();

const ledgerSchema = z
  .object({
    spoken: z.array(boundedId).max(MOBILE_SESSION_LEDGER_LIMIT),
    events: z.array(boundedId).max(MOBILE_SESSION_LEDGER_LIMIT),
  })
  .strict()
  .refine(
    (ledger) =>
      new Set(ledger.spoken).size === ledger.spoken.length &&
      new Set(ledger.events).size === ledger.events.length,
    { message: "cue and event ledgers must not contain duplicates" },
  );

const navTickStateSchema = z
  .object({
    offRouteScore: z.number().finite(),
    lastRerouteAtMs: safeInteger.nullable(),
    rerouteBackoffMs: z.number().finite().nonnegative(),
    spokenCues: z.array(z.string().max(128)).max(2_000),
    speedEstimate: z
      .object({
        timestampMs: safeInteger,
        weight: z.number().finite().positive(),
        meanAgeSeconds: z.number().finite().nonpositive(),
        meanAlongMeters: z.number().finite().nonnegative(),
        varianceSeconds: z.number().finite().nonnegative(),
        covarianceMetersSeconds: z.number().finite(),
        reportedSpeedMps: z.number().finite().nonnegative(),
        reportedSpeedWeight: z.number().finite().nonnegative().max(1),
        speedMps: z.number().finite().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .passthrough();

const groundRerouteStateSchema = z
  .object({
    status: z.enum(["idle", "pending", "in-flight", "unavailable", "failed"]),
    requestId: boundedId.optional(),
    requestedAtMs: safeInteger.optional(),
    attempts: z.number().int().nonnegative().max(64).default(0),
    nextAttemptAtMs: safeInteger.optional(),
    lastFailureCode: z.string().max(64).optional(),
  })
  .strict();

const landmarkReferenceSchema = z
  .object({
    stepIndex: z.number().int().nonnegative(),
    category: z.enum([
      "fuel",
      "church",
      "mosque",
      "synagogue",
      "pharmacy",
      "supermarket",
      "fast_food",
    ]),
    brand: z.string().min(1).max(40).optional(),
  })
  .strict();

const countrySpanSchema = z
  .object({
    fromMeters: z.number().finite(),
    toMeters: z.number().finite(),
    countryCode: z.string().max(8).nullable(),
  })
  .strict();

/** An alert on the route. Its other fields are the source's own and stay as they came. */
const routeAlertSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().max(64),
    coord: lngLatSchema,
    alongMeters: z.number().finite().nonnegative(),
  })
  .passthrough();

const roadHazardsSchema = z
  .object({
    /** Situations on the route ahead, and how far to trust that nothing is missing. */
    incidents: z.array(routeAlertSchema),
    incidentStatus: z.enum(["loading", "fresh", "stale"]),
    /** Counts the complete answers about incidents. */
    incidentRevision: safeInteger,
    /** Whether a source of incidents could not be asked the last time. */
    incidentsMissing: z.boolean(),
    /** The situations of the first complete answer: what the route was planned with. */
    knownIncidentIds: z.array(z.string()).optional(),
    /** Cameras, crossings and the like from the map. */
    alerts: z.array(
      routeAlertSchema.extend({
        /**
         * The countries at both ends of the approach to a camera, looked up where
         * the route's own have a gap. Null where the lookup found none.
         */
        countries: z.array(z.string().nullable()).max(2).optional(),
      }),
    ),
  })
  .strict();

const routeTimingSchema = z
  .object({
    fromMeters: z.number().finite().nonnegative(),
    remaining: z.array(z.tuple([z.number().finite(), z.number().finite()])),
  })
  .strict();

const routeOfferSchema = z
  .object({
    offerId: boundedId,
    /** Everything the trip needs to follow the offered route. */
    startPackage: groundStartPackageSchema,
    savedSeconds: z.number().finite().nonnegative(),
    offeredAtMs: safeInteger,
  })
  .strict();

/**
 * The route being followed: what the trip was started or replaced with, and
 * what the session has learned about that route since. All of it is stored
 * apart from the rest of the session and written only when it changes, not with
 * every fix, so whatever is large and belongs to the route is kept here.
 */
const guidedRouteSchema = groundStartPackageSchema.extend({
  /** Posted limits, one per segment, where the route itself carries none. */
  speedLimits: z.array(z.number().finite().nullable()).optional(),
  /** Traffic-signal along-distances, for traffic-light prompts. */
  signalsAlong: z.array(z.number().finite()).optional(),
  /** Along-distance spans whose signals were matched. */
  signalSpans: z
    .array(z.object({ from: z.number().finite(), to: z.number().finite() }).strict())
    .optional(),
  /** Landmarks voice prompts may name, per manoeuvre step. */
  landmarkReferences: z.array(landmarkReferenceSchema).optional(),
  routeCountries: z.array(countrySpanSchema).optional(),
  /** The OSM way each manoeuvre is approached on, by step index. */
  approachWayIds: z.record(z.string(), z.number().int()).optional(),
  hazards: roadHazardsSchema.optional(),
  timing: routeTimingSchema.optional(),
  offer: routeOfferSchema.optional(),
});

const groundPayloadSchema = z
  .object({
    startPackage: guidedRouteSchema,
    tickState: navTickStateSchema,
    progress: z.record(z.string(), z.unknown()).nullable(),
    weakGps: z.boolean(),
    offRoute: z.boolean(),
    coasting: z.boolean(),
    currentSpeedLimit: z.number().finite().nullable(),
    coastingAnchor: z
      .object({
        acceptedAtMs: safeInteger,
        alongMeters: z.number().finite().nonnegative(),
        speedMps: z.number().finite().nonnegative(),
      })
      .strict()
      .optional(),
    /** How far along the route signals and speed limits for its next stretch were last requested. */
    referencesAskedAtMeters: z.number().finite().nonnegative().optional(),
    /** Whether the last request for them failed. */
    referencesFailed: z.boolean().optional(),
    /** When, and for which stretch, the hazards ahead were last requested. */
    hazardsAsked: z
      .object({ atMs: safeInteger, bucket: z.number().int().nonnegative() })
      .strict()
      .optional(),
    activeAlert: activeAlertSchema.strict().optional(),
    /** When the route was last compared with what the router would plan now. */
    routeCheckedAtMs: safeInteger.optional(),
    /** Whether the router knew the traffic the last time it was asked. */
    trafficKnown: z.boolean().optional(),
    /** The driver declined a faster route; none is offered on this route again. */
    offersDeclined: z.boolean().optional(),
    reroute: groundRerouteStateSchema,
    /** Recent successful reroutes and the pause they imposed, for the churn guard. */
    rerouteChurn: z
      .object({
        successAtMs: z.array(safeInteger).max(16),
        cooldownUntilMs: safeInteger.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const transitTickStateSchema = z
  .object({
    currentLegIndex: z.number().int().nonnegative().max(512),
    currentWalkStepIndex: z.number().int().nonnegative().max(10_000),
    walkRevision: safeInteger.optional(),
    phase: z.enum(["walking", "waiting-to-board", "riding", "transferring", "arrived"]),
    lastAcceptedFix: fixSchema.optional(),
    lastProgressAtMs: safeInteger.optional(),
    legEnteredAtMs: safeInteger,
    stopCursor: z.number().int().min(0).max(2000).optional(),
    alongMeters: z.number().finite().nonnegative().optional(),
    stopTracking: z
      .object({
        alongTimestampMs: safeInteger.optional(),
        candidateAlongMeters: z.number().finite().nonnegative().optional(),
        candidateTimestampMs: safeInteger.optional(),
      })
      .strict()
      .optional(),
    reachedStepEnd: z.boolean().optional(),
    distanceToNextStepMeters: z.number().finite().nonnegative().optional(),
    progressConfidence: z.enum(["gps", "uncertain", "stale"]).optional(),
    offPlan: z.boolean().optional(),
    lastActionId: boundedId.optional(),
    lastAction: z
      .object({
        type: z.enum(["board", "alight", "continue"]),
        legIndex: safeInteger,
        atMs: safeInteger,
        previous: z
          .object({
            currentLegIndex: safeInteger,
            legEnteredAtMs: safeInteger.optional(),
            phase: z.enum(["walking", "waiting-to-board", "riding", "transferring", "arrived"]),
            currentWalkStepIndex: safeInteger,
            stopCursor: z.number().int().min(0).max(2000),
            alongMeters: z.number().finite().nonnegative(),
            offPlan: z.boolean().optional(),
            emittedEventIds: z.array(boundedId).max(MOBILE_SESSION_LEDGER_LIMIT).optional(),
          })
          .strict(),
      })
      .strict()
      .optional(),
    spokenCueIds: z.array(boundedId).max(MOBILE_SESSION_LEDGER_LIMIT),
    emittedEventIds: z.array(boundedId).max(MOBILE_SESSION_LEDGER_LIMIT),
  })
  .strict();

const transitPayloadSchema = z
  .object({
    startPackage: transitStartPackageSchema,
    navigationDataRevision: safeInteger.optional(),
    tickState: transitTickStateSchema,
    progress: z.record(z.string(), z.unknown()).nullable(),
    confidence: z.enum(["gps", "schedule", "stale"]),
    /**
     * The rotating live-refresh token. Native is its exclusive consumer; it is
     * stripped from every snapshot, event, notification and diagnostic.
     */
    refreshToken: z.string().max(4_096).nullable(),
    refresh: z
      .object({
        status: z.enum(["ready", "in-flight", "stale", "broken"]),
        generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        requestId: boundedId.optional(),
        nextAttemptAtMs: safeInteger.optional(),
        firstAttemptAtMs: safeInteger.optional(),
        ambiguousAttempts: z.number().int().nonnegative().max(3).optional(),
        attempts: z.number().int().nonnegative().max(64).default(0),
        updateRequired: z.literal(true).optional(),
      })
      .strict(),
  })
  .strict();

const baseSessionShape = {
  schemaVersion: z.literal(MOBILE_NAVIGATION_SESSION_SCHEMA_VERSION),
  sessionId: boundedId,
  revision: safeInteger,
  status: z.enum(["preparing", "active", "arrived", "stopped", "expired", "error"]),
  startedAtMs: safeInteger,
  updatedAtMs: safeInteger,
  expiresAtMs: safeInteger,
  locale: localeSchema,
  units: unitsSchema,
  connectivity: z.enum(["online", "offline", "unknown"]),
  permissionMode: z.enum(["background", "foreground-only"]),
  cueLedger: ledgerSchema,
  lastAcceptedFix: fixSchema.optional(),
};

const groundSessionSchema = z
  .object({ ...baseSessionShape, kind: z.literal("ground"), payload: groundPayloadSchema })
  .strict();

const transitSessionSchema = z
  .object({ ...baseSessionShape, kind: z.literal("transit"), payload: transitPayloadSchema })
  .strict();

interface SessionTimes {
  startedAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
}

/**
 * Timestamps must be internally consistent, and no session may outlive the
 * 24-hour cap — that cap is what stops a forgotten session from tracking
 * indefinitely, so it is enforced on read as well as on write.
 */
function hasCoherentLifetime(session: SessionTimes): boolean {
  if (session.updatedAtMs < session.startedAtMs) return false;
  if (session.expiresAtMs <= session.startedAtMs) return false;
  return session.expiresAtMs - session.startedAtMs <= MOBILE_NAVIGATION_SESSION_MAX_AGE_MS;
}

const LIFETIME_MESSAGE = {
  message: "session timestamps must be coherent and within the 24-hour maximum",
};

export const mobileNavigationSessionSchema = z.union([
  groundSessionSchema.refine(hasCoherentLifetime, LIFETIME_MESSAGE),
  transitSessionSchema.refine(hasCoherentLifetime, LIFETIME_MESSAGE),
]);

const withoutStartPackage = { startPackage: true } as const;

const groundSessionStateSchema = groundSessionSchema
  .extend({ payload: groundPayloadSchema.omit(withoutStartPackage) })
  .refine(hasCoherentLifetime, LIFETIME_MESSAGE);

const transitSessionStateSchema = transitSessionSchema
  .extend({ payload: transitPayloadSchema.omit(withoutStartPackage) })
  .refine(hasCoherentLifetime, LIFETIME_MESSAGE);

export type GroundMobileSession = z.infer<typeof groundSessionSchema>;
export type GuidedRoute = GroundMobileSession["payload"]["startPackage"];
export type RoadHazards = NonNullable<GuidedRoute["hazards"]>;
export type RouteOffer = NonNullable<GuidedRoute["offer"]>;
export type TransitMobileSession = z.infer<typeof transitSessionSchema>;
export type MobileNavigationSession = GroundMobileSession | TransitMobileSession;

/**
 * The only thing that outlives a finished session.
 *
 * Enough for a reloaded page to render an outcome, and nothing more: no route,
 * no fix, no stop name, no cue text, no token.
 */
export const mobileTerminalAckSchema = z
  .object({
    sessionId: boundedId,
    kind: z.enum(["ground", "transit"]),
    finalStatus: z.enum(["arrived", "stopped", "expired", "error"]),
    finalRevision: safeInteger,
    completedAtMs: safeInteger,
  })
  .strict();

export type MobileTerminalAck = z.infer<typeof mobileTerminalAckSchema>;

export type SessionParseResult =
  { ok: true; session: MobileNavigationSession } | SessionParseFailure;

interface SessionParseFailure {
  ok: false;
  code: "unsupported-schema" | "invalid-session";
}

/**
 * Parses persisted JSON. Never mutates the input, and always returns a
 * deep copy so a caller cannot accidentally share mutable arrays with storage.
 */
export function parseMobileSession(value: unknown): SessionParseResult {
  const decoded = typeof value === "string" ? safeJsonParse(value) : value;
  const unusable = unusableSchemaVersion(decoded);
  if (unusable) return unusable;

  const parsed = mobileNavigationSessionSchema.safeParse(decoded);
  if (!parsed.success) return { ok: false, code: "invalid-session" };
  return { ok: true, session: structuredClone(parsed.data) as MobileNavigationSession };
}

/**
 * Parses the persisted JSON of a session whose start package is kept elsewhere.
 *
 * The package holds the whole route and stays the same from one fix to the next,
 * while the rest of the session is small and changes with every fix. `startPackage`
 * must come from a session that already parsed: it is not validated again, and the
 * returned session refers to that same object instead of to a copy.
 */
export function parseMobileSessionState(
  text: string,
  startPackage: NavigationStartPackage,
): SessionParseResult {
  const decoded = safeJsonParse(text);
  const unusable = unusableSchemaVersion(decoded);
  if (unusable) return unusable;

  if (startPackage.kind === "ground") {
    const { data } = groundSessionStateSchema.safeParse(decoded);
    if (data) return { ok: true, session: { ...data, payload: { ...data.payload, startPackage } } };
  } else {
    const { data } = transitSessionStateSchema.safeParse(decoded);
    if (data) return { ok: true, session: { ...data, payload: { ...data.payload, startPackage } } };
  }
  return { ok: false, code: "invalid-session" };
}

function unusableSchemaVersion(decoded: unknown): SessionParseFailure | null {
  const version = (decoded as { schemaVersion?: unknown } | null | undefined)?.schemaVersion;
  if (typeof version !== "number") return { ok: false, code: "invalid-session" };
  return version === MOBILE_NAVIGATION_SESSION_SCHEMA_VERSION
    ? null
    : { ok: false, code: "unsupported-schema" };
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function isMobileSessionExpired(session: MobileNavigationSession, nowMs: number): boolean {
  return nowMs >= session.expiresAtMs;
}

/** Appends to a ledger, dropping the oldest entries beyond the cap. */
export function appendToLedger(ledger: string[], ids: readonly string[]): string[] {
  const next = [...ledger];
  for (const id of ids) if (!next.includes(id)) next.push(id);
  return next.length > MOBILE_SESSION_LEDGER_LIMIT
    ? next.slice(next.length - MOBILE_SESSION_LEDGER_LIMIT)
    : next;
}

export interface RedactedSession {
  kind: "ground" | "transit";
  status: MobileNavigationSession["status"];
  revision: number;
  ageMs: number;
  connectivity: MobileNavigationSession["connectivity"];
  permissionMode: MobileNavigationSession["permissionMode"];
  spokenCueCount: number;
  eventCount: number;
  hasLastFix: boolean;
}

/**
 * What a diagnostic export may contain about a session: shape and counts only.
 * No coordinates, geometry, stop names, instructions, tokens or cue text.
 */
export function redactSessionForDiagnostics(
  session: MobileNavigationSession,
  nowMs: number,
): RedactedSession {
  return {
    kind: session.kind,
    status: session.status,
    revision: session.revision,
    ageMs: Math.max(0, nowMs - session.startedAtMs),
    connectivity: session.connectivity,
    permissionMode: session.permissionMode,
    spokenCueCount: session.cueLedger.spoken.length,
    eventCount: session.cueLedger.events.length,
    hasLastFix: session.lastAcceptedFix !== undefined,
  };
}
