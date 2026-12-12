/**
 * Readers for the few S3 XML answers the target uses, and the one request
 * body it writes. Every value is read as text; a document that declares a
 * DOCTYPE or entities is refused before parsing.
 */
import { XMLParser } from "fast-xml-parser";

const ARRAY_ELEMENTS = new Set(["Contents", "Upload", "Rule", "Tag", "Part", "CommonPrefixes"]);

function parser(): XMLParser {
  return new XMLParser({
    ignoreAttributes: true,
    parseTagValue: false,
    processEntities: true,
    removeNSPrefix: true,
    trimValues: true,
    isArray: (name) => ARRAY_ELEMENTS.has(name),
  });
}

export class S3XmlError extends Error {
  override name = "S3XmlError";
}

type XmlNode = Record<string, unknown>;

function isNode(value: unknown): value is XmlNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function nodes(value: unknown): XmlNode[] {
  if (Array.isArray(value)) return value.filter(isNode);
  return isNode(value) ? [value] : [];
}

/** Parses an S3 answer; `root` is the expected document element. */
export function parseS3Xml(xml: string, root: string): XmlNode {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new S3XmlError("S3 answer declares a DOCTYPE");
  let parsed: unknown;
  try {
    parsed = parser().parse(xml);
  } catch {
    throw new S3XmlError("S3 answer is not well-formed XML");
  }
  if (!isNode(parsed)) throw new S3XmlError("S3 answer is not well-formed XML");
  const element = parsed[root];
  if (isNode(element)) return element;
  // An empty element such as `<VersioningConfiguration/>` parses as "".
  if (element === "") return {};
  throw new S3XmlError(`S3 answer is not a ${root} document`);
}

const ERROR_CODE = /^[A-Za-z0-9.]{1,64}$/;

/** The `<Code>` of an `<Error>` document, when the body is one. */
export function readS3ErrorCode(xml: string): string | undefined {
  if (!xml.trim()) return undefined;
  try {
    const code = text(parseS3Xml(xml, "Error").Code);
    return code && ERROR_CODE.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

export function readInitiateMultipartUpload(xml: string): string {
  const uploadId = text(parseS3Xml(xml, "InitiateMultipartUploadResult").UploadId);
  if (!uploadId || uploadId.length > 1024) throw new S3XmlError("S3 answer has no upload id");
  return uploadId;
}

/**
 * Whether a completion answer is a result. S3 can answer 200 and still fail
 * the completion, with an `<Error>` document in the body.
 */
export function readCompleteMultipartUpload(
  xml: string,
): { ok: true } | { ok: false; code: string | undefined } {
  const code = readS3ErrorCode(xml);
  if (code !== undefined || /<Error[\s>]/.test(xml)) return { ok: false, code };
  parseS3Xml(xml, "CompleteMultipartUploadResult");
  return { ok: true };
}

export interface ListedObject {
  key: string;
  size: number;
  lastModified: string;
}

function isoTime(value: unknown): string {
  const raw = text(value);
  const time = raw ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(time)) throw new S3XmlError("S3 answer has an unreadable time");
  return new Date(time).toISOString();
}

function nonNegativeInteger(value: unknown): number {
  const raw = text(value);
  const parsed = raw && /^\d{1,16}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) throw new S3XmlError("S3 answer has an unreadable size");
  return parsed;
}

function truncated(node: XmlNode): boolean {
  return text(node.IsTruncated)?.toLowerCase() === "true";
}

export function readListObjectsV2(xml: string): {
  objects: ListedObject[];
  truncated: boolean;
  nextContinuationToken: string | undefined;
} {
  const result = parseS3Xml(xml, "ListBucketResult");
  return {
    objects: nodes(result.Contents).map((entry) => {
      const key = text(entry.Key);
      if (key === undefined) throw new S3XmlError("S3 answer lists an object without a key");
      return {
        key,
        size: nonNegativeInteger(entry.Size),
        lastModified: isoTime(entry.LastModified),
      };
    }),
    truncated: truncated(result),
    nextContinuationToken: text(result.NextContinuationToken) || undefined,
  };
}

export interface ListedUpload {
  key: string;
  uploadId: string;
  initiated: string;
}

export function readListMultipartUploads(xml: string): {
  uploads: ListedUpload[];
  truncated: boolean;
  nextKeyMarker: string | undefined;
  nextUploadIdMarker: string | undefined;
} {
  const result = parseS3Xml(xml, "ListMultipartUploadsResult");
  return {
    uploads: nodes(result.Upload).map((entry) => {
      const key = text(entry.Key);
      const uploadId = text(entry.UploadId);
      if (!key || !uploadId) throw new S3XmlError("S3 answer lists an upload without its ids");
      return { key, uploadId, initiated: isoTime(entry.Initiated) };
    }),
    truncated: truncated(result),
    nextKeyMarker: text(result.NextKeyMarker) || undefined,
    nextUploadIdMarker: text(result.NextUploadIdMarker) || undefined,
  };
}

/** `Enabled`, `Suspended`, or undefined for a bucket that never had versioning. */
export function readVersioningStatus(xml: string): string | undefined {
  return text(parseS3Xml(xml, "VersioningConfiguration").Status) || undefined;
}

export function readObjectLockEnabled(xml: string): boolean {
  const value = text(parseS3Xml(xml, "ObjectLockConfiguration").ObjectLockEnabled);
  return value?.trim().toLowerCase() === "enabled";
}

export interface LifecycleRule {
  enabled: boolean;
  /** The rule's prefix; empty covers the whole bucket. */
  prefix: string;
  /** A tag or object-size condition narrows the rule to some objects. */
  narrowed: boolean;
  expirationDays: number | undefined;
  /** `NoncurrentVersionExpiration.NoncurrentDays`: how long an old version is kept. */
  noncurrentDays: number | undefined;
  /** Undefined only when the rule has no count restriction. */
  newerNoncurrentVersions: number | null | undefined;
}

function days(value: unknown): number | undefined {
  const raw = text(value)?.trim();
  return raw && /^\d{1,6}$/.test(raw) ? Number(raw) : undefined;
}

const NARROWING = ["Tag", "ObjectSizeGreaterThan", "ObjectSizeLessThan"];

export function readLifecycleRules(xml: string): LifecycleRule[] {
  const configuration = parseS3Xml(xml, "LifecycleConfiguration");
  return nodes(configuration.Rule).map((rule) => {
    const filter = isNode(rule.Filter) ? rule.Filter : {};
    const and = isNode(filter.And) ? filter.And : {};
    const narrowed = NARROWING.some((name) => name in filter || name in and);
    const prefix = text(filter.Prefix) ?? text(and.Prefix) ?? text(rule.Prefix) ?? "";
    const expiration = isNode(rule.Expiration) ? rule.Expiration : {};
    const noncurrent = isNode(rule.NoncurrentVersionExpiration)
      ? rule.NoncurrentVersionExpiration
      : {};
    return {
      enabled: text(rule.Status)?.trim().toLowerCase() === "enabled",
      prefix,
      narrowed,
      expirationDays: days(expiration.Days),
      noncurrentDays: days(noncurrent.NoncurrentDays),
      newerNoncurrentVersions: Object.hasOwn(noncurrent, "NewerNoncurrentVersions")
        ? (days(noncurrent.NewerNoncurrentVersions) ?? null)
        : undefined,
    };
  });
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildCompleteMultipartUpload(
  parts: readonly { partNumber: number; etag: string }[],
): string {
  return `<CompleteMultipartUpload>${parts
    .map(
      (part) =>
        `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`,
    )
    .join("")}</CompleteMultipartUpload>`;
}
