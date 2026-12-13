/**
 * The files an installed release and every later candidate exchange through
 * the release helper (interface version 1). Each reader ignores fields it does
 * not know and each writer writes only the fields it knows, so a later release
 * may add fields and values but never remove or rename one. The committed
 * fixtures in `__fixtures__/release-helper-v1/` pin the format.
 */
import { createHash } from "node:crypto";
import z from "zod/v4";
import { COMPONENT_ID_PATTERN } from "../component-id";
import { RELEASE_ID_PATTERN } from "../services/release-manifest";
import { knownFields } from "./known-fields";

/** Interface versions this release can launch and accept. */
export const RELEASE_HELPER_INTERFACE_VERSIONS = [1] as const;
export type ReleaseHelperInterfaceVersion = (typeof RELEASE_HELPER_INTERFACE_VERSIONS)[number];
export const RELEASE_HELPER_BUDGET_MS = 86_400_000;
/** The launcher stops a helper one hour after its child's deadline. */
export const RELEASE_HELPER_STOP_GRACE_MS = 3_600_000;
/** A release root: maintenance in release mode, `release.finish` and `release.revert`. Never lowered. */
export const RELEASE_MAINTENANCE_BUDGET_MS = 26 * 3_600_000;
/** A maintenance root in configuration mode. */
export const CONFIGURATION_MAINTENANCE_BUDGET_MS = 3_600_000;
/** A later helper child needs at least this long before its deadline to be adopted. */
export const RELEASE_HELPER_ADOPT_MS = 600_000;
/** The operations whose root lease a release helper runs under. */
export const RELEASE_ROOT_KINDS = [
  "configurationMaintenance.prepare",
  "release.finish",
  "release.revert",
] as const;
export type ReleaseRootKind = (typeof RELEASE_ROOT_KINDS)[number];
export const RELEASE_HELPER_IMAGE_LABEL = "openmapx.release-helper.versions";
export const RELEASE_HELPER_CONTAINER_LABEL = "openmapx.release-helper";
export const RELEASE_HELPER_ENTRY = "dist/release-helper.mjs";
export const RELEASE_MIGRATION_LABEL = "org.openmapx.migration";
export const RELEASE_OUTCOMES = [
  "committed",
  "contained",
  "rolled_back",
  "partial",
  "reverted",
  "unknown",
] as const;
export type ReleaseOutcome = (typeof RELEASE_OUTCOMES)[number];
export const RELEASE_HELPER_MODES = ["plan", "apply", "resolve", "finish", "revert"] as const;
export type ReleaseHelperMode = (typeof RELEASE_HELPER_MODES)[number];

export const RELEASE_UPDATE_MANIFEST_BYTES = 32_768;
export const RELEASE_PLAN_ENTRIES = 128;
export const RELEASE_PROGRESS_PHASE_LENGTH = 64;
export const RELEASE_PROGRESS_MESSAGE_BYTES = 1024;

const uuid = z.uuid();
const isoTime = z.iso.datetime();
const version = z.literal(RELEASE_HELPER_INTERFACE_VERSIONS);
const releaseId = z.string().regex(RELEASE_ID_PATTERN);
const prefixedDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const imageId = prefixedDigest;
const revisionId = z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/);
const serviceId = z.string().max(128).regex(COMPONENT_ID_PATTERN);
const containerId = z.string().regex(/^[a-f0-9]{64}$/);
const imagePrefix = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/);
const outcome = z.enum(RELEASE_OUTCOMES);
const phase = z.string().min(1).max(RELEASE_PROGRESS_PHASE_LENGTH);
const message = z
  .string()
  .refine((value) => Buffer.byteLength(value) <= RELEASE_PROGRESS_MESSAGE_BYTES, {
    message: `At most ${RELEASE_PROGRESS_MESSAGE_BYTES} bytes`,
  });
/** A rendered service image: `repository[:tag]@sha256:<digest>`; a reference without a digest refuses the plan. */
const pinnedImage = z
  .string()
  .max(512)
  .regex(
    /^[a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:\/[a-z0-9._-]+)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@sha256:[a-f0-9]{64}$/,
  );

const releaseTarget = z
  .looseObject({
    releaseId,
    /** `"sha256:" + releaseManifestDigest(manifest)`: the canonical digest the cache, generations and backups use. */
    manifestDigest: prefixedDigest,
    /** The registry digest a selector names; null for a local release or when none is known. */
    ociDigest: prefixedDigest.nullable(),
    imagePrefix,
    /** The candidate's manifest as canonical JSON. */
    manifest: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value) <= RELEASE_UPDATE_MANIFEST_BYTES, {
        message: `At most ${RELEASE_UPDATE_MANIFEST_BYTES} bytes`,
      }),
    helperImageId: imageId,
  })
  .refine(
    (target) =>
      target.manifestDigest ===
      `sha256:${createHash("sha256").update(target.manifest).digest("hex")}`,
    { message: "The manifest does not match its canonical digest", path: ["manifest"] },
  );

