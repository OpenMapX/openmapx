import { savedCreateJourneySchema, savedPlaceSchema } from "@openmapx/core/api-contracts";
import { REQUEST_STATUSES } from "@openmapx/core/privacy";
import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { db as defaultDb } from "../db/index.js";
import { PRIVACY_ADMIN_NOTIFICATION_TEMPLATES } from "../db/privacy-schema.js";
import {
  account,
  accountActionReceipt,
  accountMailOutbox,
  adminActionReauthentication,
  adminAuditLog,
  adminJob,
  authPolicyApplication,
  authPolicyState,
  configurationMigrationPreview,
  dataDisclosureEvent,
  dataManagerOfflinePackageArtifactReference,
  dataManagerOfflinePackageJob,
  dataManagerOfflinePackageJobOwner,
  dataSubjectRequest,
  dataSubjectRequestEvent,
  dataSubjectRequestNotification,
  dataSubjectRequestTask,
  integrationApplicationReceipt,
  integrationSecret,
  labeledPlace,
  mangroveKeypair,
  mangroveKeypairWrap,
  mobileAuthHandoff,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  passkey,
  personalTimelineConnection,
  personalVehicle,
  savedJourney,
  savedList,
  savedListGrant,
  savedPlace,
  session,
  sessionAuthAssurance,
  shareLink,
  systemSecret,
  systemSetting,
  twoFactor,
  user,
  verification,
} from "../db/schema.js";
import {
  loadDestinationFacts,
  projectDestination,
  projectJourney,
} from "../services/destination-projection.js";
import { deriveOfflinePackagePrincipal } from "../services/offline-package-principal.js";
import {
  parseStoredSnapshot,
  projectStoredSnapshotWithFacts,
  type RouteSharePayload,
  routeShareLabel,
} from "../services/share-links.js";
import { ARCHIVE_SCHEMA_IDS, portableSchemaId } from "./archive-schema-ids.js";
import { getSubjectDataRegistration, subjectDataCatalogue } from "./catalogue.js";
import {
  type CollectorSourcePart,
  type CollectorSourcePartEntry,
  projectSubjectRecord,
  stableRecordId,
} from "./collectors.js";
import { EncryptedSourceSpool } from "./encrypted-source-spool.js";
import { encodeGeoJson, encodeJsonArray, encodeJsonLines } from "./primary-source-stream.js";

export interface OpenMapxCollectorContext {
  userId: string;
  /** Trusted current case ID, supplied by the self-service export, the
   * administrator export or the manual backup export script. */
  requestId?: string;
  cutoffAt: Date;
  database?: typeof defaultDb;
  offlinePrincipalKey?: Buffer;
  snapshotAt?: Date;
  excludedRegistrationIds?: ReadonlySet<string>;
  streamingLimits?: {
    parentDirectory?: string;
    maxMemberBytes?: number;
    maxTotalBytes?: number;
    maxFiles?: number;
    maxRecords?: number;
  };
}

type QueryDb = typeof defaultDb;
const PRIMARY_QUERY_PAGE_SIZE = 256;

interface DrizzleCursorQuery<T> extends PromiseLike<T[]> {
  toSQL(): { sql: string; params: unknown[] };
  _prepare?: () => {
    client: {
      unsafe(
        query: string,
        parameters: unknown[],
      ): {
        values(): { cursor(pageSize: number): AsyncIterable<unknown[][]> };
      };
    };
    queryString: string;
    params: unknown[];
    fields: Array<{
      path: string[];
      field: {
        mapFromDriverValue?: (value: unknown) => unknown;
        decoder?: { mapFromDriverValue(value: unknown): unknown };
        sql?: { decoder?: { mapFromDriverValue(value: unknown): unknown } };
      };
    }>;
  };
}

type TypedRow = Record<string, unknown>;

function mapPreparedRow<T extends TypedRow>(
  fields: NonNullable<ReturnType<NonNullable<DrizzleCursorQuery<T>["_prepare"]>>>["fields"],
  row: unknown[],
): T {
  const result: Record<string, unknown> = {};
  for (const [index, selected] of fields.entries()) {
    const raw = row[index];
    let value = raw;
    if (raw !== null) {
      if (typeof selected.field.mapFromDriverValue === "function")
        value = selected.field.mapFromDriverValue(raw);
      else {
        const decoder = selected.field.decoder ?? selected.field.sql?.decoder;
        if (decoder) value = decoder.mapFromDriverValue(raw);
      }
    }
    let target = result;
    for (const [pathIndex, path] of selected.path.entries()) {
      if (pathIndex === selected.path.length - 1) target[path] = value;
      else {
        const child = target[path];
        if (!child || typeof child !== "object") target[path] = {};
        target = target[path] as Record<string, unknown>;
      }
    }
  }
  return result as T;
}

/** Stream a projected Drizzle query with postgres.js' transaction-bound cursor.
 * The fallback exists for focused query-builder fixtures; production snapshot
 * collection always supplies the Postgres transaction session. */
export async function* streamDrizzleRows<T extends TypedRow>(
  query: DrizzleCursorQuery<T>,
  _database: QueryDb,
  pageSize = PRIMARY_QUERY_PAGE_SIZE,
): AsyncGenerator<T> {
  const prepared = query._prepare?.();
  if (prepared) {
    for await (const page of prepared.client
      .unsafe(prepared.queryString, prepared.params)
      .values()
      .cursor(pageSize)) {
      for (const row of page) yield mapPreparedRow<T>(prepared.fields, row);
    }
    return;
  }
  // Query-builder fixtures do not expose Drizzle's prepared projection mapper.
  // Await them normally rather than returning unmapped driver column names.
  for (const row of await query) yield row;
}

function dbOf(context: OpenMapxCollectorContext): QueryDb {
  return context.database ?? defaultDb;
}
function pseudonymousIdentifier(value: unknown): string | null {
  return typeof value === "string" && value.length > 0
    ? stableRecordId("privacy-identifier", value)
    : null;
}
const storedLocation = savedPlaceSchema
  .pick({
    lat: true,
    lng: true,
    name: true,
    address: true,
    placeId: true,
    ids: true,
    fieldContributors: true,
  })
  .strip();

function portablePlaceProjection() {
  // Avoid loading the host and provider registry for an empty cursor. A
  // nonempty export still uses one consistent view for the whole category.
  let facts: Awaited<ReturnType<typeof loadDestinationFacts>> | undefined;
  return async (row: ProjectedRow) => {
    facts ??= await loadDestinationFacts();
    const parsed = storedLocation.safeParse(row);
    const place = parsed.success && projectDestination(parsed.data, facts, "private");
    const coordinates = [row.lng, row.lat];
    // This collector is owner-only. Keep opaque data out of the ordinary
    // location fields so file renderers cannot present it as verified.
    if (!place) return { id: row.id, coordinates, unavailable: row };
    return {
      ...row,
      ...place,
      ids: place.ids ?? null,
      fieldContributors: place.fieldContributors ?? null,
      coordinates,
    };
  };
}

