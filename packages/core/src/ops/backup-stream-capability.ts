/**
 * Server-only API↔agent proof for reading one backup stream. Never send this
 * capability to a browser. The prefix, key derivation and signed text are a
 * contract between neighbouring releases: an API of one release reads a
 * stream an agent of the other opened while an update runs.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import z from "zod/v4";
import { canonicalJson } from "./canonical-json";

/** The longest a backup stream capability may live: as long as an unread stream is kept. */
export const BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS = 10 * 60_000;
const MAX_CLOCK_SKEW_MS = 5_000;
const MAX_CAPABILITY_LENGTH = 8192;

export const backupStreamCapabilitySchema = z.strictObject({
  version: z.literal(1),
  streamId: z.uuid(),
  backupId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  issuedAt: z.number().int().safe(),
  expiresAt: z.number().int().safe(),
});
export interface BackupStreamCapability {
  version: 1;
  streamId: string;
  backupId: string;
  issuedAt: number;
  expiresAt: number;
}

function key(token: string): Buffer {
  return Buffer.from(hkdfSync("sha256", token, "", "openmapx-backup-stream-v1", 32));
}

function sign(token: string, body: string): Buffer {
  return createHmac("sha256", key(token)).update(`backup-stream-v1.${body}`).digest();
}

/** `bkcap1.<base64url canonical JSON>.<base64url HMAC-SHA-256>`, valid for at most ten minutes. */
export function issueBackupStreamCapability(token: string, input: BackupStreamCapability): string {
  const value = backupStreamCapabilitySchema.parse(input);
  if (
    value.expiresAt <= value.issuedAt ||
    value.expiresAt - value.issuedAt > BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS
  )
    throw Error("Invalid backup stream lifetime");
  const body = Buffer.from(canonicalJson(value)).toString("base64url");
  return `bkcap1.${body}.${sign(token, body).toString("base64url")}`;
}

export function verifyBackupStreamCapability(
  token: string,
  input: string,
  now = Date.now(),
): BackupStreamCapability {
  if (input.length > MAX_CAPABILITY_LENGTH) throw Error("Invalid backup stream capability");
  const [, body, signature] = /^bkcap1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(input) ?? [];
  if (body === undefined || signature === undefined)
    throw Error("Invalid backup stream capability");
  const actual = sign(token, body);
  const supplied = Buffer.from(signature, "base64url");
  if (supplied.length !== actual.length || !timingSafeEqual(supplied, actual))
    throw Error("Invalid backup stream capability");
  let value: BackupStreamCapability;
  try {
    value = backupStreamCapabilitySchema.parse(
      JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
    );
  } catch {
    throw Error("Invalid backup stream capability");
  }
  if (
    now < value.issuedAt - MAX_CLOCK_SKEW_MS ||
    now >= value.expiresAt ||
    value.expiresAt <= value.issuedAt ||
    value.expiresAt - value.issuedAt > BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS
  )
    throw Error("Expired backup stream capability");
  return value;
}
