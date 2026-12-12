import {
  canonicalExtensionLocator,
  extensionLocatorSchema,
} from "@openmapx/extension-contracts/extension";
import {
  approvedGrantsSchema,
  DATABASE_ROLE_NAME_PATTERN,
  DATABASE_SCHEMA_NAME_PATTERN,
  grantIdSchema,
  HOST_PATH_MAX_LENGTH,
  HOST_PATH_PATTERN,
  MAX_GRANTS_PER_SERVICE,
} from "@openmapx/extension-contracts/grants";
import {
  MAX_DATABASE_ROLE_SCHEMAS,
  serviceImageReferenceSchema,
} from "@openmapx/extension-contracts/service";
import {
  catalogProposalInputSchema,
  catalogProposalSchema,
  catalogProposalSummarySchema,
} from "../catalog-pins/proposal-schemas";
import { catalogRuntimeInputsSchema } from "../catalog-pins/review-schemas";
import { catalogPinSetSchema } from "../catalog-pins/schemas";
import { BACKUP_FORMAT_VERSION } from "../services/backup-format";
import { backupLabelsSchema } from "../services/backup-labels";
import { backupRecipientsSchema } from "../services/backup-recipients";
import { CORE_RESTART_SERVICE_IDS, RELEASE_PINNED_SERVICE_IDS } from "../services/core-service-ids";
import { MAX_RECORDED_FILES } from "../services/integration-records";
import { platformConfigurationSchema } from "../services/platform-configuration";
import {
  RELEASE_REFUSAL_CODES,
  RELEASE_RELATIONS,
  STABLE_RELEASE_UNPUBLISHED_MESSAGE,
} from "../services/release-selection";
import { MAX_STACK_SERVICES } from "../services/service-limits";
import { storageStatusSchema } from "../storage/storage-schema";
import {
  artifactTransferOperationSchemas,
  artifactTransferResultSchemas,
} from "./artifact-transfer";
import {
  BACKUP_INVENTORY_MAX_ENTRIES,
  BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS,
  BACKUP_PRUNE_MAX_PROBLEMS,
  BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH,
  BACKUP_RESTORE_TEST_REASONS,
  BACKUP_RESTORE_TESTS_MAX,
  BACKUP_STORE_MAX_ENTRIES,
  backupPrunePreviewSchema,
  backupPruneProofSchema,
  backupPruneResultSchema,
  backupTimestampSchema,
  receivedBackupRestoreTestReasonSchema,
  receivedBackupRestoreTestSkipSchema,
} from "./backup-prune";
import { parseBusyHolder } from "./busy-holder";
import {
  configurationGenerationRevisionSchema,
  configurationHardlinksApplyOperationSchema,
  integrationConfigApplyOperationSchema,
  serviceConfigApplyOperationSchema,
  serviceIdSchema,
  serviceRecreateIsolatedOperationSchema,
  serviceRecreateOperationSchema,
  serviceSelectionApplyOperationSchema,
  stableIdSchema,
  stackRenderOperationSchema,
  vaultApplyOperationSchema,
} from "./configuration-operation-records";
import { preparedConfigurationRecordSchema } from "./configuration-preparation-records";
import {
  CONFIGURATION_RELEASE_IMAGE_NAMES,
  configurationReleaseSelectionSchema,
} from "./configuration-release-downloads";
import {
  configurationApplyResultSchema,
  missingServiceSettingsSchema,
} from "./configuration-result-records";
import { dataInspectionResultSchema } from "./data-inventory-records";
import {
  DIAGNOSTIC_CHECK_ID_PATTERN,
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  DIAGNOSTIC_CHECKS_MAX,
  type DiagnosticCheck,
  diagnosticCheckDocumentSchema,
  diagnosticCheckSchema,
} from "./diagnostic-checks";
import { ignoringUnknownKeys } from "./ignore-unknown-keys";
import { dataWorkflowReceiptSchema } from "./job-evidence";
import { type OpsSettlement, opsSettlementSchema } from "./journal-settlement";
import { leaseOperationSchemas, leaseResultSchemas } from "./lease-records";
import {
  RELEASE_MAINTENANCE_BUDGET_MS,
  releasePlanRecordSchema,
  releaseProgressStatusSchema,
  releaseUpdateStatusSchema,
} from "./release-helper-records";
import { engineHoldSchema, releaseRootHoldSchema } from "./release-holds";
import {
  standaloneIntegrationOperationSchemas,
  standaloneIntegrationResultSchemas,
} from "./standalone-integrations";
import {
  configurationPayloadDigest,
  parseTrustedConfigurationPayload,
  trustedConfigurationPayloadSchema,
} from "./trusted-config";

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
import {
  pairedPinApprovalInputSchema,
  pairedPinApprovalResultSchema,
} from "./catalog-pin-approval";
import {
  configurationMaintenanceApplySchema,
  configurationMaintenanceInspectSchema,
  configurationMaintenancePrepareSchema,
  configurationMaintenanceSettleSchema,
} from "./configuration-maintenance";
import {
  maintenanceRecordSchema,
  maintenanceStepOutcomeSchema,
} from "./configuration-maintenance-record";
import {
  configurationHardlinksPreviewSchema,
  configurationSourcesInspectionSchema,
  coordinatorModeSchema,
} from "./configuration-preparation-records";
import { opsFailureResultSchema, processDiagnosticsSchema } from "./job-evidence";
import { servicePullOperationSchema, servicePullResultSchema } from "./service-operation-records";
import { hardlinkApplySummarySchema, serviceActionsSchema } from "./service-results";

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
  "integration.inventory",
  "integration.inspectOwnership",
  "integration.remove",
  "integration.inspectInstall",
  "integration.install",
  "integration.settle",
  "artifactTransfer.create",
  "artifactTransfer.validate",
  "artifactTransfer.previewImport",
  "artifactTransfer.export",
  "artifactTransfer.capabilities",
  "artifactTransfer.import",
  "artifactTransfer.list",
  "artifactTransfer.inspect",
  "artifactTransfer.delete",
  "artifactTransfer.claim",
  "artifactTransfer.inspectClaim",
  "artifactTransfer.settle",
  "docker.status",
  "stack.status",
  "services.inspect",
  "services.stats",
  "stack.render",
  "configuration.inspect",
  "configuration.hardlinks.inspect",
  "configuration.sources.inspect",
  "configuration.hardlinks.preview",
  "configuration.hardlinks.apply",
  "configurationMaintenance.prepare",
  "configurationMaintenance.inspect",
  "configurationMaintenance.apply",
  "configurationMaintenance.settle",
  "configuration.failure.inspect",
  "configuration.candidate.retain",
  "configuration.candidate.read",
  "configuration.candidate.discard",
  "stack.start",
  "stack.stop",
  "service.start",
  "service.stop",
  "service.restart",
  "coreService.restart",
  "service.recreate",
  "service.recreateIsolated",
  "service.pull",
  "service.image.stage",
  "service.remove",
  "service.update",
  "service.build",
  "services.buildAll",
  "service.logs",
  "service.logs.follow",
  "dawarich.provisioning.inspect",
  "release.resolve",
  "release.images.pull",
  "release.inspect",
  "release.clear",
  "release.status",
  "release.finish",
  "release.revert",
  "backup.list",
  "backup.create",
  "backup.restore",
  "backup.delete",
  "backup.prune.preview",
  "backup.prune",
  "backup.verify",
  "backup.export.open",
  "system.diagnostics",
  "system.inspect",
  "host.storage.inspect",
  "serviceRepository.inspect",
  "serviceRepository.publish",
  "serviceRepository.settle",
  "serviceRepository.remove",
  "communityServices.inspect",
  "extensionDatabase.provision",
  "extensionDatabase.remove",
  "extensionVolumes.inspect",
  "extensionVolumes.remove",
  "extensionNetworks.remove",
  "catalogIntegration.inspect",
  "catalogIntegration.publish",
  "catalogIntegration.settle",
  "catalogIntegration.remove",
  "installedIntegrations.inspect",
  "serviceSelection.apply",
  "serviceSelection.inspect",
  "serviceConfig.apply",
  "integrationConfig.apply",
  "vault.apply",
  "data.inspect",
  "data.downloadOsm",
  "data.downloadFonts",
  "data.update",
  "data.convertOverpass",
  "data.link",
  "data.clean",
  "data.generateApiKeys",
  "data.overtureSync",
  "data.overturePull",
  "data.overtureIngest",
  "data.overtureExtract",
  "data.overtureConflate",
  "data.searchIndexBuild",
  "data.notablePlacesBuild",
  "motis.staging.restart",
  "motis.staging.stop",
  "motis.primary.restart",
  "motis.primary.stop",
  "motis.primary.promote",
  "feedProxy.validateAndReload",
  "valhalla.traffic.disable",
  "valhalla.traffic.inspect",
  "valhalla.traffic.maintain",
  "valhalla.traffic.refreshWaysToEdges",
  "postgis.capacity.inspect",
  "catalogPins.inspect",
  "transitCredentials.inspect",
  "transitousLock.inspect",
  "transitousLock.propose",
  "transitousLock.approve",
  "gbfsCatalogLock.inspect",
  "transitousPin.inspect",
  "lease.acquire",
  "lease.read",
  "lease.update",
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