function safeAuditDetails(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const allowed = [
    "operation",
    "resource",
    "status",
    "reasonCode",
    "serviceId",
    "integrationId",
    "createdAt",
  ];
  return Object.fromEntries(
    allowed
      .filter((key) => {
        const candidate = source[key];
        return (
          candidate === null ||
          typeof candidate === "string" ||
          typeof candidate === "number" ||
          typeof candidate === "boolean"
        );
      })
      .map((key) => [key, source[key]]),
  );
}

type ProjectedRow = Record<string, unknown>;

const OAUTH_POLICY_CODES = ["oauth-secret-redacted", "opaque-identifier-redacted"];

/** OAuth record identifiers become pseudonymous digests. */
function digestOAuthIds({ id, clientId, sessionId, referenceId, ...row }: ProjectedRow) {
  return {
    ...row,
    resourceIdDigest: pseudonymousIdentifier(id),
    clientIdDigest: pseudonymousIdentifier(clientId),
    sessionIdDigest: pseudonymousIdentifier(sessionId),
    referenceIdDigest: pseudonymousIdentifier(referenceId),
  };
}

function shareLinkRecord(
  { snapshot: _snapshot, targetId, ...row }: ProjectedRow,
  snapshot: unknown,
): ProjectedRow {
  return { ...row, targetIdDigest: pseudonymousIdentifier(targetId), snapshot };
}

/**
 * The share links, and after a link to a shared list one record for each of
 * its places. A list holds up to 1,000 places with their sources, which is more
 * than one record may take.
 */
async function* shareLinkRecords(rows: AsyncIterable<ProjectedRow>): AsyncGenerator<ProjectedRow> {
  let listFacts: Awaited<ReturnType<typeof loadDestinationFacts>> | undefined;
  let routes: { row: ProjectedRow; route: RouteSharePayload }[] = [];
  async function* projectedRoutes(): AsyncGenerator<ProjectedRow> {
    const page = routes;
    routes = [];
    if (page.length === 0) return;
    const facts = await loadDestinationFacts(page.map(({ route }) => route));
    for (const { row, route } of page) {
      const projected = projectJourney(route, facts, "public");
      yield shareLinkRecord({ ...row, label: routeShareLabel(projected) }, projected);
    }
  }
  for await (const row of rows) {
    const stored =
      typeof row.targetType === "string" && typeof row.snapshotVersion === "number"
        ? parseStoredSnapshot(row.targetType, row.snapshotVersion, row.snapshot)
        : null;
    if (stored?.targetType === "route") {
      // Small, and their places are looked up together.
      routes.push({ row, route: stored.route });
      if (routes.length >= PRIMARY_QUERY_PAGE_SIZE) yield* projectedRoutes();
      continue;
    }
    listFacts ??= stored ? await loadDestinationFacts() : undefined;
    const projected = stored && listFacts && projectStoredSnapshotWithFacts(stored, listFacts);
    const list = projected?.targetType === "list" ? projected.list : null;
    yield shareLinkRecord(
      row.targetType === "route" ? { ...row, label: null } : row,
      list && { name: list.name, icon: list.icon, placeCount: list.places.length },
    );
    for (const [index, place] of (list?.places ?? []).entries())
      yield { shareLinkId: row.id, position: index + 1, ...place };
  }
  yield* projectedRoutes();
}

async function* projectedRows(
  database: QueryDb,
  query: DrizzleCursorQuery<ProjectedRow>,
  category: string,
  options: {
    portable?: boolean;
    policyCodes?: string[];
    map?: (row: ProjectedRow) => ProjectedRow | Promise<ProjectedRow>;
    mapPage?: (rows: ProjectedRow[]) => ProjectedRow[] | Promise<ProjectedRow[]>;
    /** Reads the rows itself, for a category whose rows do not each make one record. */
    mapRows?: (rows: AsyncIterable<ProjectedRow>) => AsyncIterable<ProjectedRow>;
    /** Rows held in memory at a time, for rows that can be large. */
    pageSize?: number;
  } = {},
): AsyncGenerator<ReturnType<typeof projectSubjectRecord>> {
  if (options.mapRows) {
    for await (const mapped of options.mapRows(
      streamDrizzleRows(query, database, options.pageSize),
    ))
      yield projectSubjectRecord(category, mapped, options.portable ?? false, options.policyCodes);
    return;
  }
  if (options.mapPage) {
    let page: ProjectedRow[] = [];
    for await (const row of streamDrizzleRows(query, database)) {
      page.push(row);
      if (page.length >= PRIMARY_QUERY_PAGE_SIZE) {
        const batch = page;
        page = [];
        for (const mapped of await options.mapPage(batch)) {
          yield projectSubjectRecord(
            category,
            mapped,
            options.portable ?? false,
            options.policyCodes,
          );
        }
      }
    }
    if (page.length > 0) {
      for (const mapped of await options.mapPage(page)) {
        yield projectSubjectRecord(
          category,
          mapped,
          options.portable ?? false,
          options.policyCodes,
        );
      }
    }
    return;
  }
  for await (const row of streamDrizzleRows(query, database)) {
    yield projectSubjectRecord(
      category,
      options.map ? await options.map(row) : row,
      options.portable ?? false,
      options.policyCodes,
    );
  }
}

/** Ownership-first production projections consumed through the transaction's
 * fixed-size postgres cursor pages. */
