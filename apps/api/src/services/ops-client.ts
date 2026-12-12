import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import {
  type ConfigurationApplyResult,
  configurationApplyOfSettlement,
  configurationApplyResultSchema,
  isOpsBusyHolderMessage,
  OPS_KIND_POLICIES,
  OPS_MAX_EVENT_BATCH,
  OPS_MAX_EVENT_MESSAGE_BYTES,
  OPS_MAX_EXECUTION_MS,
  OPS_PUBLIC_ERROR_MESSAGES,
  OpsClient,
  OpsClientError,
  type OpsErrorClass,
  type OpsEventBatch,
  type OpsFailureResult,
  type OpsJobStatus,
  type OpsJobStatusFor,
  type OpsOperation,
  type OpsOperationKind,
  type OpsSettlement,
  type OpsSubmitResult,
  opsKindRequiresControlAuthority,
  parseReceivedOpsResult,
  type ReceivedOpsResultFor,
  type TrustedConfigurationApplyOperation,
  type TrustedConfigurationPayload,
} from "@openmapx/core/ops";
import {
  DAWARICH_TAR_MEDIA_TYPE,
  type DawarichSubjectRequestV1,
  dawarichSubjectRequestV1Schema,
} from "@openmapx/core/privacy";

const DEFAULT_POLL_INTERVAL_MS = 250;
const MAX_WAIT_TIMEOUT_MS = OPS_MAX_EXECUTION_MS + 30_000;
const MAX_STREAM_EVENTS = 2_000;
const MAX_STREAM_BYTES = 1024 * 1024;
const MAX_TRANSIENT_STATUS_ATTEMPTS = 3;
const AMBIGUOUS_ADMISSION_RECOVERY_MS = 2_000;
export const DEFAULT_ADMISSION_RECOVERY_TIMEOUT_MS = 35_000;

export type ApiOpsClient = Pick<OpsClient, "execute" | "status" | "events" | "cancel" | "lookup">;

export type ApiOpsErrorClass = OpsErrorClass | "expired";

export class ApiOpsError extends Error {
  constructor(
    readonly errorClass: ApiOpsErrorClass,
    readonly failureResult?: OpsFailureResult,
  ) {
    super(
      errorClass === "host_update_required" ||
        errorClass === "configuration_prerequisite" ||
        errorClass === "unsupported_peer" ||
        errorClass === "other_release" ||
        errorClass === "release_state_epoch" ||
        errorClass === "release_refused" ||
        errorClass === "release_unpublished"
        ? OPS_PUBLIC_ERROR_MESSAGES[errorClass]
        : "Operations request failed",
    );
    this.name = "ApiOpsError";
  }
}

/** Observation ended without authoritative settlement. Only status/lookup may be retried. */
export class OpsObservationPending extends Error {
  constructor(
    readonly identity: { kind: OpsOperationKind; operationKey: string; operationId?: string },
    readonly reason:
      | "transport"
      | "observer_deadline"
      | "recovery_required"
      | "unavailable"
      | "invalid_identity"
      | "busy",
    readonly detail?: string,
  ) {
    super("Operations observation is pending");
    this.name = "OpsObservationPending";
  }
}

/**
 * The operation finished in a row another release recorded. Its result is not
 * read here; `configuration` is the configuration apply it settled, as the row
 * states it for every release.
 */
export class OpsSettledByOtherRelease extends Error {
  readonly configuration: ConfigurationApplyResult;
  constructor(
    readonly identity: { kind: OpsOperationKind; operationKey: string; operationId?: string },
    readonly settlement: OpsSettlement,
  ) {
    super("Another release recorded the operation's outcome");
    this.name = "OpsSettledByOtherRelease";
    this.configuration = configurationApplyOfSettlement(settlement);
  }
}

export class DawarichExportError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode = 502,
  ) {
    super("Managed timeline export unavailable");
    this.name = "DawarichExportError";
  }
}

