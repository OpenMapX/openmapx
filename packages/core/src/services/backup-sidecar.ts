import { createHash } from "node:crypto";
import z from "zod/v4";
import { canonicalJson } from "../ops/canonical-json";
import { type BackupExportManifest, OPS_MAX_BACKUP_ID_LENGTH } from "../ops/contract";
import { backupLabelsSchema } from "./backup-labels";
import {
  BACKUP_DIGEST_PATTERN,
  BACKUP_NAME_PATTERN,
  BACKUP_RELEASE_ID_PATTERN,
  BACKUP_SCOPE_PATTERN,
  isBackupTimestamp,
} from "./backup-manifest";
import { backupRecipientsSchema } from "./backup-recipients";
import { INSTANCE_ID_PATTERN } from "./instance-id";

/**
 * The sidecar `openmapx-backup-copy` version 1: the plaintext object written
 * beside each backup copy on an off-host target, last, so a backup exists on
 * a target exactly when its sidecar does. It lets an instance, a script or a
 * person list and choose backups without the key, and carries no personal
 * data: instance id, names, times, labels, release, sizes, digests and public
 * keys.
 *
 * Every later release reads what an earlier one wrote. The reader ignores
 * fields it does not know and accepts a scope, label key or recipient kind a
 * later release adds; a different `version`, or a field it cannot read,
 * makes the sidecar unparsed, with the four fields retention needs read
 * loosely so an expired copy can still be removed.
 *
 * Copy and retention code reads a sidecar listed on a target only through
 * `parseBackupSidecarObject`, which binds it to the object it was read from.
 */

