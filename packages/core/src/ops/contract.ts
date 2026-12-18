import { BACKUP_FORMAT_VERSION } from "../services/backup-format";
import { backupLabelsSchema } from "../services/backup-labels";
import { backupRecipientsSchema } from "../services/backup-recipients";
import { RELEASE_PINNED_SERVICE_IDS } from "../services/core-service-ids";

import { RELEASE_REFUSAL_CODES, RELEASE_RELATIONS } from "../services/release-selection";
import { MAX_STACK_SERVICES } from "../services/service-limits";
import { storageStatusSchema } from "../storage/storage-schema";
import {
  BACKUP_INVENTORY_MAX_ENTRIES,
  BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS,
  BACKUP_PRUNE_MAX_PROBLEMS,
  BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH,
  BACKUP_RESTORE_TEST_REASONS,
  BACKUP_RESTORE_TESTS_MAX,
  BACKUP_STORE_MAX_ENTRIES,
  backupTimestampSchema,
  receivedBackupRestoreTestReasonSchema,
  receivedBackupRestoreTestSkipSchema,
} from "./backup-prune";
import { serviceIdSchema, stableIdSchema } from "./configuration-operation-records";
import {
  DIAGNOSTIC_CHECK_ID_PATTERN,
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  DIAGNOSTIC_CHECKS_MAX,
  type DiagnosticCheck,
  diagnosticCheckDocumentSchema,
  diagnosticCheckSchema,
} from "./diagnostic-checks";
import { ignoringUnknownKeys } from "./ignore-unknown-keys";
import { releaseProgressStatusSchema, releaseUpdateStatusSchema } from "./release-helper-records";
import { engineHoldSchema, releaseRootHoldSchema } from "./release-holds";

export { configurationGenerationRevisionSchema } from "./configuration-operation-records";
export {
  type EngineHold,
  engineHoldSchema,
  RELEASE_ROOT_HOLD_REASONS,
  type ReleaseRootHold,
  type ReleaseRootHoldReason,
  releaseRootHoldSchema,
} from "./release-holds";

import z from "zod/v4";
import { configurationSourcesInspectionSchema } from "./configuration-preparation-records";
import { opsFailureResultSchema, processDiagnosticsSchema } from "./job-evidence";
import { serviceActionsSchema } from "./service-results";

const serviceIdListSchema = z.array(serviceIdSchema).max(256);
export const OPS_PROTOCOL_VERSION = 1 as const;
export const OPS_MAX_LOG_TAIL = 1_000;
export const OPS_MAX_EVENT_MESSAGE_BYTES = 4_096;
export const OPS_MAX_FOLLOW_LOG_EVENTS = 2_000;
export const OPS_MAX_RESULT_BYTES = 1024 * 1024;
export const OPS_MAX_BACKUP_ID_LENGTH = 128;
export const OPS_MAX_BACKUP_INVENTORY_ENTRIES = BACKUP_INVENTORY_MAX_ENTRIES;
/**
 * The bytes a `backup.list` page keeps free of entries for everything else it
 * carries: the store-wide fields and its cursor. The inventory adds an entry only
 * while the page and this reserve fit the result budget.
 */
export const OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES = 80 * 1024;

export const OPS_OPERATION_KINDS = [
  "docker.status",
  "stack.status",
  "services.inspect",
  "services.stats",
  "configuration.sources.inspect",
  "service.logs",
  "service.logs.follow",
  "release.resolve",
  "release.inspect",
  "release.status",
  "backup.list",
  "backup.export.open",
  "system.diagnostics",
  "system.inspect",
  "host.storage.inspect",
  "postgis.capacity.inspect",
] as const;

export type OpsOperationKind = (typeof OPS_OPERATION_KINDS)[number];

// Time and size limits also apply when reading recorded operations.
const budget = (timeoutMs: number, maxResultBytes = 64 * 1024) => ({ timeoutMs, maxResultBytes });