/** `update.json`, written once by the agent that starts the update. */
export const releaseUpdateRecordSchema = z.looseObject({
  version,
  updateId: uuid,
  apiJobId: z.string().min(1).max(128).nullable(),
  maintenanceId: uuid.nullable(),
  from: z.looseObject({
    releaseId,
    manifestDigest: prefixedDigest,
    ociDigest: prefixedDigest.nullable(),
    revisionId,
    agentImageId: imageId,
  }),
  to: releaseTarget,
  backupId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    .nullable(),
  createdAt: isoTime,
});
export type ReleaseUpdateRecord = z.infer<typeof releaseUpdateRecordSchema>;

/** `attempt-<n>.json`, written by the launcher of each attempt for that attempt's helper. */
export const releaseAttemptRecordSchema = z.looseObject({
  version,
  updateId: uuid,
  attemptId: uuid,
  mode: z.enum(["apply", "resolve", "finish", "revert"]),
  leaseId: uuid,
  /** Null for a host-CLI attempt, which runs under its host lease's root. */
  leaseChild: uuid.nullable(),
  deadlineAt: isoTime,
  launchedBy: z.enum(["ops-agent", "host-cli"]),
  /** The CLI launcher's container, named by its `/etc/hostname` bind mount. */
  launcherContainerId: containerId.nullable(),
  /** An unpublished apply must be able to withdraw its exact database fence
   * after the launcher dies, even when the channel or current generation moved. */
  dataFence: z
    .strictObject({ fromRevisionId: revisionId, manifestDigest: prefixedDigest })
    .optional(),
});
export type ReleaseAttemptRecord = z.infer<typeof releaseAttemptRecordSchema>;

/** `plans/<canonical hex>/attempt.json`: a plan runs before any update record exists. */
export const releasePlanAttemptSchema = z.looseObject({
  version,
  attemptId: uuid,
  mode: z.literal("plan"),
  to: releaseTarget,
});
export type ReleasePlanAttempt = z.infer<typeof releasePlanAttemptSchema>;

/** `plan.json` is published with the host update that owns it. */
export const releasePlanRecordSchema = z.looseObject({
  version,
  images: z.array(pinnedImage).max(RELEASE_PLAN_ENTRIES),
  recreate: z.array(serviceId).max(RELEASE_PLAN_ENTRIES),
});
export type ReleasePlanRecord = z.infer<typeof releasePlanRecordSchema>;

const safeCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const databaseFingerprint = z.looseObject({
  newestMigrationAt: safeCount.nullable(),
  extensionMigrations: z.looseObject({
    count: safeCount,
    newestAppliedAt: safeCount.nullable(),
  }),
});
/** Docker's container state and health words; a later Docker may add one. */
const containerWord = z.string().min(1).max(16);
/**
 * A service's phase and, from the final observation before an outcome, its
 * container: id, image, the generation that created it, state and health
 * (null without a healthcheck). An observation field is null when not known.
 */
const progressServiceObservation = {
  imageId: imageId.nullable(),
  containerId: containerId.nullable().optional(),
  generation: revisionId.nullable().optional(),
  state: containerWord.nullable().optional(),
  health: containerWord.nullable().optional(),
};
const progressService = z.looseObject({
  id: serviceId,
  phase,
  ...progressServiceObservation,
});
const progressServiceEntry = z.looseObject({
  id: serviceId,
  phase,
  imageId: progressServiceObservation.imageId,
});

const progressCore = z.looseObject({
  version,
  updateId: uuid,
  attemptId: uuid,
  outcome: outcome.nullable(),
  updatedAt: isoTime,
});

/** `progress.json` as a helper writes it: every field valid. Readers use {@link parseReleaseProgress}. */
export const releaseProgressSchema = z.looseObject({
  version,
  updateId: uuid,
  attemptId: uuid,
  outcome: outcome.nullable(),
  phase,
  fingerprintBefore: databaseFingerprint.nullable(),
  committedRevisionId: revisionId.nullable(),
  failedService: serviceId.nullable(),
  message: message.nullable(),
  services: z.array(progressService).max(RELEASE_PLAN_ENTRIES),
  updatedAt: isoTime,
});
export type ReleaseProgress = z.infer<typeof releaseProgressSchema>;

function lenient<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

/**
 * Reads `progress.json` strictly on `version`, `updateId`, `attemptId`,
 * `outcome` and `updatedAt`, and leniently elsewhere: an unknown phase is kept
 * as text, an unparsable optional field reads as absent, a service entry
 * whose id, phase or image id does not parse is left out, and an unparsable
 * observation field of a service reads as null.
 */
