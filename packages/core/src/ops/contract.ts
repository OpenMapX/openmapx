import { BACKUP_FORMAT_VERSION } from "../services/backup-format";
import { backupLabelsSchema } from "../services/backup-labels";
import { backupRecipientsSchema } from "../services/backup-recipients";
import { RELEASE_PINNED_SERVICE_IDS } from "../services/core-service-ids";

import {
  RELEASE_REFUSAL_CODES,
  RELEASE_RELATIONS,
  STABLE_RELEASE_UNPUBLISHED_MESSAGE,
} from "../services/release-selection";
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
import { parseBusyHolder } from "./busy-holder";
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
import { type OpsSettlement, opsSettlementSchema } from "./journal-settlement";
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
export const OPS_MAX_EVENT_BATCH = 100;
export const OPS_MAX_FOLLOW_LOG_EVENTS = 2_000;
export const OPS_MAX_RESULT_BYTES = 1024 * 1024;
export const OPS_MAX_HTTP_RESPONSE_BYTES = OPS_MAX_RESULT_BYTES + 32 * 1024;
export const OPS_MAX_REQUEST_TTL_MS = 30_000;
export const OPS_MAX_CLOCK_SKEW_MS = 5_000;
export const OPS_MAX_BACKUP_ID_LENGTH = 128;
export const OPS_MAX_BACKUP_INVENTORY_ENTRIES = BACKUP_INVENTORY_MAX_ENTRIES;
/**
 * The bytes a `backup.list` page keeps free of entries for everything else it
 * carries: the store-wide fields and its cursor. The agent adds an entry only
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

export type OpsRole = "api" | "data-manager";
export type OpsExecutionMode = "sync" | "async";

export interface OpsKindPolicy {
  role: OpsRole;
  execution: OpsExecutionMode;
  timeoutMs: number;
  maxResultBytes: number;
  emitsEvents: boolean;
}

const sync = (role: OpsRole, timeoutMs: number, maxResultBytes = 64 * 1024): OpsKindPolicy => ({
  role,
  execution: "sync",
  timeoutMs,
  maxResultBytes,
  emitsEvents: false,
});
const asyncEffect = (
  role: OpsRole,
  timeoutMs: number,
  maxResultBytes = 64 * 1024,
  emitsEvents = true,
): OpsKindPolicy => ({ role, execution: "async", timeoutMs, maxResultBytes, emitsEvents });

export const OPS_KIND_POLICIES = {
  "docker.status": sync("api", 5_000),
  "stack.status": sync("api", 15_000, 256 * 1024),
  "services.inspect": sync("api", 15_000, 512 * 1024),
  // `docker stats --no-stream` samples for about two seconds before it answers.
  "configuration.sources.inspect": sync("api", 15_000, 128 * 1024),
  "services.stats": sync("api", 20_000, 64 * 1024),
  "service.logs": sync("api", 30_000, 1024 * 1024),
  "service.logs.follow": asyncEffect("api", 15 * 60_000, 64 * 1024),
  // Checking for a release and reading updates. Downloading, applying,
  // finishing and reverting a release are the host operator's CLI commands.
  "release.resolve": asyncEffect("api", 2 * 60_000),
  "release.inspect": sync("api", 30_000, 256 * 1024),
  "release.status": sync("api", 15_000, 256 * 1024),
  // A full store of backups with their components and labels; never lowered.
  "backup.list": sync("api", 30_000, OPS_MAX_RESULT_BYTES),
  // A large instance's dump and archives take hours. Only the host operator's
  // CLI restores a backup; the agent never does.
  // Opens the stream and returns; the bytes travel on the stream route.
  "backup.export.open": sync("api", 30_000),
  // Up to 1,024 checks of 500 characters each; never lowered.
  "system.diagnostics": asyncEffect("api", 10 * 60_000, 1024 * 1024),
  "system.inspect": sync("api", 30_000, 256 * 1024),
  "host.storage.inspect": sync("api", 15_000, 16 * 1024),
  "postgis.capacity.inspect": sync("data-manager", 30_000),
} as const satisfies Record<OpsOperationKind, OpsKindPolicy>;

/** Read streams/diagnostics do not acquire control-root authority or a retention dependency. */
export function opsKindRequiresControlAuthority(kind: OpsOperationKind): boolean {
  return (
    OPS_KIND_POLICIES[kind].execution === "async" &&
    !["service.logs.follow", "system.diagnostics"].includes(kind)
  );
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
const requestIdSchema = z.string().regex(/^ops1_[A-Za-z0-9_-]{16,64}$/);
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
const opsRequestSchema = z.strictObject({
  version: z.literal(OPS_PROTOCOL_VERSION),
  requestId: requestIdSchema,
  operationKey: operationKeySchema,
  issuedAt: timestampSchema,
  expiresAt: timestampSchema,
  operation: opsOperationSchema,
  execution: z
    .strictObject({ requestedDeadlineAt: z.number().int().nonnegative().safe() })
    .optional(),
});
export type OpsRequest = z.infer<typeof opsRequestSchema>;

export function authorizeOpsOperation(role: OpsRole, kind: OpsOperationKind): boolean {
  // Decode retained historical records, but never admit a new remote file writer.
  return OPS_KIND_POLICIES[kind].role === role;
}

export type OpsErrorClass =
  | "authentication"
  | "authorization"
  | "validation"
  | "replay"
  | "stale"
  | "future"
  | "timeout"
  | "busy"
  | "conflict"
  | "not_found"
  | "not_wired"
  | "recovery_required"
  | "host_update_required"
  | "configuration_prerequisite"
  | "unsupported_peer"
  | "other_release"
  | "release_state_epoch"
  | "release_refused"
  | "release_unpublished"
  | "runtime";
export const OPS_PUBLIC_ERROR_MESSAGES: Record<OpsErrorClass, string> = {
  authentication: "Request authentication failed",
  authorization: "Operation is not permitted",
  validation: "Request validation failed",
  replay: "Request was already used",
  stale: "Request has expired",
  future: "Request timestamp is invalid",
  timeout: "Operation timed out",
  busy: "Operations service is busy",
  conflict: "Operation key conflicts with an existing operation",
  configuration_prerequisite:
    "Apply or update Data Manager before changing instance configuration.",
  not_found: "Operation was not found",
  not_wired: "Operation is not available",
  recovery_required: "Operation requires an explicit retry",
  host_update_required:
    "Host update required: the operations agent or its backup helper could not be verified or updated. Inspect Activity and host diagnostics, then follow the upgrading guide to resolve the prerequisite. Retrying the candidate through the CLI does not repair the host. Preserve the current release selection.",
  unsupported_peer:
    "The operations agent and its caller use different protocol versions. Run both from the same release.",
  other_release:
    "Another release recorded this operation in a form this release cannot read. Its outcome is unknown here; inspect the host before retrying with a new operation.",
  release_state_epoch:
    "This release uses another installation state epoch and cannot be applied in place. Follow its release notes to install it fresh.",
  release_refused:
    "This release cannot be applied to the instance. The Updates page names the reason.",
  release_unpublished: STABLE_RELEASE_UNPUBLISHED_MESSAGE,
  runtime: "Operation failed",
};
export class OpsContractError extends Error {
  constructor(
    readonly errorClass: Extract<OpsErrorClass, "authorization" | "validation">,
    message: string,
  ) {
    super(message);
    this.name = "OpsContractError";
  }
}

export function parseOpsRequest(input: unknown, options: { role: OpsRole }): OpsRequest {
  const rawOperation =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as { operation?: unknown }).operation
      : undefined;
  const rawKind =
    rawOperation && typeof rawOperation === "object" && !Array.isArray(rawOperation)
      ? (rawOperation as { kind?: unknown }).kind
      : undefined;
  const recognizedKind = operationKindSchema.safeParse(rawKind);
  if (recognizedKind.success && !authorizeOpsOperation(options.role, recognizedKind.data))
    throw new OpsContractError("authorization", "Operation is not permitted for this role");
  const parsed = opsRequestSchema.safeParse(input);
  if (!parsed.success) throw new OpsContractError("validation", "Invalid operations request");
  return parsed.data;
}