export const OPS_KIND_POLICIES = {
  "docker.status": budget(5_000),
  "stack.status": budget(15_000, 256 * 1024),
  "services.inspect": budget(15_000, 512 * 1024),
  // `docker stats --no-stream` samples for about two seconds before it answers.
  "configuration.sources.inspect": budget(15_000, 128 * 1024),
  "services.stats": budget(20_000, 64 * 1024),
  "service.logs": budget(30_000, 1024 * 1024),
  "service.logs.follow": budget(15 * 60_000, 64 * 1024),
  // Checking for a release and reading updates. Downloading, applying,
  // finishing and reverting a release are the host operator's CLI commands.
  "release.resolve": budget(2 * 60_000),
  "release.inspect": budget(30_000, 256 * 1024),
  "release.status": budget(15_000, 256 * 1024),
  // A full store of backups with their components and labels; never lowered.
  "backup.list": budget(30_000, OPS_MAX_RESULT_BYTES),
  "backup.export.open": budget(30_000),
  // Up to 1,024 checks of 500 characters each; never lowered.
  "system.diagnostics": budget(10 * 60_000, 1024 * 1024),
  "system.inspect": budget(30_000, 256 * 1024),
  "host.storage.inspect": budget(15_000, 16 * 1024),
  "postgis.capacity.inspect": budget(30_000),
} as const satisfies Record<OpsOperationKind, ReturnType<typeof budget>>;

/** Read streams/diagnostics do not acquire control-root authority or a retention dependency. */
export function opsKindRequiresControlAuthority(kind: OpsOperationKind): boolean {
  return kind === "release.resolve";
}
const operationKindSchema = z.enum(OPS_OPERATION_KINDS);
const backupIdSchema = z
  .string()
  .min(1)
  .max(OPS_MAX_BACKUP_ID_LENGTH)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const regionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/);
const resourceIdSchema = z.union([stableIdSchema, regionIdSchema]);
const operationKeySchema = z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/);
const operationIdSchema = z.string().regex(/^job1_[A-Za-z0-9_-]{16,64}$/);
const timestampSchema = z.string().datetime({ offset: true });

const kindOnly = <T extends OpsOperationKind>(kind: T) => z.strictObject({ kind: z.literal(kind) });
export const opsOperationSchema = z.discriminatedUnion("kind", [
  kindOnly("docker.status"),
  kindOnly("stack.status"),
  kindOnly("services.inspect"),
  kindOnly("services.stats"),
  kindOnly("configuration.sources.inspect"),
  z.strictObject({
    kind: z.literal("service.logs"),
    serviceId: serviceIdSchema,
    tail: z.number().int().min(1).max(OPS_MAX_LOG_TAIL),
  }),
  z.strictObject({
    kind: z.literal("service.logs.follow"),
    serviceId: serviceIdSchema,
    tail: z.number().int().min(1).max(OPS_MAX_LOG_TAIL),
    maxDurationSeconds: z.number().int().min(1).max(900),
  }),
  kindOnly("release.resolve"),
  kindOnly("release.inspect"),
  // The newest update, or the one named.
  z.strictObject({ kind: z.literal("release.status"), updateId: z.uuid().optional() }),
  z.strictObject({
    kind: z.literal("backup.list"),
    /** The last backup of the previous page; the page lists only names after it. */
    cursor: backupIdSchema.optional(),
    /** The most backups the page lists; all of a full store unless given. */
    limit: z.number().int().min(1).max(OPS_MAX_BACKUP_INVENTORY_ENTRIES).optional(),
  }),
  // Opens a backup's portable file for one read on the agent's stream route.
  z.strictObject({ kind: z.literal("backup.export.open"), backupId: backupIdSchema }),
  kindOnly("system.diagnostics"),
  kindOnly("system.inspect"),
  kindOnly("host.storage.inspect"),
  kindOnly("postgis.capacity.inspect"),
]);
export type OpsOperation = z.infer<typeof opsOperationSchema>;
const errorClass = z.enum([
  "authentication",
  "authorization",
  "validation",
  "replay",
  "stale",
  "future",
  "timeout",
  "busy",
  "conflict",
  "not_found",
  "not_wired",
  "recovery_required",
  "host_update_required",
  "configuration_prerequisite",
  "unsupported_peer",
  "other_release",
  "release_state_epoch",
  "release_refused",
  "release_unpublished",
  "runtime",
]);
export type OpsErrorClass = z.infer<typeof errorClass>;
const serviceRuntimeState = z.enum([
  "running",
  "stopped",
  "created",
  "restarting",
  "paused",
  "unknown",
]);
// An API older than the agent refuses a `services.inspect` result that carries
// `unverified`, so its services read as unknown until the agent matches it.
const serviceInspectState = z.enum([...serviceRuntimeState.options, "unverified"]);
const release = z.strictObject({ releaseId: stableIdSchema });
const backupSha256 = z.string().regex(/^[a-f0-9]{64}$/);
const backupIntegrityCheck = z.strictObject({ at: backupTimestampSchema, ok: z.boolean() });
/**
 * A restore test's check. `skipped` is read tolerantly wherever it appears: a
 * cause a later agent added reads as `other`, so the test is not dropped and
 * a page of the inventory is not refused for it.
 */
