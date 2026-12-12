import { createHash } from "node:crypto";
import { uuidv7 } from "@openmapx/core/ids/uuidv7";
import {
  ACTIVE_REQUEST_STATUSES,
  acceptsCaseDecision,
  acceptsManualIdentityVerification,
  acceptsSelfServiceExport,
  acceptsTaskResolution,
  canExtendDeadline,
  INITIAL_REQUEST_STATUS,
  isTerminalRequestStatus,
  type PrivacyActorKind,
  type PrivacyEventType,
  type SubjectDataRegistration,
} from "@openmapx/core/privacy";
import { defaultLocale, resolveLocale } from "@openmapx/i18n";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db as defaultDb } from "../db/index.js";
import {
  ACTIVE_REQUEST_KIND_KEY,
  type PrivacyNotificationTemplate,
  REQUEST_EVENT_IDEMPOTENCY_KEY,
  type RequestStatus,
} from "../db/privacy-schema.js";
import {
  dataSubjectRequest,
  dataSubjectRequestEvent,
  dataSubjectRequestNotification,
  dataSubjectRequestPreservation,
  dataSubjectRequestTask,
  user,
} from "../db/schema.js";
import { isUniqueViolation } from "../db/unique-violation.js";
import { adminRecipients } from "../services/admin-recipients.js";
import { decrypt, encrypt, type SealedSecret, secretAad } from "../services/secrets.js";
import { actorUserIdOrNull } from "../utils/actor.js";
import { subjectDataCatalogue } from "./catalogue.js";
import { addCalendarMonths, calculateSubjectRequestDueAt } from "./deadline.js";
import { PrivacyRequestError } from "./errors.js";
import { EXTENSION_LOGICAL_ID_PREFIX } from "./extension-handlers.js";
import {
  findIdempotentCreate,
  findIdempotentEvent,
  idempotencyFingerprint,
  PrivacyIdempotencyError,
} from "./idempotency.js";
import { withPreservationRetentionLock } from "./preservation.js";
import {
  assertValidRequestTransition,
  type CreateSubjectRequestInput,
  createSubjectRequestSchema,
  eventPayloadSchema,
} from "./request-contracts.js";

export interface PrivacyRequestServiceOptions {
  database?: typeof defaultDb;
  /** The registrations a new case preserves; the live catalogue when left out. */
  catalogue?: readonly SubjectDataRegistration[];
  now?: () => Date;
}

type RequestRow = typeof dataSubjectRequest.$inferSelect;
type Transaction = Parameters<Parameters<typeof defaultDb.transaction>[0]>[0];
type Actor = { kind: PrivacyActorKind; id?: string | null };

const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._~-]{15,127}$/;
const REASON_CODE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** Subject templates sent when a request enters a status. */
const STATUS_TEMPLATES: Partial<Record<RequestStatus, PrivacyNotificationTemplate>> = {
  waiting_on_requester: "waiting_on_requester",
  completed: "completed",
  refused: "refused",
};
const NOTIFICATION_TARGET = [
  dataSubjectRequestNotification.requestId,
  dataSubjectRequestNotification.template,
  dataSubjectRequestNotification.channel,
  dataSubjectRequestNotification.recipientUserId,
  dataSubjectRequestNotification.occurrenceKey,
];

function toDate(value: Date | string | number): Date {
  const result = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(result.getTime())) throw new PrivacyRequestError("INVALID_DATE", 400);
  return result;
}

function boundedEventPayload(payload: Record<string, unknown> = {}): Record<string, unknown> {
  const parsed = eventPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new PrivacyRequestError("INVALID_EVENT_PAYLOAD", 400);
  return parsed.data;
}

function requireIdempotencyKey(value: string | undefined): string {
  if (!value || !IDEMPOTENCY_KEY.test(value))
    throw new PrivacyRequestError("IDEMPOTENCY_KEY_REQUIRED", 400);
  return value;
}

function requireReasonCode(value: string): string {
  if (!REASON_CODE.test(value)) throw new PrivacyRequestError("INVALID_REASON", 400);
  return value;
}

function notificationValues(input: {
  requestId: string;
  recipientUserId: string;
  template: PrivacyNotificationTemplate;
  locale: string;
  at: Date;
  occurrenceKey?: string;
}) {
  return {
    requestId: input.requestId,
    recipientUserId: input.recipientUserId,
    template: input.template,
    channel: "email" as const,
    locale: resolveLocale(input.locale),
    payload: {},
    status: "pending" as const,
    attempts: 0,
    nextAttemptAt: input.at,
    occurrenceKey: input.occurrenceKey ?? "",
    createdAt: input.at,
    updatedAt: input.at,
  };
}

type StoredLocator = Pick<
  RequestRow,
  "locatorCiphertext" | "locatorIv" | "locatorTag" | "locatorKeyVersion"
>;