type PolicyResult = boolean | Promise<boolean>;
export interface OpsResourcePolicy {
  allowGlobal?: (kind: OpsOperationKind) => PolicyResult;
  allowService?: (kind: OpsOperationKind, serviceId: string) => PolicyResult;
  allowBackup?: (kind: "backup.export.open", backupId: string) => PolicyResult;
}
async function allowed(value: PolicyResult | undefined): Promise<boolean> {
  return value === undefined ? false : await value;
}

export async function authorizeOpsResources(
  operation: OpsOperation,
  policy: OpsResourcePolicy = {},
): Promise<boolean> {
  if ("serviceId" in operation) {
    if (!(await allowed(policy.allowService?.(operation.kind, operation.serviceId)))) return false;
  }
  switch (operation.kind) {
    case "backup.export.open":
      return allowed(policy.allowBackup?.(operation.kind, operation.backupId));
    default:
      return "serviceId" in operation ? true : allowed(policy.allowGlobal?.(operation.kind));
  }
}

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

/**
 * Results as a caller of the agent reads them. A field a release adds to a
 * result must not make the other release's reader fail: during an update the
 * new API talks to the old agent, which is replaced last; after a rollback the
 * old API talks to the newer agent until that agent is replaced too.
 *
 * - A field this release added and an older agent does not send: the agent
 *   still validates what it sends with `OPS_RESULT_SCHEMAS`, so it always sends
 *   it; only a reader accepts its absence, and then reads a value that grants
 *   nothing. A missing `missingHostPaths` stays absent: the agent did not look,
 *   which is not the same as every path existing.
 * - A key a later release added: every object of every result drops keys it
 *   does not declare, so the key is never read and cannot widen anything. A new
 *   value of a closed set (an enum) is still refused, so a later release that
 *   needs one adds a new field instead, or makes the field optional.
 *
 * The same holds for the job status, the admission, the event pages and the
 * failure evidence (`OPS_RECEIVED_STATUS_SCHEMAS`, `receivedOpsFailureResultSchema`).
 *
 * The rule for every later release: a refusal, denial or restriction is never
 * moved into a new field while the old field still reads as permissive, because
 * an older reader does not see the new field. It reuses the existing field, or a
 * new value of a closed set, which an older reader refuses. A new field only
 * adds information whose absence reads as the safer case.
 *
 * The agent's own output check and its journal keep the strict schemas.
 */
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
const errorClass = z.enum(
  Object.keys(OPS_PUBLIC_ERROR_MESSAGES) as [OpsErrorClass, ...OpsErrorClass[]],
);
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
type OpsJobStatusBase<K extends OpsOperationKind> = Omit<
  OpsJobStatus,
  "kind" | "state" | "result" | "errorClass"