export function parseReleaseProgress(raw: unknown): ReleaseProgress {
  const core = progressCore.parse(raw);
  const record = raw as Record<string, unknown>;
  const services = Array.isArray(record.services)
    ? record.services.slice(0, RELEASE_PLAN_ENTRIES).flatMap((entry) => {
        const parsed = progressServiceEntry.safeParse(entry);
        if (!parsed.success) return [];
        const fields = entry as Record<string, unknown>;
        return [
          {
            ...parsed.data,
            containerId: lenient(containerId.nullable(), fields.containerId, null),
            generation: lenient(revisionId.nullable(), fields.generation, null),
            state: lenient(containerWord.nullable(), fields.state, null),
            health: lenient(containerWord.nullable(), fields.health, null),
          },
        ];
      })
    : [];
  return {
    version: core.version,
    updateId: core.updateId,
    attemptId: core.attemptId,
    outcome: core.outcome,
    phase: lenient(phase, record.phase, ""),
    fingerprintBefore: lenient(databaseFingerprint.nullable(), record.fingerprintBefore, null),
    committedRevisionId: lenient(revisionId.nullable(), record.committedRevisionId, null),
    failedService: lenient(serviceId.nullable(), record.failedService, null),
    message: lenient(message.nullable(), record.message, null),
    services,
    updatedAt: core.updatedAt,
  };
}

const { manifest: _manifest, ...releaseTargetStatusShape } = releaseTarget.shape;

/**
 * `update.json` as the agent reports it in `release.status`: only the fields
 * this release knows, and the target without its manifest. A reporter picks
 * these fields with `knownFields` before it sends them.
 */
export const releaseUpdateStatusSchema = z.strictObject({
  ...releaseUpdateRecordSchema.shape,
  from: z.strictObject(releaseUpdateRecordSchema.shape.from.shape),
  to: z.strictObject(releaseTargetStatusShape),
});
export type ReleaseUpdateStatus = z.infer<typeof releaseUpdateStatusSchema>;

/**
 * `progress.json` as the agent reports it in `release.status`: the fields
 * {@link parseReleaseProgress} returns, so a phase it could not read is the
 * empty text.
 */
export const releaseProgressStatusSchema = z.strictObject({
  ...releaseProgressSchema.shape,
  phase: z.string().max(RELEASE_PROGRESS_PHASE_LENGTH),
  fingerprintBefore: z
    .strictObject({
      newestMigrationAt: databaseFingerprint.shape.newestMigrationAt,
      extensionMigrations: z.strictObject(databaseFingerprint.shape.extensionMigrations.shape),
    })
    .nullable(),
  services: z.array(z.strictObject(progressService.shape)).max(RELEASE_PLAN_ENTRIES),
});
export type ReleaseProgressStatus = z.infer<typeof releaseProgressStatusSchema>;

/** The update as `release.status` reports it: its known fields, without the manifest. */
export function reportedReleaseUpdate(update: ReleaseUpdateRecord): ReleaseUpdateStatus {
  return releaseUpdateStatusSchema.parse(knownFields(releaseUpdateStatusSchema, update));
}

/** Parsed progress as `release.status` reports it: its known fields only. */
export function reportedReleaseProgress(progress: ReleaseProgress): ReleaseProgressStatus {
  return releaseProgressStatusSchema.parse(knownFields(releaseProgressStatusSchema, progress));
}

export const UPDATE_STATUS_STATES = ["updating", "failed", "none"] as const;
export type UpdateStatusState = (typeof UPDATE_STATUS_STATES)[number];

/**
 * `infra/docker/state/web/update-status.json`, the public status the web app
 * shows while the API is down, as a writer stores it: only known states.
 * Readers use {@link parseUpdateStatusFile}.
 */
export const updateStatusFileSchema = z.looseObject({
  version: z.literal(1),
  state: z.enum(UPDATE_STATUS_STATES),
  fromRelease: releaseId.nullable(),
  toRelease: releaseId.nullable(),
  outcome: outcome.nullable(),
  updatedAt: isoTime,
});
export type UpdateStatusFile = z.infer<typeof updateStatusFileSchema>;

const updateStatusFileReader = updateStatusFileSchema.extend({
  state: z
    .string()
    .transform(
      (state): UpdateStatusState =>
        (UPDATE_STATUS_STATES as readonly string[]).includes(state)
          ? (state as UpdateStatusState)
          : "updating",
    ),
});

/**
 * Reads `update-status.json`; a state a later release added reads as
 * `"updating"`, so an older web app shows an update in progress instead of
 * refusing the file.
 */
export function parseUpdateStatusFile(raw: unknown): UpdateStatusFile {
  return updateStatusFileReader.parse(raw);
}

/**
 * The bytes a writer stores for `value`: validated against the record's
 * schema, bounds included, with only the fields that schema declares, as
 * two-space indented JSON with a trailing newline.
 */
export function encodeReleaseRecord(schema: z.ZodType, value: unknown): string {
  const parsed = schema.parse(value);
  return `${JSON.stringify(knownFields(schema, parsed), null, 2)}\n`;
}