// A render may need a full image pull before inspecting retained volumes.
const RENDER_TIMEOUT_MS = 15 * 60_000 + 120_000;
// Leave settlement time after the whole lifecycle command deadline.
const LIFECYCLE_TIMEOUT_MS = 10 * 60_000 + 30_000;

export const OPS_KIND_POLICIES = {
  "integration.inventory": sync("api", 60_000, 1024 * 1024),
  "integration.inspectOwnership": asyncEffect("api", 10 * 60_000),
  "integration.remove": asyncEffect("api", 10 * 60_000),
  "integration.inspectInstall": asyncEffect("api", 10 * 60_000),
  "integration.install": asyncEffect("api", 10 * 60_000),
  "integration.settle": asyncEffect("api", 60_000),
  "artifactTransfer.create": sync("api", 30_000),
  "artifactTransfer.validate": asyncEffect("api", 72 * 3600_000),
  "artifactTransfer.previewImport": sync("api", 120_000, 768 * 1024),
  "artifactTransfer.import": asyncEffect("api", 72 * 3600_000),
  "artifactTransfer.export": asyncEffect("api", 72 * 3600_000),
  "artifactTransfer.capabilities": sync("api", 120_000),
  "artifactTransfer.list": sync("api", 30_000),
  "artifactTransfer.inspect": sync("api", 30_000),
  "artifactTransfer.delete": sync("api", 30_000),
  "artifactTransfer.claim": sync("api", 30_000),
  "artifactTransfer.inspectClaim": sync("api", 30_000),
  "artifactTransfer.settle": sync("api", 30_000),

  "docker.status": sync("api", 5_000),
  "stack.status": sync("api", 15_000, 256 * 1024),
  "services.inspect": sync("api", 15_000, 512 * 1024),
  // `docker stats --no-stream` samples for about two seconds before it answers.
  "services.stats": sync("api", 20_000, 64 * 1024),
  "configuration.inspect": sync("api", 15_000),
  "configuration.hardlinks.inspect": sync("api", 15_000, 1024 * 1024),
  "configuration.sources.inspect": sync("api", 15_000, 128 * 1024),
  "configuration.hardlinks.preview": sync("api", 15_000, 32 * 1024),
  "configuration.hardlinks.apply": asyncEffect("api", 10 * 60_000),
  // A release root runs under this maintenance for up to 26 hours; a
  // configuration-mode maintenance requests one hour. Never lowered: every
  // later agent re-validates a root an earlier agent admitted against it.
  "configurationMaintenance.prepare": asyncEffect("api", RELEASE_MAINTENANCE_BUDGET_MS, 65536),
  "configurationMaintenance.inspect": sync("api", 15_000, 65536),
  "configurationMaintenance.apply": asyncEffect("api", 3600_000, 65536),
  "configurationMaintenance.settle": asyncEffect("api", 60_000, 65536),
  "configuration.failure.inspect": sync("api", 15_000),
  "configuration.candidate.retain": sync("api", 15_000),
  "configuration.candidate.read": sync("api", 15_000, OPS_MAX_RESULT_BYTES),
  "configuration.candidate.discard": sync("api", 15_000),
  "stack.render": asyncEffect("api", RENDER_TIMEOUT_MS),
  "stack.start": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "stack.stop": asyncEffect("api", 5 * 60_000),
  "service.start": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "service.stop": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "service.restart": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "coreService.restart": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "service.recreate": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "service.recreateIsolated": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "service.pull": asyncEffect("api", 15 * 60_000),
  "service.image.stage": asyncEffect("api", 15 * 60000, 16384),
  "service.remove": asyncEffect("api", LIFECYCLE_TIMEOUT_MS),
  "service.update": asyncEffect("api", 15 * 60_000),
  "service.build": asyncEffect("api", 12 * 3600_000),
  "services.buildAll": asyncEffect("api", 24 * 3600_000, 64 * 1024),
  "service.logs": sync("api", 30_000, 1024 * 1024),
  "service.logs.follow": asyncEffect("api", 15 * 60_000, 64 * 1024),
  "dawarich.provisioning.inspect": sync("api", 30_000),
  "release.resolve": asyncEffect("api", 2 * 60_000),
  // Half an hour for the release's five images, up to eleven minutes for the
  // plan and stopping its helper, and the rest for the images the plan names.
  "release.images.pull": asyncEffect("api", 60 * 60_000),
  "release.inspect": sync("api", 30_000, 256 * 1024),
  "release.clear": asyncEffect("api", RENDER_TIMEOUT_MS),
  "release.status": sync("api", 15_000, 256 * 1024),
  // The operation launches a helper attempt and ends; its root stays held
  // until the attempt's outcome is known, for up to 26 hours. Never lowered:
  // every later agent re-validates a root an earlier agent admitted against it.
  "release.finish": asyncEffect("api", RELEASE_MAINTENANCE_BUDGET_MS, 65536),
  "release.revert": asyncEffect("api", RELEASE_MAINTENANCE_BUDGET_MS, 65536),
  // A full store of backups with their components and labels; never lowered.
  "backup.list": sync("api", 30_000, OPS_MAX_RESULT_BYTES),
  // A large instance's dump and archives take hours, its restore as long.
  "backup.create": asyncEffect("api", 12 * 3600_000),
  "backup.restore": asyncEffect("api", 12 * 3600_000),
  "backup.delete": asyncEffect("api", 5 * 60_000),
  // Both hold a full store of backups with the longest names; never lowered.
  "backup.prune.preview": sync("api", 30_000, 256 * 1024),
  "backup.prune": asyncEffect("api", 5 * 60_000, 128 * 1024),
  // Re-reading every file of a large backup takes as long as writing it.
  "backup.verify": asyncEffect("api", 12 * 3600_000),
  // Opens the stream and returns; the bytes travel on the stream route.
  "backup.export.open": sync("api", 30_000),
  // Up to 1,024 checks of 500 characters each; never lowered.
  "system.diagnostics": asyncEffect("api", 10 * 60_000, 1024 * 1024),
  "system.inspect": sync("api", 30_000, 256 * 1024),
  "host.storage.inspect": sync("api", 15_000, 16 * 1024),
  "serviceRepository.inspect": asyncEffect("api", 5 * 60_000, 1024 * 1024),
  "serviceRepository.publish": asyncEffect("api", 10 * 60_000),
  "serviceRepository.settle": asyncEffect("api", 5 * 60_000),
  "serviceRepository.remove": asyncEffect("api", 5 * 60_000),
  "communityServices.inspect": sync("api", 15_000, 1024 * 1024),
  "extensionDatabase.provision": asyncEffect("api", 2 * 60_000),
  "extensionDatabase.remove": asyncEffect("api", 10 * 60_000),
  "extensionVolumes.inspect": sync("api", 30_000),
  "extensionVolumes.remove": asyncEffect("api", 10 * 60_000),
  "extensionNetworks.remove": asyncEffect("api", 2 * 60_000),
  "catalogIntegration.inspect": asyncEffect("api", 5 * 60_000, 256 * 1024),
  "catalogIntegration.publish": asyncEffect("api", 10 * 60_000),
  "catalogIntegration.settle": asyncEffect("api", 5 * 60_000),
  "catalogIntegration.remove": asyncEffect("api", 5 * 60_000),
  "installedIntegrations.inspect": sync("api", 15_000, 1024 * 1024),
  "serviceSelection.apply": asyncEffect("api", RENDER_TIMEOUT_MS),
  "serviceSelection.inspect": sync("api", 15_000),
  "serviceConfig.apply": asyncEffect("api", RENDER_TIMEOUT_MS),
  "integrationConfig.apply": asyncEffect("api", RENDER_TIMEOUT_MS),
  "vault.apply": asyncEffect("api", RENDER_TIMEOUT_MS),
  "data.inspect": sync("api", 30_000, OPS_MAX_RESULT_BYTES),
  "data.downloadOsm": asyncEffect("api", 24 * 3600_000),
  "data.downloadFonts": asyncEffect("api", 24 * 3600_000),
  "data.update": asyncEffect("api", 24 * 3600_000),
  "data.convertOverpass": asyncEffect("api", 24 * 3600_000),
  "data.link": asyncEffect("api", 10 * 60_000),
  "data.clean": asyncEffect("api", 10 * 60_000),
  "data.generateApiKeys": asyncEffect("api", 10 * 60_000),
  "data.overtureSync": asyncEffect("api", 24 * 3600_000),
  "data.overturePull": asyncEffect("api", 24 * 3600_000),
  "data.overtureIngest": asyncEffect("api", 24 * 3600_000),
  "data.overtureExtract": asyncEffect("api", 24 * 3600_000),
  "data.overtureConflate": asyncEffect("api", 24 * 3600_000),
  "data.searchIndexBuild": asyncEffect("api", 24 * 3600_000),
  "data.notablePlacesBuild": asyncEffect("api", 24 * 3600_000),
  "motis.staging.restart": asyncEffect("data-manager", 2 * 60_000),
  "motis.staging.stop": asyncEffect("data-manager", 2 * 60_000),
  "motis.primary.restart": asyncEffect("data-manager", 2 * 60_000),
  "motis.primary.stop": asyncEffect("data-manager", 2 * 60_000),
  "motis.primary.promote": asyncEffect("data-manager", 10 * 60_000),
  "feedProxy.validateAndReload": asyncEffect("data-manager", 2 * 60_000),
  "valhalla.traffic.disable": sync("data-manager", 20_000),
  "valhalla.traffic.inspect": sync("data-manager", 30_000),
  "valhalla.traffic.maintain": asyncEffect("data-manager", 30 * 60_000),
  "valhalla.traffic.refreshWaysToEdges": asyncEffect("data-manager", 30 * 60_000),
  "postgis.capacity.inspect": sync("data-manager", 30_000),
  "transitCredentials.inspect": sync("api", 120_000, 768 * 1024),
  "catalogPins.inspect": sync("api", 30_000, 768 * 1024),
  "transitousLock.inspect": sync("data-manager", 30_000, 768 * 1024),
  "transitousLock.propose": sync("data-manager", 30_000),
  "transitousLock.approve": asyncEffect("data-manager", 120_000, 4096),
  "gbfsCatalogLock.inspect": sync("data-manager", 30_000),
  // Read-only, for the admin panel: the pins, never a proposal or a change.
  "transitousPin.inspect": sync("api", 30_000),
  // Data-manager claims targets through the agent.
  "lease.acquire": sync("data-manager", 15_000, 256 * 1024),
  "lease.read": sync("data-manager", 15_000, 256 * 1024),
  "lease.update": sync("data-manager", 15_000, 256 * 1024),
} as const satisfies Record<OpsOperationKind, OpsKindPolicy>;

