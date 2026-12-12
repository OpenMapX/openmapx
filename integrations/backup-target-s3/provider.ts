/**
 * The S3 backup target: one bucket and prefix on any S3-compatible storage.
 * Requests go through the host's sending client and are signed with SigV4;
 * credentials never appear in an error message or a log line.
 */
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { services as coreServices } from "@openmapx/core/server";
import type { StreamHttpResponse } from "@openmapx/integration-framework";
import {
  BackupTargetError,
  type BackupTargetErrorReason,
  BackupTargetNotSetUp,
  type BackupTargetObject,
  type BackupTargetProvider,
  type BackupTargetUpload,
  type SendingHttpClient,
  type SendOptions,
} from "@openmapx/integration-framework/backup-target";
import {
  buildCompleteMultipartUpload,
  readCompleteMultipartUpload,
  readInitiateMultipartUpload,
  readLifecycleRules,
  readListMultipartUploads,
  readListObjectsV2,
  readObjectLockEnabled,
  readS3ErrorCode,
  readVersioningStatus,
} from "./s3-xml.js";
import {
  EMPTY_PAYLOAD_SHA256,
  encodeS3QueryComponent,
  MULTIPART_THRESHOLD,
  multipartPartSize,
  S3_RESPONSE_HEADERS,
  signS3Request,
} from "./sigv4.js";

export const LOCKED_BUCKET_MESSAGE =
  "Locked buckets keep deleted backups; use a bucket without Object Lock";
export const VERSIONED_BUCKET_MESSAGE =
  "Versioned buckets keep deleted backups; add a rule that expires old versions, or use a bucket without versioning";
export const MISSING_EXPIRY_RULE_MESSAGE = "Add the expiry rule shown on the target page";
export const CLOCK_SKEW_MESSAGE =
  "The host clock differs from the storage's by more than 15 minutes; check the host's time synchronisation";
export const MISSING_SETTINGS_MESSAGE =
  "Set the endpoint and the bucket in the target's settings; nothing is copied until then";
export const MISSING_CREDENTIALS_MESSAGE =
  "Set the access key ID and the secret access key in the target's credentials; nothing is copied until then";
export const HTTP_ENDPOINT_MESSAGE =
  "An http:// endpoint must be on a private or loopback address; use https:// for any other storage";

const CONTROL_TIMEOUT_MS = 60_000;
const OBJECT_TIMEOUT_MS = 15 * 60_000;
const PART_IDLE_TIMEOUT_MS = 5 * 60_000;
const SMALL_RESPONSE_BYTES = 64 * 1024;
const LISTING_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_LISTING_PAGES = 10_000;
const RESPONSE_CONTENT_TYPES = [
  "application/xml",
  "text/xml",
  "application/octet-stream",
  "binary/octet-stream",
  "application/json",
  "text/plain",
] as const;
const PROBE_BODY = "openmapx backup target probe\n";

const PREFIX_PATTERN = /^[A-Za-z0-9._/-]{0,200}$/;
const REGION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BUCKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,61}[A-Za-z0-9]$/;
const VIRTUAL_HOST_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const NAME_PREFIX_PATTERN = /^[A-Za-z0-9._-]{0,200}$/;
const ACCESS_KEY_PATTERN = /^[\x21-\x7e]{1,256}$/;
const PROVIDER_NAME_PATTERN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,64}$/u;

export interface S3TargetSettings {
  endpoint: URL;
  region: string;
  bucket: string;
  /** Empty, or ending in `/`. */
  prefix: string;
  pathStyle: boolean;
  providerName: string | null;
  accessKeyId: string;
  secretAccessKey: string;
}

function optionalString(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be text`);
  return value.trim();
}

function readEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("endpoint must be an https:// URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("endpoint must be an https:// URL");
  if (url.username || url.password) throw new Error("endpoint must not carry credentials");
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash)
    throw new Error("endpoint must be a bare origin without a path or query");
  if (url.hostname.includes("*")) throw new Error("endpoint must name one host");
  return url;
}

function readPrefix(raw: string): string {
  if (!PREFIX_PATTERN.test(raw))
    throw new Error("prefix may hold up to 200 letters, digits and . _ / -");
  if (!raw) return "";
  const segments = raw.replace(/\/$/, "").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    throw new Error("prefix must not start with /, repeat / or contain . or .. segments");
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function readBoolean(config: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = config[key];
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${key} must be true or false`);
}

/** The configuration as far as it is saved: a required field that is blank is null. */
export type S3TargetDraft = Omit<
  S3TargetSettings,
  "endpoint" | "bucket" | "accessKeyId" | "secretAccessKey"
> & {
  endpoint: URL | null;
  bucket: string | null;
  accessKeyId: string | null;
  secretAccessKey: string | null;
};