export const BACKUP_SIDECAR_FORMAT = "openmapx-backup-copy";
export const BACKUP_SIDECAR_VERSION = 1;
/** Every object name on a target: flat, mapped under the target's configured prefix. */
export const TARGET_OBJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** Hash the complete parsed JSON, including fields this release does not understand. */
export function backupManifestWithoutExpirySha256(raw: Record<string, unknown>): string {
  const { expiresAt: _expiry, ...rest } = raw;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

export interface BackupSidecar {
  format: typeof BACKUP_SIDECAR_FORMAT;
  version: typeof BACKUP_SIDECAR_VERSION;
  instance: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  scope: string;
  labels: Record<string, string>;
  release: { release: string; manifestDigest: string; ociDigest: string | null } | null;
  /** SHA-256 of the manifest bytes the payload starts with. */
  manifestSha256: string;
  /** Lets retention recheck the metadata binding after the local backup expires. */
  manifestWithoutExpirySha256?: string;
  manifestBindingSha256: string;
  payload: {
    file: string;
    sizeBytes: number;
    /** SHA-256 of the payload object's bytes as stored, encrypted or not. */
    sha256: string;
    encrypted: boolean;
    recipients: string[];
  };
}

export type SidecarParse =
  | { ok: true; sidecar: BackupSidecar }
  | {
      ok: false;
      reason: string;
      instance: string | null;
      name: string | null;
      createdAt: string | null;
      expiresAt: string | null;
    };

const UUID = INSTANCE_ID_PATTERN;
const INSTANCE_ID_LENGTH = 36;
const PAYLOAD_SUFFIX = ".omxbackup";
const ENCRYPTED_PAYLOAD_SUFFIX = ".omxbackup.age";
const SIDECAR_SUFFIX = ".omxbackup.json";

const isBackupName = (value: string) =>
  value.length <= OPS_MAX_BACKUP_ID_LENGTH && BACKUP_NAME_PATTERN.test(value);

const timestampSchema = z.string().refine(isBackupTimestamp, "Invalid timestamp");
const sha256Schema = z.string().regex(BACKUP_DIGEST_PATTERN);

// Plain objects drop keys they do not declare, so a field a later release
// adds is ignored rather than refused.
const sidecarSchema = z.object({
  format: z.literal(BACKUP_SIDECAR_FORMAT),
  version: z.literal(BACKUP_SIDECAR_VERSION),
  instance: z.string().regex(UUID),
  name: z.string().refine(isBackupName, "Invalid backup name"),
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  scope: z.string().regex(BACKUP_SCOPE_PATTERN),
  labels: backupLabelsSchema,
  release: z
    .object({
      release: z.string().regex(BACKUP_RELEASE_ID_PATTERN),
      manifestDigest: sha256Schema,
      ociDigest: sha256Schema.nullable().default(null),
    })
    .nullable(),
  manifestSha256: sha256Schema,
  manifestWithoutExpirySha256: sha256Schema.optional(),
  manifestBindingSha256: sha256Schema,
  payload: z.object({
    file: z.string().regex(TARGET_OBJECT_NAME_PATTERN),
    sizeBytes: z.number().int().min(0).safe(),
    sha256: sha256Schema,
    encrypted: z.boolean(),
    recipients: backupRecipientsSchema,
  }),
});

function assertObjectName(name: string): string {
  if (!TARGET_OBJECT_NAME_PATTERN.test(name))
    throw new Error("A backup object name must match the target object name pattern");
  return name;
}

function objectStem(instance: string, name: string): string {
  if (!UUID.test(instance)) throw new Error("The instance id must be a lower-case UUID");
  if (!isBackupName(name)) throw new Error(`Invalid backup name ${JSON.stringify(name)}`);
  return `${instance}.${name}`;
}

/** The payload object: `<instance>.<name>.omxbackup`, with `.age` when encrypted. */
export function payloadObjectName(instance: string, name: string, encrypted: boolean): string {
  return assertObjectName(
    `${objectStem(instance, name)}${encrypted ? ENCRYPTED_PAYLOAD_SUFFIX : PAYLOAD_SUFFIX}`,
  );
}

/** The sidecar object: `<instance>.<name>.omxbackup.json`. */
export function sidecarObjectName(instance: string, name: string): string {
  return assertObjectName(`${objectStem(instance, name)}${SIDECAR_SUFFIX}`);
}

/** The instance id a target object name carries, or null when it carries none in this form. */
export function objectInstance(objectName: string): string | null {
  const instance = objectName.slice(0, INSTANCE_ID_LENGTH);
  return objectName[INSTANCE_ID_LENGTH] === "." && UUID.test(instance) ? instance : null;
}

/** The backup name a sidecar object name carries, or null when it is no sidecar name. */
function sidecarObjectBackupName(objectName: string): string | null {
  if (objectInstance(objectName) === null || !objectName.endsWith(SIDECAR_SUFFIX)) return null;
  const name = objectName.slice(INSTANCE_ID_LENGTH + 1, -SIDECAR_SUFFIX.length);
  return isBackupName(name) ? name : null;
}

const looseString = (
  raw: Record<string, unknown>,
  key: string,
  valid: (value: string) => boolean,
): string | null => {
  const value = Object.hasOwn(raw, key) ? raw[key] : undefined;
  return typeof value === "string" && valid(value) ? value : null;
};

const isPlainObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);

/**
 * The sidecar the value holds, or why it holds none. Unknown fields are
 * ignored; a version other than 1, a field this release cannot read, or a
 * payload that names any object but this backup's own payload makes it
 * unparsed, with `instance`, `name`, `createdAt` and `expiresAt` read loosely
 * (each only when well-formed). A value that is not this format reads nothing.
 */