/** Read streams/diagnostics do not acquire control-root authority or a retention dependency. */
export function opsKindRequiresControlAuthority(kind: OpsOperationKind): boolean {
  return (
    OPS_KIND_POLICIES[kind].execution === "async" &&
    ![
      "service.logs.follow",
      "system.diagnostics",
      "serviceRepository.inspect",
      "catalogIntegration.inspect",
      // These run under the maintenance's own lease and record.
      "configurationMaintenance.apply",
      "configurationMaintenance.settle",
    ].includes(kind)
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
const countryCodeSchema = z.string().regex(/^[A-Z]{2,3}$/);
const requestIdSchema = z.string().regex(/^ops1_[A-Za-z0-9_-]{16,64}$/);
const operationKeySchema = z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/);
const operationIdSchema = z.string().regex(/^job1_[A-Za-z0-9_-]{16,64}$/);
const timestampSchema = z.string().datetime({ offset: true });

// `<branch>@<40-hex commit>`. An abbreviated SHA is ambiguous and a symbolic
// ref is mutable, so neither identifies exactly one reviewed commit.
const transitousRefSchema = z
  .string()
  .min(3)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*@[0-9a-f]{40}$/);
const transitousSubmodulesSchema = z.record(
  z.string().min(1).max(256),
  z.string().regex(/^[0-9a-f]{40}$/),
);
const actorLabelSchema = z.string().min(1).max(128);

// Community service repositories. The ops-agent owns their checkouts in its
// community store, as `<repository>`, where the repository id is the first 16
// hex digits of the SHA-256 of the canonical URL.
const repositoryIdSchema = z.string().regex(/^[a-f0-9]{16}$/);
const gitCommitSchema = z.string().regex(/^[a-f0-9]{40}$/);
// The canonical form of an allowed Git URL: https on the default port, without
// credentials, query or fragment. The agent checks the host allowlist again
// before it fetches anything.
const gitRepositoryUrlSchema = z
  .string()
  .max(2_048)
  .regex(/^https:\/\/[a-z0-9.-]+\/[^\s?#]+$/);
const gitRefSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/);
const repositoryTransactionIdSchema = z.string().regex(/^txn1_[a-f0-9]{24}$/);
const serviceIdListSchema = z.array(serviceIdSchema).max(256);
/** A name Docker gives a volume. */
const dockerVolumeNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/);
/** The most volumes the agent lists for one extension. */
const MAX_EXTENSION_VOLUMES = 256;
// The services an extension declares from one repository, at most as many as
// one repository may provide.
const repositoryServiceIdsSchema = z.array(serviceIdSchema).min(1).max(64);
// What the API needs to undo an interrupted extension change, kept by the agent
// with the pending repository transaction so it survives an API restart.
const repositoryRecoverySchema = z.strictObject({
  selectionBefore: serviceIdListSchema.nullable(),
  touchedServiceIds: serviceIdListSchema,
  previouslyEnabledServiceIds: serviceIdListSchema,
});
// A service manifest as read from a checkout. Its receiver validates it with
// the service manifest rules; the result size limit bounds it here.
const serviceManifestObjectSchema = z.record(z.string().max(256), z.unknown());

// Installed integrations. The ops-agent owns `<integration store>/<id>` and
// records the SHA-256 of every file it installed there.
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const integrationTransactionIdSchema = z.string().regex(/^itx1_[a-f0-9]{24}$/);
// An HTTPS artifact pinned by its SHA-256, or an archive the operator staged
// in the agent's state directory, named by its SHA-256.
export const integrationSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("artifact"),
    url: extensionLocatorSchema.transform(canonicalExtensionLocator),
    sha256: sha256Schema,
  }),
  z.strictObject({ kind: z.literal("upload"), sha256: sha256Schema }),
]);
const integrationFileSchema = z.strictObject({
  path: z.string().min(1).max(1_024),
  sha256: sha256Schema,
});
const transitousLockRecordSchema = z.strictObject({
  ref: transitousRefSchema,
  submodules: transitousSubmodulesSchema,
  lockedAt: timestampSchema,
  lockedBy: actorLabelSchema,
  comment: z.string().max(512).optional(),
});

const kindOnly = <T extends OpsOperationKind>(kind: T) => z.strictObject({ kind: z.literal(kind) });
const serviceOperation = <T extends OpsOperationKind>(kind: T) =>
  z.strictObject({ kind: z.literal(kind), serviceId: serviceIdSchema });