export async function* streamOpenMapxRegistrationRecords(
  registrationId: string,
  context: OpenMapxCollectorContext,
): AsyncGenerator<ReturnType<typeof projectSubjectRecord>> {
  const registration = getSubjectDataRegistration(registrationId);
  if (registration?.strategy !== "collector") return;
  const database = dbOf(context);
  const category = registration.category;
  const cutoff = context.cutoffAt;
  const emit = (
    query: unknown,
    options?: Parameters<typeof projectedRows>[3],
  ): AsyncGenerator<ReturnType<typeof projectSubjectRecord>> =>
    projectedRows(database, query as DrizzleCursorQuery<ProjectedRow>, category, options);

  switch (registrationId) {
    case "account-profile":
      yield* emit(
        database
          .select({
            id: user.id,
            name: user.name,
            email: user.email,
            emailVerified: user.emailVerified,
            image: user.image,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
            role: user.role,
            banned: user.banned,
            banReason: user.banReason,
            banExpires: user.banExpires,
            normalizedEmail: user.normalizedEmail,
            twoFactorEnabled: user.twoFactorEnabled,
          })
          .from(user)
          .where(and(eq(user.id, context.userId), lte(user.createdAt, cutoff)))
          .orderBy(asc(user.id)),
        { portable: true },
      );
      return;
    case "auth-accounts":
      yield* emit(
        database
          .select({
            id: account.id,
            accountId: account.accountId,
            providerId: account.providerId,
            scope: account.scope,
            accessTokenExpiresAt: account.accessTokenExpiresAt,
            refreshTokenExpiresAt: account.refreshTokenExpiresAt,
            createdAt: account.createdAt,
            updatedAt: account.updatedAt,
            hasAccessToken: sql<boolean>`(${account.accessToken} is not null)`,
            hasRefreshToken: sql<boolean>`(${account.refreshToken} is not null)`,
            hasIdToken: sql<boolean>`(${account.idToken} is not null)`,
            hasPassword: sql<boolean>`(${account.password} is not null)`,
          })
          .from(account)
          .where(and(eq(account.userId, context.userId), lte(account.createdAt, cutoff)))
          .orderBy(asc(account.id)),
        { policyCodes: ["credential-redacted", "secret-presence-only"] },
      );
      return;
    case "auth-sessions":
      yield* emit(
        database
          .select({
            id: session.id,
            expiresAt: session.expiresAt,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            ipAddress: session.ipAddress,
            userAgent: session.userAgent,
            impersonatedBy: session.impersonatedBy,
          })
          .from(session)
          .where(and(eq(session.userId, context.userId), lte(session.createdAt, cutoff)))
          .orderBy(asc(session.id)),
        {
          policyCodes: ["session-token-redacted"],
          map: ({ id, ...row }) => ({ sessionDigest: pseudonymousIdentifier(id), ...row }),
        },
      );
      yield* emit(
        database
          .select({
            sessionId: sessionAuthAssurance.sessionId,
            method: sessionAuthAssurance.method,
            authenticatedAt: sessionAuthAssurance.authenticatedAt,
            createdAt: sessionAuthAssurance.createdAt,
          })
          .from(sessionAuthAssurance)
          .where(
            and(
              eq(sessionAuthAssurance.userId, context.userId),
              lte(sessionAuthAssurance.createdAt, cutoff),
            ),
          )
          .orderBy(asc(sessionAuthAssurance.sessionId)),
        {
          policyCodes: ["session-token-redacted"],
          map: ({ sessionId, ...row }) => ({
            sessionDigest: pseudonymousIdentifier(sessionId),
            ...row,
          }),
        },
      );
      yield* emit(
        database
          .select({
            id: adminActionReauthentication.id,
            purpose: adminActionReauthentication.purpose,
            status: adminActionReauthentication.status,
            createdAt: adminActionReauthentication.createdAt,
            expiresAt: adminActionReauthentication.expiresAt,
            completedAt: adminActionReauthentication.completedAt,
            consumedAt: adminActionReauthentication.consumedAt,
          })
          .from(adminActionReauthentication)
          .where(
            and(
              eq(adminActionReauthentication.actorUserId, context.userId),
              lte(adminActionReauthentication.createdAt, cutoff),
            ),
          )
          .orderBy(asc(adminActionReauthentication.id)),
        {
          policyCodes: ["session-token-redacted"],
          map: ({ id, ...row }) => ({ challengeDigest: pseudonymousIdentifier(id), ...row }),
        },
      );
      return;
    case "auth-passkeys":
      yield* emit(
        database
          .select({
            id: passkey.id,
            name: passkey.name,
            publicKey: passkey.publicKey,
            credentialID: passkey.credentialID,
            counter: passkey.counter,
            deviceType: passkey.deviceType,
            backedUp: passkey.backedUp,
            transports: passkey.transports,
            createdAt: passkey.createdAt,
            aaguid: passkey.aaguid,
          })
          .from(passkey)
          .where(
            and(
              eq(passkey.userId, context.userId),
              or(sql`${passkey.createdAt} is null`, lte(passkey.createdAt, cutoff)),
            ),
          )
          .orderBy(asc(passkey.id)),
        { policyCodes: ["authentication-key-metadata"] },
      );
      return;
    case "auth-two-factor":
      yield* emit(
        database
          .select({
            id: twoFactor.id,
            verified: twoFactor.verified,
            failedVerificationCount: twoFactor.failedVerificationCount,
            lockedUntil: twoFactor.lockedUntil,
          })
          .from(twoFactor)
          .where(eq(twoFactor.userId, context.userId))
          .orderBy(asc(twoFactor.id)),
        { policyCodes: ["authentication-secret"], map: (row) => ({ enabled: true, ...row }) },
      );
      return;
    case "auth-verifications":
      yield* emit(
        database
          .select({
            id: verification.id,
            identifier: verification.identifier,
            expiresAt: verification.expiresAt,
            createdAt: verification.createdAt,
            updatedAt: verification.updatedAt,
          })
          .from(verification)
          .innerJoin(user, eq(verification.identifier, user.email))
          .where(and(eq(user.id, context.userId), lte(verification.createdAt, cutoff)))
          .orderBy(asc(verification.id)),
        { policyCodes: ["challenge-redacted"] },
      );
      yield* emit(
        database
          .select({
            id: accountMailOutbox.id,
            kind: accountMailOutbox.kind,
            status: accountMailOutbox.status,
            createdAt: accountMailOutbox.createdAt,
            expiresAt: accountMailOutbox.expiresAt,
            finishedAt: accountMailOutbox.finishedAt,
          })
          .from(accountMailOutbox)
          .where(
            and(
              eq(accountMailOutbox.userId, context.userId),
              lte(accountMailOutbox.createdAt, cutoff),
            ),
          )
          .orderBy(asc(accountMailOutbox.id)),
        {
          policyCodes: ["challenge-redacted"],
          map: ({ id, ...row }) => ({ mailDigest: pseudonymousIdentifier(id), ...row }),
        },
      );
      return;
    case "auth-oauth-resources":
      yield* emit(
        database
          .select({
            id: oauthClient.id,
            clientId: oauthClient.clientId,
            clientDiscoveryId: oauthClient.clientDiscoveryId,
            disabled: oauthClient.disabled,
            createdAt: oauthClient.createdAt,
            updatedAt: oauthClient.updatedAt,
            name: oauthClient.name,
            uri: oauthClient.uri,
            scopes: oauthClient.scopes,
            redirectUris: oauthClient.redirectUris,
          })
          .from(oauthClient)
          .where(
            and(
              eq(oauthClient.userId, context.userId),
              or(sql`${oauthClient.createdAt} is null`, lte(oauthClient.createdAt, cutoff)),
            ),
          )
          .orderBy(asc(oauthClient.id)),
        {
          policyCodes: OAUTH_POLICY_CODES,
          map: ({ id, clientId, clientDiscoveryId, ...row }) => ({
            ...row,
            resourceIdDigest: pseudonymousIdentifier(id),
            clientIdDigest: pseudonymousIdentifier(clientId),
            clientDiscoveryIdDigest: pseudonymousIdentifier(clientDiscoveryId),
          }),
        },
      );
      yield* emit(
        database
          .select({
            id: oauthConsent.id,
            clientId: oauthConsent.clientId,
            referenceId: oauthConsent.referenceId,
            resources: oauthConsent.resources,
            scopes: oauthConsent.scopes,
            createdAt: oauthConsent.createdAt,
            updatedAt: oauthConsent.updatedAt,
          })
          .from(oauthConsent)
          .where(and(eq(oauthConsent.userId, context.userId), lte(oauthConsent.createdAt, cutoff)))
          .orderBy(asc(oauthConsent.id)),
        { policyCodes: OAUTH_POLICY_CODES, map: digestOAuthIds },
      );
      return;
    case "auth-oauth-tokens":
      yield* emit(
        database
          .select({
            id: oauthRefreshToken.id,
            clientId: oauthRefreshToken.clientId,
            sessionId: oauthRefreshToken.sessionId,
            referenceId: oauthRefreshToken.referenceId,
            resources: oauthRefreshToken.resources,
            expiresAt: oauthRefreshToken.expiresAt,
            createdAt: oauthRefreshToken.createdAt,
            revoked: oauthRefreshToken.revoked,
            scopes: oauthRefreshToken.scopes,
          })
          .from(oauthRefreshToken)
          .where(
            and(
              eq(oauthRefreshToken.userId, context.userId),
              lte(oauthRefreshToken.createdAt, cutoff),
            ),
          )
          .orderBy(asc(oauthRefreshToken.id)),
        { policyCodes: OAUTH_POLICY_CODES, map: digestOAuthIds },
      );
      yield* emit(
        database
          .select({
            id: oauthAccessToken.id,
            clientId: oauthAccessToken.clientId,
            sessionId: oauthAccessToken.sessionId,
            referenceId: oauthAccessToken.referenceId,
            resources: oauthAccessToken.resources,
            expiresAt: oauthAccessToken.expiresAt,
            createdAt: oauthAccessToken.createdAt,
            revoked: oauthAccessToken.revoked,
            scopes: oauthAccessToken.scopes,
          })
          .from(oauthAccessToken)
          .where(
            and(
              eq(oauthAccessToken.userId, context.userId),
              lte(oauthAccessToken.createdAt, cutoff),
            ),
          )
          .orderBy(asc(oauthAccessToken.id)),
        { policyCodes: OAUTH_POLICY_CODES, map: digestOAuthIds },
      );
      return;
    case "saved-journeys":
      yield* emit(
        database
          .select({
            id: savedJourney.id,
            name: savedJourney.name,
            intent: savedJourney.intent,
            createdAt: savedJourney.createdAt,
            updatedAt: savedJourney.updatedAt,
          })
          .from(savedJourney)
          .where(and(eq(savedJourney.userId, context.userId), lte(savedJourney.createdAt, cutoff)))
          .orderBy(asc(savedJourney.id)),
        {
          portable: true,
          mapPage: async (rows) => {
            const parsed = rows.map((row) =>
              savedCreateJourneySchema.shape.intent.safeParse(row.intent),
            );
            const validIntents = parsed.flatMap((intent) => (intent.success ? [intent.data] : []));
            if (validIntents.length === 0) return rows;
            const facts = await loadDestinationFacts(validIntents);
            return rows.map((row, index) => {
              const intent = parsed[index];
              // Preserve unsupported data solely in the owner's portable archive.
              if (!intent?.success) return row;
              return { ...row, intent: projectJourney(intent.data, facts, "private") };
            });
          },
        },
      );
      return;
    case "saved-lists":
      yield* emit(
        database
          .select({
            id: savedList.id,
            name: savedList.name,
            icon: savedList.icon,
            isPrivate: savedList.isPrivate,
            sortOrder: savedList.sortOrder,
            createdAt: savedList.createdAt,
            updatedAt: savedList.updatedAt,
          })
          .from(savedList)
          .where(and(eq(savedList.userId, context.userId), lte(savedList.createdAt, cutoff)))
          .orderBy(asc(savedList.id)),
        { portable: true },
      );
      return;
    case "saved-places":
      yield* emit(
        database
          .select({
            id: savedPlace.id,
            listId: savedPlace.listId,
            name: savedPlace.name,
            address: savedPlace.address,
            lat: savedPlace.lat,
            lng: savedPlace.lng,
            placeId: savedPlace.placeId,
            ids: savedPlace.ids,
            fieldContributors: savedPlace.fieldContributors,
            note: savedPlace.note,
            sortOrder: savedPlace.sortOrder,
            createdAt: savedPlace.createdAt,
          })
          .from(savedPlace)
          .innerJoin(savedList, eq(savedPlace.listId, savedList.id))
          .where(and(eq(savedList.userId, context.userId), lte(savedPlace.createdAt, cutoff)))
          .orderBy(asc(savedPlace.id)),
        { portable: true, map: portablePlaceProjection() },
      );
      return;
    case "labeled-places":
      yield* emit(
        database
          .select({
            id: labeledPlace.id,
            label: labeledPlace.label,
            name: labeledPlace.name,
            address: labeledPlace.address,
            lat: labeledPlace.lat,
            lng: labeledPlace.lng,
            placeId: labeledPlace.placeId,
            ids: labeledPlace.ids,
            fieldContributors: labeledPlace.fieldContributors,
          })
          .from(labeledPlace)
          .where(eq(labeledPlace.userId, context.userId))
          .orderBy(asc(labeledPlace.id)),
        { portable: true, map: portablePlaceProjection() },
      );
      return;
    case "personal-vehicles":
      yield* emit(
        database
          .select({
            id: personalVehicle.id,
            name: personalVehicle.name,
            kind: personalVehicle.kind,
            powertrain: personalVehicle.powertrain,
            isDefault: personalVehicle.isDefault,
            presetId: personalVehicle.presetId,
            ev: personalVehicle.ev,
            fuelConsumptionLPer100Km: personalVehicle.fuelConsumptionLPer100Km,
            createdAt: personalVehicle.createdAt,
            updatedAt: personalVehicle.updatedAt,
          })
          .from(personalVehicle)
          .where(
            and(eq(personalVehicle.userId, context.userId), lte(personalVehicle.createdAt, cutoff)),
          )
          .orderBy(asc(personalVehicle.id)),
        { portable: true },
      );
      return;
    case "list-grants":
      // The other account belongs to someone else, so only the subject's side is named.
      yield* emit(
        database
          .select({
            id: savedListGrant.id,
            listId: savedListGrant.listId,
            role: sql<string>`case when ${savedListGrant.recipientUserId} = ${context.userId} then 'recipient' else 'owner' end`,
            createdAt: savedListGrant.createdAt,
          })
          .from(savedListGrant)
          .innerJoin(savedList, eq(savedListGrant.listId, savedList.id))
          .where(
            and(
              or(
                eq(savedListGrant.recipientUserId, context.userId),
                eq(savedList.userId, context.userId),
              ),
              lte(savedListGrant.createdAt, cutoff),
            ),
          )
          .orderBy(asc(savedListGrant.id)),
        { portable: true, policyCodes: ["foreign-content-redacted"] },
      );
      return;
    case "share-links":
      yield* emit(
        database
          .select({
            id: shareLink.id,
            targetType: shareLink.targetType,
            targetId: shareLink.targetId,
            mode: shareLink.mode,
            label: shareLink.label,
            snapshot: shareLink.snapshot,
            snapshotVersion: shareLink.snapshotVersion,
            createdAt: shareLink.createdAt,
            updatedAt: shareLink.updatedAt,
            expiresAt: shareLink.expiresAt,
          })
          .from(shareLink)
          .where(and(eq(shareLink.userId, context.userId), lte(shareLink.createdAt, cutoff)))
          .orderBy(asc(shareLink.id)),
        {
          portable: true,
          policyCodes: ["share-token-redacted", "foreign-content-redacted"],
          mapRows: shareLinkRecords,
          // A shared list can hold megabytes.
          pageSize: 1,
        },
      );
      return;
    case "timeline-connections":
      yield* emit(
        database
          .select({
            id: personalTimelineConnection.id,
            mode: personalTimelineConnection.mode,
            publicOrigin: personalTimelineConnection.publicOrigin,
            displayName: personalTimelineConnection.displayName,
            upstreamUserId: personalTimelineConnection.upstreamUserId,
            upstreamEmail: personalTimelineConnection.upstreamEmail,
            upstreamTimeZone: personalTimelineConnection.upstreamTimeZone,
            distanceUnit: personalTimelineConnection.distanceUnit,
            status: personalTimelineConnection.status,
            consecutiveFailures: personalTimelineConnection.consecutiveFailures,
            validatedAt: personalTimelineConnection.validatedAt,
            lastReadAt: personalTimelineConnection.lastReadAt,
            createdAt: personalTimelineConnection.createdAt,
            updatedAt: personalTimelineConnection.updatedAt,
          })
          .from(personalTimelineConnection)
          .where(
            and(
              eq(personalTimelineConnection.userId, context.userId),
              lte(personalTimelineConnection.createdAt, cutoff),
            ),
          )
          .orderBy(asc(personalTimelineConnection.id)),
        { portable: true, policyCodes: ["timeline-credential-redacted"] },
      );
      return;
    case "mangrove-keypairs":
      yield* emit(
        database
          .select({
            userId: mangroveKeypair.userId,
            publicJwk: mangroveKeypair.publicJwk,
            createdAt: mangroveKeypair.createdAt,
          })
          .from(mangroveKeypair)
          .where(
            and(eq(mangroveKeypair.userId, context.userId), lte(mangroveKeypair.createdAt, cutoff)),
          )
          .orderBy(asc(mangroveKeypair.userId)),
        { policyCodes: ["public-key-only"] },
      );
      yield* emit(
        database
          .select({
            id: mangroveKeypairWrap.id,
            wrapType: mangroveKeypairWrap.wrapType,
            label: mangroveKeypairWrap.label,
            createdAt: mangroveKeypairWrap.createdAt,
          })
          .from(mangroveKeypairWrap)
          .where(
            and(
              eq(mangroveKeypairWrap.userId, context.userId),
              lte(mangroveKeypairWrap.createdAt, cutoff),
            ),
          )
          .orderBy(asc(mangroveKeypairWrap.id)),
        { policyCodes: ["public-key-only", "unlock-identity-redacted"] },
      );
      return;
    case "mobile-auth-handoffs":
      yield* emit(
        database
          .select({
            id: mobileAuthHandoff.id,
            purpose: mobileAuthHandoff.purpose,
            createdAt: mobileAuthHandoff.createdAt,
            expiresAt: mobileAuthHandoff.expiresAt,
            consumedAt: mobileAuthHandoff.consumedAt,
          })
          .from(mobileAuthHandoff)
          .where(
            and(
              eq(mobileAuthHandoff.userId, context.userId),
              lte(mobileAuthHandoff.createdAt, cutoff),
            ),
          )
          .orderBy(asc(mobileAuthHandoff.id)),
        { policyCodes: ["handoff-secret-redacted"] },
      );
      return;
    case "admin-audit-attribution":
      yield* emit(
        database
          .select({
            id: adminAuditLog.id,
            actorUserId: adminAuditLog.actorUserId,
            targetUserId: adminAuditLog.targetUserId,
            targetType: adminAuditLog.targetType,
            action: adminAuditLog.action,
            details: adminAuditLog.details,
            createdAt: adminAuditLog.createdAt,
          })
          .from(adminAuditLog)
          .where(
            and(
              or(
                eq(adminAuditLog.actorUserId, context.userId),
                eq(adminAuditLog.targetUserId, context.userId),
              ),
              lte(adminAuditLog.createdAt, cutoff),
            ),
          )
          .orderBy(asc(adminAuditLog.id)),
        {
          policyCodes: ["rights-of-others", "foreign-identifiers-redacted"],
          map: (row) => ({
            recordId: pseudonymousIdentifier(row.id),
            actor: row.actorUserId === context.userId ? "subject" : "other-actor",
            target: row.targetUserId === context.userId ? "subject" : "other-target",
            targetType: row.targetType,
            action: row.action,
            details: safeAuditDetails(row.details),
            createdAt: row.createdAt,
          }),
        },
      );
      yield* emit(
        database
          .select({
            id: authPolicyState.id,
            revision: authPolicyState.revision,
            createdAt: authPolicyState.activatedAt,
          })
          .from(authPolicyState)
          .where(
            and(
              eq(authPolicyState.activatedByUserId, context.userId),
              lte(authPolicyState.activatedAt, cutoff),
            ),
          )
          .orderBy(asc(authPolicyState.id)),
        {
          map: (row) => ({
            recordId: `policy-owner-${pseudonymousIdentifier(String(row.id))}`,
            actor: "subject",
            action: "auth.policy.current-owner",
            revision: row.revision,
            createdAt: row.createdAt,
          }),
        },
      );
      return;
    case "administrative-receipts":
      yield* emit(
        database
          .select({ id: authPolicyApplication.key, createdAt: authPolicyApplication.createdAt })
          .from(authPolicyApplication)
          .where(
            and(
              eq(authPolicyApplication.actorUserId, context.userId),
              lte(authPolicyApplication.createdAt, cutoff),
            ),
          )
          .orderBy(asc(authPolicyApplication.key)),
        {
          map: (row) => ({
            recordId: `policy-application-${pseudonymousIdentifier(String(row.id))}`,
            actor: "subject",
            action: "auth.policy.apply",
            createdAt: row.createdAt,
          }),
        },
      );
      yield* emit(
        database
          .select({
            key: accountActionReceipt.key,
            action: accountActionReceipt.action,
            createdAt: accountActionReceipt.createdAt,
            mailRequested: accountActionReceipt.mailRequested,
          })
          .from(accountActionReceipt)
          .where(
            and(
              or(
                eq(accountActionReceipt.actorUserId, context.userId),
                eq(accountActionReceipt.targetUserId, context.userId),
              ),
              lte(accountActionReceipt.createdAt, cutoff),
            ),
          )
          .orderBy(asc(accountActionReceipt.key)),
        {
          policyCodes: ["rights-of-others", "foreign-identifiers-redacted"],
          map: ({ key, ...row }) => ({
            recordId: `account-action-${pseudonymousIdentifier(key)}`,
            ...row,
          }),
        },
      );
      yield* emit(
        database
          .select({
            operationId: integrationApplicationReceipt.operationId,
            integrationId: integrationApplicationReceipt.integrationId,
            capability: integrationApplicationReceipt.capability,
            createdAt: integrationApplicationReceipt.createdAt,
            database: sql<string>`${integrationApplicationReceipt.result}->>'database'`,
            runtime: sql<string>`${integrationApplicationReceipt.result}->>'runtime'`,
          })
          .from(integrationApplicationReceipt)
          .where(
            and(
              eq(integrationApplicationReceipt.actorUserId, context.userId),
              lte(integrationApplicationReceipt.createdAt, cutoff),
            ),
          )
          .orderBy(asc(integrationApplicationReceipt.operationId)),
        {
          policyCodes: ["rights-of-others", "foreign-identifiers-redacted"],
          map: ({ operationId, ...row }) => ({
            recordId: `integration-application-${pseudonymousIdentifier(operationId)}`,
            ...row,
          }),
        },
      );
      return;
    case "admin-jobs-attribution":
      yield* emit(
        database
          .select({
            id: adminJob.id,
            type: adminJob.type,
            status: adminJob.status,
            progress: adminJob.progress,
            createdAt: adminJob.createdAt,
            startedAt: adminJob.startedAt,
            finishedAt: adminJob.finishedAt,
          })
          .from(adminJob)
          .where(and(eq(adminJob.createdByUserId, context.userId), lte(adminJob.createdAt, cutoff)))
          .orderBy(asc(adminJob.id)),
        { policyCodes: ["job-payload-review"] },
      );
      return;
    case "secret-update-attribution":
      yield* emit(
        database
          .select({
            integrationId: integrationSecret.integrationId,
            key: integrationSecret.key,
            createdAt: integrationSecret.createdAt,
            updatedAt: integrationSecret.updatedAt,
            updatedBy: integrationSecret.updatedByUserId,
          })
          .from(integrationSecret)
          .where(
            and(
              eq(integrationSecret.updatedByUserId, context.userId),
              lte(integrationSecret.createdAt, cutoff),
            ),
          )
          .orderBy(asc(integrationSecret.integrationId), asc(integrationSecret.key)),
        { policyCodes: ["secret-value-redacted"] },
      );
      yield* emit(
        database
          .select({
            key: systemSecret.key,
            updatedAt: systemSecret.updatedAt,
            updatedBy: systemSecret.updatedByUserId,
          })
          .from(systemSecret)
          .where(
            and(
              eq(systemSecret.updatedByUserId, context.userId),
              lte(systemSecret.updatedAt, cutoff),
            ),
          )
          .orderBy(asc(systemSecret.key)),
        { policyCodes: ["secret-value-redacted"] },
      );
      yield* emit(
        database
          .select({
            id: configurationMigrationPreview.id,
            kind: configurationMigrationPreview.kind,
            createdAt: configurationMigrationPreview.createdAt,
            expiresAt: configurationMigrationPreview.expiresAt,
          })
          .from(configurationMigrationPreview)
          .where(
            and(
              eq(configurationMigrationPreview.actorUserId, context.userId),
              lte(configurationMigrationPreview.createdAt, cutoff),
            ),
          )
          .orderBy(asc(configurationMigrationPreview.id)),
        {
          policyCodes: ["secret-value-redacted"],
          map: ({ id, ...row }) => ({ ...row, proposalDigest: pseudonymousIdentifier(id) }),
        },
      );
      return;
    case "system-setting-attribution":
      yield* emit(
        database
          .select({
            key: systemSetting.key,
            updatedAt: systemSetting.updatedAt,
            updatedBy: systemSetting.updatedByUserId,
          })
          .from(systemSetting)
          .where(
            and(
              eq(systemSetting.updatedByUserId, context.userId),
              lte(systemSetting.updatedAt, cutoff),
            ),
          )
          .orderBy(asc(systemSetting.key)),
        { policyCodes: ["setting-value-redacted"] },
      );
      return;
    case "privacy-case-records": {
      const requestOwnership = or(
        eq(dataSubjectRequest.userId, context.userId),
        eq(dataSubjectRequest.preservationUserId, context.userId),
        context.requestId ? eq(dataSubjectRequest.id, context.requestId) : undefined,
      );
      yield* emit(
        database
          .select({
            id: dataSubjectRequest.id,
            kind: dataSubjectRequest.kind,
            channel: dataSubjectRequest.channel,
            status: dataSubjectRequest.status,
            receivedAt: dataSubjectRequest.receivedAt,
            registeredAt: dataSubjectRequest.registeredAt,
            dueAt: dataSubjectRequest.dueAt,
            identityMethod: dataSubjectRequest.identityMethod,
            completedAt: dataSubjectRequest.completedAt,
            closedAt: dataSubjectRequest.closedAt,
          })
          .from(dataSubjectRequest)
          .where(and(requestOwnership, lte(dataSubjectRequest.receivedAt, cutoff)))
          .orderBy(asc(dataSubjectRequest.id)),
        { policyCodes: ["protected-case-detail"] },
      );
      yield* emit(
        database
          .select({
            id: dataSubjectRequestNotification.id,
            requestId: dataSubjectRequestNotification.requestId,
            template: dataSubjectRequestNotification.template,
            channel: dataSubjectRequestNotification.channel,
            status: dataSubjectRequestNotification.status,
            attempts: dataSubjectRequestNotification.attempts,
            sentAt: dataSubjectRequestNotification.sentAt,
            createdAt: dataSubjectRequestNotification.createdAt,
          })
          .from(dataSubjectRequestNotification)
          .innerJoin(
            dataSubjectRequest,
            eq(dataSubjectRequestNotification.requestId, dataSubjectRequest.id),
          )
          .where(
            and(
              requestOwnership,
              lte(dataSubjectRequestNotification.createdAt, cutoff),
              lte(dataSubjectRequest.receivedAt, cutoff),
            ),
          )
          .orderBy(asc(dataSubjectRequestNotification.id)),
        { policyCodes: ["notification-content-redacted"] },
      );
      yield* emit(
        database
          .select({
            id: dataSubjectRequestEvent.id,
            requestId: dataSubjectRequestEvent.requestId,
            eventType: dataSubjectRequestEvent.eventType,
            actorKind: dataSubjectRequestEvent.actorKind,
            createdAt: dataSubjectRequestEvent.createdAt,
          })
          .from(dataSubjectRequestEvent)
          .innerJoin(
            dataSubjectRequest,
            eq(dataSubjectRequestEvent.requestId, dataSubjectRequest.id),
          )
          .where(
            and(
              requestOwnership,
              lte(dataSubjectRequestEvent.createdAt, cutoff),
              lte(dataSubjectRequest.receivedAt, cutoff),
            ),
          )
          .orderBy(asc(dataSubjectRequestEvent.id)),
        { policyCodes: ["protected-case-detail", "operator-identifiers-redacted"] },
      );
      yield* emit(
        database
          .select({
            id: dataSubjectRequestTask.id,
            requestId: dataSubjectRequestTask.requestId,
            registrationId: dataSubjectRequestTask.registrationId,
            status: dataSubjectRequestTask.status,
            resolutionCode: dataSubjectRequestTask.resolutionCode,
            resolvedAt: dataSubjectRequestTask.resolvedAt,
            createdAt: dataSubjectRequestTask.createdAt,
          })
          .from(dataSubjectRequestTask)
          .innerJoin(
            dataSubjectRequest,
            eq(dataSubjectRequestTask.requestId, dataSubjectRequest.id),
          )
          .where(
            and(
              requestOwnership,
              lte(dataSubjectRequestTask.createdAt, cutoff),
              lte(dataSubjectRequest.receivedAt, cutoff),
            ),
          )
          .orderBy(asc(dataSubjectRequestTask.id)),
        { policyCodes: ["protected-case-detail"] },
      );
      return;
    }
    case "privacy-case-handling-attribution":
      // What a staff member did on other people's privacy cases. The case is
      // shown only as a pseudonymous reference: its subject, locator, locale,
      // identity method and the event payload belong to someone else. A case's
      // `received` event records the account that registered it, so the
      // registration on `data_subject_request.actor_user_id` is read here.
      // A status change names the status the staff member set: a case status
      // from a closed list, not information about the person.
      yield* emit(
        database
          .select({
            id: dataSubjectRequestEvent.id,
            requestId: dataSubjectRequestEvent.requestId,
            kind: dataSubjectRequest.kind,
            eventType: dataSubjectRequestEvent.eventType,
            toStatus: sql<
              string | null
            >`CASE WHEN ${dataSubjectRequestEvent.eventType} = 'status_changed' THEN ${dataSubjectRequestEvent.payload} ->> 'to' END`,
            createdAt: dataSubjectRequestEvent.createdAt,
          })
          .from(dataSubjectRequestEvent)
          .innerJoin(
            dataSubjectRequest,
            eq(dataSubjectRequestEvent.requestId, dataSubjectRequest.id),
          )
          .where(
            and(
              eq(dataSubjectRequestEvent.actorUserId, context.userId),
              eq(dataSubjectRequestEvent.actorKind, "admin"),
              lte(dataSubjectRequestEvent.createdAt, cutoff),
            ),
          )
          .orderBy(asc(dataSubjectRequestEvent.id)),
        {
          policyCodes: ["rights-of-others", "protected-case-detail"],
          map: (row) => ({
            recordId: pseudonymousIdentifier(row.id),
            caseRef: pseudonymousIdentifier(row.requestId),
            actor: "subject",
            caseKind: row.kind,
            eventType: row.eventType,
            ...(typeof row.toStatus === "string" &&
            (REQUEST_STATUSES as readonly string[]).includes(row.toStatus)
              ? { toStatus: row.toStatus }
              : {}),
            createdAt: row.createdAt,
          }),
        },
      );
      // Alerts about new cases and approaching deadlines sent to the staff member.
      yield* emit(
        database
          .select({
            id: dataSubjectRequestNotification.id,
            requestId: dataSubjectRequestNotification.requestId,
            template: dataSubjectRequestNotification.template,
            channel: dataSubjectRequestNotification.channel,
            status: dataSubjectRequestNotification.status,
            sentAt: dataSubjectRequestNotification.sentAt,
            createdAt: dataSubjectRequestNotification.createdAt,
          })
          .from(dataSubjectRequestNotification)
          .where(
            and(
              eq(dataSubjectRequestNotification.recipientUserId, context.userId),
              inArray(dataSubjectRequestNotification.template, [
                ...PRIVACY_ADMIN_NOTIFICATION_TEMPLATES,
              ]),
              lte(dataSubjectRequestNotification.createdAt, cutoff),
            ),
          )
          .orderBy(asc(dataSubjectRequestNotification.id)),
        {
          policyCodes: ["rights-of-others", "notification-content-redacted"],
          map: (row) => ({
            recordId: pseudonymousIdentifier(row.id),
            caseRef: pseudonymousIdentifier(row.requestId),
            template: row.template,
            channel: row.channel,
            status: row.status,
            sentAt: row.sentAt,
            createdAt: row.createdAt,
          }),
        },
      );
      return;
    case "offline-package-ownership": {
      if (!context.offlinePrincipalKey || context.offlinePrincipalKey.byteLength < 32) return;
      const principal = deriveOfflinePackagePrincipal(context.userId, context.offlinePrincipalKey);
      yield* emit(
        database
          .select({
            packageId: dataManagerOfflinePackageArtifactReference.packageId,
            byteLength: dataManagerOfflinePackageArtifactReference.byteLength,
            retainedAt: dataManagerOfflinePackageArtifactReference.retainedAt,
          })
          .from(dataManagerOfflinePackageArtifactReference)
          .where(
            and(
              eq(dataManagerOfflinePackageArtifactReference.principal, principal),
              lte(dataManagerOfflinePackageArtifactReference.retainedAt, cutoff),
            ),
          )
          .orderBy(asc(dataManagerOfflinePackageArtifactReference.packageId)),
        { policyCodes: ["offline-safe-metadata"] },
      );
      yield* emit(
        database
          .select({
            jobId: dataManagerOfflinePackageJobOwner.jobId,
            packageId: dataManagerOfflinePackageJob.packageId,
            status: dataManagerOfflinePackageJob.status,
            createdAt: dataManagerOfflinePackageJobOwner.createdAt,
            updatedAt: dataManagerOfflinePackageJob.updatedAt,
          })
          .from(dataManagerOfflinePackageJobOwner)
          .innerJoin(
            dataManagerOfflinePackageJob,
            eq(dataManagerOfflinePackageJobOwner.jobId, dataManagerOfflinePackageJob.id),
          )
          .where(
            and(
              eq(dataManagerOfflinePackageJobOwner.principal, principal),
              lte(dataManagerOfflinePackageJobOwner.createdAt, cutoff),
              lte(dataManagerOfflinePackageJob.createdAt, cutoff),
            ),
          )
          .orderBy(asc(dataManagerOfflinePackageJobOwner.jobId)),
        { policyCodes: ["offline-safe-metadata"] },
      );
      return;
    }
    case "disclosure-events":
      yield* emit(
        database
          .select({
            id: dataDisclosureEvent.id,
            occurredAt: dataDisclosureEvent.occurredAt,
            recipientId: dataDisclosureEvent.recipientId,
            recipientName: dataDisclosureEvent.recipientName,
            recipientRole: dataDisclosureEvent.recipientRole,
            recipientCountry: dataDisclosureEvent.recipientCountry,
            recipientPrivacyUrl: dataDisclosureEvent.recipientPrivacyUrl,
            integrationId: dataDisclosureEvent.integrationId,
            operationCode: dataDisclosureEvent.operationCode,
            categoryCode: dataDisclosureEvent.categoryCode,
            purposeCode: dataDisclosureEvent.purposeCode,
            legalBasisCode: dataDisclosureEvent.legalBasisCode,
            transferSafeguardCode: dataDisclosureEvent.transferSafeguardCode,
            externalReferenceDigest: dataDisclosureEvent.externalReferenceDigest,
          })
          .from(dataDisclosureEvent)
          .where(
            and(
              eq(dataDisclosureEvent.userId, context.userId),
              lte(dataDisclosureEvent.occurredAt, cutoff),
            ),
          )
          .orderBy(asc(dataDisclosureEvent.id)),
      );
      return;
    default:
      // A registration this database holds but no projection reads would
      // make an export look complete while it leaves the records out.
      if (registration.source === "openmapx-db")
        throw new Error(`No OpenMapX collector projection for registration ${registrationId}`);
      return;
  }
}