function readAccessKey(config: Record<string, unknown>, key: string): string | null {
  const value = optionalString(config, key) || null;
  if (value !== null && !ACCESS_KEY_PATTERN.test(value))
    throw new Error(`${key} must be printable text without spaces`);
  return value;
}

/**
 * Validates every field that is set, whether or not the others are; a
 * required field that is blank is left null. Messages name keys, never values.
 */
export function readS3TargetDraft(config: Record<string, unknown>): S3TargetDraft {
  const rawEndpoint = optionalString(config, "endpoint") || null;
  const endpoint = rawEndpoint === null ? null : readEndpoint(rawEndpoint);
  const region = optionalString(config, "region") || "us-east-1";
  if (!REGION_PATTERN.test(region))
    throw new Error("region may hold up to 64 letters, digits, _ and -");
  const bucket = optionalString(config, "bucket") || null;
  if (bucket !== null && !BUCKET_PATTERN.test(bucket))
    throw new Error("bucket must be 3 to 63 letters, digits, . _ and -");
  const prefix = readPrefix(optionalString(config, "prefix") ?? "");
  const pathStyle = readBoolean(config, "pathStyle", false);
  const providerName = optionalString(config, "providerName") || null;
  if (providerName !== null && !PROVIDER_NAME_PATTERN.test(providerName))
    throw new Error("providerName may hold up to 64 printable characters");
  const accessKeyId = readAccessKey(config, "accessKeyId");
  const secretAccessKey = readAccessKey(config, "secretAccessKey");
  return {
    endpoint,
    region,
    bucket,
    prefix,
    pathStyle,
    providerName,
    accessKeyId,
    secretAccessKey,
  };
}

/**
 * Why the target cannot copy yet: its endpoint or bucket, or one of its
 * credentials, is not set. Null when all are. An operator may save these in
 * any order, so a missing one leaves the target waiting, not refused.
 */
export function missingS3TargetSettings(draft: S3TargetDraft): string | null {
  if (draft.endpoint === null || draft.bucket === null) return MISSING_SETTINGS_MESSAGE;
  if (draft.accessKeyId === null || draft.secretAccessKey === null)
    return MISSING_CREDENTIALS_MESSAGE;
  return null;
}

/** Validates the complete integration configuration. Messages name keys, never values. */
export function readS3TargetSettings(config: Record<string, unknown>): S3TargetSettings {
  const draft = readS3TargetDraft(config);
  const required = <T>(value: T | null, key: string): T => {
    if (value === null) throw new Error(`${key} is not set`);
    return value;
  };
  return {
    ...draft,
    endpoint: required(draft.endpoint, "endpoint"),
    bucket: required(draft.bucket, "bucket"),
    accessKeyId: required(draft.accessKeyId, "accessKeyId"),
    secretAccessKey: required(draft.secretAccessKey, "secretAccessKey"),
  };
}

/** The target's name in the administration and on the privacy page. */
export function s3TargetLabel(
  draft: Pick<S3TargetDraft, "endpoint" | "providerName">,
  privateEndpoint: boolean,
): string {
  if (draft.providerName) return draft.providerName;
  if (draft.endpoint === null) return "S3";
  return privateEndpoint ? "S3 (self-hosted storage)" : `S3 (${draft.endpoint.hostname})`;
}

export type PreparedS3Target =
  | { kind: "ready"; settings: S3TargetSettings & { privateEndpoint: boolean } }
  | { kind: "waiting"; label: string; prefix: string; message: string };

/**
 * Checks everything that is set, the endpoint's address included, and says
 * whether the target can copy or still waits for a part. Throws, naming the
 * key, for a value that is set but refused.
 */
export async function prepareS3Target(
  config: Record<string, unknown>,
  lookup: HostLookup,
): Promise<PreparedS3Target> {
  const draft = readS3TargetDraft(config);
  let privateEndpoint = false;
  if (draft.endpoint !== null) {
    privateEndpoint = await isPrivateEndpointHost(draft.endpoint.hostname, lookup);
    if (draft.endpoint.protocol === "http:" && !privateEndpoint)
      throw new Error(HTTP_ENDPOINT_MESSAGE);
  }
  const message = missingS3TargetSettings(draft);
  if (message !== null)
    return {
      kind: "waiting",
      label: s3TargetLabel(draft, privateEndpoint),
      prefix: draft.prefix,
      message,
    };
  return { kind: "ready", settings: { ...readS3TargetSettings(config), privateEndpoint } };
}

/**
 * A target that is not set up yet. It sends nothing; every operation fails
 * with a {@link BackupTargetNotSetUp} carrying `message`, which the Backups
 * page shows, and the host treats the target as not set up, not as failing.
 */