function encodeLocator(requestId: string, value: string): StoredLocator {
  const { ciphertext, iv, tag, keyVersion } = encrypt(
    JSON.stringify({ value }),
    secretAad.dataSubjectRequestLocator(requestId),
  );
  return {
    locatorCiphertext: ciphertext,
    locatorIv: iv,
    locatorTag: tag,
    locatorKeyVersion: keyVersion,
  };
}

const NO_LOCATOR: StoredLocator = {
  locatorCiphertext: null,
  locatorIv: null,
  locatorTag: null,
  locatorKeyVersion: null,
};

/** A stored locator that cannot be decrypted (for example after a changed
 * secrets key) is an operational failure, never "no subject". */
function decodeLocator(requestId: string, stored: StoredLocator): string {
  let value: unknown;
  try {
    if (
      stored.locatorKeyVersion === null ||
      !stored.locatorCiphertext ||
      !stored.locatorIv ||
      !stored.locatorTag
    )
      throw new Error("unreadable locator");
    const sealed: SealedSecret = {
      ciphertext: stored.locatorCiphertext,
      iv: stored.locatorIv,
      tag: stored.locatorTag,
      keyVersion: stored.locatorKeyVersion,
    };
    value = (
      JSON.parse(decrypt(sealed, secretAad.dataSubjectRequestLocator(requestId))) as {
        value?: unknown;
      }
    ).value;
  } catch {
    throw new PrivacyRequestError("SUBJECT_LOCATOR_UNREADABLE", 503);
  }
  if (typeof value !== "string" || !value)
    throw new PrivacyRequestError("SUBJECT_LOCATOR_UNREADABLE", 503);
  return value;
}

/** Active administrator accounts that receive operator alerts. */
export async function privacyAlertRecipients(
  database: Pick<typeof defaultDb, "select">,
  now: Date,
): Promise<string[]> {
  return (await adminRecipients(database, now)).map((row) => row.userId);
}

export class PrivacyRequestService {
  private readonly database: typeof defaultDb;
  private readonly catalogue: readonly SubjectDataRegistration[] | undefined;
  private readonly now: () => Date;

  constructor(options: PrivacyRequestServiceOptions = {}) {
    this.database = options.database ?? defaultDb;
    this.catalogue = options.catalogue;
    this.now = options.now ?? (() => new Date());
  }

  /** The exact account whose data an export contains, or null when an
   * assisted case names someone only by email or another reference. */
  subjectUserId(
    request: Pick<RequestRow, "id" | "userId" | "locatorType" | "legacyLinkDigest"> & StoredLocator,
  ) {
    if (request.locatorType !== "user_id" || request.locatorCiphertext === null)
      return request.userId;
    const locator = decodeLocator(request.id, request);
    // Deletion clears the link. Older links may disagree with the sealed locator.
    if (
      (request.userId !== null && request.userId !== locator) ||
      (request.legacyLinkDigest &&
        request.legacyLinkDigest !==
          createHash("sha256").update(`${request.id}:${locator}`).digest("hex"))
    )
      throw new PrivacyRequestError("SUBJECT_LOCATOR_UNREADABLE", 503);
    return locator;
  }

  private async activeRequestFor(userId: string, kind: RequestRow["kind"]) {
    const rows = await this.database
      .select()
      .from(dataSubjectRequest)
      .where(
        and(
          eq(dataSubjectRequest.userId, userId),
          eq(dataSubjectRequest.kind, kind),
          inArray(dataSubjectRequest.status, [...ACTIVE_REQUEST_STATUSES]),
        ),
      )
      .orderBy(desc(dataSubjectRequest.createdAt))
      .limit(1);
    return rows[0];
  }