export const opsOperationSchema = z.discriminatedUnion("kind", [
  ...standaloneIntegrationOperationSchemas,
  ...artifactTransferOperationSchemas,
  kindOnly("docker.status"),
  kindOnly("stack.status"),
  kindOnly("services.inspect"),
  kindOnly("services.stats"),
  kindOnly("configuration.inspect").extend({ includeServiceSelection: z.literal(true).optional() }),
  kindOnly("configuration.sources.inspect"),
  configurationMaintenancePrepareSchema,
  configurationMaintenanceInspectSchema,
  configurationMaintenanceApplySchema,
  configurationMaintenanceSettleSchema,
  z.strictObject({
    kind: z.literal("configuration.hardlinks.preview"),
    candidateId: z.uuid(),
    revisionId: configurationGenerationRevisionSchema,
    expectedCurrentRevisionId: configurationGenerationRevisionSchema.nullable(),
    expectedSourceRevision: z.uuid(),
    coordinatorMode: coordinatorModeSchema,
  }),
  configurationHardlinksApplyOperationSchema,
  stackRenderOperationSchema,
  // The hardlink plan of the named, applied configuration generation. Fails if
  // another generation has been applied since. Data-manager applies it: only
  // its mounts confine the links and prunes to the data root.
  z.strictObject({
    kind: z.literal("configuration.hardlinks.inspect"),
    revisionId: configurationGenerationRevisionSchema,
  }),
  // A prepared candidate the API keeps in the agent's own state until it is
  // applied or discarded. Retaining the same operation key again with a
  // different record is a conflict.
  z.strictObject({
    kind: z.literal("configuration.candidate.retain"),
    record: preparedConfigurationRecordSchema,
  }),
  z.strictObject({
    kind: z.literal("configuration.candidate.read"),
    lookup: z.union([
      z.strictObject({ operationKey: operationKeySchema }),
      z.strictObject({ candidateId: z.uuid() }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("configuration.candidate.discard"),
    operationKey: operationKeySchema,
  }),
  // Why a configuration apply was not committed, when the operator can act
  // on it (an override render may not use), as one line for the admin panel.
  // A separate operation, so the apply result itself stays as before.
  z.strictObject({
    kind: z.literal("configuration.failure.inspect"),
    attemptedRevisionId: configurationGenerationRevisionSchema,
  }),
  z.strictObject({
    kind: z.literal("stack.start"),
    expectedConfigurationRevisionId: configurationGenerationRevisionSchema,
  }),
  kindOnly("stack.stop"),
  z.strictObject({
    kind: z.literal("service.start"),
    serviceId: serviceIdSchema,
    expectedConfigurationRevisionId: configurationGenerationRevisionSchema,
  }),
  serviceOperation("service.stop"),
  serviceOperation("service.restart"),
  z.strictObject({
    kind: z.literal("coreService.restart"),
    serviceId: z.enum(CORE_RESTART_SERVICE_IDS),
    expectedConfigurationRevisionId: configurationGenerationRevisionSchema,
  }),
  serviceRecreateOperationSchema,
  serviceRecreateIsolatedOperationSchema,
  servicePullOperationSchema,
  z.strictObject({
    kind: z.literal("service.image.stage"),
    serviceId: serviceIdSchema,
    expectedConfigurationRevisionId: configurationGenerationRevisionSchema,
  }),
  serviceOperation("service.remove"),
  z.strictObject({
    kind: z.literal("service.update"),
    serviceId: serviceIdSchema,
    expectedConfigurationRevisionId: configurationGenerationRevisionSchema,
    noDeps: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("service.build"),
    serviceId: serviceIdSchema,
    regionId: regionIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("services.buildAll"),
    regionId: regionIdSchema.optional(),
    failFast: z.boolean().optional(),
  }),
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
  kindOnly("dawarich.provisioning.inspect"),
  kindOnly("release.resolve"),
  // Downloads the checked release's images ahead of any maintenance, so a registry
  // outage fails an update before it has stopped or changed anything.
  z.strictObject({
    kind: z.literal("release.images.pull"),
    releaseId: configurationReleaseSelectionSchema.shape.releaseId,
    manifestDigest: configurationReleaseSelectionSchema.shape.manifestDigest,
  }),
  kindOnly("release.inspect"),
  z.strictObject({ kind: z.literal("release.clear"), releaseId: stableIdSchema }),
  // The newest update, or the one named.
  z.strictObject({ kind: z.literal("release.status"), updateId: z.uuid().optional() }),
  // Finishes or reverts the open update with an attempt of the candidate's helper.
  z.strictObject({ kind: z.literal("release.finish"), updateId: z.uuid() }),
  z.strictObject({ kind: z.literal("release.revert"), updateId: z.uuid() }),
  z.strictObject({
    kind: z.literal("backup.list"),
    /** The last backup of the previous page; the page lists only names after it. */
    cursor: backupIdSchema.optional(),
    /** The most backups the page lists; all of a full store unless given. */
    limit: z.number().int().min(1).max(OPS_MAX_BACKUP_INVENTORY_ENTRIES).optional(),
  }),
  z.strictObject({
    kind: z.literal("backup.create"),
    backupId: backupIdSchema,
    scope: z.strictObject({ serviceIds: z.array(serviceIdSchema).min(1).max(64) }).optional(),
    labels: backupLabelsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("backup.restore"),
    backupId: backupIdSchema,
    serviceIds: z.array(serviceIdSchema).max(64).optional(),
    stopRunning: z.boolean().optional(),
    leaveStopped: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("backup.delete"), backupId: backupIdSchema }),
  z.strictObject({ kind: z.literal("backup.prune.preview") }),
  z.strictObject({ kind: z.literal("backup.prune"), proof: backupPruneProofSchema }),
  z
    .strictObject({
      kind: z.literal("backup.verify"),
      backupId: backupIdSchema,
      level: z.enum(["integrity", "restore"]),
      manifestWithoutExpirySha256: sha256Schema.optional(),
    })
    .refine(
      (operation) =>
        (operation.level === "restore") === (operation.manifestWithoutExpirySha256 !== undefined),
    ),
  // Opens a backup's portable file for one read on the agent's stream route.
  z.strictObject({ kind: z.literal("backup.export.open"), backupId: backupIdSchema }),
  kindOnly("system.diagnostics"),
  kindOnly("system.inspect"),
  kindOnly("host.storage.inspect"),
  // Clones a repository into staging, validates its services and discards the
  // clone. Validation problems are part of the result, not a failure.
  z.strictObject({
    kind: z.literal("serviceRepository.inspect"),
    url: gitRepositoryUrlSchema,
    ref: gitRefSchema.optional(),
    // Only these services are read and validated; others in the repository
    // are skipped.
    serviceIds: repositoryServiceIdsSchema.optional(),
  }),
  // Installs the exact commit as the repository's checkout. The previous
  // checkout is kept until the transaction is settled.
  z
    .strictObject({
      kind: z.literal("serviceRepository.publish"),
      url: gitRepositoryUrlSchema,
      commit: gitCommitSchema,
      // The ref the commit was inspected at, for hosts that refuse to fetch an
      // unadvertised commit; it must still resolve to `commit`.
      ref: gitRefSchema.optional(),
      extensionId: serviceIdSchema,
      recovery: repositoryRecoverySchema,
      // The services the extension declares from this repository; only these
      // are installed.
      serviceIds: repositoryServiceIdsSchema,
      // What the administrator approved, which must equal what each declared
      // manifest requests.
      approvedGrants: approvedGrantsSchema,
    })
    .refine(
      ({ serviceIds, approvedGrants }) =>
        new Set(serviceIds).size === serviceIds.length &&
        Object.keys(approvedGrants).every((id) => serviceIds.includes(id)),
    ),
  z.strictObject({
    kind: z.literal("serviceRepository.settle"),
    repository: repositoryIdSchema,
    transactionId: repositoryTransactionIdSchema,
    // `rollback` restores the previous checkout and keeps the recovery note;
    // `release` drops the note once the API has restored what it describes.
    outcome: z.enum(["commit", "rollback", "release"]),
  }),
  z.strictObject({
    kind: z.literal("serviceRepository.remove"),
    repository: repositoryIdSchema,
    extensionId: serviceIdSchema,
  }),
  kindOnly("communityServices.inspect"),
  // The resources of one extension. No input names a privilege, a schema, a
  // volume or a network to act on: the agent reads them from its records and
  // from Docker labels, so nothing the admin did not approve can be asked for.
  // A volume name only ever narrows what is removed (`keep`).
  z.strictObject({ kind: z.literal("extensionDatabase.provision"), extensionId: serviceIdSchema }),
  z.strictObject({
    kind: z.literal("extensionDatabase.remove"),
    extensionId: serviceIdSchema,
    roles: z.array(z.string().regex(DATABASE_ROLE_NAME_PATTERN)).min(1).max(64).optional(),
  }),
  // The extension's labelled volumes, read-only: what exists before a change,
  // and which of the volumes its services declare (`volumes`, by the name the
  // manifest gives them) already carry another extension's label.
  z.strictObject({
    kind: z.literal("extensionVolumes.inspect"),
    extensionId: serviceIdSchema,
    volumes: z.array(dockerVolumeNameSchema).max(MAX_EXTENSION_VOLUMES).optional(),
  }),
  z.strictObject({
    kind: z.literal("extensionVolumes.remove"),
    extensionId: serviceIdSchema,
    /** Labelled volumes to leave in place: those that existed before the change being undone. */
    keep: z.array(dockerVolumeNameSchema).max(MAX_EXTENSION_VOLUMES).optional(),
  }),
  z.strictObject({ kind: z.literal("extensionNetworks.remove"), extensionId: serviceIdSchema }),
  // Fetches an integration archive into staging, validates it and discards it.
  // Validation problems are part of the result, not a failure.
  z.strictObject({
    kind: z.literal("catalogIntegration.inspect"),
    source: integrationSourceSchema,
  }),
  // Installs the archive as `<integration store>/<integrationId>`. The previous
  // copy is kept until the transaction is settled. Without `extensionId` the
  // operator installs it (the host CLI). The owner is bookkeeping, not a
  // boundary: the API and the fixed CLI share the `api` principal.
  z.strictObject({
    kind: z.literal("catalogIntegration.publish"),
    integrationId: serviceIdSchema,
    source: integrationSourceSchema,
    extensionId: serviceIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("catalogIntegration.settle"),
    integrationId: serviceIdSchema,
    transactionId: integrationTransactionIdSchema,
    outcome: z.enum(["commit", "rollback"]),
  }),
  z.strictObject({
    kind: z.literal("catalogIntegration.remove"),
    integrationId: serviceIdSchema,
    extensionId: serviceIdSchema.optional(),
  }),
  kindOnly("installedIntegrations.inspect"),
  serviceSelectionApplyOperationSchema,
  kindOnly("serviceSelection.inspect"),
  serviceConfigApplyOperationSchema,
  integrationConfigApplyOperationSchema,
  vaultApplyOperationSchema,
  z.strictObject({
    kind: z.literal("data.inspect"),
    osmLimit: z.number().int().min(1).max(500).optional(),
    osmOffset: z.number().int().min(0).max(1000000).optional(),
  }),
  z.strictObject({ kind: z.literal("data.downloadOsm"), regionId: regionIdSchema.optional() }),
  kindOnly("data.downloadFonts"),
  z.strictObject({
    kind: z.literal("data.update"),
    regionId: regionIdSchema.optional(),
    countryCodes: z.array(countryCodeSchema).max(64).optional(),
    failFast: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("data.convertOverpass"), regionId: regionIdSchema.optional() }),
  kindOnly("data.link"),
  z.strictObject({ kind: z.literal("data.clean"), dataTypeId: stableIdSchema }),
  z.strictObject({ kind: z.literal("data.generateApiKeys"), catalogRevisionId: stableIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureSync"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overturePull"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureIngest"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureExtract"), regionId: regionIdSchema }),
  z.strictObject({
    kind: z.literal("data.overtureConflate"),
    regionId: regionIdSchema,
    restart: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("data.searchIndexBuild"), regionId: regionIdSchema }),
  kindOnly("data.notablePlacesBuild"),
  kindOnly("motis.staging.restart"),
  kindOnly("motis.staging.stop"),
  kindOnly("motis.primary.restart"),
  kindOnly("motis.primary.stop"),
  z.strictObject({ kind: z.literal("motis.primary.promote"), preparedRunId: stableIdSchema }),
  z.strictObject({ kind: z.literal("feedProxy.validateAndReload"), candidateId: stableIdSchema }),
  kindOnly("valhalla.traffic.disable"),
  kindOnly("valhalla.traffic.inspect"),
  z.strictObject({
    kind: z.literal("valhalla.traffic.maintain"),
    plan: z.enum(["rebuild-extract", "apply-predicted-and-rebuild"]),
    preparedGeneration: z.uuid().optional(),
  }),
  kindOnly("valhalla.traffic.refreshWaysToEdges"),
  kindOnly("postgis.capacity.inspect"),
  // The catalog lock lives under the repository's `infra/docker/`, which only
  // the operations agent may write. Callers name a pinned ref, never a path.
  kindOnly("catalogPins.inspect"),
  z.strictObject({
    kind: z.literal("transitCredentials.inspect"),
    proposalId: z.uuid().optional(),
    catalogRevisionId: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    kind: z.literal("transitousLock.inspect"),
    proposalId: z.uuid().optional(),
    offset: z.number().int().min(0).max(4096).optional(),
  }),
  z.strictObject({
    kind: z.literal("transitousLock.propose"),
    ...catalogProposalInputSchema.shape,
  }),
  pairedPinApprovalInputSchema,
  kindOnly("gbfsCatalogLock.inspect"),
  kindOnly("transitousPin.inspect"),
  ...leaseOperationSchemas,
]);
export type OpsOperation = z.infer<typeof opsOperationSchema>;
export type TrustedConfigurationApplyOperation = Extract<
  OpsOperation,
  {
    kind:
      | "stack.render"
      | "serviceSelection.apply"
      | "serviceConfig.apply"
      | "integrationConfig.apply"
      | "vault.apply";
  }
>;
export function isTrustedConfigurationApplyOperation(
  operation: OpsOperation,
): operation is TrustedConfigurationApplyOperation {
  return [
    "stack.render",
    "serviceSelection.apply",
    "serviceConfig.apply",
    "integrationConfig.apply",
    "vault.apply",
  ].includes(operation.kind);
}

const opsRequestSchema = z.strictObject({
  version: z.literal(OPS_PROTOCOL_VERSION),
  requestId: requestIdSchema,
  operationKey: operationKeySchema,
  issuedAt: timestampSchema,
  expiresAt: timestampSchema,
  operation: opsOperationSchema,
  // Only a configuration apply carries one; its operation names the digest.
  payload: trustedConfigurationPayloadSchema.optional(),
  execution: z
    .strictObject({ requestedDeadlineAt: z.number().int().nonnegative().safe() })
    .optional(),
  /** A data-manager child: its row in the agent's lease store. */
  leaseChild: z.strictObject({ leaseId: z.uuid(), childKey: z.uuid() }).optional(),
});
export type OpsRequest = z.infer<typeof opsRequestSchema>;

export function authorizeOpsOperation(role: OpsRole, kind: OpsOperationKind): boolean {
  // Decode retained historical records, but never admit a new remote file writer.
  if (kind === "data.generateApiKeys") return false;
  return (
    OPS_KIND_POLICIES[kind].role === role ||
    (role === "data-manager" && kind === "catalogPins.inspect")
  );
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
  const operation = parsed.data.operation;
  if (isTrustedConfigurationApplyOperation(operation)) {
    let digest: string | undefined;
    try {
      if (parsed.data.payload)
        digest = configurationPayloadDigest(parseTrustedConfigurationPayload(parsed.data.payload));
    } catch {
      digest = undefined;
    }
    if (digest !== operation.payloadDigest)
      throw new OpsContractError("validation", "Invalid operations request");
  } else if (parsed.data.payload !== undefined)
    throw new OpsContractError("validation", "Invalid operations request");
  return parsed.data;
}

type PolicyResult = boolean | Promise<boolean>;
export interface OpsResourcePolicy {
  allowGlobal?: (kind: OpsOperationKind) => PolicyResult;
  allowService?: (kind: OpsOperationKind, serviceId: string) => PolicyResult;
  allowBackup?: (
    kind:
      | "backup.create"
      | "backup.restore"
      | "backup.delete"
      | "backup.verify"
      | "backup.export.open",
    backupId: string,
    serviceIds?: readonly string[],
  ) => PolicyResult;
  allowPreparedRun?: (preparedRunId: string) => PolicyResult;
  allowCandidate?: (candidateId: string) => PolicyResult;
  allowRelease?: (kind: "release.images.pull", releaseId: string) => PolicyResult;
  allowRegion?: (kind: OpsOperationKind, regionId: string) => PolicyResult;
  allowCountry?: (kind: "data.update", countryCode: string) => PolicyResult;
  allowDataType?: (dataTypeId: string) => PolicyResult;
  allowCatalogRevision?: (kind: "data.generateApiKeys", catalogRevisionId: string) => PolicyResult;
  allowIntegration?: (integrationId: string) => PolicyResult;
  allowTrustedRevision?: (kind: OpsOperationKind, revisionId: string) => PolicyResult;
}
const NEVER_MANAGE = new Set(["ops-agent", "traefik"]);
async function allowed(value: PolicyResult | undefined): Promise<boolean> {
  return value === undefined ? false : await value;
}

export async function authorizeOpsResources(
  operation: OpsOperation,
  policy: OpsResourcePolicy = {},
): Promise<boolean> {
  if ("serviceId" in operation) {
    if (
      (NEVER_MANAGE.has(operation.serviceId) &&
        operation.kind !== "coreService.restart" &&
        operation.kind !== "service.logs" &&
        operation.kind !== "service.logs.follow" &&
        operation.kind !== "service.image.stage") ||
      !(await allowed(policy.allowService?.(operation.kind, operation.serviceId)))
    )
      return false;
  }
  if (operation.kind === "backup.restore") {
    for (const serviceId of operation.serviceIds ?? [])
      if (
        NEVER_MANAGE.has(serviceId) ||
        !(await allowed(policy.allowService?.(operation.kind, serviceId)))
      )
        return false;
  }
  if (operation.kind === "backup.create") {
    for (const serviceId of operation.scope?.serviceIds ?? [])
      if (
        NEVER_MANAGE.has(serviceId) ||
        !(await allowed(policy.allowService?.(operation.kind, serviceId)))
      )
        return false;
  }
  switch (operation.kind) {
    case "backup.create":
      return allowed(
        policy.allowBackup?.(operation.kind, operation.backupId, operation.scope?.serviceIds),
      );
    case "backup.delete":
    case "backup.verify":
    case "backup.export.open":
      return allowed(policy.allowBackup?.(operation.kind, operation.backupId));
    case "backup.restore":
      return allowed(
        policy.allowBackup?.(operation.kind, operation.backupId, operation.serviceIds),
      );
    case "motis.primary.promote":
      return allowed(policy.allowPreparedRun?.(operation.preparedRunId));
    case "feedProxy.validateAndReload":
      return allowed(policy.allowCandidate?.(operation.candidateId));
    case "release.images.pull":
      return allowed(policy.allowRelease?.(operation.kind, operation.releaseId));
    case "stack.render":
    case "serviceSelection.apply":
      return allowed(policy.allowTrustedRevision?.(operation.kind, operation.revisionId));
    case "serviceConfig.apply":
    case "vault.apply":
      return allowed(policy.allowTrustedRevision?.(operation.kind, operation.revisionId));
    case "integrationConfig.apply":
      return (
        (await allowed(policy.allowIntegration?.(operation.integrationId))) &&
        allowed(policy.allowTrustedRevision?.(operation.kind, operation.revisionId))
      );
    case "service.build":
      return (
        operation.regionId === undefined ||
        allowed(policy.allowRegion?.(operation.kind, operation.regionId))
      );
    case "services.buildAll":
    case "data.downloadOsm":
    case "data.convertOverpass":
      return operation.regionId === undefined
        ? allowed(policy.allowGlobal?.(operation.kind))
        : allowed(policy.allowRegion?.(operation.kind, operation.regionId));
    case "data.update": {
      const regionAllowed =
        operation.regionId === undefined
          ? await allowed(policy.allowGlobal?.(operation.kind))
          : await allowed(policy.allowRegion?.(operation.kind, operation.regionId));
      if (!regionAllowed) return false;
      for (const countryCode of operation.countryCodes ?? []) {
        if (!(await allowed(policy.allowCountry?.(operation.kind, countryCode)))) return false;
      }
      return true;
    }
    case "data.overtureSync":
    case "data.overturePull":
    case "data.overtureIngest":
    case "data.overtureExtract":
    case "data.overtureConflate":
    case "data.searchIndexBuild":
      return allowed(policy.allowRegion?.(operation.kind, operation.regionId));
    case "data.clean":
      return allowed(policy.allowDataType?.(operation.dataTypeId));
    case "data.generateApiKeys":
      return allowed(policy.allowCatalogRevision?.(operation.kind, operation.catalogRevisionId));
    default:
      return "serviceId" in operation ? true : allowed(policy.allowGlobal?.(operation.kind));
  }
}

const changed = z.strictObject({ changed: z.boolean() });
const confirmedMotisStop = z.strictObject({
  changed: z.boolean(),
  state: z.enum(["stopped", "absent"]),
});
const completed = z.strictObject({ completed: z.literal(true) });
const inspection = z.strictObject({ state: z.enum(["ready", "not_ready", "unknown"]) });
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
const provisioningGeneration = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .nullable();
const dawarichService = <T extends string>(serviceId: T) =>
  z.strictObject({ serviceId: z.literal(serviceId), state: serviceRuntimeState });
const release = z.strictObject({ releaseId: stableIdSchema });
const backup = z.strictObject({ backupId: backupIdSchema });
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
const repositoryPending = z.strictObject({
  transactionId: repositoryTransactionIdSchema,
  phase: z.enum(["published", "rolledBack"]),
  previousCommit: gitCommitSchema.nullable(),
  recovery: repositoryRecoverySchema,
});

export {
  type ConfigurationApplyResult,
  configurationApplyResultSchema,
  type MissingServiceSettingsList,
  missingServiceSettingsSchema,
} from "./configuration-result-records";

const revision = configurationApplyResultSchema;
const data = z.strictObject({
  completed: z.literal(true),
  resourceId: resourceIdSchema.optional(),
});
const systemCoreServiceId = z.enum(RELEASE_PINNED_SERVICE_IDS);
const dockerImageId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const pinnedImageReference = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/);
const databaseRoleNameSchema = z.string().regex(DATABASE_ROLE_NAME_PATTERN);
const refusedDatabaseRolesSchema = z
  .array(
    z.strictObject({
      role: databaseRoleNameSchema,
      reason: z.enum(["foreign-owner", "invalid"]),
    }),
  )
  .max(64);
// `busy`: another session held a lock on the role's objects for the helper's
// whole wait (a backup's dump, say); nothing was changed, and a later
// removal can succeed. `elsewhere`: the role still owns objects in another
// database, such as the previous database a restore kept; nothing was
// changed, and a removal succeeds once that database is dropped.
const refusedDatabaseRoleRemovalsSchema = z
  .array(
    z.strictObject({
      role: databaseRoleNameSchema,
      reason: z.enum(["foreign-owner", "invalid", "busy", "elsewhere"]),
    }),
  )
  .max(64);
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
const serviceRepositoryInspectResultSchema = z.strictObject({
  url: gitRepositoryUrlSchema,
  repository: repositoryIdSchema,
  commit: gitCommitSchema,
  valid: z.boolean(),
  problems: z.array(z.string().max(1_024)).max(64),
  // The requested host directories Docker could not find. Compose does not
  // create the source of a bind mount in its long syntax, so the start
  // would fail; the install refuses such a service before it changes anything.
  missingHostPaths: z.array(z.string().regex(HOST_PATH_PATTERN).max(HOST_PATH_MAX_LENGTH)).max(64),
  services: z
    .array(z.strictObject({ path: z.string().max(512), manifest: serviceManifestObjectSchema }))
    .max(64),
});
const communityServiceEntrySchema = z.strictObject({
  repository: repositoryIdSchema,
  directory: z.string().min(1).max(4_096),
  manifest: serviceManifestObjectSchema,
  // Reported per service, so a transaction in progress never pairs one
  // side's services with the other side's approvals.
  extensionId: serviceIdSchema.nullable(),
  approvedGrants: z.array(grantIdSchema).max(MAX_GRANTS_PER_SERVICE),
});
const communityServicesInspectResultSchema = z.strictObject({
  revisionId: stableIdSchema,
  repositories: z
    .array(
      z.strictObject({
        repository: repositoryIdSchema,
        url: gitRepositoryUrlSchema.nullable(),
        commit: gitCommitSchema.nullable(),
        extensionId: serviceIdSchema.nullable(),
        pending: repositoryPending.nullable(),
      }),
    )
    .max(256),
  services: z.array(communityServiceEntrySchema).max(256),
  // Services of recorded repositories this release cannot run. Only their
  // removal is accepted; `hasContainer` is also true when the agent cannot
  // tell, so the caller keeps removing.
  incompatible: z
    .array(
      z.strictObject({
        repository: repositoryIdSchema,
        serviceId: serviceIdSchema,
        extensionId: serviceIdSchema.nullable(),
        requiredPlatform: z.string().max(MAX_PROTOCOL_NUMBER_LENGTH),
        reason: z.enum(["platform", "rules"]),
        hasContainer: z.boolean(),
      }),
    )
    .max(256),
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
  ...standaloneIntegrationResultSchemas,
  ...artifactTransferResultSchemas,
  "docker.status": z.strictObject({
    reachable: z.boolean(),
    version: z.string().max(128).optional(),
  }),
  "services.inspect": z.strictObject({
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
  "configuration.hardlinks.inspect": z.strictObject({
    revisionId: configurationGenerationRevisionSchema,
    plan: z
      .array(
        z.strictObject({
          source: z.string().min(1).max(1_024),
          target: z.string().min(1).max(1_024),
          consumerService: serviceIdSchema,
          dataType: z.string().min(1).max(128),
          instance: z.string().min(1).max(128).optional(),
          targetFilename: z.string().min(1).max(255).optional(),
        }),
      )
      .max(256),
  }),
  "configuration.sources.inspect": configurationSourcesInspectionSchema,
  "configuration.hardlinks.preview": configurationHardlinksPreviewSchema,
  "configuration.hardlinks.apply": hardlinkApplySummarySchema,
  "configurationMaintenance.prepare": maintenanceRecordSchema,
  "configurationMaintenance.inspect": maintenanceRecordSchema,
  // `generation` is the generation step's result when this run applied it.
  "configurationMaintenance.apply": z.strictObject({
    outcome: z.union([
      maintenanceStepOutcomeSchema.exclude(["failed_without_effect"]),
      z.literal("running"),
    ]),
    record: maintenanceRecordSchema,
    generation: configurationApplyResultSchema.nullable(),
  }),
  "configurationMaintenance.settle": maintenanceRecordSchema,
  "configuration.candidate.retain": z.strictObject({ retained: z.literal(true) }),
  "configuration.candidate.read": z.strictObject({
    record: preparedConfigurationRecordSchema.nullable(),
  }),
  "configuration.candidate.discard": z.strictObject({ removed: z.boolean() }),
  "configuration.failure.inspect": z.strictObject({
    attemptedRevisionId: configurationGenerationRevisionSchema,
    problem: z.string().min(1).max(4_096).nullable(),
    /** The enabled services' required settings that had no value, when that was the failure. */
    missingSettings: missingServiceSettingsSchema.nullable(),
  }),
  "configuration.inspect": z.strictObject({
    serviceSelection: z
      .strictObject({
        enabledServiceIds: serviceIdListSchema,
        osmQueryEngines: z
          .array(
            z.strictObject({
              serviceId: serviceIdSchema,
              port: z.number().int().min(1).max(65535),
            }),
          )
          .max(256),
      })
      .optional(),
    revisionId: configurationGenerationRevisionSchema.nullable(),
    platform: platformConfigurationSchema.optional(),
    integrationConfigDigests: z
      .array(
        z.strictObject({
          integrationId: serviceIdSchema,
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .max(256),
  }),
  "stack.render": revision,
  "stack.start": changed,
  "stack.stop": changed,
  "service.start": changed,
  "service.stop": changed,
  "service.restart": changed,
  "coreService.restart": z.strictObject({
    changed: z.literal(true),
    serviceId: z.enum(CORE_RESTART_SERVICE_IDS),
  }),
  "service.recreate": changed,
  "service.recreateIsolated": changed,
  "service.pull": servicePullResultSchema,
  "service.remove": changed.extend({
    retainedVolumes: z.array(dockerVolumeNameSchema).max(MAX_EXTENSION_VOLUMES).optional(),
  }),
  "service.update": z.strictObject({
    changed: z.literal(true),
    revisionId: configurationGenerationRevisionSchema,
  }),
  "service.build": completed,
  "services.buildAll": z.strictObject({
    completedServiceIds: z.array(serviceIdSchema).max(256),
    failedServiceIds: z.array(serviceIdSchema).max(256),
  }),
  "service.image.stage": z.strictObject({
    revisionId: configurationGenerationRevisionSchema,
    requestedReference: serviceImageReferenceSchema,
    stagedReference: serviceImageReferenceSchema,
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    releaseSelectionDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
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
  "dawarich.provisioning.inspect": z.strictObject({
    services: z.tuple([
      dawarichService("dawarich-app"),
      dawarichService("dawarich-sidekiq"),
      dawarichService("dawarich-postgis"),
      dawarichService("dawarich-redis"),
    ]),
    appliedGenerations: z.strictObject({
      app: provisioningGeneration,
      worker: provisioningGeneration,
    }),
  }),
  "release.resolve": release,
  "release.images.pull": z.strictObject({
    images: z
      .array(
        z.strictObject({
          image: z.enum(CONFIGURATION_RELEASE_IMAGE_NAMES),
          imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        }),
      )
      .max(CONFIGURATION_RELEASE_IMAGE_NAMES.length),
    /**
     * What the candidate's release helper planned: the images it pinned and
     * the services the update will recreate. An agent that ran no plan leaves
     * it out.
     */
    plan: z
      .strictObject({
        images: releasePlanRecordSchema.shape.images,
        recreate: releasePlanRecordSchema.shape.recreate,
      })
      .optional(),
  }),
  "release.inspect": z.strictObject({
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
  }),
  "release.clear": z.strictObject({ releaseId: stableIdSchema, cleared: z.literal(true) }),
  "release.status": z.strictObject({
    /** The update's record without the candidate's manifest; null when no update was recorded. */
    update: releaseUpdateStatusSchema.nullable(),
    /** The helper's progress as the agent parsed it; null before any was written. */
    progress: releaseProgressStatusSchema.nullable(),
    /** Whether this update is the open one: finishing or reverting it is the only way on. */
    open: z.boolean(),
    /** The revert advanced too far for finish to be safe. */
    revertRequired: z.boolean().optional(),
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
  /** The attempt the agent launched; its outcome is read through `release.status`. */
  "release.finish": z.strictObject({ attemptId: z.uuid() }),
  "release.revert": z.strictObject({ attemptId: z.uuid() }),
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
    /** The applied retention ceiling; null when the platform configuration cannot be read. */
    retentionDays: z.number().int().min(1).max(36_500).nullable(),
    /**
     * The applied backup recipients; empty when none are set, absent when the
     * platform configuration cannot be read.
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
  "backup.create": backup,
  "backup.restore": backup,
  "backup.delete": backup,
  "backup.prune.preview": backupPrunePreviewSchema,
  "backup.prune": backupPruneResultSchema,
  /**
   * A restore-level verification checks integrity first. When a restore,
   * deletion, replacement or a prepared update cancels its restore test, it
   * records no test and names the reason in `restoreTestCancelled`;
   * `integrity` is then the check it completed, else the last one recorded,
   * else null: the run was cancelled before any integrity was read. A null
   * `integrity` comes only with `restoreTestCancelled` and never with a
   * `restoreTest`, and is never a pass.
   */
  "backup.verify": z
    .strictObject({
      integrity: backupIntegrityCheck.nullable(),
      restoreTest: backupRestoreTestCheck.optional(),
      restoreTestCancelled: z.enum(["update", "restore", "deletion", "replacement"]).optional(),
    })
    .refine(
      (result) =>
        result.integrity !== null ||
        (result.restoreTestCancelled !== undefined && result.restoreTest === undefined),
      { message: "A verification without integrity must be a cancelled one" },
    ),
  /**
   * One read of the backup's portable file on `GET /v1/backup-streams/:streamId`,
   * authenticated by the API token and `capability`. `contentLength` is the
   * exact byte count of the file as served, encrypted to `recipients` when
   * `encrypted`; `manifestSha256` is the digest of the manifest bytes the file
   * starts with.
   */
  "backup.export.open": z.strictObject({
    streamId: z.uuid(),
    capability: z.string().max(8192),
    contentLength: z.number().int().min(0).safe(),
    encrypted: z.boolean(),
    recipients: backupRecipientsSchema,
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
    release: z.strictObject({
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
      availableCreatedAt: timestampSchema.optional(),
      availableSourceRevision: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .optional(),
      currentSourceRevision: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .optional(),
      currentCreatedAt: timestampSchema.optional(),
      currentImagesBytes: z.number().int().nonnegative().safe().optional(),
      ...availableExtensionCompatibilityShape,
    }),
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
  "serviceRepository.inspect": serviceRepositoryInspectResultSchema,
  "serviceRepository.publish": z.strictObject({
    repository: repositoryIdSchema,
    commit: gitCommitSchema,
    transactionId: repositoryTransactionIdSchema,
    serviceIds: serviceIdListSchema,
  }),
  "serviceRepository.settle": z.strictObject({
    repository: repositoryIdSchema,
    outcome: z.enum(["commit", "rollback", "release"]),
    changed: z.boolean(),
  }),
  "serviceRepository.remove": z.strictObject({
    repository: repositoryIdSchema,
    removed: z.boolean(),
  }),
  "communityServices.inspect": communityServicesInspectResultSchema,
  // A refusal an operator must read is a successful result with a non-empty
  // list: a failed operation reaches the API only as its error class.
  "extensionDatabase.provision": z.strictObject({
    roles: z
      .array(
        z.strictObject({
          name: databaseRoleNameSchema,
          created: z.boolean(),
          schemas: z
            .array(z.string().regex(DATABASE_SCHEMA_NAME_PATTERN))
            .max(MAX_DATABASE_ROLE_SCHEMAS),
        }),
      )
      .max(8),
    refused: refusedDatabaseRolesSchema,
  }),
  "extensionDatabase.remove": z.strictObject({
    removedRoles: z.array(databaseRoleNameSchema).max(64),
    removedSchemas: z.array(z.string().regex(DATABASE_SCHEMA_NAME_PATTERN)).max(64),
    refused: refusedDatabaseRoleRemovalsSchema,
  }),
  "extensionVolumes.inspect": z.strictObject({
    /** Docker's names of the volumes labelled for the extension in the stack's project. */
    labelled: z.array(dockerVolumeNameSchema).max(MAX_EXTENSION_VOLUMES),
    /**
     * Declared volumes that exist with another extension's label; a null
     * `extensionId` is a label that names no extension id.
     */
    foreign: z
      .array(
        z.strictObject({ volume: dockerVolumeNameSchema, extensionId: serviceIdSchema.nullable() }),
      )
      .max(MAX_EXTENSION_VOLUMES),
  }),
  "extensionVolumes.remove": z.strictObject({
    removed: z.array(z.string().max(255)).max(256),
    inUse: z.array(z.string().max(255)).max(256),
    platformOwned: z.array(z.string().max(255)).max(256),
  }),
  "extensionNetworks.remove": z.strictObject({
    removed: z.array(z.string().max(255)).max(256),
    inUse: z.array(z.string().max(255)).max(256),
  }),
  "catalogIntegration.inspect": z.strictObject({
    integrationId: serviceIdSchema.nullable(),
    valid: z.boolean(),
    problems: z.array(z.string().max(1_024)).max(64),
    manifest: serviceManifestObjectSchema.nullable(),
  }),
  "catalogIntegration.publish": z.strictObject({
    integrationId: serviceIdSchema,
    transactionId: integrationTransactionIdSchema,
    manifestSha256: sha256Schema,
  }),
  "catalogIntegration.settle": z.strictObject({
    integrationId: serviceIdSchema,
    outcome: z.enum(["commit", "rollback"]),
    changed: z.boolean(),
  }),
  "catalogIntegration.remove": z.strictObject({
    integrationId: serviceIdSchema,
    removed: z.boolean(),
  }),
  "installedIntegrations.inspect": z.strictObject({
    integrations: z
      .array(
        z.strictObject({
          integrationId: serviceIdSchema,
          extensionId: serviceIdSchema.nullable(),
          status: z.enum(["ok", "needs_reinstall"]),
          reason: z.string().max(1_024).nullable(),
          source: integrationSourceSchema.nullable(),
          files: z.array(integrationFileSchema).max(MAX_RECORDED_FILES),
          pending: z.strictObject({ transactionId: integrationTransactionIdSchema }).nullable(),
        }),
      )
      .max(256),
    // Directories in the integration store the agent holds no record of.
    unrecorded: z.array(serviceIdSchema).max(256),
  }),
  "serviceSelection.apply": revision,
  "serviceSelection.inspect": z.strictObject({
    source: z.enum(["env", "file", "default"]),
    roots: z.array(serviceIdSchema).max(256),
  }),
  "serviceConfig.apply": revision,
  "integrationConfig.apply": revision,
  "vault.apply": revision,
  "data.inspect": dataInspectionResultSchema,
  "data.downloadOsm": data,
  "data.downloadFonts": data,
  "data.update": data.extend({ dataWorkflow: dataWorkflowReceiptSchema.optional() }),
  "data.convertOverpass": data,
  "data.link": data,
  "data.clean": data,
  "data.generateApiKeys": data,
  "data.overtureSync": data,
  "data.overturePull": data,
  "data.overtureIngest": data,
  "data.overtureExtract": data,
  "data.overtureConflate": data,
  "data.searchIndexBuild": data,
  "data.notablePlacesBuild": data,
  "motis.staging.restart": changed,
  "motis.staging.stop": confirmedMotisStop,
  "motis.primary.restart": changed,
  "motis.primary.stop": confirmedMotisStop,
  "motis.primary.promote": z.strictObject({ activeRunId: stableIdSchema }),
  "feedProxy.validateAndReload": z.strictObject({
    candidateId: stableIdSchema,
    reloaded: z.literal(true),
  }),
  "valhalla.traffic.disable": changed,
  "valhalla.traffic.inspect": inspection,
  "valhalla.traffic.maintain": z.union([
    z.strictObject({
      changed: z.literal(true),
      graphGeneration: z.string().regex(/^[0-9a-f]{64}$/),
      extractGeneration: z.string().regex(/^[0-9a-f]{64}$/),
      waysToEdgesGeneration: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    // No Valhalla container exists: nothing was touched.
    z.strictObject({ changed: z.literal(false), skipped: z.literal("valhalla_absent") }),
  ]),
  "valhalla.traffic.refreshWaysToEdges": changed,
  "postgis.capacity.inspect": z.strictObject({ availableBytes: z.number().int().nonnegative() }),
  "transitCredentials.inspect": z.strictObject({
    consumedCredentialsRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    catalogRevisionId: z.string().regex(/^[a-f0-9]{64}$/),
    requiredKeys: z.array(z.string().min(1).max(1024)).max(1000),
    hostCredentialsRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    owner: z.enum(["vault", "file", "environment", "unset"]),
    editable: z.boolean(),
    reason: z.string().max(512).nullable(),
    configuredKeys: z.array(z.string().min(1).max(1024)).max(10000),
    retainedKeys: z.array(z.string().min(1).max(1024)).max(10000),
    appliedCredentialsRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  "catalogPins.inspect": z
    .strictObject({
      active: catalogPinSetSchema.nullable(),
      catalogRevisionId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
    })
    .refine(
      (value) => value.catalogRevisionId === (value.active?.generationId ?? null),
      "Catalog pair/revision mismatch",
    ),
  "transitousLock.inspect": z.strictObject({
    active: transitousLockRecordSchema.nullable(),
    proposed: transitousLockRecordSchema.nullable(),
    proposal: catalogProposalSchema.nullable().optional(),
    validationInputs: catalogRuntimeInputsSchema.optional(),
    validationBlocker: z.string().max(1024).optional(),
    page: z
      .strictObject({
        proposals: z.array(catalogProposalSummarySchema).max(100),
        total: z.number().int().min(0).max(4096),
        offset: z.number().int().min(0).max(4096),
        nextOffset: z.number().int().min(0).max(4096).nullable(),
      })
      .optional(),
  }),
  "transitousLock.propose": z.strictObject({
    proposalId: z.uuid(),
    catalogRevisionId: z.string().regex(/^[a-f0-9]{64}$/),
    proposed: z.literal(true),
  }),
  "transitousLock.approve": pairedPinApprovalResultSchema,
  "transitousPin.inspect": z.strictObject({
    /** The pin the release ships. */
    release: transitousLockRecordSchema,
    /** The pin in effect: the release's, or one approved over it. */
    active: transitousLockRecordSchema,
  }),
  "gbfsCatalogLock.inspect": z.strictObject({
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    url: z.string().min(1).max(2_048),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    lockedAt: timestampSchema,
    lockedBy: actorLabelSchema,
  }),
  ...leaseResultSchemas,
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
  "serviceRepository.inspect": serviceRepositoryInspectResultSchema.extend({
    missingHostPaths: serviceRepositoryInspectResultSchema.shape.missingHostPaths.optional(),
  }),
  "communityServices.inspect": communityServicesInspectResultSchema.extend({
    services: z
      .array(
        communityServiceEntrySchema.extend({
          extensionId: communityServiceEntrySchema.shape.extensionId.default(null),
          approvedGrants: communityServiceEntrySchema.shape.approvedGrants.default([]),
        }),
      )
      .max(256),
    incompatible: communityServicesInspectResultSchema.shape.incompatible.default([]),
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
  if ("preparedRunId" in operation) return operation.preparedRunId;
  if ("candidateId" in operation && operation.candidateId) return operation.candidateId;
  if ("repository" in operation) return operation.repository;
  if ("extensionId" in operation && operation.extensionId) return operation.extensionId;
  if ("integrationId" in operation) return operation.integrationId;
  if ("regionId" in operation && operation.regionId) return operation.regionId;
  if ("dataTypeId" in operation) return operation.dataTypeId;
  if ("releaseId" in operation) return operation.releaseId;
  if ("revisionId" in operation) return operation.revisionId;
  return operation.kind;
}
