/**
 * AWS Signature Version 4 with S3's rules: service `s3`, no path
 * normalisation, each path segment URI-encoded once, and every request
 * carrying `x-amz-content-sha256` with the payload's SHA-256 (never
 * `UNSIGNED-PAYLOAD`, which some providers refuse over `http://`).
 */
import { createHash, createHmac } from "node:crypto";

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Objects larger than this are uploaded in parts. */
export const MULTIPART_THRESHOLD = 64 * 1024 ** 2;

/** Response headers the provider reads; requested through the client's allowlist. */
export const S3_RESPONSE_HEADERS = ["etag", "content-length", "x-amz-request-id"] as const;

const MAX_PARTS_PLANNED = 9000;

/**
 * The part size for an object of `size` bytes: at least `minimum` (64 MiB),
 * and large enough that the upload needs at most 9,000 parts, well below S3's
 * 10,000-part limit.
 */
export function multipartPartSize(size: number, minimum: number = MULTIPART_THRESHOLD): number {
  return Math.max(minimum, Math.ceil(size / MAX_PARTS_PLANNED));
}

export interface S3SigningInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  payloadSha256: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
}

/** RFC 3986: everything but `A-Z a-z 0-9 - _ . ~` is percent-encoded as UTF-8. */
export function encodeS3QueryComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function canonicalUri(url: URL): string {
  const path = url.pathname || "/";
  return path
    .split("/")
    .map((segment) => encodeS3QueryComponent(decodeComponent(segment)))
    .join("/");
}

function canonicalQuery(url: URL): string {
  const raw = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (!raw) return "";
  const pairs = raw
    .split("&")
    .filter((part) => part.length > 0)
    .map((part) => {
      const separator = part.indexOf("=");
      const key = separator < 0 ? part : part.slice(0, separator);
      const value = separator < 0 ? "" : part.slice(separator + 1);
      return [
        encodeS3QueryComponent(decodeComponent(key)),
        encodeS3QueryComponent(decodeComponent(value)),
      ] as const;
    });
  pairs.sort(([leftKey, leftValue], [rightKey, rightValue]) =>
    leftKey === rightKey
      ? compareCodeUnits(leftValue, rightValue)
      : compareCodeUnits(leftKey, rightKey),
  );
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function amzDate(now: Date): string {
  return now
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/[-:]/g, "");
}

function signedHeaderSet(input: S3SigningInput): Map<string, string> {
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(input.headers)) {
    const key = name.toLowerCase();
    if (key === "host" || key === "x-amz-date" || key === "x-amz-content-sha256") continue;
    if (key === "authorization") continue;
    headers.set(key, value.trim().replace(/\s+/g, " "));
  }
  headers.set("host", input.url.host);
  headers.set("x-amz-date", amzDate(input.now));
  headers.set("x-amz-content-sha256", input.payloadSha256);
  return new Map([...headers.entries()].sort(([left], [right]) => compareCodeUnits(left, right)));
}

/** The canonical request and the signed header list, exposed for the signing vectors. */
export function canonicalS3Request(input: S3SigningInput): {
  canonicalRequest: string;
  signedHeaders: string;
} {
  if (!/^[0-9a-f]{64}$/.test(input.payloadSha256))
    throw new Error("S3 signing needs the payload's SHA-256 as 64 lower-case hex digits");
  const headers = signedHeaderSet(input);
  const signedHeaders = [...headers.keys()].join(";");
  const canonicalHeaders = [...headers.entries()]
    .map(([name, value]) => `${name}:${value}\n`)
    .join("");
  return {
    canonicalRequest: [
      input.method.toUpperCase(),
      canonicalUri(input.url),
      canonicalQuery(input.url),
      canonicalHeaders,
      signedHeaders,
      input.payloadSha256,
    ].join("\n"),
    signedHeaders,
  };
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/**
 * The caller's headers plus `host`, `x-amz-date`, `x-amz-content-sha256` and
 * `authorization`. Every header passed in is signed.
 */
export function signS3Request(input: S3SigningInput): Record<string, string> {
  const { canonicalRequest, signedHeaders } = canonicalS3Request(input);
  const date = amzDate(input.now);
  const day = date.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    date,
    scope,
    createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");
  let key = hmac(`AWS4${input.secretAccessKey}`, day);
  key = hmac(key, input.region);
  key = hmac(key, "s3");
  key = hmac(key, "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    const lower = name.toLowerCase();
    if (lower === "host" || lower === "x-amz-date" || lower === "x-amz-content-sha256") continue;
    if (lower === "authorization") continue;
    headers[name] = value;
  }
  headers.host = input.url.host;
  headers["x-amz-date"] = date;
  headers["x-amz-content-sha256"] = input.payloadSha256;
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return headers;
}