export interface ManagedDawarichExportOptions {
  request: DawarichSubjectRequestV1;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/** Dedicated streaming client; it intentionally bypasses the bounded ops job
 * result/event protocol because timeline bytes are subject data, not logs. */
export async function fetchManagedDawarichSubjectExport(
  options: ManagedDawarichExportOptions,
): Promise<Readable> {
  const request = dawarichSubjectRequestV1Schema.parse(options.request);
  const env = options.env ?? process.env;
  const baseUrl = env.OPS_AGENT_URL?.trim();
  const tokenFile = env.OPS_AGENT_TOKEN_FILE?.trim();
  if (!baseUrl || !tokenFile || !isAbsolute(tokenFile))
    throw new DawarichExportError("not_configured", 503);
  let url: URL;
  try {
    url = new URL("/v1/privacy/dawarich-subject-export", baseUrl);
  } catch {
    throw new DawarichExportError("not_configured", 503);
  }
  if (!/^https?:$/.test(url.protocol)) throw new DawarichExportError("not_configured", 503);
  let token: string;
  try {
    token = (await readFile(tokenFile, "utf8")).trim();
  } catch {
    throw new DawarichExportError("not_configured", 503);
  }
  if (!token || token.length > 4096 || /[\r\n]/u.test(token))
    throw new DawarichExportError("not_configured", 503);
  const opsRequestId = `ops1_${createHash("sha256").update("openmapx/dawarich-export/v1\0").update(request.requestId).digest("base64url").slice(0, 32)}`;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      signal: options.signal,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: DAWARICH_TAR_MEDIA_TYPE,
        "x-ops-request-id": opsRequestId,
      },
      body: JSON.stringify(request),
    });
  } catch {
    throw new DawarichExportError("timeout", 504);
  }
  if (!response.ok) {
    let code = "collector_failed";
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === "string" && /^[a-z_]{1,64}$/.test(payload.error))
        code = payload.error;
    } catch {
      /* bounded generic error */
    }
    throw new DawarichExportError(
      code,
      response.status === 409 ? 409 : response.status >= 500 ? 503 : 400,
    );
  }
  if (
    response.headers.get("content-type")?.split(";", 1)[0] !== DAWARICH_TAR_MEDIA_TYPE ||
    !response.body
  )
    throw new DawarichExportError("schema_mismatch", 502);
  return Readable.fromWeb(response.body as never);
}

export function createApiOpsClient(env: NodeJS.ProcessEnv = process.env): OpsClient {
  const baseUrl = env.OPS_AGENT_URL?.trim();
  const tokenFile = env.OPS_AGENT_TOKEN_FILE?.trim();
  if (!baseUrl || !tokenFile || !isAbsolute(tokenFile)) {
    throw new Error("Ops agent configuration is unavailable");
  }
  try {
    return new OpsClient({ baseUrl, tokenFile });
  } catch {
    throw new Error("Ops agent configuration is unavailable");
  }
}