const backupRestoreTestCheck = z.strictObject({
  at: backupTimestampSchema,
  ok: z.boolean(),
  durationMs: z.number().int().min(0).safe(),
  skipped: receivedBackupRestoreTestSkipSchema,
});
/** One recorded local restore test. */
const backupRestoreTestResult = z.strictObject({
  at: backupTimestampSchema,
  backup: backupIdSchema,
  ok: z.boolean(),
  durationMs: z.number().int().min(0).safe(),
  skipped: receivedBackupRestoreTestSkipSchema,
  message: z.string().max(BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH).nullable(),
  /** Why a failed test failed; absent from a test recorded before reasons were. */
  reason: z.enum(BACKUP_RESTORE_TEST_REASONS).optional(),
});
/** As a reader takes it: a reason a later agent added reads as `other`. */
const receivedBackupRestoreTestResult = backupRestoreTestResult.extend({
  reason: receivedBackupRestoreTestReasonSchema,
});
/**
 * What an exported backup's manifest says about it. The scope is checked by
 * its form, not against the scopes this release knows: the manifest parser
 * keeps a scope a later release wrote, and such a backup still exports.
 */
export const backupExportManifestSchema = z.strictObject({
  name: backupIdSchema,
  createdAt: backupTimestampSchema,
  expiresAt: backupTimestampSchema,
  scope: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  labels: backupLabelsSchema,
  release: z
    .strictObject({
      release: z.string().max(128),
      manifestDigest: backupSha256,
      ociDigest: backupSha256.nullable(),
    })
    .nullable(),
});
export type BackupExportManifest = z.infer<typeof backupExportManifestSchema>;
const backupInventoryEntry = z
  .strictObject({
    backupId: backupIdSchema,
    createdAt: backupTimestampSchema,
    expiresAt: backupTimestampSchema.optional(),
    /** The release the installation had applied when the backup was taken; null when it pinned none. */
    release: stableIdSchema.nullable().optional(),
    /** Present when the agent could authenticate the exact manifest bytes. */
    manifestDigest: backupSha256.optional(),
    manifestWithoutExpirySha256: backupSha256.optional(),
    formatVersion: z.literal(BACKUP_FORMAT_VERSION).optional(),
    scope: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/)
      .optional(),
    labels: backupLabelsSchema.optional(),
    /** Every component, known or foreign, in the manifest's component order. */
    components: z
      .array(
        z.strictObject({
          kind: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
          serviceId: serviceIdSchema.optional(),
          volumeId: z
            .string()
            .max(255)
            .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
            .optional(),
          sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
          sha256: backupSha256,
        }),
      )
      .max(1_024)
      .optional(),
    extensions: z
      .array(
        z.strictObject({
          id: serviceIdSchema,
          version: z.string().regex(/^[\x20-\x7E]{1,256}$/),
        }),
      )
      .max(512)
      .optional(),
    /** The checks recorded for exactly these component files; null where none is. */
    checks: z
      .strictObject({
        integrity: backupIntegrityCheck.nullable(),
        restoreTest: backupRestoreTestCheck.nullable(),
      })
      .optional(),
    /** Whether this release can restore the whole backup. */
    restorable: z.boolean().optional(),
    foreign: z.boolean().optional(),
    incompatibleKeys: z.boolean().optional(),
    serviceCount: z.number().int().min(0).max(256),
    volumeCount: z.number().int().min(0).max(4_096),
    totalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    corrupt: z.boolean().optional(),
    corruptReason: z
      .enum(["missing_manifest", "invalid_manifest", "unsafe_entry", "missing_file"])
      .optional(),
  })
  .superRefine((entry, context) => {
    if (entry.corrupt === true) return;
    if (
      entry.formatVersion !== BACKUP_FORMAT_VERSION ||
      entry.release === undefined ||
      entry.manifestDigest === undefined ||
      entry.manifestWithoutExpirySha256 === undefined ||
      entry.scope === undefined ||
      entry.labels === undefined ||
      entry.components === undefined ||
      entry.extensions === undefined ||
      entry.checks === undefined ||
      entry.restorable === undefined ||
      entry.foreign === undefined ||
      entry.incompatibleKeys === undefined ||
      entry.corruptReason !== undefined
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Usable backup inventory entries require a complete manifest in the current backup format",
      });
    }
  });