> & { kind: K };
export type OpsJobStatusFor<K extends OpsOperationKind> =
  | (OpsJobStatusBase<K> & {
      state: "queued" | "running" | "termination_pending";
      result?: never;
      errorClass?: never;
    })
  | (OpsJobStatusBase<K> & {
      state: "succeeded";
      result: ReceivedOpsResultFor<K>;
      errorClass?: never;
    })
  | (OpsJobStatusBase<K> & {
      state: "failed" | "timed_out";
      result?: never;
      errorClass: OpsErrorClass;
    });
export function parseOpsJobStatusForKind<K extends OpsOperationKind>(
  kind: K,
  input: unknown,
  options: { operationId?: string } = {},
): OpsJobStatusFor<K> {
  const status = parseOpsJobStatus(input);
  if (status.kind !== kind) throw new Error("Operation status kind mismatch");
  if (options.operationId !== undefined && status.operationId !== options.operationId) {
    throw new Error("Operation status ID mismatch");
  }
  return {
    ...status,
    ...(status.result === undefined
      ? {}
      : { result: parseBoundedReceivedOpsResult(kind, status.result) }),
  } as OpsJobStatusFor<K>;
}
const stateEvent = z.strictObject({
  cursor: z.number().int().positive(),
  type: z.literal("state"),
  state: jobState,
});
const logEvent = z.strictObject({
  cursor: z.number().int().positive(),
  type: z.literal("log"),
  stream: z.enum(["stdout", "stderr"]),
  message: z
    .string()
    .refine((value) => new TextEncoder().encode(value).byteLength <= OPS_MAX_EVENT_MESSAGE_BYTES),
});
const eventBatch = z.strictObject({
  version: z.literal(1),
  operationId: operationIdSchema,
  nextCursor: z.number().int().nonnegative(),
  terminal: z.boolean(),
  truncated: z.boolean(),
  events: z.array(z.discriminatedUnion("type", [stateEvent, logEvent])).max(OPS_MAX_EVENT_BATCH),
});
const receivedEventBatch = ignoringUnknownKeys(eventBatch);
export type OpsEventBatch = z.infer<typeof eventBatch>;
export function parseOpsEventBatch(
  input: unknown,
  options: { operationId?: string; after?: number } = {},
): OpsEventBatch {
  const batch = receivedEventBatch.parse(input);
  if (options.operationId !== undefined && batch.operationId !== options.operationId) {
    throw new Error("Operation event ID mismatch");
  }
  const after = options.after ?? 0;
  let cursor = after;
  for (const [index, event] of batch.events.entries()) {
    const initialTruncatedGap = index === 0 && batch.truncated && event.cursor > cursor + 1;
    if (event.cursor !== cursor + 1 && !initialTruncatedGap) {
      throw new Error("Operation event cursors are invalid");
    }
    cursor = event.cursor;
  }
  if (batch.nextCursor !== cursor) throw new Error("Operation next cursor is invalid");
  return batch;
}