export function createUnconfiguredS3BackupTarget(options: {
  label: string;
  prefix: string;
  message: string;
}): BackupTargetProvider {
  const refusal = () => new BackupTargetNotSetUp(options.message);
  const refuse = async (): Promise<never> => {
    throw refusal();
  };
  return {
    label: () => options.label,
    prefix: () => options.prefix,
    notSetUp: refusal,
    put: refuse,
    get: refuse,
    list: refuse,
    delete: refuse,
    abortUpload: refuse,
    check: refuse,
  };
}

/** Resolves a host name to its addresses. */
export type HostLookup = (hostname: string) => Promise<readonly string[]>;

/** The host's resolver. */
export const systemLookup: HostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

let privateAddressList: BlockList | undefined;

function privateAddresses(): BlockList {
  if (privateAddressList) return privateAddressList;
  const list = new BlockList();
  list.addSubnet("0.0.0.0", 8, "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("100.64.0.0", 10, "ipv4");
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  privateAddressList = list;
  return list;
}

function isPrivateAddress(address: string): boolean {
  const literal = address.replace(/^\[|\]$/g, "");
  const family = isIP(literal);
  const list = privateAddresses();
  if (family === 4) return list.check(literal, "ipv4");
  if (family !== 6) return false;
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(literal)?.[1];
  if (dotted) return list.check(dotted, "ipv4");
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(literal);
  if (hex) {
    const v4 = hex
      .slice(1, 3)
      .map((group) => Number.parseInt(group, 16))
      .flatMap((group) => [group >> 8, group & 0xff])
      .join(".");
    return list.check(v4, "ipv4");
  }
  return list.check(literal, "ipv6");
}

/** Names that only resolve inside a local network. */
function looksLocal(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  return (
    !name.includes(".") ||
    name === "localhost" ||
    [".localhost", ".local", ".lan", ".internal", ".home.arpa"].some((suffix) =>
      name.endsWith(suffix),
    )
  );
}

/**
 * Whether the endpoint host is a private or loopback address: a literal
 * address in those ranges, or a name whose every address is. When the name
 * cannot be resolved, local-only names count as private unless `strict` is
 * set, in which case the lookup failure is thrown.
 */
export async function isPrivateEndpointHost(
  hostname: string,
  lookup: HostLookup,
  strict = false,
): Promise<boolean> {
  if (isIP(hostname.replace(/^\[|\]$/g, ""))) return isPrivateAddress(hostname);
  let addresses: readonly string[];
  try {
    addresses = await lookup(hostname);
  } catch (error) {
    if (strict) throw error;
    return looksLocal(hostname);
  }
  return addresses.length > 0 && addresses.every(isPrivateAddress);
}

export interface S3TargetOptions {
  http: SendingHttpClient;
  lookup: HostLookup;
  now?: () => Date;
  /** Hex characters for the probe object's name. */
  random?: () => string;
  /** Objects above this size are uploaded in parts (64 MiB). */
  multipartThreshold?: number;
  /** The smallest part (64 MiB); see `multipartPartSize`. */
  minimumPartSize?: number;
  /**
   * Waits before the second and third attempt of a retried request
   * (1 s and 4 s, each with jitter).
   */
  retryDelaysMs?: readonly number[];
}

interface S3Response {
  status: number;
  headers: Readonly<Record<string, string>>;
  text: string;
  /** How many attempts the request took. */
  attempts: number;
}

/** Which answers a retried request sends again. */
type RetryPolicy = "none" | "transient" | "completion";

interface S3Request {
  method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD";
  key: string | null;
  query?: readonly (readonly [string, string | null])[];
  body?: Uint8Array;
  headers?: Record<string, string>;
  timeoutMs: number | "none";
  idleTimeoutMs?: number;
  maxBytes?: number;
  signal: AbortSignal;
  retry?: RetryPolicy;
}

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const TRANSIENT_CODES = new Set([
  "SlowDown",
  "InternalError",
  "RequestTimeout",
  "ServiceUnavailable",
]);
const CLOCK_CODES = new Set(["RequestTimeTooSkewed", "RequestExpired"]);
const DEFAULT_RETRY_DELAYS_MS = [1000, 4000] as const;

/** Rejects with the signal's reason as soon as it aborts. */
function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return raceAbort(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);
}