const PRIMARY_ARTICLE_TARGETS: Readonly<Record<string, string>> = {
  "account-profile": "account",
  "auth-accounts": "authentication",
  "auth-sessions": "authentication",
  "auth-passkeys": "authentication",
  "auth-two-factor": "authentication",
  "auth-verifications": "authentication",
  "auth-oauth-resources": "authentication",
  "auth-oauth-tokens": "authentication",
  "mobile-auth-handoffs": "authentication",
  "saved-journeys": "saved-content",
  "saved-lists": "saved-content",
  "saved-places": "saved-content",
  "labeled-places": "saved-content",
  "personal-vehicles": "vehicles",
  "list-grants": "sharing",
  "share-links": "sharing",
  "timeline-connections": "timeline-connections",
  "admin-audit-attribution": "activity",
  "administrative-receipts": "activity",
  "privacy-case-handling-attribution": "activity",
  "disclosure-events": "disclosures",
  "privacy-case-records": "requests",
};

const PRIMARY_PORTABLE_TARGETS: Readonly<Record<string, string>> = {
  "account-profile": "profile",
  "saved-journeys": "portable-journeys",
  "saved-lists": "portable-lists",
  "saved-places": "portable-places",
  "labeled-places": "portable-places",
  "personal-vehicles": "portable-vehicles",
  "list-grants": "preferences",
  "share-links": "preferences",
  "timeline-connections": "preferences",
};