export {
  type ConfigurationApplyResult,
  configurationApplyResultSchema,
  type MissingServiceSettingsList,
  missingServiceSettingsSchema,
} from "./configuration-result-records";

const systemCoreServiceId = z.enum(RELEASE_PINNED_SERVICE_IDS);
const dockerImageId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const pinnedImageReference = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/);
// The checked release's extension protocols and the installed components it
// could not run. Both are absent when no release is checked or it publishes no
// protocol numbers (a channel build): unknown, never "compatible".
/**
 * The bound of every protocol number an agent reports. A protocol number is
 * read only when both components are safe integers without leading zeros, so
 * none is longer than two 16-digit numbers and a dot.
 */
export const MAX_PROTOCOL_NUMBER_LENGTH = `${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}`
  .length;
const availableExtensionCompatibilityShape = {
  availableExtensionProtocols: z
    .strictObject({
      platform: z.string().max(MAX_PROTOCOL_NUMBER_LENGTH),
      webPlatform: z.string().max(MAX_PROTOCOL_NUMBER_LENGTH),
    })
    .optional(),
  availableIncompatibleExtensions: z
    .array(
      z.strictObject({
        extensionId: serviceIdSchema.nullable(),
        kind: z.enum(["service", "integration"]),
        id: serviceIdSchema,
        reason: z.enum(["platform", "webPlatform"]),
        required: z.string().max(MAX_PROTOCOL_NUMBER_LENGTH),
      }),
    )
    .max(512)
    .optional(),
};
const releaseInspectionSchema = z.strictObject({
  /** The release the applied configuration pins: what runs, and what an update replaces. */
  currentReleaseId: stableIdSchema.optional(),
  availableReleaseId: stableIdSchema.optional(),
  configuredSelector: z.string().max(128).optional(),
  currentVersion: z.string().max(128).optional(),
  availableVersion: z.string().max(128).optional(),
  availableDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  checkedSelector: z.string().max(128).optional(),
  checkedAt: timestampSchema.optional(),
  currentSequence: z.number().int().positive().safe().optional(),
  availableSequence: z.number().int().positive().safe().optional(),
  relation: z.enum(RELEASE_RELATIONS).optional(),
  /**
   * Information for the Updates page only; the host operator's `update
   * apply` enforces it.
   */
  refusal: z
    .strictObject({
      code: z.enum(RELEASE_REFUSAL_CODES),
      message: z.string().min(1).max(512),
    })
    .optional(),
  migratesDatabase: z.boolean().optional(),
  availableImpacts: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .max(16)
    .optional(),
  availableReleases: z.array(z.string().max(128)).max(64).optional(),
  availableCreatedAt: timestampSchema.optional(),
  availableSourceRevision: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  /** The running release's source commit, for the link that compares it with the candidate's. */
  currentSourceRevision: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  /** When the running release was built, from its manifest. */
  currentCreatedAt: timestampSchema.optional(),
  currentImagesBytes: z.number().int().nonnegative().safe().optional(),
  ...availableExtensionCompatibilityShape,
});