/** Reads exact byte counts from a stream, one buffer at a time. */
class ByteReader {
  private pending: Uint8Array = new Uint8Array();
  consumed = 0;

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly signal: AbortSignal,
  ) {}

  /** Up to `length` bytes; fewer only when the stream ends. A job abort stops a stalled read. */
  async read(length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (this.pending.length === 0) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await raceAbort(this.reader.read(), this.signal);
        } catch (error) {
          if (this.signal.aborted) await this.reader.cancel(this.signal.reason).catch(() => {});
          throw error;
        }
        const { done, value } = chunk;
        if (done) break;
        this.pending = value;
        continue;
      }
      const take = Math.min(length - filled, this.pending.length);
      out.set(this.pending.subarray(0, take), filled);
      this.pending = this.pending.subarray(take);
      filled += take;
    }
    this.consumed += filled;
    return filled === length ? out : out.subarray(0, filled);
  }

  /** Whether the stream has no byte left. */
  async atEnd(): Promise<boolean> {
    return (await this.read(1)).length === 0;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function streamLengthError(): BackupTargetError {
  return new BackupTargetError(
    "unavailable",
    "The backup stream did not have the announced size; nothing was stored",
  );
}

export function createS3BackupTarget(
  settings: S3TargetSettings & { privateEndpoint: boolean },
  options: S3TargetOptions,
): BackupTargetProvider {
  const now = options.now ?? (() => new Date());
  const random = options.random ?? (() => randomBytes(8).toString("hex"));
  const threshold = options.multipartThreshold ?? MULTIPART_THRESHOLD;
  const minimumPartSize = options.minimumPartSize ?? MULTIPART_THRESHOLD;
  const { endpoint, bucket, prefix } = settings;
  // A virtual-hosted name of a private endpoint is not the host the policy admits.
  const pathStyle =
    settings.pathStyle ||
    settings.privateEndpoint ||
    isIP(endpoint.hostname.replace(/^\[|\]$/g, "")) !== 0 ||
    !VIRTUAL_HOST_BUCKET_PATTERN.test(bucket);
  const recheckEndpoint =
    endpoint.protocol === "http:" && isIP(endpoint.hostname.replace(/^\[|\]$/g, "")) === 0;
  const secrets = [settings.accessKeyId, settings.secretAccessKey];

  const redact = (message: string): string => {
    let result = message;
    for (const secret of secrets) result = result.split(secret).join("[redacted]");
    return result.slice(0, 300);
  };

  const failure = (
    operation: string,
    status: number,
    code: string | undefined,
  ): BackupTargetError => {
    const safeCode = code && !secrets.some((secret) => code.includes(secret)) ? code : undefined;
    // A wrong host clock is refused as 403 but is no credential problem.
    if (safeCode && CLOCK_CODES.has(safeCode))
      return new BackupTargetError("unavailable", CLOCK_SKEW_MESSAGE);
    let reason: BackupTargetErrorReason = "unavailable";
    if (status === 401 || status === 403) reason = "auth";
    if (status === 404) reason = "not-found";
    if (status === 507 || safeCode === "QuotaExceeded") reason = "quota";
    return new BackupTargetError(
      reason,
      `S3 ${operation} failed (HTTP ${status}${safeCode ? `, ${safeCode}` : ""})`,
    );
  };

  const urlFor = (key: string | null, query: S3Request["query"] = []): string => {
    const encodedKey = key === null ? "" : key.split("/").map(encodeS3QueryComponent).join("/");
    const base = pathStyle
      ? `${endpoint.origin}/${encodeS3QueryComponent(bucket)}${key === null ? "" : `/${encodedKey}`}`
      : `${endpoint.protocol}//${bucket}.${endpoint.host}/${encodedKey}`;
    const search = query
      .map(([name, value]) =>
        value === null
          ? encodeS3QueryComponent(name)
          : `${encodeS3QueryComponent(name)}=${encodeS3QueryComponent(value)}`,
      )
      .join("&");
    return search ? `${base}?${search}` : base;
  };

  /**
   * Defence in depth for `http://` endpoints given by name: before each
   * operation, part and completion, every address must still be private. The
   * transport resolves on its own, so this narrows, but does not close, the
   * window for a name that starts resolving publicly.
   */
  const guardEndpoint = async (signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    if (!recheckEndpoint) return;
    let isPrivate: boolean;
    try {
      isPrivate = await isPrivateEndpointHost(endpoint.hostname, options.lookup, true);
    } catch {
      signal.throwIfAborted();
      throw new BackupTargetError(
        "unavailable",
        "The http:// endpoint's name could not be resolved; nothing was sent",
      );
    }
    if (!isPrivate) throw new BackupTargetError("unavailable", HTTP_ENDPOINT_MESSAGE);
  };

  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const jittered = (ms: number) =>
    options.retryDelaysMs ? ms : Math.round(ms * (0.5 + Math.random()));

  const shouldRetry = (policy: RetryPolicy, response: S3Response): boolean => {
    if (policy === "none") return false;
    if (policy === "completion") {
      if (response.status >= 500) return true;
      if (response.status !== 200) return false;
      const code = readS3ErrorCode(response.text);
      return code !== undefined && TRANSIENT_CODES.has(code);
    }
    if (TRANSIENT_STATUSES.has(response.status)) return true;
    if (response.status < 400) return false;
    const code = readS3ErrorCode(response.text);
    return code !== undefined && TRANSIENT_CODES.has(code);
  };

  const readBody = async (response: StreamHttpResponse): Promise<string> => {
    return new Response(response.stream).text();
  };

  const transportFailure = (operation: string, error: unknown, signal: AbortSignal): never => {
    if (signal.aborted) throw signal.reason;
    if (error instanceof BackupTargetError) throw error;
    const detail = error instanceof Error ? redact(error.message) : "request failed";
    throw new BackupTargetError("unavailable", `S3 ${operation} failed: ${detail}`);
  };

  async function sendOnce(
    request: S3Request,
    attempt: number,
    stream: boolean,
  ): Promise<S3Response | StreamHttpResponse> {
    const url = urlFor(request.key, request.query);
    const body = request.body;
    // Each attempt is signed when it is sent, with a fresh x-amz-date.
    const signed = signS3Request({
      method: request.method,
      url: new URL(url),
      headers: request.headers ?? {},
      payloadSha256: body ? sha256Hex(body) : EMPTY_PAYLOAD_SHA256,
      region: settings.region,
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
      now: now(),
    });
    // The client sets Host from the URL it connects to.
    const { host: _host, ...headers } = signed;
    const sendOptions: SendOptions = {
      headers,
      signal: request.signal,
      timeoutMs: request.timeoutMs,
      ...(request.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: request.idleTimeoutMs }),
      ...(body === undefined ? {} : { body, contentLength: body.length }),
      maxBytes: request.maxBytes ?? SMALL_RESPONSE_BYTES,
      contentTypes: RESPONSE_CONTENT_TYPES,
      fallbackContentType: "application/octet-stream",
      responseHeaders: S3_RESPONSE_HEADERS,
      redirect: "error",
    };
    const response = await options.http.send(request.method, url, sendOptions);
    if (stream && response.status >= 200 && response.status < 300) return response;
    return {
      status: response.status,
      headers: response.headers,
      text: await readBody(response),
      attempts: attempt,
    };
  }

  /**
   * Sends one signed request; the response body is read unless `stream` is
   * asked for. A request with a retry policy is sent up to three times on a
   * transient answer or a transport error, never after the job's signal aborts.
   */
  async function send(operation: string, request: S3Request): Promise<S3Response>;
  async function send(
    operation: string,
    request: S3Request,
    stream: true,
  ): Promise<S3Response | StreamHttpResponse>;
  async function send(
    operation: string,
    request: S3Request,
    stream?: true,
  ): Promise<S3Response | StreamHttpResponse> {
    const policy = request.retry ?? "none";
    const attempts = policy === "none" ? 1 : retryDelays.length + 1;
    for (let attempt = 1; ; attempt++) {
      let response: S3Response | StreamHttpResponse;
      try {
        response = await sendOnce(request, attempt, stream === true);
      } catch (error) {
        if (request.signal.aborted || attempt >= attempts) {
          return transportFailure(operation, error, request.signal);
        }
        await wait(jittered(retryDelays[attempt - 1] ?? 0), request.signal);
        continue;
      }
      if ("stream" in response || attempt >= attempts || !shouldRetry(policy, response)) {
        return response;
      }
      request.signal.throwIfAborted();
      await wait(jittered(retryDelays[attempt - 1] ?? 0), request.signal);
    }
  }

  const expectSuccess = (operation: string, response: S3Response): S3Response => {
    if (response.status >= 200 && response.status < 300) return response;
    throw failure(operation, response.status, readS3ErrorCode(response.text));
  };

  const parsed = <T>(operation: string, read: () => T): T => {
    try {
      return read();
    } catch {
      throw new BackupTargetError("unavailable", `S3 ${operation} answer could not be read`);
    }
  };

  const assertName = (name: string): void => {
    if (!coreServices.TARGET_OBJECT_NAME_PATTERN.test(name))
      throw new BackupTargetError("unavailable", "The object name is not a backup object name");
  };

  async function putSingle(
    key: string,
    bytes: Uint8Array,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> {
    expectSuccess(
      "upload",
      await send("upload", {
        method: "PUT",
        key,
        body: bytes,
        headers: { "content-type": "application/octet-stream" },
        timeoutMs,
        signal,
        retry: "transient",
      }),
    );
  }

  async function storedSize(key: string, signal: AbortSignal): Promise<number> {
    const response = expectSuccess(
      "size check",
      await send("size check", {
        method: "HEAD",
        key,
        timeoutMs: CONTROL_TIMEOUT_MS,
        signal,
        retry: "transient",
      }),
    );
    const length = Number(response.headers["content-length"]);
    if (!Number.isSafeInteger(length) || length < 0)
      throw new BackupTargetError("unavailable", "S3 size check answer has no size");
    return length;
  }

  /** A 404 with `NoSuchUpload`, or without a code, means the upload is already gone. */
  const uploadAlreadyGone = (response: S3Response): boolean => {
    if (response.status !== 404) return false;
    const code = readS3ErrorCode(response.text);
    return code === undefined || code === "NoSuchUpload";
  };

  async function abortMultipart(key: string, uploadId: string): Promise<void> {
    // A fresh deadline: the job's signal is already aborted when the job was cancelled.
    const response = await send("upload abort", {
      method: "DELETE",
      key,
      query: [["uploadId", uploadId]],
      timeoutMs: CONTROL_TIMEOUT_MS,
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    if (uploadAlreadyGone(response)) return;
    expectSuccess("upload abort", response);
  }

  async function putMultipart(
    key: string,
    reader: ByteReader,
    size: number,
    signal: AbortSignal,
  ): Promise<void> {
    const created = expectSuccess(
      "upload start",
      await send("upload start", {
        method: "POST",
        key,
        query: [["uploads", null]],
        headers: { "content-type": "application/octet-stream" },
        timeoutMs: CONTROL_TIMEOUT_MS,
        signal,
      }),
    );
    const uploadId = parsed("upload start", () => readInitiateMultipartUpload(created.text));
    try {
      const partSize = multipartPartSize(size, minimumPartSize);
      const parts: { partNumber: number; etag: string }[] = [];
      for (let offset = 0, partNumber = 1; offset < size; partNumber++) {
        signal.throwIfAborted();
        const expected = Math.min(partSize, size - offset);
        const bytes = await reader.read(expected);
        if (bytes.length !== expected) throw streamLengthError();
        await guardEndpoint(signal);
        const response = expectSuccess(
          "part upload",
          await send("part upload", {
            method: "PUT",
            key,
            query: [
              ["partNumber", String(partNumber)],
              ["uploadId", uploadId],
            ],
            body: bytes,
            timeoutMs: "none",
            idleTimeoutMs: PART_IDLE_TIMEOUT_MS,
            signal,
            retry: "transient",
          }),
        );
        const etag = response.headers.etag;
        if (!etag) throw new BackupTargetError("unavailable", "S3 part upload answer has no ETag");
        parts.push({ partNumber, etag });
        offset += expected;
      }
      if (!(await reader.atEnd())) throw streamLengthError();
      await guardEndpoint(signal);
      const answer = await send("upload completion", {
        method: "POST",
        key,
        query: [["uploadId", uploadId]],
        body: new TextEncoder().encode(buildCompleteMultipartUpload(parts)),
        headers: { "content-type": "application/xml" },
        timeoutMs: OBJECT_TIMEOUT_MS,
        signal,
        retry: "completion",
      });
      // A retried completion whose first attempt succeeded finds the upload gone.
      if (answer.attempts > 1 && uploadAlreadyGone(answer)) {
        const stored = await storedSize(key, signal).catch(() => -1);
        if (stored === size) return;
      }
      const completed = expectSuccess("upload completion", answer);
      const result = parsed("upload completion", () => readCompleteMultipartUpload(completed.text));
      if (!result.ok) throw failure("upload completion", completed.status, result.code);
    } catch (error) {
      await abortMultipart(key, uploadId).catch(() => {});
      throw error;
    }
  }

  async function listObjects(
    keyPrefix: string,
    signal: AbortSignal,
  ): Promise<BackupTargetObject[]> {
    const objects: BackupTargetObject[] = [];
    let token: string | undefined;
    for (let page = 0; page < MAX_LISTING_PAGES; page++) {
      const response = expectSuccess(
        "listing",
        await send("listing", {
          method: "GET",
          key: null,
          query: [
            ["list-type", "2"],
            ["prefix", keyPrefix],
            ...(token === undefined ? [] : [["continuation-token", token] as const]),
          ],
          timeoutMs: CONTROL_TIMEOUT_MS,
          maxBytes: LISTING_RESPONSE_BYTES,
          signal,
          retry: "transient",
        }),
      );
      const listed = parsed("listing", () => readListObjectsV2(response.text));
      for (const entry of listed.objects) {
        const name = entry.key.startsWith(prefix) ? entry.key.slice(prefix.length) : null;
        if (name === null || name.includes("/")) continue;
        objects.push({ name, size: entry.size, lastModified: entry.lastModified });
      }
      if (!listed.truncated) return objects;
      if (!listed.nextContinuationToken || listed.nextContinuationToken === token)
        throw new BackupTargetError("unavailable", "S3 listing answer cannot be continued");
      token = listed.nextContinuationToken;
    }
    throw new BackupTargetError("unavailable", "S3 listing has too many pages");
  }

  async function listUploads(
    keyPrefix: string,
    signal: AbortSignal,
  ): Promise<BackupTargetUpload[]> {
    const uploads: BackupTargetUpload[] = [];
    let markers: { key: string; uploadId: string | undefined } | undefined;
    for (let page = 0; page < MAX_LISTING_PAGES; page++) {
      const response = expectSuccess(
        "upload listing",
        await send("upload listing", {
          method: "GET",
          key: null,
          query: [
            ["uploads", null],
            ["prefix", keyPrefix],
            ...(markers === undefined
              ? []
              : [
                  ["key-marker", markers.key] as const,
                  ...(markers.uploadId === undefined
                    ? []
                    : [["upload-id-marker", markers.uploadId] as const]),
                ]),
          ],
          timeoutMs: CONTROL_TIMEOUT_MS,
          maxBytes: LISTING_RESPONSE_BYTES,
          signal,
          retry: "transient",
        }),
      );
      const listed = parsed("upload listing", () => readListMultipartUploads(response.text));
      for (const entry of listed.uploads) {
        const name = entry.key.startsWith(prefix) ? entry.key.slice(prefix.length) : null;
        if (name === null || name.includes("/")) continue;
        uploads.push({ name, uploadId: entry.uploadId, initiated: entry.initiated });
      }
      if (!listed.truncated) return uploads;
      const next = listed.nextKeyMarker
        ? { key: listed.nextKeyMarker, uploadId: listed.nextUploadIdMarker }
        : undefined;
      if (!next || (next.key === markers?.key && next.uploadId === markers?.uploadId))
        throw new BackupTargetError("unavailable", "S3 upload listing answer cannot be continued");
      markers = next;
    }
    throw new BackupTargetError("unavailable", "S3 upload listing has too many pages");
  }

  async function probe(signal: AbortSignal): Promise<void> {
    const key = `${prefix}.openmapx-probe-${random()}`;
    const written = new TextEncoder().encode(PROBE_BODY);
    await putSingle(key, written, signal, CONTROL_TIMEOUT_MS);
    let readBack: string | undefined;
    let readError: unknown;
    try {
      readBack = expectSuccess(
        "probe read",
        await send("probe read", {
          method: "GET",
          key,
          timeoutMs: CONTROL_TIMEOUT_MS,
          signal,
          retry: "transient",
        }),
      ).text;
    } catch (error) {
      readError = error;
    }
    expectSuccess(
      "probe delete",
      await send("probe delete", {
        method: "DELETE",
        key,
        timeoutMs: CONTROL_TIMEOUT_MS,
        signal: readError === undefined ? signal : AbortSignal.timeout(CONTROL_TIMEOUT_MS),
        retry: "transient",
      }),
    );
    if (readError !== undefined) throw readError;
    if (readBack !== PROBE_BODY)
      throw new BackupTargetError("unavailable", "The probe object read back different bytes");
  }

  const unsupported = (status: number, code: string | undefined): boolean =>
    status === 501 || status === 405 || code === "NotImplemented" || code === "MethodNotAllowed";

  async function bucketSetting(
    operation: string,
    name: string,
    signal: AbortSignal,
  ): Promise<S3Response> {
    return send(operation, {
      method: "GET",
      key: null,
      query: [[name, null]],
      timeoutMs: CONTROL_TIMEOUT_MS,
      signal,
    });
  }

  /**
   * Whether the bucket keeps old versions. `Enabled` and `Suspended` do (a
   * suspended bucket still holds the versions made before); an empty status
   * or `Disabled` does not. A store that does not implement the read (501,
   * 405) cannot have versioning switched on through S3. Any other value is
   * refused.
   */
  async function isVersioned(signal: AbortSignal): Promise<boolean> {
    const response = await bucketSetting("versioning read", "versioning", signal);
    const code = readS3ErrorCode(response.text);
    if (unsupported(response.status, code)) return false;
    expectSuccess("versioning read", response);
    const status = parsed("versioning read", () => readVersioningStatus(response.text));
    const normalized = status?.trim().toLowerCase() ?? "";
    if (normalized === "" || normalized === "disabled") return false;
    if (normalized === "enabled" || normalized === "suspended") return true;
    throw new BackupTargetError("unsafe-bucket", VERSIONED_BUCKET_MESSAGE);
  }

  async function assertNotLocked(signal: AbortSignal): Promise<void> {
    const response = await bucketSetting("object lock read", "object-lock", signal);
    const code = readS3ErrorCode(response.text);
    if (unsupported(response.status, code)) return;
    if (response.status === 404 && code === "ObjectLockConfigurationNotFoundError") return;
    expectSuccess("object lock read", response);
    if (parsed("object lock read", () => readObjectLockEnabled(response.text)))
      throw new BackupTargetError("unsafe-bucket", LOCKED_BUCKET_MESSAGE);
  }

  /**
   * The bucket's expiry: a rule covering the prefix must expire objects
   * within `retentionDays + 1` days, and on a versioned bucket a rule must
   * also expire noncurrent versions within that bound.
   */
  async function lifecycleRule(
    retentionDays: number,
    versioned: boolean,
    signal: AbortSignal,
  ): Promise<"present" | "unchecked"> {
    const response = await bucketSetting("lifecycle read", "lifecycle", signal);
    const code = readS3ErrorCode(response.text);
    if (unsupported(response.status, code)) {
      if (versioned) throw new BackupTargetError("unsafe-bucket", VERSIONED_BUCKET_MESSAGE);
      return "unchecked";
    }
    if (response.status === 404 && code === "NoSuchLifecycleConfiguration")
      throw new BackupTargetError("unsafe-bucket", MISSING_EXPIRY_RULE_MESSAGE);
    expectSuccess("lifecycle read", response);
    const rules = parsed("lifecycle read", () => readLifecycleRules(response.text)).filter(
      (rule) => rule.enabled && !rule.narrowed && prefix.startsWith(rule.prefix),
    );
    const bound = retentionDays + 1;
    const expiresCurrent = rules.some(
      (rule) => rule.expirationDays !== undefined && rule.expirationDays <= bound,
    );
    if (!expiresCurrent) throw new BackupTargetError("unsafe-bucket", MISSING_EXPIRY_RULE_MESSAGE);
    const expiresNoncurrent = rules.some(
      (rule) =>
        rule.newerNoncurrentVersions === undefined &&
        rule.noncurrentDays !== undefined &&
        rule.noncurrentDays <= bound,
    );
    if (versioned && !expiresNoncurrent)
      throw new BackupTargetError("unsafe-bucket", VERSIONED_BUCKET_MESSAGE);
    return "present";
  }

  return {
    label() {
      return s3TargetLabel(settings, settings.privateEndpoint);
    },

    prefix() {
      return prefix;
    },

    async put(name, body, size, signal) {
      assertName(name);
      if (!Number.isSafeInteger(size) || size < 0)
        throw new BackupTargetError("unavailable", "The object size is not a byte count");
      await guardEndpoint(signal);
      const key = `${prefix}${name}`;
      const source = body.getReader();
      const reader = new ByteReader(source, signal);
      try {
        if (size <= threshold) {
          const bytes = await reader.read(size);
          if (bytes.length !== size || !(await reader.atEnd())) throw streamLengthError();
          await putSingle(key, bytes, signal, OBJECT_TIMEOUT_MS);
        } else {
          await putMultipart(key, reader, size, signal);
        }
      } finally {
        await source.cancel().catch(() => {});
      }
      return { size: await storedSize(key, signal) };
    },

    async get(name, signal) {
      assertName(name);
      await guardEndpoint(signal);
      const response = await send(
        "read",
        { method: "GET", key: `${prefix}${name}`, timeoutMs: CONTROL_TIMEOUT_MS, signal },
        true,
      );
      if ("stream" in response) return response.stream;
      throw failure("read", response.status, readS3ErrorCode(response.text));
    },

    async list(namePrefix, signal) {
      if (!NAME_PREFIX_PATTERN.test(namePrefix))
        throw new BackupTargetError("unavailable", "The name prefix is not a backup name prefix");
      await guardEndpoint(signal);
      const keyPrefix = `${prefix}${namePrefix}`;
      const objects = await listObjects(keyPrefix, signal);
      const uploads = await listUploads(keyPrefix, signal);
      return { objects, uploads };
    },

    async delete(name, signal) {
      assertName(name);
      await guardEndpoint(signal);
      expectSuccess(
        "delete",
        await send("delete", {
          method: "DELETE",
          key: `${prefix}${name}`,
          timeoutMs: CONTROL_TIMEOUT_MS,
          signal,
        }),
      );
    },

    async abortUpload(name, uploadId, signal) {
      assertName(name);
      if (!uploadId || uploadId.length > 1024)
        throw new BackupTargetError("unavailable", "The upload id is not readable");
      await guardEndpoint(signal);
      const response = await send("upload abort", {
        method: "DELETE",
        key: `${prefix}${name}`,
        query: [["uploadId", uploadId]],
        timeoutMs: CONTROL_TIMEOUT_MS,
        signal,
      });
      // An upload that is already gone needs no abort.
      if (uploadAlreadyGone(response)) return;
      expectSuccess("upload abort", response);
    },

    async check(retentionDays, signal) {
      if (!Number.isSafeInteger(retentionDays) || retentionDays < 1)
        throw new BackupTargetError("unavailable", "The retention is not a number of days");
      await guardEndpoint(signal);
      await probe(signal);
      const versioned = await isVersioned(signal);
      await assertNotLocked(signal);
      return { lifecycleRule: await lifecycleRule(retentionDays, versioned, signal) };
    },
  };
}