export function parseBackupSidecar(raw: unknown): SidecarParse {
  const unparsed = { instance: null, name: null, createdAt: null, expiresAt: null };
  if (!isPlainObject(raw) || raw.format !== BACKUP_SIDECAR_FORMAT)
    return { ok: false, reason: "Not an OpenMapX backup sidecar", ...unparsed };
  const loose = {
    instance: looseString(raw, "instance", (value) => UUID.test(value)),
    name: looseString(raw, "name", isBackupName),
    createdAt: looseString(raw, "createdAt", isBackupTimestamp),
    expiresAt: looseString(raw, "expiresAt", isBackupTimestamp),
  };
  if (raw.version !== BACKUP_SIDECAR_VERSION)
    return {
      ok: false,
      reason: `Backup sidecar version ${JSON.stringify(raw.version)} is not one this release reads`,
      ...loose,
    };
  const parsed = sidecarSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "sidecar";
    return { ok: false, reason: `Backup sidecar field ${field} is not readable`, ...loose };
  }
  const sidecar: BackupSidecar = parsed.data;
  if (
    sidecar.payload.file !==
    payloadObjectName(sidecar.instance, sidecar.name, sidecar.payload.encrypted)
  )
    return { ok: false, reason: "Backup sidecar names another payload object", ...loose };
  if (sidecar.payload.encrypted !== sidecar.payload.recipients.length > 0)
    return {
      ok: false,
      reason: "Backup sidecar encryption flag disagrees with its recipients",
      ...loose,
    };
  return { ok: true, sidecar };
}

/**
 * The sidecar read from the target object `objectName`. Copy and retention
 * code reads target sidecars only through this function: the object's own
 * name decides whose copy it is, never its content. A sidecar whose
 * `instance` and `name` do not spell `objectName` is unparsed, and every
 * unparsed result takes `instance` and `name` from the object name (null when
 * it is no sidecar name), so an instance never acts on another's objects.
 */
export function parseBackupSidecarObject(objectName: string, raw: unknown): SidecarParse {
  const parsed = parseBackupSidecar(raw);
  const owned = { instance: objectInstance(objectName), name: sidecarObjectBackupName(objectName) };
  if (!parsed.ok) return { ...parsed, ...owned };
  const { sidecar } = parsed;
  if (objectName !== sidecarObjectName(sidecar.instance, sidecar.name))
    return {
      ok: false,
      reason: "Backup sidecar does not belong to its object",
      ...owned,
      createdAt: sidecar.createdAt,
      expiresAt: sidecar.expiresAt,
    };
  return parsed;
}

/** Bind the expiry-independent comparison to the exact copy, including its original byte checksum. */
export function backupManifestBinding(
  sidecar: Omit<BackupSidecar, "manifestBindingSha256">,
  manifestWithoutExpirySha256: string,
): string {
  return createHash("sha256")
    .update(
      canonicalJson({ ...sidecar, manifestBindingSha256: undefined, manifestWithoutExpirySha256 }),
    )
    .digest("hex");
}

/** The sidecar of one copy, checked by the reader before it is returned. */
export function buildBackupSidecar(input: {
  instance: string;
  manifest: BackupExportManifest;
  manifestSha256: string;
  manifestWithoutExpirySha256: string;
  payload: BackupSidecar["payload"];
}): BackupSidecar {
  const { manifest } = input;
  const metadata: Omit<BackupSidecar, "manifestBindingSha256"> = {
    format: BACKUP_SIDECAR_FORMAT,
    version: BACKUP_SIDECAR_VERSION,
    instance: input.instance,
    name: manifest.name,
    createdAt: manifest.createdAt,
    expiresAt: manifest.expiresAt,
    scope: manifest.scope,
    labels: { ...manifest.labels },
    release:
      manifest.release === null
        ? null
        : {
            release: manifest.release.release,
            manifestDigest: manifest.release.manifestDigest,
            ociDigest: manifest.release.ociDigest,
          },
    manifestSha256: input.manifestSha256,
    manifestWithoutExpirySha256: input.manifestWithoutExpirySha256,
    payload: { ...input.payload, recipients: [...input.payload.recipients] },
  };
  const sidecar = {
    ...metadata,
    manifestBindingSha256: backupManifestBinding(
      metadata,
      sha256Schema.parse(input.manifestWithoutExpirySha256),
    ),
  };
  sidecarObjectName(sidecar.instance, sidecar.name);
  const parsed = parseBackupSidecar(sidecar);
  if (!parsed.ok) throw new Error(`Cannot write the backup sidecar: ${parsed.reason}`);
  return sidecar;
}
