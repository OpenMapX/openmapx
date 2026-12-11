import z from "zod/v4";
import type { ReleaseOutcome } from "../../../ops/release-helper-records";
import { engineHoldSchema, releaseRootHoldSchema } from "../../../ops/release-holds";
import { RELEASE_REFUSAL_CODES, RELEASE_RELATIONS } from "../../../services/release-selection";
import { storageStatusSchema, unavailableSchema } from "../../../storage/storage-schema";
import {
  type AdminOperation,
  adminBytes,
  adminCommonResponses,
  adminJson,
  httpErrorSchema,
} from "../admin";
import {
  adminServiceAcceptedSchema,
  adminServiceEmptyMutationSchema,
  adminServiceIdempotencyHeadersSchema,
} from "./common";

export const ADMIN_SYSTEM_UPDATE_CONFIRMATION = "UPDATE OPENMAPX";
export const adminSystemDiagnosticsInputSchema = z.strictObject({
  report: z.boolean().default(false),
});
export const adminDiagnosticsDownloadHeadersSchema = z.object({
  "content-disposition": z
    .string()
    .regex(/^attachment; filename="openmapx-diagnostics-\d{8}T\d{6}Z\.json"$/),
  "cache-control": z.literal("no-store"),
  "x-content-type-options": z.literal("nosniff"),
});
const releaseIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const adminSystemDeploymentSchema = z.strictObject({
  dockerAvailable: z.boolean(),
  composeRendered: z.boolean(),
  hostControlConfigured: z.boolean(),
  maintenanceReady: z.boolean(),
});
export const adminSystemImageSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  containerState: z.string(),
  runningImageId: z.string().nullable(),
  localImageId: z.string().nullable(),
  updateAvailable: z.boolean(),
  releaseMember: z.boolean(),
  status: z.enum(["up-to-date", "update-available", "not-running", "unknown"]),
});
const isoTimeSchema = z.iso.datetime({ offset: true });
/** The outcomes of an update, as `release.status` reports them. */
export const ADMIN_SYSTEM_UPDATE_OUTCOMES = [
  "committed",
  "contained",
  "rolled_back",
  "partial",
  "reverted",
  "unknown",
] as const satisfies readonly ReleaseOutcome[];
/**
 * The newest recorded update. `outcome` and `phase` are null before its
 * helper wrote progress; `open` means finishing it or returning to
 * `fromRelease` is the only way on. `backup` is the pre-update backup the
 * return restores; its `createdAt` is null when the backup list could not be
 * read or no longer holds it.
 */
export const adminSystemUpdateSchema = z.strictObject({
  updateId: z.uuid(),
  fromRelease: z.string().max(128),
  toRelease: z.string().max(128),
  outcome: z.enum(ADMIN_SYSTEM_UPDATE_OUTCOMES).nullable(),
  phase: z.string().max(64).nullable(),
  open: z.boolean(),
  failedService: z.string().max(128).nullable(),
  message: z.string().max(1024).nullable(),
  backup: z
    .strictObject({ name: z.string().max(128), createdAt: isoTimeSchema.nullable() })
    .nullable(),
});
/**
 * The scheduled update check. `outcome` is `checking` while an attempt runs;
 * `error` is the error of the last finished attempt, kept while a later one
 * runs, so it is the last failure rather than the running check's.
 */
