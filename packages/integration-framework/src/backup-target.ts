/**
 * The internal off-host backup target interface. Only built-in integrations
 * register a target, through `ctx.backupTargets`, which the host attaches to
 * built-in integrations' contexts alone. `@openmapx/integration-sdk` does not
 * re-export this module, so publishing the interface later is additive.
 *
 * A provider sees only flat object names, sizes and bytes (with encryption on,
 * only ciphertext) and maps each name under its configured prefix.
 */
import type {
  HttpClient,
  IntegrationContext,
  ResponseOptions,
  StreamHttpResponse,
} from "./context";

export type BackupTargetErrorReason =
  | "auth"
  | "not-found"
  | "quota"
  | "unavailable"
  | "unsafe-bucket"
  | "not-set-up";

export class BackupTargetError extends Error {
  override name = "BackupTargetError";
  constructor(
    readonly reason: BackupTargetErrorReason,
    message?: string,
  ) {
    super(message ?? `Backup target error: ${reason}`);
  }
}

/**
 * The refusal of a target whose settings or credentials are not all saved
 * yet. Its message says what to set. The host treats such a target as not set
 * up, not as failing: it copies nothing, records no failed run and raises no
 * copy failure.
 */
export class BackupTargetNotSetUp extends BackupTargetError {
  override name = "BackupTargetNotSetUp";
  constructor(message: string) {
    super("not-set-up", message);
  }
}

export interface BackupTargetObject {
  name: string;
  size: number;
  lastModified: string;
}

export interface BackupTargetUpload {
  name: string;
  uploadId: string;
  initiated: string;
}

export interface BackupTargetProvider {
  /** Shown in the admin UI and in the privacy disclosure, e.g. "S3 (Hetzner Object Storage)". */
  label(): string;
  /**
   * The key prefix objects are stored under, such as `openmapx/` or `""` for
   * the bucket's top level. The admin page names it in the expiry rule to add.
   */
  prefix?(): string;
  /**
   * The refusal every operation fails with while the target is not set up, or
   * null (or no method) when it is set up. Answers at once, without a request.
   */
  notSetUp?(): BackupTargetNotSetUp | null;
  /** Stores one object of exactly `size` bytes; returns the size the target reports after storing. */
  put(
    name: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    signal: AbortSignal,
  ): Promise<{ size: number }>;
  /** Reads one object: a sidecar; payloads are never read back. */
  get(name: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  /** Objects and unfinished uploads whose names start with `namePrefix` under the configured prefix. */
  list(
    namePrefix: string,
    signal: AbortSignal,
  ): Promise<{ objects: BackupTargetObject[]; uploads: BackupTargetUpload[] }>;
  delete(name: string, signal: AbortSignal): Promise<void>;
  abortUpload(name: string, uploadId: string, signal: AbortSignal): Promise<void>;
  /** Writes, reads back and deletes a probe, and reads the bucket's versioning, lock and lifecycle settings. */
  check(
    retentionDays: number,
    signal: AbortSignal,
  ): Promise<{ lifecycleRule: "present" | "unchecked" }>;
}

export interface SendOptions extends Omit<ResponseOptions, "timeoutMs"> {
  body?: ReadableStream<Uint8Array> | Uint8Array | string;
  /** Sent as `Content-Length`; a streaming body is sent with it instead of in chunks. */
  contentLength?: number;
  /**
   * The total deadline in milliseconds, or `"none"` for a request bounded only
   * by `idleTimeoutMs`.
   */
  timeoutMs: number | "none";
  /**
   * Aborts the request after this long with no byte sent or received. Applies
   * when given, and with `timeoutMs: "none"` defaults to five minutes.
   */
  idleTimeoutMs?: number;
}

export interface SendingHttpClient extends HttpClient {
  /**
   * Any of these methods with a text, byte or streaming body. The response is
   * a bounded stream with the same guards as `getStream`: byte ceiling,
   * content types for successful statuses, the header allowlist, and the
   * redirect refusal for credentialed requests. A streaming body is never
   * replayed, so its request refuses every redirect.
   */
  send(
    method: "PUT" | "DELETE" | "HEAD" | "POST" | "GET",
    url: string,
    options: SendOptions,
  ): Promise<StreamHttpResponse>;
}

export interface BackupTargetHost {
  readonly http: SendingHttpClient;
  /** Registers this integration's provider; a second integration registering one is refused. */
  register(provider: BackupTargetProvider): void;
}

export interface BuiltInBackupTargetContext extends IntegrationContext {
  readonly backupTargets: BackupTargetHost;
}

/** Whether the host handed this context the backup target registrar (built-in integrations only). */
export function hasBackupTargetHost(ctx: IntegrationContext): ctx is BuiltInBackupTargetContext {
  const host = (ctx as Partial<BuiltInBackupTargetContext>).backupTargets;
  return typeof host === "object" && host !== null && typeof host.register === "function";
}