export {
  DIAGNOSTIC_CHECK_ID_PATTERN,
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  DIAGNOSTIC_CHECKS_MAX,
  type DiagnosticCheck,
  diagnosticCheckDocumentSchema,
  diagnosticCheckSchema,
};

export const OPS_RESULT_SCHEMAS = {
  "docker.status": z.strictObject({
    reachable: z.boolean(),
    version: z.string().max(128).optional(),
  }),
  "configuration.sources.inspect": configurationSourcesInspectionSchema,
  "services.inspect": z.strictObject({
    /** Retired containers still present or with unverifiable ownership. */
    retiredContainerIds: serviceIdListSchema.optional(),
    /** When a host CLI restore or release command took its active lease. */
    monitoringPausedSince: timestampSchema.optional(),
    services: z
      .array(
        z.strictObject({
          serviceId: serviceIdSchema,
          state: serviceInspectState,
          actions: serviceActionsSchema,
          health: z.enum(["healthy", "unhealthy", "starting", "none"]).optional(),
          /** When the container last started, so a reader can tell a restart between two reads. */
          startedAt: z.iso.datetime().optional(),
          /** How often Docker restarted the container under its restart policy. */
          restartCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
          containerId: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          leasedUntil: timestampSchema.optional(),
          drift: z.enum(["current", "definition", "image", "missing"]).optional(),
        }),
      )
      .max(MAX_STACK_SERVICES),
  }),
  /**
   * One `docker stats` sample of the registered services' running containers;
   * a stopped or not yet sampled container has no entry. A memory limit is
   * null when the container has none.
   */
  "services.stats": z.strictObject({
    host: z.strictObject({
      cpus: z.number().int().positive(),
      memoryBytes: z.number().int().nonnegative(),
      dockerVersion: z.string().max(64),
    }),
    services: z
      .array(
        z.strictObject({
          serviceId: serviceIdSchema,
          cpuPercent: z.number().nonnegative(),
          memoryBytes: z.number().int().nonnegative(),
          memoryLimitBytes: z.number().int().positive().nullable(),
        }),
      )
      .max(MAX_STACK_SERVICES),
  }),
  "stack.status": z.strictObject({
    services: z
      .array(
        z.strictObject({
          serviceId: serviceIdSchema,
          state: serviceRuntimeState,
          health: z.enum(["healthy", "unhealthy", "starting", "none", "unknown"]).optional(),
        }),
      )
      .max(MAX_STACK_SERVICES),
  }),
  "service.logs": z.strictObject({
    lines: z
      .array(
        z
          .string()
          .refine(
            (value) => new TextEncoder().encode(value).byteLength <= OPS_MAX_EVENT_MESSAGE_BYTES,
          ),
      )
      .max(OPS_MAX_LOG_TAIL),
    truncated: z.boolean(),
  }),
  "service.logs.follow": z.strictObject({
    lines: z.number().int().min(0).max(OPS_MAX_FOLLOW_LOG_EVENTS),
    truncated: z.boolean(),
  }),
  "release.resolve": release,
  "release.inspect": releaseInspectionSchema,
  "release.status": z.strictObject({
    /** The update's record without the candidate's manifest; null when no update was recorded. */
    update: releaseUpdateStatusSchema.nullable(),
    /** The helper's progress as the agent parsed it; null before any was written. */
    progress: releaseProgressStatusSchema.nullable(),
    /** Whether this update is the open one: finishing or reverting it is the only way on. */
    open: z.boolean(),
    /** The revert advanced too far for finish to be safe. */
    revertRequired: z.boolean().optional(),
    /** A release lease can block backup work before the update is published or after it ends. */
    releaseLeaseHeld: z.literal(true).optional(),
    /** Newest host attempt while its lease still holds the services, even after an outcome. */
    hostAttempt: z.enum(["running", "stopped", "unverified"]).optional(),
    /**
     * Whether the committed generation's data links were applied after the
     * update's maintenance settled; null until then, absent when that
     * maintenance cannot be read.
     */
    hardlinks: z.enum(["unchanged", "applied", "failed"]).nullable().optional(),
    /**
     * The finish and revert roots of this update the agent keeps held
     * because something it needs to settle them cannot be read, and roots
     * whose update is not known for that reason. Absent when there are none.
     */
    heldRoots: z.array(releaseRootHoldSchema).max(64).optional(),
    /** The services the current generation holds at an earlier image. Absent when there are none. */
    engineHolds: z.array(engineHoldSchema).max(64).optional(),
    /**
     * Whether `.env` differs from what the current generation recorded of it.
     * Absent when no generation is current or its record cannot be read.
     */
    environmentChanged: z.boolean().optional(),
    /**
     * Whether `.env` differs from what the generation a revert returns to,
     * the open update's starting one, recorded of it. Present only while the
     * update is open and that record can be read.
     */
    revertEnvironmentChanged: z.boolean().optional(),
    revertVariableNames: z
      .strictObject({
        added: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)),
        removed: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)),
      })
      .optional(),
  }),
  /**
   * One page of the store, in code-unit order of the backup names. Every
   * other field describes the whole store and is the same on every page.
   */
  "backup.list": z.strictObject({
    backups: z.array(backupInventoryEntry).max(OPS_MAX_BACKUP_INVENTORY_ENTRIES),
    /** The cursor of the next page: this page's last backup; null when no names follow. */
    nextCursor: backupIdSchema.nullable(),
    /**
     * Store entries with a name outside the backup-name pattern, other than
     * the store lock and import leftovers. A link, file or other entry with a
     * backup's name is listed among the backups as an `unsafe_entry` instead.
     * Counted up to the bound.
     */
    warningCount: z.number().int().min(0).max(BACKUP_STORE_MAX_ENTRIES),
    /** Extraction directories an interrupted import left; the next prune removes them. */
    importLeftovers: z
      .array(z.string().regex(/^\.import-[a-f0-9]{16}$/))
      .max(BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS),
    lastPrune: z
      .strictObject({
        at: backupTimestampSchema,
        ok: z.boolean(),
        problems: z.array(z.string().min(1).max(128)).max(BACKUP_PRUNE_MAX_PROBLEMS).optional(),
      })
      .nullable(),
    /** Maximum backup age in days, or null if the host setting is invalid. */
    retentionDays: z.number().int().min(1).max(36_500).nullable(),
    /**
     * The host's backup recipients. Empty when none are set and absent when
     * the file or the keys cannot be read.
     */
    recipients: backupRecipientsSchema.optional(),
    /**
     * Whether a restore test runs now. An integrity verification, which only
     * reads the backup's files, does not count.
     */
    verifying: z.boolean(),
    /**
     * The recorded restore tests, newest first, whichever backup each tested;
     * they outlive the backups they tested. Absent from an agent that runs
     * no restore test.
     */
    restoreTests: z.array(backupRestoreTestResult).max(BACKUP_RESTORE_TESTS_MAX).optional(),
    instanceId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .nullable(),
  }),
  /**
   * One read of the backup's portable file on `GET /v1/backup-streams/:streamId`,
   * authenticated by the API token and `capability`. `contentLength` is the
   * exact byte count encrypted to the host recipients. `manifestSha256` is
   * the digest of the manifest at the start of the decrypted file.
   */
  "backup.export.open": z.strictObject({
    streamId: z.uuid(),
    capability: z.string().max(8192),
    contentLength: z.number().int().min(0).safe(),
    encrypted: z.literal(true),
    recipients: backupRecipientsSchema.min(1),
    manifestSha256: backupSha256,
    manifest: backupExportManifestSchema,
  }),
  "system.diagnostics": z.strictObject({
    ok: z.boolean(),
    checks: diagnosticCheckDocumentSchema.shape.checks,
  }),
  "system.inspect": z.strictObject({
    dockerReachable: z.boolean(),
    composeReady: z.boolean(),
    maintenanceReady: z.boolean(),
    release: releaseInspectionSchema,
    services: z
      .array(
        z.strictObject({
          serviceId: systemCoreServiceId,
          containerState: serviceRuntimeState,
          pinnedImage: pinnedImageReference.optional(),
          runningImageId: dockerImageId.optional(),
          localImageId: dockerImageId.optional(),
          releaseMember: z.boolean(),
          state: z.enum(["current", "update_available", "not_running", "unknown"]),
        }),
      )
      .max(RELEASE_PINNED_SERVICE_IDS.length)
      .refine(
        (services) =>
          new Set(services.map((service) => service.serviceId)).size === services.length,
      ),
  }),
  "host.storage.inspect": storageStatusSchema,
  "postgis.capacity.inspect": z.strictObject({ availableBytes: z.number().int().nonnegative() }),
} as const satisfies Record<OpsOperationKind, z.ZodType>;