function articleStreamRecord(
  registrationId: string,
  record: ReturnType<typeof projectSubjectRecord>,
): Record<string, unknown> {
  const { id: sourceId, ...data } = record.data;
  return {
    ...data,
    ...(sourceId === undefined ? {} : { sourceId }),
    id: record.id,
    registrationId,
    policyCodes: record.policyCodes ?? [],
  };
}

function portableStreamRecord(
  record: ReturnType<typeof projectSubjectRecord>,
): Record<string, unknown> {
  return { id: record.id, ...record.data };
}

async function collectOpenMapxStreams(
  context: OpenMapxCollectorContext,
  snapshotAt: Date,
): Promise<{
  parts: CollectorSourcePart[];
  entries: CollectorSourcePartEntry[];
  disposeSources?: () => Promise<void>;
}> {
  const registrations = subjectDataCatalogue().filter(
    (registration) =>
      registration.source === "openmapx-db" && registration.strategy === "collector",
  );
  const spool = await EncryptedSourceSpool.create(context.streamingLimits);
  const counts = new Map<string, number>();
  const entries: NonNullable<CollectorSourcePart["entries"]> = [];
  try {
    const articleTargets = [
      "account",
      "authentication",
      "saved-content",
      "vehicles",
      "sharing",
      "timeline-connections",
      "activity",
      "disclosures",
      "requests",
      "other",
    ] as const;
    for (const target of articleTargets) {
      const targetRegistrations = registrations.filter(
        ({ id }) =>
          !context.excludedRegistrationIds?.has(id) &&
          (PRIMARY_ARTICLE_TARGETS[id] ?? "other") === target,
      );
      const records = (async function* () {
        for (const registration of targetRegistrations) {
          for await (const record of streamOpenMapxRegistrationRecords(registration.id, context)) {
            counts.set(registration.id, (counts.get(registration.id) ?? 0) + 1);
            yield articleStreamRecord(registration.id, record);
          }
        }
      })();
      const encoded =
        target === "account" || target === "authentication"
          ? encodeJsonArray(records, context.streamingLimits)
          : encodeJsonLines(records, context.streamingLimits);
      const entry = await spool.write({
        logicalId: target,
        content: encoded.source,
        mediaType:
          target === "account" || target === "authentication"
            ? "application/json"
            : "application/jsonl",
        schemaId: ARCHIVE_SCHEMA_IDS.exportRecord,
      });
      const facts = await encoded.facts;
      if (facts.records === 0) continue;
      if (entry.bytes !== facts.bytes || entry.sha256 !== facts.sha256)
        throw new Error("primary source spool facts mismatch");
      entry.recordCount = facts.records;
      entries.push(entry);
    }

    const portableTargets = [
      "profile",
      "portable-journeys",
      "portable-lists",
      "portable-places",
      "portable-vehicles",
      "preferences",
    ] as const;
    for (const target of portableTargets) {
      const targetRegistrations = registrations.filter(
        ({ id }) =>
          !context.excludedRegistrationIds?.has(id) && PRIMARY_PORTABLE_TARGETS[id] === target,
      );
      if (targetRegistrations.length === 0) continue;
      const records = (async function* () {
        for (const registration of targetRegistrations) {
          for await (const record of streamOpenMapxRegistrationRecords(registration.id, context)) {
            if (record.portable) yield portableStreamRecord(record);
          }
        }
      })();
      const encoded =
        target === "portable-places"
          ? encodeGeoJson(records, context.streamingLimits)
          : encodeJsonArray(records, context.streamingLimits);
      const entry = await spool.write({
        logicalId: target,
        content: encoded.source,
        mediaType: target === "portable-places" ? "application/geo+json" : "application/json",
        schemaId: portableSchemaId(target),
      });
      const facts = await encoded.facts;
      if (facts.records === 0) continue;
      if (entry.bytes !== facts.bytes || entry.sha256 !== facts.sha256)
        throw new Error("primary portable spool facts mismatch");
      entry.recordCount = facts.records;
      entries.push(entry);
    }

    const parts: CollectorSourcePart[] = registrations.map((registration) => {
      const recordCount = counts.get(registration.id) ?? 0;
      const offlineUnavailable =
        registration.id === "offline-package-ownership" &&
        (!context.offlinePrincipalKey || context.offlinePrincipalKey.byteLength < 32);
      return {
        registrationId: registration.id,
        category: registration.category,
        records: [],
        recordCount,
        outcome: offlineUnavailable
          ? ("unavailable" as const)
          : recordCount > 0
            ? ("included" as const)
            : ("reviewed_no_match" as const),
        warningCodes: offlineUnavailable ? ["offline-principal-key-unavailable"] : [],
        capturedAt: snapshotAt.toISOString(),
      };
    });
    if (entries.length === 0) {
      await spool.dispose();
      return { parts, entries };
    }
    return { parts, entries, disposeSources: () => spool.dispose() };
  } catch (error) {
    await spool.dispose();
    throw error;
  }
}

/**
 * Collect every OpenMapX registration from one coherent, read-only snapshot.
 * The callback is kept separate from the collector so non-Postgres fixtures
 * can still exercise ownership projections without pretending to provide a
 * distributed transaction with Dawarich/Redis.
 */
export async function collectOpenMapxDataSnapshot(context: OpenMapxCollectorContext): Promise<{
  snapshotAt: Date;
  parts: CollectorSourcePart[];
  entries: CollectorSourcePartEntry[];
  disposeSources?: () => Promise<void>;
}> {
  const database = dbOf(context) as typeof defaultDb & { transaction?: unknown };
  if (typeof database.transaction !== "function")
    throw new Error("primary OpenMapX snapshot requires database transactions");
  return database.transaction(
    async (tx) => {
      const snapshotAt = context.snapshotAt ?? new Date();
      const collected = await collectOpenMapxStreams(
        {
          ...context,
          database: tx as unknown as typeof defaultDb,
          snapshotAt,
        },
        snapshotAt,
      );
      return { snapshotAt, ...collected };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  ) as Promise<{
    snapshotAt: Date;
    parts: CollectorSourcePart[];
    entries: CollectorSourcePartEntry[];
    disposeSources?: () => Promise<void>;
  }>;
}