export function createDurableOpsKey(namespace: string, durableIdentity: string): string {
  if (
    !/^[a-z][a-z0-9.-]{0,63}$/.test(namespace) ||
    durableIdentity.length < 1 ||
    durableIdentity.length > 4_096
  ) {
    throw new Error("Invalid durable operations identity");
  }
  const digest = createHash("sha256")
    .update("openmapx-ops-key-v1\0")
    .update(namespace)
    .update("\0")
    .update(durableIdentity)
    .digest("base64url");
  return `opk1_${digest}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function translateError(error: unknown): never {
  if (error instanceof ApiOpsError) throw error;
  if (error instanceof OpsClientError) throw new ApiOpsError(error.errorClass);
  throw error;
}

function errorClass(error: unknown): ApiOpsErrorClass | undefined {
  if (error instanceof ApiOpsError || error instanceof OpsClientError) return error.errorClass;
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    !!error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError"
  );
}

function isTransientTransportError(error: unknown): boolean {
  return isAbortError(error) || ["runtime", "timeout", "busy"].includes(errorClass(error) ?? "");
}

function busyHolderDetail(error: unknown): string | undefined {
  return error instanceof OpsClientError &&
    error.errorClass === "busy" &&
    isOpsBusyHolderMessage(error.message)
    ? error.message
    : undefined;
}

function validatePositiveBounded(value: number, maximum: number, label: string): void {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`Invalid ${label}`);
  }
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export interface WaitForOpsResultOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  observerDeadlineAt?: number;
  onStatus?: (status: OpsJobStatusFor<OpsOperationKind>) => void | Promise<void>;
  execution?: { requestedDeadlineAt: number };
  parentAssertion?: string;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export async function waitForOpsResult<K extends OpsOperationKind>(
  client: ApiOpsClient,
  kind: K,
  admission: Extract<OpsSubmitResult<K>, { execution: "async" }>,
  options: WaitForOpsResultOptions = {},
): Promise<ReceivedOpsResultFor<K>> {
  if (admission.kind !== kind) throw new ApiOpsError("runtime");
  const timeoutMs = options.timeoutMs ?? OPS_KIND_POLICIES[kind].timeoutMs + 5_000;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  validatePositiveBounded(timeoutMs, MAX_WAIT_TIMEOUT_MS, "operations wait timeout");
  validatePositiveBounded(pollIntervalMs, 10_000, "operations poll interval");
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = options.observerDeadlineAt ?? now() + timeoutMs;
  if (!Number.isSafeInteger(deadline) || deadline < 0 || deadline - now() > MAX_WAIT_TIMEOUT_MS)
    throw new Error("Invalid observer deadline");
  const identity = {
    kind,
    operationKey: admission.operationKey,
    operationId: admission.operationId,
  };
  const pending = (reason: OpsObservationPending["reason"]): never => {
    throw new OpsObservationPending(identity, reason);
  };
  const observer = new AbortController();
  const observerTimer = setTimeout(() => observer.abort(), Math.max(1, deadline - now()));
  observerTimer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, observer.signal])
    : observer.signal;
  const observerExpired = () => signal.aborted || now() >= deadline;
  const observeSleep = async (ms: number) => {
    try {
      await sleep(ms, signal);
    } catch {
      pending(observerExpired() ? "observer_deadline" : "transport");
    }
  };
  let transientStatusAttempts = 0;

  try {
    while (true) {
      if (observerExpired()) pending("observer_deadline");
      let status: OpsJobStatusFor<K>;
      try {
        status = await client.status(kind, admission.operationId, { signal });
        transientStatusAttempts = 0;
      } catch (error) {
        if (isTransientTransportError(error) && !observerExpired()) {
          transientStatusAttempts += 1;
          if (transientStatusAttempts < MAX_TRANSIENT_STATUS_ATTEMPTS && now() < deadline) {
            await observeSleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
            continue;
          }
        }
        if (isTransientTransportError(error))
          pending(observerExpired() ? "observer_deadline" : "transport");
        // Another release recorded the operation in a form the agent cannot
        // read: its outcome is what the row's settlement states, or else
        // unknown here, as for an interrupted operation.
        if (errorClass(error) === "other_release") {
          const settlement = error instanceof OpsClientError ? error.settlement : undefined;
          if (settlement) throw new OpsSettledByOtherRelease(identity, settlement);
          pending("recovery_required");
        }
        return pending("unavailable");
      }
      if (observerExpired()) pending("observer_deadline");
      if (
        status.kind !== kind ||
        status.operationId !== admission.operationId ||
        status.operationKey !== admission.operationKey ||
        status.fingerprint !== admission.fingerprint ||
        status.deadlineAt !== admission.deadlineAt
      )
        pending("invalid_identity");
      await options.onStatus?.(status);
      if (status.state === "succeeded") return parseReceivedOpsResult(kind, status.result);
      if (status.state === "failed" || status.state === "timed_out") {
        if (status.errorClass === "recovery_required") pending("recovery_required");
        throw new ApiOpsError(status.errorClass, status.failureResult);
      }
      const remaining = deadline - now();
      if (remaining <= 0) pending("observer_deadline");
      await observeSleep(Math.min(pollIntervalMs, remaining));
    }
  } finally {
    clearTimeout(observerTimer);
  }
}

export interface FollowOpsEventsOptions {
  signal?: AbortSignal;
  maxEvents?: number;
  maxBytes?: number;
  pollIntervalMs?: number;
  onLog(stream: "stdout" | "stderr", message: string, cursor: number): void | Promise<void>;
  initial?: FollowOpsEventsState;
  onProgress?(state: FollowOpsEventsState): void | Promise<void>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Interactive streams cancel when their reader disappears. Durable admin
   * jobs set this false because the agent journal, not the API connection, is
   * the operation authority across API restarts.
   */
  cancelOnExit?: boolean;
}

export interface FollowOpsEventsState {
  cursor: number;
  events: number;
  bytes: number;
  truncated: boolean;
}

export async function followOpsEvents(
  client: ApiOpsClient,
  operationId: string,
  options: FollowOpsEventsOptions,
): Promise<FollowOpsEventsState> {
  const maxEvents = options.maxEvents ?? MAX_STREAM_EVENTS;
  const maxBytes = options.maxBytes ?? MAX_STREAM_BYTES;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  validatePositiveBounded(maxEvents, MAX_STREAM_EVENTS, "operations event count");
  validatePositiveBounded(maxBytes, MAX_STREAM_BYTES, "operations event bytes");
  validatePositiveBounded(pollIntervalMs, 10_000, "operations poll interval");
  const sleep = options.sleep ?? defaultSleep;
  const initial = options.initial ?? { cursor: 0, events: 0, bytes: 0, truncated: false };
  if (
    !Number.isInteger(initial.cursor) ||
    initial.cursor < 0 ||
    !Number.isInteger(initial.events) ||
    initial.events < 0 ||
    initial.events > maxEvents ||
    !Number.isInteger(initial.bytes) ||
    initial.bytes < 0 ||
    initial.bytes > maxBytes ||
    typeof initial.truncated !== "boolean"
  ) {
    throw new Error("Invalid operations event checkpoint");
  }
  let cursor = initial.cursor;
  let eventCount = initial.events;
  let byteCount = initial.bytes;
  let truncated = initial.truncated;
  let terminal = false;

  // Every exit must leave a durable checkpoint. A limit or byte-budget exit
  // that skipped this would persist the pre-page cursor while its earlier
  // events had already been emitted, so a restart would replay and re-charge
  // them, and a normal completion would claim it was not truncated.
  const finish = async (state: FollowOpsEventsState): Promise<FollowOpsEventsState> => {
    await options.onProgress?.(state);
    return state;
  };

  try {
    while (true) {
      throwIfAborted(options.signal);
      const limit = Math.min(OPS_MAX_EVENT_BATCH, maxEvents - eventCount);
      if (limit < 1) {
        return await finish({ cursor, events: eventCount, bytes: byteCount, truncated: true });
      }
      let batch: OpsEventBatch;
      try {
        batch = await client.events(operationId, {
          after: cursor,
          limit,
          signal: options.signal,
        });
      } catch (error) {
        translateError(error);
      }
      truncated ||= batch.truncated;
      for (const event of batch.events) {
        eventCount += 1;
        if (event.type !== "log") continue;
        const bytes = new TextEncoder().encode(event.message).byteLength;
        if (bytes > OPS_MAX_EVENT_MESSAGE_BYTES || byteCount + bytes > maxBytes) {
          // The event is intentionally dropped. Advance past it so a restart
          // resumes after it rather than replaying this page, and charge it
          // once so the cursor and the counter stay consistent.
          return await finish({
            cursor: event.cursor,
            events: eventCount,
            bytes: byteCount,
            truncated: true,
          });
        }
        byteCount += bytes;
        await options.onLog(event.stream, event.message, event.cursor);
      }
      cursor = batch.nextCursor;
      await options.onProgress?.({ cursor, events: eventCount, bytes: byteCount, truncated });
      throwIfAborted(options.signal);
      if (batch.terminal) {
        terminal = true;
        return await finish({ cursor, events: eventCount, bytes: byteCount, truncated });
      }
      if (eventCount >= maxEvents) {
        return await finish({ cursor, events: eventCount, bytes: byteCount, truncated: true });
      }
      await sleep(pollIntervalMs, options.signal);
    }
  } finally {
    if (!terminal && options.cancelOnExit !== false) {
      try {
        await client.cancel(operationId, {
          signal: AbortSignal.timeout(AMBIGUOUS_ADMISSION_RECOVERY_MS),
        });
      } catch {
        // The stream is already bounded locally. Cancellation is best effort;
        // the agent's own operation deadline remains the final containment.
      }
    }
  }
}

export async function executeAndWait<K extends OpsOperationKind>(
  client: ApiOpsClient,
  operation: Extract<OpsOperation, { kind: K }>,
  operationKey: string,
  options: WaitForOpsResultOptions = {},
): Promise<ReceivedOpsResultFor<K>> {
  throwIfAborted(options.signal);
  if (opsKindRequiresControlAuthority(operation.kind) && !options.parentAssertion) {
    throw new ApiOpsError("validation");
  }
  try {
    const submitted = await submitOpsOperationWithRecovery(client, operation, operationKey, {
      signal: options.signal,
      execution: options.execution,
      parentAssertion: options.parentAssertion,
    });
    if (submitted.execution === "sync") return submitted.value;
    return await waitForOpsResult(client, operation.kind, submitted, options);
  } catch (error) {
    translateError(error);
  }
}

export interface LookupOpsOperationOptions {
  signal?: AbortSignal;
  recoveryTimeoutMs?: number;
  pollIntervalMs?: number;
  maxAttempts?: number;
  execution?: { requestedDeadlineAt: number };
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type OpsLookupRecoveryResult<K extends OpsOperationKind> =
  | { outcome: "found"; admission: Extract<OpsSubmitResult<K>, { execution: "async" }> }
  | { outcome: "not_found" }
  | { outcome: "pending" };

function asyncAdmissionFromStatus<K extends OpsOperationKind>(
  kind: K,
  status: OpsJobStatus,
): Extract<OpsSubmitResult<K>, { execution: "async" }> {
  return {
    execution: "async",
    version: status.version,
    operationId: status.operationId,
    operationKey: status.operationKey,
    kind,
    state: status.state,
    admittedAt: status.admittedAt,
    deadlineAt: status.deadlineAt,
    fingerprint: status.fingerprint,
  } as Extract<OpsSubmitResult<K>, { execution: "async" }>;
}

/**
 * Poll `client.lookup` across the full admission recovery window before
 * trusting `not_found`. Returns `"not_found"` only when the full window
 * elapsed without caller cancellation and the final answer was `not_found`.
 */
export async function lookupOpsOperationWithRecovery<K extends OpsOperationKind>(
  client: ApiOpsClient,
  operation: Extract<OpsOperation, { kind: K }>,
  operationKey: string,
  options: LookupOpsOperationOptions = {},
): Promise<OpsLookupRecoveryResult<K>> {
  const recoveryTimeoutMs = options.recoveryTimeoutMs ?? DEFAULT_ADMISSION_RECOVERY_TIMEOUT_MS;
  validatePositiveBounded(
    recoveryTimeoutMs,
    DEFAULT_ADMISSION_RECOVERY_TIMEOUT_MS,
    "admission recovery timeout",
  );
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  validatePositiveBounded(pollIntervalMs, 10_000, "operations poll interval");
  const sleep = options.sleep ?? defaultSleep;
  const windowController = new AbortController();
  const windowTimer = setTimeout(() => windowController.abort(), recoveryTimeoutMs);
  windowTimer.unref?.();
  const recoverySignal = options.signal
    ? AbortSignal.any([windowController.signal, options.signal])
    : windowController.signal;
  let unknownToAgent = false;
  let attempts = 0;
  try {
    for (;;) {
      attempts += 1;
      try {
        const status = await client.lookup(operation, operationKey, {
          signal: recoverySignal,
          execution: options.execution,
        });
        if (status.kind !== operation.kind || status.operationKey !== operationKey)
          throw new OpsObservationPending(
            { kind: operation.kind, operationKey },
            "invalid_identity",
          );
        return {
          outcome: "found",
          admission: asyncAdmissionFromStatus(operation.kind, status),
        };
      } catch (lookupError) {
        if (lookupError instanceof OpsObservationPending) throw lookupError;
        // Another release's agent finished it: its row states what it settled.
        if (lookupError instanceof OpsClientError && lookupError.settlement)
          throw new OpsSettledByOtherRelease(
            { kind: operation.kind, operationKey },
            lookupError.settlement,
          );
        const lookupClass = errorClass(lookupError);
        if (lookupClass !== "not_found" && !isTransientTransportError(lookupError)) {
          throw new OpsObservationPending({ kind: operation.kind, operationKey }, "unavailable");
        }
        unknownToAgent = lookupClass === "not_found";
        if (
          recoverySignal.aborted ||
          (options.maxAttempts !== undefined && attempts >= options.maxAttempts)
        )
          break;
        try {
          await sleep(pollIntervalMs, recoverySignal);
        } catch {
          break;
        }
      }
    }
    if (unknownToAgent && windowController.signal.aborted && !options.signal?.aborted) {
      return { outcome: "not_found" };
    }
    return { outcome: "pending" };
  } finally {
    clearTimeout(windowTimer);
  }
}

export async function submitOpsOperationWithRecovery<K extends OpsOperationKind>(
  client: ApiOpsClient,
  operation: Extract<OpsOperation, { kind: K }>,
  operationKey: string,
  options: {
    signal?: AbortSignal;
    admissionAlreadyAttempted?: boolean;
    settleBusyRefusal?: boolean;
    recoveryTimeoutMs?: number;
    execution?: { requestedDeadlineAt: number };
    parentAssertion?: string;
    payload?: TrustedConfigurationPayload;
  } = {},
): Promise<OpsSubmitResult<K>> {
  let firstError: unknown;
  if (!options.admissionAlreadyAttempted) {
    throwIfAborted(options.signal);
    try {
      return await client.execute(operation, {
        operationKey,
        signal: options.signal,
        execution: options.execution,
        parentAssertion: options.parentAssertion,
        payload: options.payload,
      });
    } catch (error) {
      if (
        options.settleBusyRefusal &&
        error instanceof OpsClientError &&
        error.status === 409 &&
        error.errorClass === "busy"
      )
        throw new ApiOpsError("busy");
      firstError = error;
    }
  } else {
    firstError = new DOMException("Aborted", "AbortError");
  }
  {
    const error = firstError;
    if (!isTransientTransportError(error)) translateError(error);
    // The agent journals only asynchronous operations, so a lookup can never
    // find a synchronous one; it simply failed.
    if (
      !options.admissionAlreadyAttempted &&
      OPS_KIND_POLICIES[operation.kind].execution === "sync"
    )
      translateError(error);
    const lookedUp = await lookupOpsOperationWithRecovery(client, operation, operationKey, {
      signal: options.signal,
      recoveryTimeoutMs: options.recoveryTimeoutMs,
      execution: options.execution,
    });
    if (lookedUp.outcome === "found") return lookedUp.admission;
    // A request recorded as attempted that the agent still does not know never
    // reached it. Send it again under its original key; the agent admits one
    // operation per key and refuses the key with any other body.
    if (
      !options.admissionAlreadyAttempted ||
      lookedUp.outcome !== "not_found" ||
      OPS_KIND_POLICIES[operation.kind].execution !== "async"
    ) {
      const busy = errorClass(firstError) === "busy";
      throw new OpsObservationPending(
        { kind: operation.kind, operationKey },
        busy ? "busy" : "transport",
        busyHolderDetail(firstError),
      );
    }
    throwIfAborted(options.signal);
    try {
      return await client.execute(operation, {
        operationKey,
        signal: options.signal,
        execution: options.execution,
        parentAssertion: options.parentAssertion,
        payload: options.payload,
      });
    } catch (error) {
      if (isTransientTransportError(error)) {
        const busy = errorClass(error) === "busy";
        throw new OpsObservationPending(
          { kind: operation.kind, operationKey },
          busy ? "busy" : "transport",
          busyHolderDetail(error),
        );
      }
      const requestedDeadlineAt = options.execution?.requestedDeadlineAt;
      if (
        error instanceof OpsClientError &&
        error.errorClass === "recovery_required" &&
        error.status === 409 &&
        requestedDeadlineAt !== undefined &&
        Date.now() >= requestedDeadlineAt
      ) {
        const confirmSignal = options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(AMBIGUOUS_ADMISSION_RECOVERY_MS)])
          : AbortSignal.timeout(AMBIGUOUS_ADMISSION_RECOVERY_MS);
        try {
          const status = await client.lookup(operation, operationKey, {
            signal: confirmSignal,
            execution: options.execution,
          });
          if (status.kind !== operation.kind || status.operationKey !== operationKey) {
            throw new OpsObservationPending(
              { kind: operation.kind, operationKey },
              "invalid_identity",
            );
          }
          return asyncAdmissionFromStatus(operation.kind, status);
        } catch (lookupError) {
          if (lookupError instanceof OpsObservationPending) throw lookupError;
          if (lookupError instanceof OpsClientError && lookupError.settlement) {
            throw new OpsSettledByOtherRelease(
              { kind: operation.kind, operationKey },
              lookupError.settlement,
            );
          }
          if (
            errorClass(lookupError) === "not_found" &&
            Date.now() >= requestedDeadlineAt &&
            !options.signal?.aborted
          ) {
            throw new ApiOpsError("expired");
          }
          throw new OpsObservationPending(
            { kind: operation.kind, operationKey },
            "recovery_required",
          );
        }
      }
      translateError(error);
    }
  }
}

/** A failed transport/status is never evidence that a configuration did not commit. */
export async function executeTrustedConfigurationAndWait(
  client: ApiOpsClient,
  operation: TrustedConfigurationApplyOperation,
  operationKey: string,
  options: WaitForOpsResultOptions = {},
): Promise<ConfigurationApplyResult | { outcome: "unknown"; reason: "transport_or_result" }> {
  try {
    const result = configurationApplyResultSchema.parse(
      await executeAndWait(client, operation, operationKey, options),
    );
    if (result.outcome === "committed" && result.revisionId !== operation.revisionId)
      throw new Error("Unexpected applied revision");
    return result;
  } catch {
    return { outcome: "unknown", reason: "transport_or_result" };
  }
}