export const adminSystemUpdateCheckSchema = z.strictObject({
  at: isoTimeSchema,
  outcome: z.enum(["succeeded", "failed", "checking"]),
  lastSuccessAt: isoTimeSchema.nullable(),
  error: z.string().max(1000).nullable(),
});
export const adminSystemStatusSchema = z.strictObject({
  deployment: adminSystemDeploymentSchema,
  images: z.array(adminSystemImageSchema),
  /**
   * Null when no update was recorded; see `lastUpdateUnreadable`. This and the
   * other update fields are always sent; they are optional so that a host CLI
   * of a newer release can still read the status of the API it updates.
   */
  update: adminSystemUpdateSchema.nullable().optional(),
  /** Present, with `update` null, when the agent did not say: unknown, not "no update". */
  lastUpdateUnreadable: z.literal(true).optional(),
  /** Finish or revert roots the agent keeps held because their state cannot be read. */
  heldRoots: z.array(releaseRootHoldSchema).max(64).optional(),
  /** Services the PostgreSQL major guard keeps at an earlier image. */
  engineHolds: z.array(engineHoldSchema).max(64).optional(),
  /** How many services differ from the current configuration; null when unknown. */
  drift: z.strictObject({ count: z.number().int().nonnegative() }).nullable().optional(),
  /** Whether `.env` changed since the last apply; false when the agent does not say. */
  environmentChanged: z.boolean().optional(),
  /**
   * Whether `.env` differs from what the generation a return to the open
   * update's previous release starts with recorded of it; null when no update
   * is open or the agent could not compare them.
   */
  revertEnvironmentChanged: z.boolean().nullable().optional(),
  revertVariableNames: z
    .strictObject({
      added: z.array(z.string()),
      removed: z.array(z.string()),
    })
    .optional(),
  /** Null before the first scheduled check; see `lastCheckUnreadable`. */
  lastCheck: adminSystemUpdateCheckSchema.nullable().optional(),
  /** Present, with `lastCheck` null, when the check's record could not be read. */
  lastCheckUnreadable: z.literal(true).optional(),
  /** When the next scheduled check is due; null when automatic checks are off or unknown. */
  nextCheckAt: isoTimeSchema.nullable().optional(),
  release: z.strictObject({
    configuredSelector: z.string().optional(),
    /** The release the applied configuration pins, which the services run. */
    currentReleaseId: z.string().optional(),
    availableReleaseId: z.string().optional(),
    currentVersion: z.string().optional(),
    availableVersion: z.string().optional(),
    availableDigest: digestSchema.optional(),
    checkedSelector: z.string().max(128).optional(),
    checkedAt: z.iso.datetime({ offset: true }).optional(),
    currentSequence: z.number().int().positive().safe().optional(),
    availableSequence: z.number().int().positive().safe().optional(),
    relation: z.enum(RELEASE_RELATIONS).optional(),
    /**
     * Information for the Updates page only; enforcement is the agent's
     * `release_refused` at `release.images.pull` and at prepare.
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
    availableCreatedAt: z.iso.datetime({ offset: true }).optional(),
    availableSourceRevision: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
    currentSourceRevision: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
    /** When the running release was built. */
    currentCreatedAt: isoTimeSchema.optional(),
    currentImagesBytes: z.number().int().nonnegative().safe().optional(),
    /**
     * The checked release's extension protocols. Absent when it publishes
     * none, as a channel build does: whether it can run the installed
     * extensions is then unknown.
     */
    availableExtensionProtocols: z
      .strictObject({ platform: z.string(), webPlatform: z.string() })
      .optional(),
    /**
     * Installed extensions, or components of them, the checked release cannot
     * run; disabled after the update. `kind` "extension" is the extension's own
     * manifest.
     */
    availableIncompatibleExtensions: z
      .array(
        z.strictObject({
          extensionId: z.string().nullable(),
          kind: z.enum(["extension", "service", "integration"]),
          id: z.string(),
          reason: z.enum(["platform", "webPlatform"]),
          required: z.string(),
        }),
      )
      .optional(),
  }),
});
export const adminSystemUpdateInputSchema = z.strictObject({
  confirmation: z.literal(ADMIN_SYSTEM_UPDATE_CONFIRMATION),
  createBackup: z.boolean().optional(),
  releaseId: releaseIdSchema,
  expectedDigest: digestSchema,
});
export const ADMIN_SYSTEM_REVERT_CONFIRMATION = "REVERT OPENMAPX";
/** Finishes the open update this id names. */
export const adminSystemUpdateFinishInputSchema = z.strictObject({ updateId: z.uuid() });
/** Returns to the release before the open update this id names, restoring the update's backup. */
export const adminSystemRevertInputSchema = z.strictObject({
  updateId: z.uuid(),
  confirmation: z.literal(ADMIN_SYSTEM_REVERT_CONFIRMATION),
});
/** An active maintenance job (named when known) or host maintenance being unavailable. */
export const adminSystemConflictSchema = z.union([
  z.strictObject({ error: z.string(), jobId: z.string().optional() }),
  z.strictObject({ error: z.string(), deployment: adminSystemDeploymentSchema }),
]);
const maintenanceResponses = {
  200: adminJson(adminServiceAcceptedSchema),
  409: adminJson(adminSystemConflictSchema),
  ...adminCommonResponses,
};

export const systemAdminOperations = {
  downloadAdminDiagnosticsReport: {
    method: "GET",
    path: "/api/admin/system/diagnostics/:jobId/report",
    auth: "admin",
    request: { params: z.strictObject({ jobId: z.uuid() }) },
    responses: {
      ...adminCommonResponses,
      200: adminBytes("application/json", adminDiagnosticsDownloadHeadersSchema, true),
      404: adminJson(httpErrorSchema),
    },
  },
  getAdminSystemStatus: {
    method: "GET",
    path: "/api/admin/system",
    auth: "admin",
    responses: { 200: adminJson(adminSystemStatusSchema), ...adminCommonResponses },
  },
  getAdminSystemStorage: {
    method: "GET",
    path: "/api/admin/system/storage",
    auth: "admin",
    responses: {
      200: adminJson(storageStatusSchema),
      503: adminJson(unavailableSchema),
      ...adminCommonResponses,
    },
  },
  checkAdminSystemUpdates: {
    method: "POST",
    path: "/api/admin/system/updates/check",
    auth: "admin",
    request: { body: adminServiceEmptyMutationSchema },
    responses: maintenanceResponses,
  },
  /** With an Idempotency-Key, the same administrator, key and body answer with
   * the job the first request started; the key with another body is refused. */
  applyAdminSystemUpdate: {
    method: "POST",
    path: "/api/admin/system/updates/apply",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema.partial(),
      body: adminSystemUpdateInputSchema,
    },
    responses: maintenanceResponses,
  },
  finishAdminSystemUpdate: {
    method: "POST",
    path: "/api/admin/system/updates/finish",
    auth: "admin",
    request: { body: adminSystemUpdateFinishInputSchema },
    responses: maintenanceResponses,
  },
  revertAdminSystemUpdate: {
    method: "POST",
    path: "/api/admin/system/updates/revert",
    auth: "admin",
    request: { body: adminSystemRevertInputSchema },
    responses: maintenanceResponses,
  },
  /** Recreates the services whose container drifted from the current configuration. */
  convergeAdminSystem: {
    method: "POST",
    path: "/api/admin/system/converge",
    auth: "admin",
    request: { body: adminServiceEmptyMutationSchema },
    responses: maintenanceResponses,
  },
  runAdminSystemDiagnostics: {
    method: "POST",
    path: "/api/admin/system/diagnostics",
    auth: "admin",
    request: { body: adminSystemDiagnosticsInputSchema.optional() },
    responses: maintenanceResponses,
  },
} as const satisfies Record<string, AdminOperation>;

export type AdminSystemStatus = z.infer<typeof adminSystemStatusSchema>;
export type AdminSystemImage = z.infer<typeof adminSystemImageSchema>;
export type AdminSystemUpdate = z.infer<typeof adminSystemUpdateSchema>;