export interface OpsAdmission {
  version: typeof OPS_PROTOCOL_VERSION;
  admittedAt: number;
  deadlineAt: number;
  fingerprint: string;
  execution: "async";
  operationId: string;
  operationKey: string;
  kind: OpsOperationKind;
  state: OpsJobState;
}
const admission = z
  .strictObject({
    version: z.literal(OPS_PROTOCOL_VERSION),
    execution: z.literal("async"),
    operationId: operationIdSchema,
    operationKey: operationKeySchema,
    kind: operationKindSchema,
    state: jobState,
    admittedAt: z.number().int().nonnegative().safe(),
    deadlineAt: z.number().int().nonnegative().safe(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine((value) => value.deadlineAt > value.admittedAt);
const receivedAdmission = ignoringUnknownKeys(admission);
export function parseOpsAdmission(input: unknown): OpsAdmission {
  return receivedAdmission.parse(input);
}
/**
 * The envelopes of an asynchronous operation as the agent forms them, and as a
 * caller reads them: unknown keys dropped, for the reasons given at
 * `OPS_RECEIVED_RESULT_SCHEMAS`. The protocol version stays a literal, so an
 * incompatible envelope is still a protocol change.
 */
export const OPS_STATUS_SCHEMAS = { jobStatus, admission, eventBatch } as const;
export const OPS_RECEIVED_STATUS_SCHEMAS = {
  jobStatus: receivedJobStatus,
  admission: receivedAdmission,
  eventBatch: receivedEventBatch,
} as const;
export interface OpsSyncResult<K extends OpsOperationKind = OpsOperationKind> {
  execution: "sync";
  kind: K;
  value: ReceivedOpsResultFor<K>;
}
export type OpsSubmitResult<K extends OpsOperationKind = OpsOperationKind> =
  | OpsAdmission
  | OpsSyncResult<K>;
export interface OpsSuccessEnvelope<TResult = unknown> {
  version: 1;
  requestId: string;
  ok: true;
  result: TResult;
}
export interface OpsErrorEnvelope {
  version: 1;
  requestId: string;
  ok: false;
  /** An `other_release` refusal of a finished row carries the row's settlement. */
  error: { class: OpsErrorClass; message: string; settlement?: OpsSettlement };
}
export type OpsResponseEnvelope<TResult = unknown> = OpsSuccessEnvelope<TResult> | OpsErrorEnvelope;

const MAX_OFFERED_PROTOCOL_VERSIONS = 16;
const successEnvelope = z.strictObject({
  version: z.literal(OPS_PROTOCOL_VERSION),
  requestId: z.string(),
  ok: z.literal(true),
  result: z.unknown(),
});
// The settlement is checked whole with its own schema, whose shape never
// changes; the error object only says where it may appear. A settlement on any
// class but `other_release` is a known combination and stays refused.
//
// The class is what a caller acts on. The message is text for a person: the
// agent sends the fixed text of the class, or the holder of a busy target, and
// its own output is held to that. A caller reads the class of any message, so
// a later agent that words a refusal differently is still understood.
const receivedErrorObject = z
  .strictObject({
    class: errorClass,
    message: z.string(),
    settlement: z.unknown().optional(),
  })
  .refine(
    (error) =>
      error.settlement === undefined ||
      (error.class === "other_release" && opsSettlementSchema.safeParse(error.settlement).success),
  );
const errorObject = receivedErrorObject.refine(
  (error) =>
    error.message === OPS_PUBLIC_ERROR_MESSAGES[error.class] ||
    (error.class === "busy" && isOpsBusyHolderMessage(error.message)),
);
const errorEnvelopeOf = <T extends z.ZodType>(error: T) =>
  z.strictObject({
    version: z.literal(OPS_PROTOCOL_VERSION),
    requestId: z.string(),
    ok: z.literal(false),
    error,
  });
const errorEnvelope = errorEnvelopeOf(errorObject);
const protocolOffer = z.strictObject({
  versions: z.array(z.number().int().safe()).min(1).max(MAX_OFFERED_PROTOCOL_VERSIONS),
});
/**
 * The answer envelopes and the `/v1/protocol` offer as the agent forms them,
 * and as a caller reads them: unknown keys dropped, for the reasons given at
 * `OPS_RECEIVED_RESULT_SCHEMAS`. A later agent may offer several protocol
 * versions; a caller accepts the offer when it includes the version it speaks,
 * and the agent answers each request in the version the request names: the
 * `version` of an operation request, or the `x-ops-protocol-version` header.
 * An offer without that version still means the host needs an update.
 */
export const OPS_ENVELOPE_SCHEMAS = { successEnvelope, errorEnvelope, protocolOffer } as const;
export const OPS_RECEIVED_ENVELOPE_SCHEMAS = {
  successEnvelope: ignoringUnknownKeys(successEnvelope),
  errorEnvelope: ignoringUnknownKeys(errorEnvelopeOf(receivedErrorObject)),
  protocolOffer: ignoringUnknownKeys(protocolOffer),
} as const;
export function opsSuccess<TResult>(
  requestId: string,
  result: TResult,
): OpsSuccessEnvelope<TResult> {
  return { version: 1, requestId, ok: true, result };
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
/** Whether `message` is a holder message a busy error may carry instead of the fixed text. */
export function isOpsBusyHolderMessage(message: unknown): message is string {
  return parseBusyHolder(message) !== undefined;
}

export function redactedOpsError(
  requestId: string,
  errorClassValue: OpsErrorClass,
  cause?: unknown,
): OpsErrorEnvelope {
  const holder = (cause as { busyHolder?: unknown } | undefined)?.busyHolder;
  const settlement =
    errorClassValue === "other_release"
      ? opsSettlementSchema.safeParse((cause as { settlement?: unknown } | undefined)?.settlement)
      : undefined;
  return {
    version: 1,
    requestId,
    ok: false,
    error: {
      class: errorClassValue,
      message:
        errorClassValue === "busy" && isOpsBusyHolderMessage(holder)
          ? holder
          : OPS_PUBLIC_ERROR_MESSAGES[errorClassValue],
      ...(settlement?.success ? { settlement: settlement.data } : {}),
    },
  };
}

export function opsResourceId(operation: OpsOperation): string {
  if ("serviceId" in operation) return operation.serviceId;
  if ("backupId" in operation && operation.backupId) return operation.backupId;
  return operation.kind;
}