export type OpsResultFor<K extends OpsOperationKind> = z.infer<(typeof OPS_RESULT_SCHEMAS)[K]>;
export function parseOpsResult<K extends OpsOperationKind>(
  kind: K,
  value: unknown,
): OpsResultFor<K> {
  return OPS_RESULT_SCHEMAS[kind].parse(value) as OpsResultFor<K>;
}

// Older saved results can omit fields. Ignore additional keys but reject unknown enum values.
const receivedReleaseRootHold = ignoringUnknownKeys(releaseRootHoldSchema);
const receivedEngineHold = ignoringUnknownKeys(engineHoldSchema);
const receivedResultSchemas = {
  ...OPS_RESULT_SCHEMAS,
  "release.status": OPS_RESULT_SCHEMAS["release.status"].extend({
    /**
     * Information whose absence is the safe case: an entry this release cannot
     * read, such as one with a reason a later agent added, is left out rather
     * than refusing the whole status.
     */
    heldRoots: z
      .preprocess(
        (value) =>
          Array.isArray(value)
            ? value.filter((entry) => receivedReleaseRootHold.safeParse(entry).success)
            : value,
        z.array(releaseRootHoldSchema).max(64),
      )
      .optional(),
    /**
     * Information too: the guard decides from the volume, not from this list.
     * A hold a later agent describes with wider bounds is left out.
     */
    engineHolds: z
      .preprocess(
        (value) =>
          Array.isArray(value)
            ? value.filter((entry) => receivedEngineHold.safeParse(entry).success)
            : value,
        z.array(engineHoldSchema).max(64),
      )
      .optional(),
  }),
  "backup.list": OPS_RESULT_SCHEMAS["backup.list"].extend({
    restoreTests: z.array(receivedBackupRestoreTestResult).max(BACKUP_RESTORE_TESTS_MAX).optional(),
  }),
} as const satisfies Record<OpsOperationKind, z.ZodType>;
export const OPS_RECEIVED_RESULT_SCHEMAS = Object.fromEntries(
  Object.entries(receivedResultSchemas).map(([kind, schema]) => [
    kind,
    ignoringUnknownKeys(schema),
  ]),
) as typeof receivedResultSchemas;
export type ReceivedOpsResultFor<K extends OpsOperationKind> = z.output<
  (typeof OPS_RECEIVED_RESULT_SCHEMAS)[K]