  async create(input: CreateSubjectRequestInput): Promise<RequestRow> {
    const parsed = createSubjectRequestSchema.parse(input);
    const now = this.now();
    const requestedReceivedAt = parsed.receivedAt ? toDate(parsed.receivedAt) : now;
    const selfService = parsed.channel === "self_service";
    if (selfService && Math.abs(now.getTime() - requestedReceivedAt.getTime()) > 5 * 60_000)
      throw new PrivacyRequestError("RECEIPT_TIME_MUST_BE_CURRENT", 400);
    const receivedAt = selfService ? now : requestedReceivedAt;
    if (parsed.userId && (selfService || !parsed.idempotencyKey)) {
      const existing = await this.activeRequestFor(parsed.userId, parsed.kind);
      if (existing) return existing;
    }
    const locatorType = parsed.subject?.locatorType ?? "user_id";
    const locatorValue = parsed.subject?.locator ?? parsed.userId;
    if (!locatorValue) throw new PrivacyRequestError("SUBJECT_LOCATOR_REQUIRED", 400);
    // An assisted request keeps how the person was named; a self-service
    // request is tied to the signed-in account and needs no locator copy.
    const requestId = uuidv7();
    const storedLocator = selfService ? NO_LOCATOR : encodeLocator(requestId, locatorValue);
    // Read per case: installed extensions add registrations while the API runs.
    const applicable = (this.catalogue ?? subjectDataCatalogue()).filter(
      (registration) => registration.strategy !== "not_personal",
    );
    // A replayed create (same key, same administrator, same request) returns
    // the case it first made. `receivedAt` enters only as supplied, because an
    // omitted one defaults to "now" and would differ on every retry. The
    // subject's locator stays out: it is stored encrypted, and an unsalted
    // digest of an e-mail address could be confirmed by guessing.
    const createDigest = parsed.idempotencyKey
      ? idempotencyFingerprint({
          action: "create",
          kind: parsed.kind,
          channel: parsed.channel,
          userId: parsed.userId,
          subject: parsed.subject
            ? {
                locatorType: parsed.subject.locatorType,
                accountState: parsed.subject.accountState,
              }
            : null,
          receivedAt: parsed.receivedAt ? toDate(parsed.receivedAt).toISOString() : null,
          locale: parsed.locale,
          timeZone: parsed.timeZone,
        })
      : undefined;
    let resultId: string | undefined;
    try {
      await withPreservationRetentionLock(this.database, async (tx) => {
        if (parsed.idempotencyKey && createDigest) {
          const previous = await findIdempotentCreate(tx as unknown as typeof defaultDb, {
            idempotencyKey: parsed.idempotencyKey,
            actorUserId: actorUserIdOrNull(parsed.actorUserId),
            operationDigest: createDigest,
          });
          if (previous) {
            if (!selfService) {
              const [original] = await tx
                .select()
                .from(dataSubjectRequest)
                .where(eq(dataSubjectRequest.id, previous.requestId))
                .limit(1);
              if (!original || decodeLocator(original.id, original) !== locatorValue)
                throw new PrivacyIdempotencyError();
            }
            resultId = previous.requestId;
            return;
          }
        }
        let preservationUserId: string | null = null;
        if (
          !parsed.userId &&
          locatorType === "user_id" &&
          parsed.subject?.accountState !== "deleted"
        ) {
          const [account] = await tx
            .select({ id: user.id })
            .from(user)
            .where(eq(user.id, locatorValue))
            .for("key share");
          preservationUserId = account?.id ?? null;
        }
        const [created] = await tx
          .insert(dataSubjectRequest)
          .values({
            id: requestId,
            preservationUserId,
            kind: parsed.kind,
            channel: parsed.channel,
            userId: parsed.userId,
            actorUserId: actorUserIdOrNull(parsed.actorUserId),
            actorSessionId: parsed.actorSessionId ?? null,
            ...storedLocator,
            locatorType,
            accountState: parsed.subject?.accountState ?? "current",
            locale: parsed.locale,
            timeZone: parsed.timeZone,
            status: INITIAL_REQUEST_STATUS,
            version: 1,
            receivedAt,
            registeredAt: now,
            preservationAt: now,
            snapshotAt: now,
            dueAt: calculateSubjectRequestDueAt(receivedAt, parsed.timeZone),
            extension: null,
            identityMethod: selfService ? "account_session" : null,
            identityVerifiedAt: selfService ? now : null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!created) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 500);
        // The database assigns the request's id.
        const id = created.id;
        resultId = id;
        await tx.insert(dataSubjectRequestEvent).values({
          requestId: id,
          eventType: "received",
          actorKind: selfService ? "subject" : "admin",
          actorUserId: actorUserIdOrNull(parsed.actorUserId),
          payload: boundedEventPayload({
            kind: parsed.kind,
            channel: parsed.channel,
            ...(createDigest ? { operationDigest: createDigest } : {}),
          }),
          payloadVersion: 1,
          ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
          createdAt: now,
        });
        if (parsed.userId)
          await tx
            .insert(dataSubjectRequestNotification)
            .values(
              notificationValues({
                requestId: id,
                recipientUserId: parsed.userId,
                template: "acknowledgement",
                locale: parsed.locale,
                at: now,
              }),
            )
            .onConflictDoNothing({ target: NOTIFICATION_TARGET });
        // Every new request alerts each administrator, so an assisted request
        // without a subject account and a self-service download that still
        // waits on operator-held sources are both seen.
        const admins = await privacyAlertRecipients(tx, now);
        if (admins.length)
          await tx
            .insert(dataSubjectRequestNotification)
            .values(
              admins.map((recipientUserId) =>
                notificationValues({
                  requestId: id,
                  recipientUserId,
                  template: "admin_new_request",
                  locale: defaultLocale,
                  at: now,
                }),
              ),
            )
            .onConflictDoNothing({ target: NOTIFICATION_TARGET });
        for (const registration of applicable) {
          const operatorTask = registration.strategy === "operator_task";
          const publicCode = `${registration.source}-preservation-action-required`;
          if (operatorTask)
            await tx.insert(dataSubjectRequestTask).values({
              requestId: id,
              registrationId: registration.id,
              source: registration.source,
              status: "open",
              publicCode,
              createdAt: now,
              updatedAt: now,
            });
          await tx.insert(dataSubjectRequestPreservation).values({
            requestId: id,
            registrationId: registration.id,
            sourceCutoffAt: now,
            startedAt: now,
            ...(operatorTask
              ? { status: "action_required", outcomeCode: publicCode }
              : registration.source === "managed-service"
                ? {
                    status: "source_capture_pending",
                    outcomeCode: "managed-source-capture-required",
                  }
                : { status: "held" }),
          });
        }
        // The signed-in session already proves who asks, so self-service work
        // starts at once.
        if (selfService)
          await this.applyTransition(tx, created, {
            to: "in_progress",
            actor: { kind: "subject", id: parsed.userId },
            reasonCode: "account-session",
          });
      });
    } catch (error: unknown) {
      // The partial unique index decides a race between two first requests:
      // the loser returns the winner's active case.
      if (parsed.userId && isUniqueViolation(error, ACTIVE_REQUEST_KIND_KEY)) {
        const raced = await this.activeRequestFor(parsed.userId, parsed.kind);
        if (raced) return raced;
        throw new PrivacyRequestError("REQUEST_ALREADY_ACTIVE", 409);
      }
      throw error;
    }
    if (resultId === undefined) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 500);
    return this.getById(resultId);
  }

  async getById(requestId: string): Promise<RequestRow> {
    const rows = await this.database
      .select()
      .from(dataSubjectRequest)
      .where(eq(dataSubjectRequest.id, requestId))
      .limit(1);
    if (!rows[0]) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
    return rows[0];
  }

  async listForUser(userId: string): Promise<ReadonlyArray<RequestRow>> {
    return this.database
      .select()
      .from(dataSubjectRequest)
      .where(eq(dataSubjectRequest.userId, userId))
      .orderBy(desc(dataSubjectRequest.createdAt));
  }

  async getForUser(requestId: string, userId: string): Promise<RequestRow> {
    const rows = await this.database
      .select()
      .from(dataSubjectRequest)
      .where(and(eq(dataSubjectRequest.id, requestId), eq(dataSubjectRequest.userId, userId)))
      .limit(1);
    if (!rows[0]) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
    return rows[0];
  }

  private async hasOpenTask(tx: Transaction, requestId: string): Promise<boolean> {
    const rows = await tx
      .select({ id: dataSubjectRequestTask.id })
      .from(dataSubjectRequestTask)
      .where(
        and(
          eq(dataSubjectRequestTask.requestId, requestId),
          eq(dataSubjectRequestTask.status, "open"),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * The single writer of request state. It checks the transition table, bumps
   * the version only when the caller's version still matches, records the
   * event, queues the subject notification and releases retention holds when
   * the request closes.
   */
  private async applyTransition(
    tx: Transaction,
    current: RequestRow,
    input: {
      to: RequestStatus;
      actor: Actor;
      reasonCode?: string;
      idempotencyKey?: string;
      operationDigest?: string;
      set?: Partial<typeof dataSubjectRequest.$inferInsert>;
    },
  ): Promise<RequestRow> {
    assertValidRequestTransition(current.status, input.to);
    const now = this.now();
    const closing = isTerminalRequestStatus(input.to);
    const [updated] = await tx
      .update(dataSubjectRequest)
      .set({
        ...input.set,
        status: input.to,
        version: sql`${dataSubjectRequest.version} + 1`,
        updatedAt: now,
        ...(input.to === "refused" ? { refusalCode: input.reasonCode ?? null } : {}),
        ...(input.to === "completed" ? { completedAt: now } : {}),
        ...(closing ? { closedAt: now } : {}),
      })
      .where(
        and(
          eq(dataSubjectRequest.id, current.id),
          eq(dataSubjectRequest.status, current.status),
          eq(dataSubjectRequest.version, current.version),
        ),
      )
      .returning();
    if (!updated) throw new PrivacyRequestError("REQUEST_VERSION_CONFLICT", 409);
    await tx.insert(dataSubjectRequestEvent).values({
      requestId: current.id,
      eventType: "status_changed",
      actorKind: input.actor.kind,
      actorUserId: actorUserIdOrNull(input.actor.id),
      payload: boundedEventPayload({
        from: current.status,
        to: input.to,
        ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
        ...(input.operationDigest ? { operationDigest: input.operationDigest } : {}),
      }),
      payloadVersion: 1,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      createdAt: now,
    });
    const template = STATUS_TEMPLATES[input.to];
    // A withdrawal is the subject's own act; it needs no completion email.
    if (template && updated.userId && input.reasonCode !== "withdrawn")
      await tx
        .insert(dataSubjectRequestNotification)
        .values(
          notificationValues({
            requestId: current.id,
            recipientUserId: updated.userId,
            template,
            locale: updated.locale,
            at: now,
            // A case can enter the same state again (for example wait on the
            // requester twice); the version this transition produced tells those
            // emails apart, and a replayed mutation never reaches this insert.
            occurrenceKey: `version:${updated.version}`,
          }),
        )
        .onConflictDoNothing({ target: NOTIFICATION_TARGET });
    if (closing)
      await tx
        .update(dataSubjectRequestPreservation)
        .set({ releasedAt: now, status: "released" })
        .where(
          and(
            eq(dataSubjectRequestPreservation.requestId, current.id),
            isNull(dataSubjectRequestPreservation.releasedAt),
          ),
        );
    return updated;
  }

  /**
   * Run one versioned, idempotent mutation on a locked request row. A replay
   * with the same key and the same operation returns the current row; a key
   * reused for a different operation is refused.
   */
  private async mutate(
    input: {
      requestId: string;
      version: number;
      idempotencyKey: string;
      eventType: PrivacyEventType;
      operationDigest: string;
    },
    work: (tx: Transaction, current: RequestRow) => Promise<RequestRow>,
  ): Promise<RequestRow> {
    requireIdempotencyKey(input.idempotencyKey);
    try {
      return await this.database.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(dataSubjectRequest)
          .where(eq(dataSubjectRequest.id, input.requestId))
          .for("update")
          .limit(1);
        if (!current) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
        const previous = await findIdempotentEvent(tx as unknown as typeof defaultDb, {
          requestId: input.requestId,
          idempotencyKey: input.idempotencyKey,
          eventType: input.eventType,
          operationDigest: input.operationDigest,
        });
        if (previous) return current;
        if (current.version !== input.version)
          throw new PrivacyRequestError("REQUEST_VERSION_CONFLICT", 409);
        return work(tx, current);
      });
    } catch (error) {
      if (isUniqueViolation(error, REQUEST_EVENT_IDEMPOTENCY_KEY))
        return this.getById(input.requestId);
      throw error;
    }
  }

  /** The subject withdraws: the request completes with reason `withdrawn`. */
  async withdraw(
    requestId: string,
    userId: string,
    version: number,
    idempotencyKey: string,
  ): Promise<RequestRow> {
    await this.getForUser(requestId, userId);
    const operationDigest = idempotencyFingerprint({
      requestId,
      userId,
      version,
      action: "withdraw",
    });
    return this.mutate(
      { requestId, version, idempotencyKey, eventType: "status_changed", operationDigest },
      (tx, current) =>
        this.applyTransition(tx, current, {
          to: "completed",
          actor: { kind: "subject", id: userId },
          reasonCode: "withdrawn",
          idempotencyKey,
          operationDigest,
        }),
    );
  }

  /** Record an operator's manual identity check and start the work. */
  async verifyIdentity(input: {
    requestId: string;
    version: number;
    reasonCode: string;
    actorId: string;
    idempotencyKey: string;
  }): Promise<RequestRow> {
    const reasonCode = requireReasonCode(input.reasonCode);
    const operationDigest = idempotencyFingerprint({
      version: input.version,
      reasonCode,
      actorId: input.actorId,
      action: "verify-identity",
    });
    return this.mutate(
      { ...input, eventType: "status_changed", operationDigest },
      async (tx, current) => {
        if (current.identityMethod || !acceptsManualIdentityVerification(current.status))
          throw new PrivacyRequestError("IDENTITY_VERIFICATION_NOT_ALLOWED", 409);
        return this.applyTransition(tx, current, {
          to: "in_progress",
          actor: { kind: "admin", id: input.actorId },
          reasonCode,
          idempotencyKey: input.idempotencyKey,
          operationDigest,
          set: { identityMethod: "manual", identityVerifiedAt: this.now() },
        });
      },
    );
  }

  async recordDecision(input: {
    requestId: string;
    version: number;
    decision: "in_progress" | "waiting_on_requester" | "completed" | "refused";
    reasonCode: string;
    actorId: string;
    idempotencyKey: string;
  }): Promise<RequestRow> {
    const reasonCode = requireReasonCode(input.reasonCode);
    const operationDigest = idempotencyFingerprint({
      version: input.version,
      decision: input.decision,
      reasonCode,
      actorId: input.actorId,
    });
    return this.mutate(
      { ...input, eventType: "status_changed", operationDigest },
      async (tx, current) => {
        if (!acceptsCaseDecision(current.status))
          throw new PrivacyRequestError("CASE_DECISION_NOT_ALLOWED", 409);
        // Work on a case starts only once the requester's identity is known.
        if (input.decision === "in_progress" && !current.identityMethod)
          throw new PrivacyRequestError("IDENTITY_REQUIRED", 409);
        if (input.decision === "completed" && (await this.hasOpenTask(tx, current.id)))
          throw new PrivacyRequestError("TASKS_UNRESOLVED", 409);
        return this.applyTransition(tx, current, {
          to: input.decision,
          actor: { kind: "admin", id: input.actorId },
          reasonCode,
          idempotencyKey: input.idempotencyKey,
          operationDigest,
        });
      },
    );
  }

  /** Resolve one operator-held source with a reason code. */
  async resolveTask(input: {
    requestId: string;
    taskId: string;
    version: number;
    reasonCode: string;
    actorId: string;
    idempotencyKey: string;
  }): Promise<RequestRow> {
    const reasonCode = requireReasonCode(input.reasonCode);
    const operationDigest = idempotencyFingerprint({
      taskId: input.taskId,
      version: input.version,
      reasonCode,
      actorId: input.actorId,
    });
    return this.mutate(
      { ...input, eventType: "task_resolved", operationDigest },
      async (tx, current) => {
        if (!acceptsTaskResolution(current.status))
          throw new PrivacyRequestError("TASK_RESOLUTION_NOT_ALLOWED", 409);
        const now = this.now();
        const [task] = await tx
          .update(dataSubjectRequestTask)
          .set({ status: "resolved", resolutionCode: reasonCode, resolvedAt: now, updatedAt: now })
          .where(
            and(
              eq(dataSubjectRequestTask.id, input.taskId),
              eq(dataSubjectRequestTask.requestId, current.id),
              eq(dataSubjectRequestTask.status, "open"),
            ),
          )
          .returning({ id: dataSubjectRequestTask.id });
        if (!task) throw new PrivacyRequestError("TASK_NOT_FOUND", 404);
        const [updated] = await tx
          .update(dataSubjectRequest)
          .set({ version: sql`${dataSubjectRequest.version} + 1`, updatedAt: now })
          .where(eq(dataSubjectRequest.id, current.id))
          .returning();
        if (!updated) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
        await tx.insert(dataSubjectRequestEvent).values({
          requestId: current.id,
          eventType: "task_resolved",
          actorKind: "admin",
          actorUserId: actorUserIdOrNull(input.actorId),
          payload: boundedEventPayload({ taskId: input.taskId, reasonCode, operationDigest }),
          payloadVersion: 1,
          idempotencyKey: input.idempotencyKey,
          createdAt: now,
        });
        return updated;
      },
    );
  }

  async recordExtension(input: {
    requestId: string;
    version: number;
    extendedUntil: Date;
    extensionNotifiedAt: Date;
    reasonCode: string;
    actorId: string;
    idempotencyKey: string;
  }): Promise<RequestRow> {
    if (!REASON_CODE.test(input.reasonCode))
      throw new PrivacyRequestError("INVALID_EXTENSION_REASON", 400);
    const extendedUntil = toDate(input.extendedUntil),
      notifiedAt = toDate(input.extensionNotifiedAt);
    const operationDigest = idempotencyFingerprint({
      version: input.version,
      extendedUntil: extendedUntil.toISOString(),
      extensionNotifiedAt: notifiedAt.toISOString(),
      reasonCode: input.reasonCode,
      actorId: input.actorId,
    });
    return this.mutate(
      { ...input, eventType: "extended", operationDigest },
      async (tx, current) => {
        const now = this.now();
        if (!canExtendDeadline(current.status))
          throw new PrivacyRequestError("EXTENSION_NOT_ALLOWED", 409);
        const originalDueAt = calculateSubjectRequestDueAt(current.receivedAt, current.timeZone);
        const max = addCalendarMonths(originalDueAt, 2, current.timeZone);
        if (
          extendedUntil <= current.dueAt ||
          extendedUntil > max ||
          notifiedAt > originalDueAt ||
          notifiedAt > now ||
          notifiedAt < current.receivedAt
        )
          throw new PrivacyRequestError("INVALID_EXTENSION", 400);
        const [updated] = await tx
          .update(dataSubjectRequest)
          .set({
            extension: {
              extendedUntil: extendedUntil.toISOString(),
              extensionNotifiedAt: notifiedAt.toISOString(),
              reasonCode: input.reasonCode,
            },
            dueAt: extendedUntil,
            version: sql`${dataSubjectRequest.version} + 1`,
            updatedAt: now,
          })
          .where(eq(dataSubjectRequest.id, current.id))
          .returning();
        if (!updated) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
        await tx.insert(dataSubjectRequestEvent).values({
          requestId: current.id,
          eventType: "extended",
          actorKind: "admin",
          actorUserId: actorUserIdOrNull(input.actorId),
          payload: boundedEventPayload({ reasonCode: input.reasonCode, operationDigest }),
          payloadVersion: 1,
          idempotencyKey: input.idempotencyKey,
          createdAt: now,
        });
        if (updated.userId)
          await tx
            .insert(dataSubjectRequestNotification)
            .values(
              notificationValues({
                requestId: current.id,
                recipientUserId: updated.userId,
                template: "extension",
                locale: updated.locale,
                at: now,
                occurrenceKey: `version:${updated.version}`,
              }),
            )
            .onConflictDoNothing({ target: NOTIFICATION_TARGET });
        return updated;
      },
    );
  }

  /**
   * Create or reuse the subject's active request and mark the start of one
   * export. The freshly signed-in session is the identity proof: an assisted
   * case linked to this account that is still unverified is verified by it.
   * A request that is open or waiting on the requester returns to work,
   * because downloading is the requester acting.
   */
  async beginSelfServiceExport(input: {
    userId: string;
    sessionId: string;
    kind: RequestRow["kind"];
    locale: string;
    timeZone: string;
  }): Promise<RequestRow> {
    let request = await this.create({
      kind: input.kind,
      channel: "self_service",
      userId: input.userId,
      actorUserId: input.userId,
      actorSessionId: input.sessionId,
      locale: input.locale,
      timeZone: input.timeZone,
    });
    if (this.subjectUserId(request) !== input.userId)
      throw new PrivacyRequestError("SUBJECT_LOCATOR_UNREADABLE", 503);
    if (!acceptsSelfServiceExport(request.status))
      throw new PrivacyRequestError("REQUEST_NOT_ACTIVE", 409);
    if (request.status !== "in_progress") {
      const current = request;
      const verifying = !current.identityMethod;
      const now = this.now();
      request = await this.database.transaction(async (tx) => {
        if (verifying)
          await tx.insert(dataSubjectRequestEvent).values({
            requestId: current.id,
            eventType: "identity_verified",
            actorKind: "subject",
            actorUserId: actorUserIdOrNull(input.userId),
            payload: boundedEventPayload({ reasonCode: "account_session" }),
            payloadVersion: 1,
            createdAt: now,
          });
        return this.applyTransition(tx, current, {
          to: "in_progress",
          actor: { kind: "subject", id: input.userId },
          reasonCode: verifying ? "account_session" : "export-requested",
          ...(verifying
            ? { set: { identityMethod: "account_session", identityVerifiedAt: now } }
            : {}),
        });
      });
    }
    return this.recordExportEvent(request, "export_started", {
      kind: "subject",
      id: input.userId,
    });
  }

  /** Mark the start of an administrator export for an assisted request. A
   * self-service request is downloaded by its subject, not by an administrator. */
  async beginAdminExport(requestId: string, actorId: string): Promise<RequestRow> {
    const request = await this.getById(requestId);
    if (request.channel === "self_service")
      throw new PrivacyRequestError("ASSISTED_REQUEST_REQUIRED", 409);
    if (!acceptsCaseDecision(request.status))
      throw new PrivacyRequestError("REQUEST_NOT_ACTIVE", 409);
    if (!request.identityMethod) throw new PrivacyRequestError("IDENTITY_REQUIRED", 409);
    // A fresh sign-in by the account holder proves who they are, not who sent
    // the case, so only a manual check lets the administrator hand data out.
    if (request.identityMethod !== "manual")
      throw new PrivacyRequestError("MANUAL_IDENTITY_REQUIRED", 409);
    return this.recordExportEvent(request, "export_started", { kind: "admin", id: actorId });
  }

  /** A case may complete while collection runs. Only refusal stops delivery. */
  async assertExportDelivery(tx: Transaction, requestId: string): Promise<void> {
    const [current] = await tx
      .select({ status: dataSubjectRequest.status })
      .from(dataSubjectRequest)
      .where(eq(dataSubjectRequest.id, requestId))
      .for("update")
      .limit(1);
    if (!current) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
    if (current.status === "refused") throw new PrivacyRequestError("REQUEST_NOT_ACTIVE", 409);
  }

  /**
   * Record that every byte of an export reached the client. A self-service
   * request completes when no operator-held source is still open; otherwise
   * it stays in progress for the administrator, who was alerted when the
   * request arrived.
   */
  async finishExport(requestId: string, actor: Actor): Promise<RequestRow> {
    const request = await this.recordExportEvent(
      await this.getById(requestId),
      "export_delivered",
      actor,
    );
    if (actor.kind !== "subject" || request.status !== "in_progress") return request;
    return this.database.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(dataSubjectRequest)
        .where(eq(dataSubjectRequest.id, requestId))
        .for("update")
        .limit(1);
      if (current?.status !== "in_progress") return current ?? request;
      if (await this.hasOpenTask(tx, requestId)) return current;
      return this.applyTransition(tx, current, {
        to: "completed",
        actor,
        reasonCode: "export-delivered",
      });
    });
  }

  private async recordExportEvent(
    request: RequestRow,
    eventType: "export_started" | "export_delivered",
    actor: Actor,
  ): Promise<RequestRow> {
    const now = this.now();
    await this.database.insert(dataSubjectRequestEvent).values({
      requestId: request.id,
      eventType,
      actorKind: actor.kind,
      actorUserId: actorUserIdOrNull(actor.id),
      payload: {},
      payloadVersion: 1,
      createdAt: now,
    });
    if (eventType !== "export_started") return request;
    // The export is collected now, so the request records this snapshot time.
    const [updated] = await this.database
      .update(dataSubjectRequest)
      .set({ snapshotAt: now, updatedAt: now })
      .where(eq(dataSubjectRequest.id, request.id))
      .returning();
    return updated ?? request;
  }

  /**
   * Opens one operator task per extension an export left out, named
   * `extension:<integration id>` with the reason as its public code. A task
   * an earlier export opened is opened again with the new reason, also when
   * an administrator had resolved it, so every export that leaves an
   * extension out is seen to before the case can be completed.
   *
   * Like every other change to a case, it locks the request, raises its
   * version and records an `export_incomplete` event. An export collects for
   * up to half a minute, and an administrator may complete the case in that
   * time; such a case is reopened, because a completed case must not carry
   * an open task the administrator never sees. A refused case is not
   * reopened: the export is refused instead.
   */
  async recordExtensionsLeftOut(
    requestId: string,
    leftOut: ReadonlyArray<{ integrationId: string; warningCode: string }>,
  ): Promise<void> {
    if (leftOut.length === 0) return;
    const now = this.now();
    const taskIds = leftOut.map(
      ({ integrationId }) => `${EXTENSION_LOGICAL_ID_PREFIX}${integrationId}`,
    );
    await this.database
      .transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(dataSubjectRequest)
          .where(eq(dataSubjectRequest.id, requestId))
          .for("update")
          .limit(1);
        if (!current) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
        const reopening = current.status === "completed";
        if (!reopening && !acceptsTaskResolution(current.status))
          throw new PrivacyRequestError("REQUEST_NOT_ACTIVE", 409);
        await tx
          .insert(dataSubjectRequestTask)
          .values(
            leftOut.map(({ warningCode }, index) => ({
              requestId,
              registrationId: taskIds[index] as string,
              source: "extension" as const,
              status: "open" as const,
              publicCode: warningCode,
              createdAt: now,
              updatedAt: now,
            })),
          )
          .onConflictDoUpdate({
            target: [dataSubjectRequestTask.requestId, dataSubjectRequestTask.registrationId],
            set: {
              status: "open",
              publicCode: sql`excluded.public_code`,
              resolutionCode: null,
              resolvedAt: null,
              updatedAt: now,
            },
          });
        const [updated] = await tx
          .update(dataSubjectRequest)
          .set({
            version: sql`${dataSubjectRequest.version} + 1`,
            updatedAt: now,
            // An open operator task means the case is being worked on.
            ...(reopening ? { status: "in_progress", completedAt: null, closedAt: null } : {}),
          })
          .where(eq(dataSubjectRequest.id, current.id))
          .returning({ id: dataSubjectRequest.id });
        if (!updated) throw new PrivacyRequestError("REQUEST_NOT_FOUND", 404);
        if (reopening && current.closedAt)
          // Completing released the case's retention holds. The reopened case
          // may stay open for days and be exported again, so the holds that
          // completion released come back with the status each had before.
          await tx
            .update(dataSubjectRequestPreservation)
            .set({
              releasedAt: null,
              status: sql`case
              when ${dataSubjectRequestPreservation.capturedAt} is not null then 'captured'
              when ${dataSubjectRequestPreservation.outcomeCode} like '%-preservation-action-required' then 'action_required'
              when ${dataSubjectRequestPreservation.outcomeCode} = 'managed-source-capture-required' then 'source_capture_pending'
              else 'held'
            end`,
            })
            .where(
              and(
                eq(dataSubjectRequestPreservation.requestId, current.id),
                eq(dataSubjectRequestPreservation.releasedAt, current.closedAt),
              ),
            );
        if (reopening)
          await tx.insert(dataSubjectRequestEvent).values({
            requestId: current.id,
            eventType: "status_changed",
            actorKind: "system",
            actorUserId: null,
            payload: boundedEventPayload({
              from: current.status,
              to: "in_progress",
              reasonCode: "export-incomplete",
            }),
            payloadVersion: 1,
            createdAt: now,
          });
        // The event payload holds at most 32 entries per list; the tasks
        // themselves are all recorded above.
        await tx.insert(dataSubjectRequestEvent).values({
          requestId: current.id,
          eventType: "export_incomplete",
          actorKind: "system",
          actorUserId: null,
          payload: boundedEventPayload({
            tasks: taskIds.slice(0, 32),
            codes: leftOut.slice(0, 32).map(({ warningCode }) => warningCode),
          }),
          payloadVersion: 1,
          createdAt: now,
        });
      })
      .catch((error: unknown) => {
        // The person opened a new request of the same kind after this case was
        // completed, so it cannot become active again.
        if (isUniqueViolation(error, ACTIVE_REQUEST_KIND_KEY))
          throw new PrivacyRequestError("REQUEST_NOT_ACTIVE", 409);
        throw error;
      });
  }

  /** Record an export failure without identifiers in the payload. */
  async recordExportFailure(requestId: string, reasonCode: string): Promise<void> {
    await this.database.insert(dataSubjectRequestEvent).values({
      requestId,
      eventType: "export_failed",
      actorKind: "system",
      actorUserId: null,
      payloadVersion: 1,
      payload: { reasonCode: REASON_CODE.test(reasonCode) ? reasonCode : "export-failed" },
      createdAt: this.now(),
    });
  }
}