>;
/** Reads a result the agent sent; see `OPS_RECEIVED_RESULT_SCHEMAS`. */
export function parseReceivedOpsResult<K extends OpsOperationKind>(
  kind: K,
  value: unknown,
): ReceivedOpsResultFor<K> {
  return OPS_RECEIVED_RESULT_SCHEMAS[kind].parse(value) as ReceivedOpsResultFor<K>;
}
export function parseBoundedReceivedOpsResult<K extends OpsOperationKind>(
  kind: K,
  value: unknown,
  maxBytes = OPS_KIND_POLICIES[kind].maxResultBytes,
): ReceivedOpsResultFor<K> {
  const parsed = parseReceivedOpsResult(kind, value);
  if (new TextEncoder().encode(JSON.stringify(parsed)).byteLength > maxBytes) {
    throw new Error("Operation result exceeds its byte budget");
  }
  return parsed;
}
export function parseBoundedOpsResult<K extends OpsOperationKind>(
  kind: K,
  value: unknown,
  maxBytes = OPS_KIND_POLICIES[kind].maxResultBytes,
): OpsResultFor<K> {
  const parsed = parseOpsResult(kind, value);
  if (new TextEncoder().encode(JSON.stringify(parsed)).byteLength > maxBytes) {
    throw new Error("Operation result exceeds its byte budget");
  }
  return parsed;
}

export type OpsJobState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "termination_pending"
  | "timed_out";
const jobState = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "termination_pending",
  "timed_out",
]);
const jobStatus = z.strictObject({
  version: z.literal(OPS_PROTOCOL_VERSION),
  admittedAt: z.number().int().nonnegative().safe(),
  deadlineAt: z.number().int().nonnegative().safe(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  diagnostics: processDiagnosticsSchema.optional(),
  failureResult: opsFailureResultSchema.optional(),
  operationId: operationIdSchema,
  operationKey: operationKeySchema,
  kind: operationKindSchema,
  resourceId: resourceIdSchema,
  state: jobState,
  submittedAt: timestampSchema,
  updatedAt: timestampSchema,
  // Set only when a cancellation request moved this job into
  // `termination_pending`. It survives into the terminal status so a caller can
  // prove that its own request caused containment, rather than inferring it
  // from a failure that had already happened.
  terminationRequestedAt: timestampSchema.optional(),
  result: z.unknown().optional(),
  errorClass: errorClass.optional(),
});
const receivedJobStatus = ignoringUnknownKeys(jobStatus);
export type OpsJobStatus = z.infer<typeof jobStatus>;
export function parseOpsJobStatus(input: unknown): OpsJobStatus {
  const status = receivedJobStatus.parse(input);
  if (status.deadlineAt <= status.admittedAt) throw new Error("Invalid execution identity");
  if (status.failureResult !== undefined && !["failed", "timed_out"].includes(status.state))
    throw new Error("Invalid failure evidence");
  if (
    status.failureResult &&
    new TextEncoder().encode(JSON.stringify(status.failureResult)).byteLength >
      OPS_KIND_POLICIES[status.kind].maxResultBytes
  )
    throw new Error("Failure evidence exceeds budget");
  if (status.state === "succeeded") {
    if (status.result === undefined || status.errorClass !== undefined)
      throw new Error("Invalid operation status");
    // The result as read, so a copy kept of this status and the result read
    // from it never differ by a key a later release added.
    return { ...status, result: parseBoundedReceivedOpsResult(status.kind, status.result) };
  }
  if (status.state === "failed" || status.state === "timed_out") {
    if (status.result !== undefined || status.errorClass === undefined)
      throw new Error("Invalid operation status");
  } else if (status.result !== undefined || status.errorClass !== undefined) {
    throw new Error("Invalid operation status");
  }
  return status;
}
/**
 * The message of a busy refusal caused by a target lease: it names the holding
 * operation, which is not secret to any caller, and where an operator looks.
 */
export function opsBusyHolderMessage(holder: {
  target: string;
  executor: string;
  operationKey: string;
  ownerKind: string;
  state: string;
}): string {
  return `Target ${holder.target} is busy: held by ${holder.executor} operation ${holder.operationKey} (${holder.ownerKind}, ${holder.state}). See \`openmapx control status\`.`;
}
