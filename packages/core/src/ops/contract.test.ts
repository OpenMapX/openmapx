import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type z from "zod/v4";
import { createCatalogPinSet } from "../catalog-pins/generation";
import { AGE_RECIPIENT_MAX_LENGTH, MAX_BACKUP_RECIPIENTS } from "../services/backup-recipients";
import {
  MAX_RECORDED_INVENTORY_BYTES,
  recordedInventoryBytes,
  recordedSourceBytes,
} from "../services/integration-records";
import {
  BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH,
  BACKUP_RESTORE_TESTS_MAX,
  BACKUP_STORE_MAX_ENTRIES,
} from "./backup-prune";
import { prepareConfigurationCandidate } from "./configuration-preparation";
import {
  authorizeOpsOperation,
  authorizeOpsResources,
  backupExportManifestSchema,
  DIAGNOSTIC_CHECK_ID_PATTERN,
  diagnosticCheckDocumentSchema,
  isTrustedConfigurationApplyOperation,
  MAX_PROTOCOL_NUMBER_LENGTH,
  OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES,
  OPS_ENVELOPE_SCHEMAS,
  OPS_KIND_POLICIES,
  OPS_MAX_BACKUP_ID_LENGTH,
  OPS_MAX_BACKUP_INVENTORY_ENTRIES,
  OPS_OPERATION_KINDS,
  OPS_RECEIVED_ENVELOPE_SCHEMAS,
  OPS_RECEIVED_RESULT_SCHEMAS,
  OPS_RECEIVED_STATUS_SCHEMAS,
  OPS_RESULT_SCHEMAS,
  OPS_STATUS_SCHEMAS,
  OpsContractError,
  type OpsOperation,
  type OpsRole,
  opsResourceId,
  parseBoundedOpsResult,
  parseBoundedReceivedOpsResult,
  parseOpsAdmission,
  parseOpsEventBatch,
  parseOpsJobStatus,
  parseOpsJobStatusForKind,
  parseOpsRequest,
  parseOpsResult,
  parseReceivedOpsResult,
  redactedOpsError,
} from "./contract";
import { controlTerminalReceiptDigest } from "./control-terminal-receipt";
import { opsExecutionBudget } from "./execution-identity";
import { configurationProjectionFingerprint } from "./fingerprint";
import {
  opsFailureResultSchema,
  processDiagnosticsSchema,
  receivedOpsFailureResultSchema,
  receivedProcessDiagnosticsSchema,
} from "./job-evidence";
import { SERVICE_ACTIONS } from "./service-results";

const issuedAt = "2026-08-23T18:00:00.000Z";
const expiresAt = "2026-08-23T18:00:20.000Z";
const maintenanceBinding = {
  maintenanceId: "11111111-1111-4111-8111-111111111111",
  candidateId: "22222222-2222-4222-8222-222222222222",
  applyOperationKey: "opk1_originalApply000001",
  applyOperationFingerprint: "a".repeat(64),
  expectedCurrentRevisionId: null,
  revisionId: `cfg1_${"b".repeat(43)}`,
  expectedSourceRevision: "33333333-3333-4333-8333-333333333333",
  coordinatorMode: "ensure-running" as const,
  followUp: "render-only" as const,
};

function request(operation: unknown, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    requestId: "ops1_0123456789abcdef",
    operationKey: "opk1_0123456789abcdef",
    issuedAt,
    expiresAt,
    operation,
    ...extra,
  };
}

/** An inventory entry of an instance backup as the agent lists it. */
function inventoryEntry(backupId: string) {
  const at = "2026-08-23T18:00:00.000Z";
  return {
    backupId,
    createdAt: at,
    expiresAt: "2026-09-22T18:00:00.000Z",
    release: "2026.11.0",
    manifestDigest: "f".repeat(64),
    manifestWithoutExpirySha256: "e".repeat(64),
    formatVersion: 1 as const,
    scope: "instance",
    labels: { "openmapx.purpose": "scheduled" },
    components: [
      {
        kind: "database",
        serviceId: "postgis",
        volumeId: "db",
        sizeBytes: 42,
        sha256: "a".repeat(64),
      },
      { kind: "recovery-kit", sizeBytes: 8, sha256: "b".repeat(64) },
    ],
    extensions: [{ id: "openconditions", version: "0.9.0" }],
    checks: { integrity: { at, ok: true }, restoreTest: null },
    restorable: true,
    foreign: false,
    incompatibleKeys: false,
    serviceCount: 1,
    volumeCount: 1,
    totalBytes: 50,
  };
}

const emptyInventory = {
  backups: [],
  nextCursor: null,
  warningCount: 0,
  importLeftovers: [],
  lastPrune: null,
  retentionDays: 30,
  verifying: false,
  instanceId: "0b6a3f0e-6a8f-4c3e-9f4a-2d8c1e7b5a90",
};

const transferIdentity = {
  executionId: "job1_abcdefghijklmnop",
  operationKey: "opk1_abcdefghijklmnop",
  fingerprint: "a".repeat(64),
  executionDeadlineAt: "2026-10-29T00:00:00.000Z",
};
const transferClaim = {
  claimId: "91a78b3e-208b-4ba4-9ddf-870fbdf1da22",
  stageId: "81a78b3e-208b-4ba4-9ddf-870fbdf1da22",
  ownerId: "admin",
  purpose: "prepared-artifact" as const,
  use: "validate-build" as const,
  identity: transferIdentity,
  sha256: "a".repeat(64),
  bytes: 4,
};
const candidatePayload = {
  domain: "maps.example.test",
  serviceConfigs: [],
  integrationConfigs: [],
  serviceSecrets: [],
};
const preparedCandidate = prepareConfigurationCandidate({
  role: "api",
  operationKey: "opk1_0123456789abcdef",
  payload: candidatePayload,
  issuedAtMs: Date.parse("2026-08-24T08:00:00.000Z"),
  nonce: "nonce_0123456789abcdef",
  operationForRevision: (revisionId, payloadDigest) => ({
    kind: "stack.render",
    revisionId,
    payloadDigest,
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running",
  }),
});
const samples: Record<(typeof OPS_OPERATION_KINDS)[number], OpsOperation> = {
  "artifactTransfer.capabilities": { kind: "artifactTransfer.capabilities", ownerId: "admin" },
  "artifactTransfer.export": {
    kind: "artifactTransfer.export",
    serviceId: "osrm",
    ownerId: "admin",
    expectedArtifactFingerprint: "a".repeat(64),
  },
  "artifactTransfer.previewImport": {
    kind: "artifactTransfer.previewImport",
    stageId: transferClaim.stageId,
    ownerId: "admin",
  },
  "artifactTransfer.import": {
    kind: "artifactTransfer.import",
    stageId: transferClaim.stageId,
    ownerId: "admin",
    expectedSha256: "a".repeat(64),
    previewFingerprint: "b".repeat(64),
    expectedCurrentRevisionId: null,
  },
  "integration.inventory": { kind: "integration.inventory" },
  "integration.inspectOwnership": {
    kind: "integration.inspectOwnership",
    integrationId: "fixture",
    expectedContentDigest: "a".repeat(64),
    ownerId: "admin",
    operationId: "81a78b3e-208b-4ba4-9ddf-870fbdf1da22",
  },
  "integration.remove": {
    kind: "integration.remove",
    transactionId: "81a78b3e-208b-4ba4-9ddf-870fbdf1da22",
    expectedContentDigest: "a".repeat(64),
  },
  "integration.inspectInstall": {
    kind: "integration.inspectInstall",
    ownerId: "admin",
    source: {
      kind: "artifact",
      url: "https://example.com/integration.tar.gz",
      sha256: "a".repeat(64),
    },
  },
  "integration.install": {
    kind: "integration.install",
    ownerId: "admin",
    inspectionId: "91a78b3e-208b-4ba4-9ddf-870fbdf1da22",
    expectedContentDigest: "a".repeat(64),
    operationId: "81a78b3e-208b-4ba4-9ddf-870fbdf1da22",
  },
  "integration.settle": {
    kind: "integration.settle",
    transactionId: "91a78b3e-208b-4ba4-9ddf-870fbdf1da22",
    decision: "commit",
    expectedContentDigest: "a".repeat(64),
  },
  "artifactTransfer.validate": {
    kind: "artifactTransfer.validate",
    stageId: transferClaim.stageId,
    ownerId: "admin",
    purpose: "prepared-artifact",
  },
  "artifactTransfer.create": {
    kind: "artifactTransfer.create",
    ownerId: "admin",
    purpose: "prepared-artifact",
    direction: "upload",
    operationKey: "opk1_abcdefghijklmnop",
    declaredBytes: 4,
  },
  "artifactTransfer.list": {
    kind: "artifactTransfer.list",
    ownerId: "admin",
    limit: 50,
    offset: 0,
  },
  "artifactTransfer.inspect": {
    kind: "artifactTransfer.inspect",
    stageId: transferClaim.stageId,
    ownerId: "admin",
    purpose: "prepared-artifact",
  },
  "artifactTransfer.delete": {
    kind: "artifactTransfer.delete",
    stageId: transferClaim.stageId,
    ownerId: "admin",
  },
  "artifactTransfer.claim": {
    kind: "artifactTransfer.claim",
    stageId: transferClaim.stageId,
    ownerId: "admin",
    purpose: "prepared-artifact",
    use: "validate-build",
    identity: transferIdentity,
    expectedSha256: "a".repeat(64),
  },
  "artifactTransfer.inspectClaim": {
    kind: "artifactTransfer.inspectClaim",
    stageId: transferClaim.stageId,
    ownerId: "admin",
    identity: transferIdentity,
  },
  "artifactTransfer.settle": {
    kind: "artifactTransfer.settle",
    claim: transferClaim,
    settlement: { outcome: "unknown", receiptId: "retained" },
  },
  "docker.status": { kind: "docker.status" },
  "stack.status": { kind: "stack.status" },
  "services.inspect": { kind: "services.inspect" },
  "services.stats": { kind: "services.stats" },
  "configuration.inspect": { kind: "configuration.inspect" },
  "configuration.sources.inspect": { kind: "configuration.sources.inspect" },
  "configurationMaintenance.prepare": {
    kind: "configurationMaintenance.prepare",
    ...maintenanceBinding,
  },
  "configurationMaintenance.inspect": {
    kind: "configurationMaintenance.inspect",
    maintenanceId: maintenanceBinding.maintenanceId,
  },
  "configurationMaintenance.apply": {
    kind: "configurationMaintenance.apply",
    maintenanceId: maintenanceBinding.maintenanceId,
  },
  "configurationMaintenance.settle": {
    kind: "configurationMaintenance.settle",
    maintenanceId: maintenanceBinding.maintenanceId,
    outcome: "abandon",
  },
  "configuration.hardlinks.preview": {
    kind: "configuration.hardlinks.preview",
    candidateId: maintenanceBinding.candidateId,
    revisionId: maintenanceBinding.revisionId,
    expectedCurrentRevisionId: null,
    expectedSourceRevision: maintenanceBinding.expectedSourceRevision,
    coordinatorMode: "ensure-running",
  },
  "configuration.hardlinks.apply": {
    kind: "configuration.hardlinks.apply",
    revisionId: maintenanceBinding.revisionId,
    coordinatorMode: "ensure-running",
  },
  "configuration.hardlinks.inspect": {
    kind: "configuration.hardlinks.inspect",
    revisionId: `cfg1_${"a".repeat(43)}`,
  },
  "configuration.candidate.retain": {
    kind: "configuration.candidate.retain",
    record: {
      version: 1,
      candidateId: "22222222-2222-4222-8222-222222222222",
      operationKey: "opk1_0123456789abcdef",
      operation: preparedCandidate.operation,
      sourceFingerprint: "a".repeat(64),
      expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
      snapshot: preparedCandidate.snapshot,
      payload: candidatePayload,
      privateOverlay: {},
      apiJobId: "33333333-3333-4333-8333-333333333333",
      actorId: "admin",
      parentOperationKey: "opk1_0123456789abcdef",
      parentFingerprint: "a".repeat(64),
      parentDeadlineAt: 1,
      affectedServiceIds: [],
      maintenanceId: null,
      prepareOperationKey: null,
    },
  },
  "configuration.candidate.read": {
    kind: "configuration.candidate.read",
    lookup: { candidateId: "22222222-2222-4222-8222-222222222222" },
  },
  "configuration.candidate.discard": {
    kind: "configuration.candidate.discard",
    operationKey: "opk1_0123456789abcdef",
  },
  "configuration.failure.inspect": {
    kind: "configuration.failure.inspect",
    attemptedRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "stack.render": {
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running",
    kind: "stack.render",
    revisionId: "config_20260823",
    payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  },
  "stack.start": { kind: "stack.start", expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}` },
  "stack.stop": { kind: "stack.stop" },
  "service.start": {
    kind: "service.start",
    serviceId: "motis",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.stop": { kind: "service.stop", serviceId: "motis" },
  "service.restart": { kind: "service.restart", serviceId: "motis" },
  "coreService.restart": {
    kind: "coreService.restart",
    serviceId: "api",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.recreate": {
    kind: "service.recreate",
    serviceId: "motis",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.recreateIsolated": {
    kind: "service.recreateIsolated",
    serviceId: "motis",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.image.stage": {
    kind: "service.image.stage",
    serviceId: "data-manager",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.pull": {
    kind: "service.pull",
    serviceId: "motis",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.remove": { kind: "service.remove", serviceId: "motis" },
  "service.update": {
    kind: "service.update",
    serviceId: "motis",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  },
  "service.build": { kind: "service.build", serviceId: "motis", regionId: "europe/germany" },
  "services.buildAll": { kind: "services.buildAll", failFast: true },
  "service.logs": { kind: "service.logs", serviceId: "motis", tail: 200 },
  "service.logs.follow": {
    kind: "service.logs.follow",
    serviceId: "motis",
    tail: 200,
    maxDurationSeconds: 300,
  },
  "dawarich.provisioning.inspect": { kind: "dawarich.provisioning.inspect" },
  "release.resolve": { kind: "release.resolve" },
  "release.images.pull": {
    kind: "release.images.pull",
    releaseId: "2026.08.23",
    manifestDigest: "a".repeat(64),
  },
  "release.inspect": { kind: "release.inspect" },
  "release.clear": { kind: "release.clear", releaseId: "checked-release" },
  "release.status": { kind: "release.status", updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" },
  "release.finish": { kind: "release.finish", updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" },
  "release.revert": { kind: "release.revert", updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" },
  "backup.list": { kind: "backup.list" },
  "backup.create": { kind: "backup.create", backupId: "pre-update-20260823" },
  "backup.restore": {
    kind: "backup.restore",
    backupId: "pre-update-20260823",
    serviceIds: ["postgis"],
    stopRunning: true,
  },
  "backup.delete": { kind: "backup.delete", backupId: "pre-update-20260823" },
  "backup.export.open": { kind: "backup.export.open", backupId: "pre-update-20260823" },
  "backup.prune.preview": { kind: "backup.prune.preview" },
  "backup.prune": {
    kind: "backup.prune",
    proof: {
      inventoryDigest: "a".repeat(64),
      policyRevision: "b".repeat(64),
      previewedAt: issuedAt,
      expiresAt,
      authenticator: "c".repeat(64),
    },
  },
  "backup.verify": { kind: "backup.verify", backupId: "pre-update-20260823", level: "integrity" },
  "system.diagnostics": { kind: "system.diagnostics" },
  "system.inspect": { kind: "system.inspect" },
  "host.storage.inspect": { kind: "host.storage.inspect" },
  "serviceRepository.inspect": {
    kind: "serviceRepository.inspect",
    url: "https://github.com/example/maps-services",
    ref: "v1.2.0",
  },
  "serviceRepository.publish": {
    kind: "serviceRepository.publish",
    url: "https://github.com/example/maps-services",
    commit: "a".repeat(40),
    extensionId: "maps-bundle",
    recovery: {
      selectionBefore: ["postgis"],
      touchedServiceIds: ["maps-tiles"],
      previouslyEnabledServiceIds: [],
    },
    serviceIds: ["maps-tiles"],
    approvedGrants: { "maps-tiles": ["gpu"] },
  },
  "serviceRepository.settle": {
    kind: "serviceRepository.settle",
    repository: "0123456789abcdef",
    transactionId: `txn1_${"b".repeat(24)}`,
    outcome: "commit",
  },
  "serviceRepository.remove": {
    kind: "serviceRepository.remove",
    repository: "0123456789abcdef",
    extensionId: "maps-bundle",
  },
  "communityServices.inspect": { kind: "communityServices.inspect" },
  "extensionDatabase.provision": { kind: "extensionDatabase.provision", extensionId: "demo-ext" },
  "extensionDatabase.remove": {
    kind: "extensionDatabase.remove",
    extensionId: "demo-ext",
    roles: ["demo_writer"],
  },
  "extensionVolumes.inspect": { kind: "extensionVolumes.inspect", extensionId: "demo-ext" },
  "extensionVolumes.remove": { kind: "extensionVolumes.remove", extensionId: "demo-ext" },
  "extensionNetworks.remove": { kind: "extensionNetworks.remove", extensionId: "demo-ext" },
  "catalogIntegration.inspect": {
    kind: "catalogIntegration.inspect",
    source: {
      kind: "artifact",
      url: "https://example.test/weather-radar-1.0.0.tar.gz",
      sha256: "c".repeat(64),
    },
  },
  "catalogIntegration.publish": {
    kind: "catalogIntegration.publish",
    integrationId: "weather-radar",
    source: { kind: "upload", sha256: "c".repeat(64) },
    extensionId: "maps-bundle",
  },
  "catalogIntegration.settle": {
    kind: "catalogIntegration.settle",
    integrationId: "weather-radar",
    transactionId: `itx1_${"d".repeat(24)}`,
    outcome: "rollback",
  },
  "catalogIntegration.remove": {
    kind: "catalogIntegration.remove",
    integrationId: "weather-radar",
    extensionId: "maps-bundle",
  },
  "installedIntegrations.inspect": { kind: "installedIntegrations.inspect" },
  "serviceSelection.apply": {
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running",
    kind: "serviceSelection.apply",
    revisionId: "selection_20260823",
    payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  },
  "serviceSelection.inspect": { kind: "serviceSelection.inspect" },
  "serviceConfig.apply": {
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running",
    kind: "serviceConfig.apply",
    serviceId: "motis",
    revisionId: "config_20260823",
    payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  },
  "integrationConfig.apply": {
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running",
    kind: "integrationConfig.apply",
    integrationId: "routing",
    revisionId: "config_20260823",
    payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  },
  "vault.apply": {
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running",
    kind: "vault.apply",
    serviceId: "motis",
    revisionId: "vault_20260823",
    payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  },
  "data.inspect": { kind: "data.inspect" },
  "data.downloadOsm": { kind: "data.downloadOsm", regionId: "europe/germany" },
  "data.downloadFonts": { kind: "data.downloadFonts" },
  "data.update": { kind: "data.update", countryCodes: ["DE"], failFast: true },
  "data.convertOverpass": { kind: "data.convertOverpass", regionId: "europe/germany" },
  "data.link": { kind: "data.link" },
  "data.clean": { kind: "data.clean", dataTypeId: "osm" },
  "data.generateApiKeys": {
    kind: "data.generateApiKeys",
    catalogRevisionId: "catalog_20260823",
  },
  "data.overtureSync": { kind: "data.overtureSync", regionId: "europe/germany" },
  "data.overturePull": { kind: "data.overturePull", regionId: "europe/germany" },
  "data.overtureIngest": { kind: "data.overtureIngest", regionId: "europe/germany" },
  "data.overtureExtract": { kind: "data.overtureExtract", regionId: "europe/germany" },
  "data.overtureConflate": {
    kind: "data.overtureConflate",
    regionId: "europe/germany",
    restart: true,
  },
  "data.searchIndexBuild": {
    kind: "data.searchIndexBuild",
    regionId: "europe/germany",
  },
  "data.notablePlacesBuild": { kind: "data.notablePlacesBuild" },
  "motis.staging.restart": { kind: "motis.staging.restart" },
  "motis.staging.stop": { kind: "motis.staging.stop" },
  "motis.primary.restart": { kind: "motis.primary.restart" },
  "motis.primary.stop": { kind: "motis.primary.stop" },
  "motis.primary.promote": { kind: "motis.primary.promote", preparedRunId: "run_20260823" },
  "feedProxy.validateAndReload": {
    kind: "feedProxy.validateAndReload",
    candidateId: "candidate_20260823",
  },
  "valhalla.traffic.disable": { kind: "valhalla.traffic.disable" },
  "valhalla.traffic.inspect": { kind: "valhalla.traffic.inspect" },
  "valhalla.traffic.maintain": {
    kind: "valhalla.traffic.maintain",
    plan: "rebuild-extract",
  },
  "valhalla.traffic.refreshWaysToEdges": { kind: "valhalla.traffic.refreshWaysToEdges" },
  "postgis.capacity.inspect": { kind: "postgis.capacity.inspect" },
  "catalogPins.inspect": { kind: "catalogPins.inspect" },
  "transitCredentials.inspect": {
    kind: "transitCredentials.inspect",
    catalogRevisionId: "a".repeat(64),
  },
  "transitousLock.inspect": { kind: "transitousLock.inspect" },
  "transitousLock.propose": {
    kind: "transitousLock.propose",
    proposalId: "00000000-0000-4000-8000-000000000001",
    baseGenerationId: null,
    pins: createCatalogPinSet(
      {
        ref: `main@${"a".repeat(40)}`,
        submodules: { "transitland-atlas": "b".repeat(40) },
        lockedAt: issuedAt,
        lockedBy: "fixture-actor",
      },
      {
        schemaVersion: 1,
        source: "mobilitydata-gbfs",
        commit: "c".repeat(40),
        url: `https://raw.githubusercontent.com/MobilityData/gbfs/${"c".repeat(40)}/systems.csv`,
        sha256: "d".repeat(64),
        lockedAt: issuedAt,
        lockedBy: "fixture-actor",
      },
    ),
    diffDigest: "e".repeat(64),
    sourcePolicyRevision: "f".repeat(64),
  },
  "transitousLock.approve": {
    kind: "transitousLock.approve",
    proposalId: "00000000-0000-4000-8000-000000000001",
    validationId: "00000000-0000-4000-8000-000000000002",
    expectedGenerationId: null,
    diffDigest: "a".repeat(64),
    acknowledgeLicenseChanges: false,
  },
  "gbfsCatalogLock.inspect": { kind: "gbfsCatalogLock.inspect" },
  "transitousPin.inspect": { kind: "transitousPin.inspect" },
  "lease.acquire": {
    kind: "lease.acquire",
    owner: {
      executor: "data-manager",
      principal: "data-manager",
      executionId: "91a78b3e-208b-4ba4-9ddf-870fbdf1da22",
      operationKey: "opk1_AAAAAAAAAAAAAAAAAAAA",
      operationFingerprint: "a".repeat(64),
      fingerprint: "b".repeat(64),
      deadlineAt: 1_900_000_000_000,
    },
    ownerKind: "data.update",
    targets: ["motis"],
  },
  "lease.read": { kind: "lease.read", leaseId: "91a78b3e-208b-4ba4-9ddf-870fbdf1da22" },
  "lease.update": {
    kind: "lease.update",
    leaseId: "91a78b3e-208b-4ba4-9ddf-870fbdf1da22",
    action: { action: "release" },
  },
};

it("compares projections independent of object ordering while preserving array and value identity", () => {
  const digest = configurationProjectionFingerprint({
    label: "before",
    nested: { a: 1, b: [true, false] },
  });
  expect(
    configurationProjectionFingerprint({ nested: { b: [true, false], a: 1 }, label: "before" }),
  ).toBe(digest);
  expect(
    configurationProjectionFingerprint({ label: "after", nested: { a: 1, b: [true, false] } }),
  ).not.toBe(digest);
  expect(
    configurationProjectionFingerprint({ label: "before", nested: { a: 1, b: [false, true] } }),
  ).not.toBe(digest);
});

describe("ops contract", () => {
  it("carries Docker's health of an inspected service, and only Docker's four values", () => {
    const decision = { available: true, execution: "direct", reason: null, workflow: null };
    const actions = Object.fromEntries(
      ["start", "stop", "restart", "update", "build", "logs", "pull", "apply"].map((action) => [
        action,
        decision,
      ]),
    );
    const entry = (health?: string) => ({
      services: [{ serviceId: "motis", state: "running", actions, ...(health ? { health } : {}) }],
    });
    expect(parseOpsResult("services.inspect", entry("starting"))).toEqual(entry("starting"));
    expect(parseOpsResult("services.inspect", entry())).toEqual(entry());
    expect(() => parseOpsResult("services.inspect", entry("unknown"))).toThrow();
  });

  it("carries when an inspected container started and how often Docker restarted it", () => {
    const decision = { available: true, execution: "direct", reason: null, workflow: null };
    const actions = Object.fromEntries(
      ["start", "stop", "restart", "update", "build", "logs", "pull", "apply"].map((action) => [
        action,
        decision,
      ]),
    );
    const entry = (extra: Record<string, unknown>) => ({
      services: [{ serviceId: "motis", state: "running", actions, ...extra }],
    });
    const started = { startedAt: "2026-11-30T08:00:00.123Z", restartCount: 2 };
    expect(parseOpsResult("services.inspect", entry(started))).toEqual(entry(started));
    expect(() => parseOpsResult("services.inspect", entry({ startedAt: "yesterday" }))).toThrow();
    expect(() => parseOpsResult("services.inspect", entry({ restartCount: -1 }))).toThrow();
    expect(() => parseOpsResult("services.inspect", entry({ restartCount: 1.5 }))).toThrow();
  });

  it("accepts an inspect entry without any runtime fact, as an earlier agent sends it", () => {
    const actions = Object.fromEntries(
      SERVICE_ACTIONS.map((action) => [
        action,
        { available: false, execution: "direct", reason: "unavailable", workflow: null },
      ]),
    );
    expect(
      parseOpsResult("services.inspect", {
        services: [{ serviceId: "api", state: "running", actions }],
      }).services,
    ).toHaveLength(1);
  });

  it("accepts runtime facts and the unverified state, and refuses malformed facts", () => {
    const actions = Object.fromEntries(
      SERVICE_ACTIONS.map((action) => [
        action,
        { available: false, execution: "direct", reason: "unavailable", workflow: null },
      ]),
    );
    const entry = {
      serviceId: "api",
      state: "running",
      actions,
      restartCount: 3,
      startedAt: "2026-11-25T09:00:00.123Z",
      containerId: "a".repeat(64),
      leasedUntil: "2026-11-25T11:00:00.000Z",
      drift: "current",
    };
    expect(parseOpsResult("services.inspect", { services: [entry] }).services[0]).toEqual(entry);
    expect(
      parseOpsResult("services.inspect", {
        services: [{ serviceId: "web", state: "unverified", actions }],
      }).services[0]?.state,
    ).toBe("unverified");
    for (const bad of [
      { restartCount: -1 },
      { containerId: "abc" },
      { drift: "sideways" },
      { startedAt: "yesterday" },
      { leasedUntil: "yesterday" },
    ]) {
      expect(
        () => parseOpsResult("services.inspect", { services: [{ ...entry, ...bad }] }),
        JSON.stringify(bad),
      ).toThrow();
    }
    expect(() =>
      parseOpsResult("stack.status", { services: [{ serviceId: "web", state: "unverified" }] }),
    ).toThrow();
  });

  it("refuses an unknown inspect field in the agent, drops it in the API and refuses an unknown state in both", () => {
    const actions = Object.fromEntries(
      SERVICE_ACTIONS.map((action) => [
        action,
        { available: false, execution: "direct", reason: "unavailable", workflow: null },
      ]),
    );
    expect(() =>
      parseOpsResult("services.inspect", {
        services: [{ serviceId: "api", state: "running", actions, cpuPercent: 3 }],
      }),
    ).toThrow();
    expect(
      parseReceivedOpsResult("services.inspect", {
        services: [{ serviceId: "api", state: "running", actions, cpuPercent: 3 }],
      }),
    ).toEqual({
      services: [{ serviceId: "api", state: "running", actions }],
    });
    expect(() =>
      parseReceivedOpsResult("services.inspect", {
        services: [{ serviceId: "api", state: "drifting", actions }],
      }),
    ).toThrow();
  });

  it("refuses an unknown statistics field in the agent and drops it in the API", () => {
    const host = { cpus: 4, memoryBytes: 8_160_437_862, dockerVersion: "27.3.1" };
    const entry = {
      serviceId: "api",
      cpuPercent: 12.5,
      memoryBytes: 536_870_912,
      memoryLimitBytes: null,
    };
    const later = {
      host: { ...host, kernel: "6.8" },
      services: [{ ...entry, pids: 12 }],
      sampledAt: "later",
    };
    expect(parseOpsResult("services.stats", { host, services: [entry] })).toEqual({
      host,
      services: [entry],
    });
    expect(() => parseOpsResult("services.stats", later)).toThrow();
    expect(parseReceivedOpsResult("services.stats", later)).toEqual({ host, services: [entry] });
    for (const wrong of [
      { cpuPercent: -1 },
      { memoryBytes: 1.5 },
      { memoryLimitBytes: 0 },
      { serviceId: "Not An Id" },
    ])
      expect(() =>
        parseOpsResult("services.stats", { host, services: [{ ...entry, ...wrong }] }),
      ).toThrow();
    expect(() =>
      parseOpsResult("services.stats", { host: { ...host, cpus: 0 }, services: [] }),
    ).toThrow();
  });

  it.each([
    "stack.start",
    "service.start",
    "service.stop",
    "service.restart",
    "service.recreate",
    "service.recreateIsolated",
    "service.remove",
  ] as const)("bounds %s with shutdown grace and settlement overhead", (kind) => {
    expect(OPS_KIND_POLICIES[kind]).toMatchObject({
      execution: "async",
      role: "api",
      timeoutMs: 630_000,
    });
  });

  it("carries verified mount names on removal and accepts older agents without them", () => {
    const result = { changed: true, retainedVolumes: ["demo-data"] };
    expect(parseOpsResult("service.remove", result)).toEqual(result);
    expect(parseReceivedOpsResult("service.remove", result)).toEqual(result);
    expect(parseReceivedOpsResult("service.remove", { changed: false })).toEqual({
      changed: false,
    });
    expect(() =>
      parseOpsResult("service.remove", { ...result, retainedVolumes: ["../x"] }),
    ).toThrow();
  });

  it("retains short operation budgets and expands long build budgets", () => {
    for (const [kind, timeoutMs] of [
      ["docker.status", 5_000],
      ["stack.status", 15_000],
      ["stack.render", 1_020_000],
      ["service.logs", 30_000],
      ["service.logs.follow", 900_000],
      ["service.pull", 900_000],
      ["service.build", 43_200_000],
      ["services.buildAll", 86_400_000],
      ["stack.stop", 300_000],
      ["service.update", 900_000],
    ] as const)
      expect(OPS_KIND_POLICIES[kind].timeoutMs).toBe(timeoutMs);
  });
  it("freezes one strict schema for every inventoried typed effect", () => {
    expect(Object.keys(samples).sort()).toEqual([...OPS_OPERATION_KINDS].sort());
    for (const operation of Object.values(samples)) {
      // Take the role from the policy table rather than re-deriving it from a
      // kind prefix: a prefix list silently omits every kind added later.
      const role: OpsRole = OPS_KIND_POLICIES[operation.kind].role;
      if (operation.kind === "data.generateApiKeys") {
        expect(() => parseOpsRequest(request(operation), { role })).toThrow(/not permitted/);
        continue;
      }
      // An apply's payload travels beside it and must match its digest.
      if (isTrustedConfigurationApplyOperation(operation)) {
        expect(() => parseOpsRequest(request(operation), { role })).toThrow(/Invalid/);
        continue;
      }
      expect(parseOpsRequest(request(operation), { role }).operation).toEqual(operation);
    }
  });

  it("rejects unknown fields and every general-runner escape hatch", () => {
    expect(parseOpsRequest(request(samples["service.start"]), { role: "api" }).operation).toEqual(
      samples["service.start"],
    );
    expect(() =>
      parseOpsRequest(request({ kind: "docker.status" }, { body: "secret" }), {
        role: "api",
      }),
    ).toThrow(OpsContractError);
    for (const field of [
      "command",
      "args",
      "path",
      "compose",
      "yaml",
      "environment",
      "containerName",
    ]) {
      expect(() =>
        parseOpsRequest(request({ ...samples["service.start"], [field]: "x" }), {
          role: "api",
        }),
      ).toThrow(OpsContractError);
    }
  });

  it.each([
    "https://sentinel-user:sentinel-password@example.test/integration.tgz",
    "https://example.test/integration.tgz?token=sentinel-query",
    "https://example.test/integration.tgz#sentinel-fragment",
  ])("rejects unsafe integration artifact locators before agent dispatch: %s", (url) => {
    const source = { kind: "artifact", url, sha256: "a".repeat(64) };
    for (const operation of [
      { kind: "catalogIntegration.inspect", source },
      { kind: "catalogIntegration.publish", integrationId: "fixture", source },
    ]) {
      expect(() => parseOpsRequest(request(operation), { role: "api" })).toThrow(OpsContractError);
    }
  });

  it("canonicalizes accepted integration artifact locators before dispatch", () => {
    const parsed = parseOpsRequest(
      request({
        kind: "catalogIntegration.inspect",
        source: {
          kind: "artifact",
          url: "https://ARTIFACTS.example.test:443/releases/../integration.tgz",
          sha256: "a".repeat(64),
        },
      }),
      { role: "api" },
    );

    expect(parsed.operation).toEqual({
      kind: "catalogIntegration.inspect",
      source: {
        kind: "artifact",
        url: "https://artifacts.example.test/integration.tgz",
        sha256: "a".repeat(64),
      },
    });
  });

  it("rejects flag-shaped, path-shaped and malformed service IDs", () => {
    for (const serviceId of ["--project", "../motis", "MOTIS", "motis/blue"]) {
      expect(() =>
        parseOpsRequest(request({ kind: "service.restart", serviceId }), {
          role: "api",
        }),
      ).toThrow(OpsContractError);
    }
  });

  it("bounds log tails and identifier lists", () => {
    for (const tail of [0, 2001, 1.5, "200"]) {
      expect(() =>
        parseOpsRequest(request({ kind: "service.logs", serviceId: "motis", tail }), {
          role: "api",
        }),
      ).toThrow(OpsContractError);
    }
    expect(() =>
      parseOpsRequest(
        request({
          kind: "backup.restore",
          backupId: "safe",
          serviceIds: Array.from({ length: 65 }, () => "motis"),
        }),
        { role: "api" },
      ),
    ).toThrow(OpsContractError);
  });

  it("strictly bounds backup identifiers and backup inventory output", () => {
    for (const backupId of [
      "--force",
      "../backup",
      ".hidden",
      "a".repeat(OPS_MAX_BACKUP_ID_LENGTH + 1),
    ]) {
      expect(() =>
        parseOpsRequest(request({ kind: "backup.delete", backupId }), { role: "api" }),
      ).toThrow(OpsContractError);
    }
    expect(() =>
      parseOpsRequest(request({ kind: "backup.list", path: "/host/backups" }), { role: "api" }),
    ).toThrow(OpsContractError);

    const usable = inventoryEntry("nightly-20260823");
    const inventory = {
      ...emptyInventory,
      backups: [
        usable,
        {
          backupId: "corrupt-entry",
          createdAt: "2026-08-23T19:00:00.000Z",
          serviceCount: 0,
          volumeCount: 0,
          totalBytes: 0,
          corrupt: true,
          corruptReason: "missing_manifest",
        },
        { ...inventoryEntry("missing-file"), corrupt: true, corruptReason: "missing_file" },
      ],
      warningCount: 1,
    };
    expect(parseOpsResult("backup.list", inventory)).toEqual(inventory);
    expect(() =>
      parseOpsResult("backup.list", {
        ...inventory,
        root: "/host/secret/path",
      }),
    ).toThrow();
    for (const invalidEntry of [
      { ...usable, formatVersion: 2 },
      { ...usable, formatVersion: undefined },
      { ...usable, release: undefined },
      { ...usable, manifestDigest: undefined },
      { ...usable, manifestWithoutExpirySha256: undefined },
      { ...usable, manifestWithoutExpirySha256: "invalid" },
      { ...usable, scope: undefined },
      { ...usable, labels: undefined },
      { ...usable, components: undefined },
      { ...usable, extensions: undefined },
      { ...usable, checks: undefined },
      { ...usable, restorable: undefined },
      { ...usable, foreign: undefined },
      { ...usable, incompatibleKeys: undefined },
      { ...usable, corruptReason: "missing_file" },
      { ...usable, verified: true },
      { ...usable, components: [{ ...usable.components[0], sha256: null }] },
      { ...usable, components: [{ ...usable.components[0], mode: "tar" }] },
      { ...usable, checks: { ...usable.checks, integrity: { at: usable.createdAt, ok: "yes" } } },
    ]) {
      expect(() =>
        parseOpsResult("backup.list", { ...emptyInventory, backups: [invalidEntry] }),
      ).toThrow();
    }
  });

  it("bounds the backup inventory at a full store and its listing extras", () => {
    const entries = (count: number) =>
      Array.from({ length: count }, (_, index) => inventoryEntry(`b${index}`));
    expect(
      parseOpsResult("backup.list", {
        ...emptyInventory,
        backups: entries(OPS_MAX_BACKUP_INVENTORY_ENTRIES),
      }).backups,
    ).toHaveLength(512);
    expect(() =>
      parseOpsResult("backup.list", {
        ...emptyInventory,
        backups: entries(OPS_MAX_BACKUP_INVENTORY_ENTRIES + 1),
      }),
    ).toThrow();
    const leftovers = Array.from(
      { length: 17 },
      (_, index) => `.import-${index.toString(16).padStart(16, "0")}`,
    );
    expect(
      parseOpsResult("backup.list", { ...emptyInventory, importLeftovers: leftovers.slice(0, 16) })
        .importLeftovers,
    ).toHaveLength(16);
    for (const invalid of [
      { importLeftovers: leftovers },
      { importLeftovers: [".import-xyz"] },
      { lastPrune: { at: "2026-12-01T00:00:00.000Z", ok: false, problems: Array(17).fill("b1") } },
      { lastPrune: { at: "2026-12-01T00:00:00.000Z", ok: true, extra: 1 } },
      { retentionDays: 0 },
      { retentionDays: undefined },
      { verifying: undefined },
      { instanceId: "not-a-uuid" },
      { instanceId: undefined },
      { nextCursor: undefined },
      { nextCursor: "../b1" },
      { nextCursor: "b".repeat(OPS_MAX_BACKUP_ID_LENGTH + 1) },
      {
        backups: [
          {
            ...inventoryEntry("b1"),
            components: [{ ...inventoryEntry("b1").components[0], volumeId: 'a"b' }],
          },
        ],
      },
    ])
      expect(() => parseOpsResult("backup.list", { ...emptyInventory, ...invalid })).toThrow();
    expect(parseOpsResult("backup.list", { ...emptyInventory, retentionDays: null })).toMatchObject(
      { retentionDays: null },
    );
    expect(parseOpsResult("backup.list", { ...emptyInventory, nextCursor: "b1" })).toMatchObject({
      nextCursor: "b1",
    });
  });

  it("pages the backup inventory by an optional cursor and limit, strictly", () => {
    const page = (fields: Record<string, unknown>) =>
      parseOpsRequest(request({ kind: "backup.list", ...fields }), { role: "api" }).operation;
    expect(page({})).toEqual({ kind: "backup.list" });
    expect(page({ cursor: "nightly-1", limit: 1 })).toEqual({
      kind: "backup.list",
      cursor: "nightly-1",
      limit: 1,
    });
    expect(page({ limit: OPS_MAX_BACKUP_INVENTORY_ENTRIES })).toMatchObject({ limit: 512 });
    for (const invalid of [
      { cursor: "../b1" },
      { cursor: "" },
      { cursor: "b".repeat(OPS_MAX_BACKUP_ID_LENGTH + 1) },
      { limit: 0 },
      { limit: OPS_MAX_BACKUP_INVENTORY_ENTRIES + 1 },
      { limit: 1.5 },
      { offset: 1 },
    ])
      expect(() => page(invalid)).toThrow(OpsContractError);
  });

  it("requires the next cursor in a received backup inventory page and drops later keys", () => {
    expect(() =>
      parseReceivedOpsResult("backup.list", { ...emptyInventory, nextCursor: undefined }),
    ).toThrow();
    expect(
      parseReceivedOpsResult("backup.list", { ...emptyInventory, nextCursor: "b1", pageTotal: 3 }),
    ).toEqual({ ...emptyInventory, nextCursor: "b1" });
  });

  it("drops a key a later agent adds to the backup inventory, and refuses it in its own check", () => {
    const later = {
      ...emptyInventory,
      futureTop: 1,
      backups: [{ ...inventoryEntry("b1"), futureEntry: true }],
    };
    expect(() => parseOpsResult("backup.list", later)).toThrow();
    const received = parseReceivedOpsResult("backup.list", later);
    expect(received).not.toHaveProperty("futureTop");
    expect(received.backups[0]).not.toHaveProperty("futureEntry");
    expect(received.backups[0]?.backupId).toBe("b1");
  });

  it("accepts both verification levels and refuses unknown keys in the request and result", () => {
    const restore = { kind: "backup.verify", backupId: "b1", level: "restore" };
    for (const operation of [
      { ...restore, level: "integrity" },
      { ...restore, manifestWithoutExpirySha256: "a".repeat(64) },
    ])
      expect(parseOpsRequest(request(operation), { role: "api" }).operation).toEqual(operation);
    for (const operation of [
      restore,
      { ...restore, manifestWithoutExpirySha256: "bad" },
      { kind: "backup.verify", backupId: "b1", level: "integrity", force: true },
      { kind: "backup.verify", backupId: "b1", level: "full" },
      { kind: "backup.verify", backupId: "b1" },
      { kind: "backup.verify", backupId: "../b1", level: "integrity" },
    ])
      expect(() => parseOpsRequest(request(operation), { role: "api" })).toThrow(OpsContractError);
    const at = "2026-12-01T04:30:00.000Z";
    const result = {
      integrity: { at, ok: true },
      restoreTest: { at, ok: false, durationMs: 12, skipped: "disk" },
    };
    expect(parseOpsResult("backup.verify", result)).toEqual(result);
    expect(parseOpsResult("backup.verify", { integrity: { at, ok: false } })).toEqual({
      integrity: { at, ok: false },
    });
    for (const reason of ["update", "restore", "deletion", "replacement"] as const) {
      const cancelled = { integrity: { at, ok: true }, restoreTestCancelled: reason };
      expect(parseOpsResult("backup.verify", cancelled)).toEqual(cancelled);
      // Cancelled before any integrity was read or recorded: none is reported.
      const unread = { integrity: null, restoreTestCancelled: reason };
      expect(parseOpsResult("backup.verify", unread)).toEqual(unread);
      expect(parseReceivedOpsResult("backup.verify", { ...unread, later: 1 })).toEqual(unread);
    }
    const refused = [
      { integrity: null },
      { integrity: null, restoreTest: result.restoreTest },
      { integrity: null, restoreTest: result.restoreTest, restoreTestCancelled: "update" },
    ];
    for (const invalid of [
      { ...result, extra: 1 },
      { integrity: { at, ok: true, extra: 1 } },
      { integrity: { at, ok: true }, restoreTest: { ...result.restoreTest, skipped: 7 } },
      { integrity: { at, ok: true }, restoreTestCancelled: "timeout" },
      {},
      ...refused,
    ])
      expect(() => parseOpsResult("backup.verify", invalid)).toThrow();
    // A reader ignores keys a later agent adds, but never reads a missing integrity as a pass.
    expect(parseReceivedOpsResult("backup.verify", { ...result, later: 1 })).toEqual(result);
    for (const invalid of refused)
      expect(() => parseReceivedOpsResult("backup.verify", invalid)).toThrow();
  });

  describe("backup export", () => {
    const manifest = {
      name: "b1",
      createdAt: "2026-12-01T04:00:00.000Z",
      expiresAt: "2026-12-31T04:00:00.000Z",
      labels: {},
      release: null,
    };
    const opened = {
      streamId: "0193a8f2-7c4e-4d21-9b3f-5e8a1c2d4f60",
      capability: "bkcap1.body.signature",
      contentLength: 10240,
      encrypted: false,
      recipients: [],
      manifestSha256: "a".repeat(64),
      manifest: { ...manifest, scope: "instance" },
    };

    it("accepts an export manifest with a scope this release does not know, and refuses a malformed one", () => {
      expect(backupExportManifestSchema.safeParse({ ...manifest, scope: "instance" }).success).toBe(
        true,
      );
      expect(
        backupExportManifestSchema.safeParse({ ...manifest, scope: "future-scope" }).success,
      ).toBe(true);
      expect(
        backupExportManifestSchema.safeParse({ ...manifest, scope: "Bad Scope" }).success,
      ).toBe(false);
      expect(
        backupExportManifestSchema.safeParse({ ...manifest, scope: "x".repeat(33) }).success,
      ).toBe(false);
      expect(
        backupExportManifestSchema.safeParse({
          ...manifest,
          scope: "instance",
          release: { release: "v1.0.0", manifestDigest: "b".repeat(64), ociDigest: null },
        }).success,
      ).toBe(true);
    });

    it("takes a backup name and nothing else", () => {
      expect(
        parseOpsRequest(request({ kind: "backup.export.open", backupId: "b1" }), { role: "api" })
          .operation,
      ).toEqual({ kind: "backup.export.open", backupId: "b1" });
      for (const operation of [
        { kind: "backup.export.open", backupId: "../b1" },
        { kind: "backup.export.open" },
        { kind: "backup.export.open", backupId: "b1", recipients: [] },
      ])
        expect(() => parseOpsRequest(request(operation), { role: "api" })).toThrow(
          OpsContractError,
        );
      expect(() =>
        parseOpsRequest(request({ kind: "backup.export.open", backupId: "b1" }), {
          role: "data-manager",
        }),
      ).toThrow(OpsContractError);
    });

    it("authorizes the export through the backup policy for that backup", async () => {
      const allowBackup = vi.fn(() => true);
      await expect(
        authorizeOpsResources({ kind: "backup.export.open", backupId: "b1" }, { allowBackup }),
      ).resolves.toBe(true);
      expect(allowBackup).toHaveBeenCalledWith("backup.export.open", "b1");
      await expect(
        authorizeOpsResources({ kind: "backup.export.open", backupId: "b1" }, {}),
      ).resolves.toBe(false);
    });

    it("checks the opened stream strictly, and drops a key a later agent adds when received", () => {
      expect(parseOpsResult("backup.export.open", opened)).toEqual(opened);
      expect(() => parseOpsResult("backup.export.open", { ...opened, futureField: 1 })).toThrow();
      expect(parseReceivedOpsResult("backup.export.open", { ...opened, futureField: 1 })).toEqual(
        opened,
      );
      for (const invalid of [
        { ...opened, streamId: "s1" },
        { ...opened, contentLength: -1 },
        { ...opened, manifestSha256: "A".repeat(64) },
        { ...opened, capability: "x".repeat(8193) },
        { ...opened, recipients: Array.from({ length: 9 }, () => `age1${"q".repeat(58)}`) },
        { ...opened, recipients: ["ssh-ed25519 AAAA"] },
        { ...opened, manifest: { ...opened.manifest, extra: 1 } },
      ])
        expect(() => parseOpsResult("backup.export.open", invalid)).toThrow();
    });

    it("holds the longest recipients, labels and capability within its result budget", () => {
      const worst = {
        ...opened,
        capability: "x".repeat(8192),
        contentLength: Number.MAX_SAFE_INTEGER,
        encrypted: true,
        recipients: Array.from(
          { length: MAX_BACKUP_RECIPIENTS },
          () => `age1${"q".repeat(AGE_RECIPIENT_MAX_LENGTH - 4)}`,
        ),
        manifest: {
          ...opened.manifest,
          name: "b".repeat(OPS_MAX_BACKUP_ID_LENGTH),
          scope: `s${"x".repeat(31)}`,
          labels: Object.fromEntries(
            Array.from({ length: 32 }, (_, index) => [
              `a${String(index).padStart(2, "0")}.${"k".repeat(124)}`,
              '"'.repeat(256),
            ]),
          ),
          release: {
            release: "r".repeat(128),
            manifestDigest: "b".repeat(64),
            ociDigest: "c".repeat(64),
          },
        },
      };
      const size = new TextEncoder().encode(
        JSON.stringify(parseOpsResult("backup.export.open", worst)),
      ).byteLength;
      expect(size).toBeLessThanOrEqual(OPS_KIND_POLICIES["backup.export.open"].maxResultBytes);
      expect(parseBoundedOpsResult("backup.export.open", worst)).toEqual(worst);
    });
  });

  it("accepts backup times only as toISOString writes them, at most to the millisecond", () => {
    const precise = "2026-12-01T04:30:00.1234Z";
    const offset = "2026-12-01T04:30:00.123+01:00";
    const preview = (at: string) => ({
      proof: {
        inventoryDigest: "a".repeat(64),
        policyRevision: "b".repeat(64),
        previewedAt: at,
        expiresAt: at,
        authenticator: "c".repeat(64),
      },
      cutoff: at,
      retentionDays: 30,
      policySource: "host" as const,
      candidates: [{ backupId: "b1", createdAt: at, expiresAt: at, totalBytes: 1, corrupt: false }],
      retainedCount: 0,
      corruptBackups: [],
    });
    for (const at of [
      "2026-12-01T04:30:00Z",
      "2026-12-01T04:30:00.1Z",
      "2026-12-01T04:30:00.123Z",
    ]) {
      expect(parseOpsResult("backup.verify", { integrity: { at, ok: true } })).toBeTruthy();
      expect(parseOpsResult("backup.prune.preview", preview(at))).toEqual(preview(at));
    }
    for (const at of [precise, offset]) {
      for (const field of ["previewedAt", "expiresAt"] as const)
        expect(() =>
          parseOpsResult("backup.prune.preview", {
            ...preview("2026-12-01T04:30:00.123Z"),
            proof: { ...preview("2026-12-01T04:30:00.123Z").proof, [field]: at },
          }),
        ).toThrow();
      const valid = preview("2026-12-01T04:30:00.123Z");
      expect(() => parseOpsResult("backup.prune.preview", { ...valid, cutoff: at })).toThrow();
      expect(() =>
        parseOpsResult("backup.prune.preview", {
          ...valid,
          candidates: [{ ...valid.candidates[0], createdAt: at }],
        }),
      ).toThrow();
      expect(() =>
        parseOpsResult("backup.prune.preview", {
          ...valid,
          candidates: [{ ...valid.candidates[0], expiresAt: at }],
        }),
      ).toThrow();
      expect(() => parseOpsResult("backup.verify", { integrity: { at, ok: true } })).toThrow();
      expect(() =>
        parseOpsResult("backup.list", {
          ...emptyInventory,
          backups: [{ ...inventoryEntry("b1"), createdAt: at }],
        }),
      ).toThrow();
      expect(() =>
        parseOpsResult("backup.list", { ...emptyInventory, lastPrune: { at, ok: true } }),
      ).toThrow();
      expect(() =>
        parseOpsResult("backup.list", {
          ...emptyInventory,
          backups: [
            {
              ...inventoryEntry("b1"),
              checks: {
                integrity: null,
                restoreTest: { at, ok: true, durationMs: 1, skipped: null },
              },
            },
          ],
        }),
      ).toThrow();
    }
  });

  it("accepts bounded data inventory paging and validates its typed result", () => {
    expect(parseOpsRequest(request({ kind: "data.inspect" }), { role: "api" }).operation).toEqual({
      kind: "data.inspect",
    });
    for (const field of ["path", "environment", "argv", "url"]) {
      expect(() =>
        parseOpsRequest(request({ kind: "data.inspect", [field]: "/host/data" }), {
          role: "api",
        }),
      ).toThrow();
    }
    const inventory = {
      osm: {
        items: [
          {
            artifactId: "a".repeat(64),
            filename: "synthetic.osm.pbf",
            region: "test",
            sizeBytes: 42,
            modifiedAt: "2026-08-23T18:00:00.000Z",
            sourceFingerprint: null,
            fingerprintState: "missing",
          },
        ],
        total: 1,
        limit: 50,
        offset: 0,
        unavailable: false,
      },
      builds: [
        {
          target: "valhalla",
          built: false,
          readiness: "unknown",
          reason: "Synthetic readiness unavailable",
          sizeBytes: null,
          sourceFingerprints: [],
          buildRecordVersion: null,
          region: null,
          runtimeImages: {},
        },
      ],
      motisTransitous: {
        configFound: false,
        datasetCount: 0,
        realtimeFeedCount: 0,
        gbfsFeedCount: 0,
        feedProxyUrlCount: 0,
        gbfsProxyUrl: null,
        feedProxyMode: "none",
        feedProxyConfigFound: false,
        feedProxyVarsFound: false,
        feedProxyFeedCount: 0,
        capabilityState: "missing",
        activeEpoch: null,
        candidateEpoch: null,
        testedAt: null,
        configHash: null,
        licenseHash: null,
        rentalProviderCount: 0,
        rentalProviderGroupCount: 0,
        rollbackAvailable: false,
        operationsProfile: "unknown",
        activeSlot: null,
        previousHealthySlot: null,
        preflightState: "missing",
        preflightRequiredDiskBytes: null,
        preflightFreeDiskBytes: null,
        pinProposalPending: false,
        crowdsourceState: "disabled-pending-review",
        gbfsCatalog: {
          state: "missing",
          commit: null,
          lockedAt: null,
          registryRows: 0,
          registryAdded: 0,
          transitousPreferred: 0,
          quarantined: 0,
          validationFailed: 0,
          sources: [],
        },
      },
    };
    expect(parseOpsResult("data.inspect", inventory)).toEqual(inventory);
    const fullPage = {
      ...inventory,
      osm: {
        items: Array.from({ length: 500 }, (_, i) => ({
          artifactId: i.toString(16).padStart(64, "0"),
          filename: "f".repeat(220) + ".osm.pbf",
          region: "r".repeat(220),
          sizeBytes: 42,
          modifiedAt: "2026-08-23T18:00:00.000Z",
          sourceFingerprint: "a".repeat(64),
          fingerprintState: "verified",
        })),
        total: 500,
        offset: 0,
        limit: 500,
        unavailable: false,
      },
    };
    expect(() => parseBoundedOpsResult("data.inspect", fullPage)).not.toThrow();
    expect(() =>
      parseOpsResult("data.inspect", { ...inventory, dataRoot: "/host/data" }),
    ).toThrow();
  });

  it("keeps system image inspection kind-only and requires explicit exact states", () => {
    expect(parseOpsRequest(request({ kind: "system.inspect" }), { role: "api" }).operation).toEqual(
      { kind: "system.inspect" },
    );
    expect(() =>
      parseOpsRequest(request({ kind: "system.inspect", image: "attacker/image:latest" }), {
        role: "api",
      }),
    ).toThrow();
    const result = {
      dockerReachable: true,
      composeReady: true,
      maintenanceReady: true,
      release: {
        currentReleaseId: "release-old",
        availableReleaseId: "release-new",
      },
      services: [
        {
          serviceId: "api",
          containerState: "running",
          pinnedImage: `ghcr.io/openmapx/api@sha256:${"a".repeat(64)}`,
          runningImageId: `sha256:${"b".repeat(64)}`,
          localImageId: `sha256:${"a".repeat(64)}`,
          releaseMember: true,
          state: "update_available",
        },
      ],
    };
    expect(parseOpsResult("system.inspect", result)).toEqual(result);
    const complete = {
      ...result,
      services: ["api", "web", "data-manager", "ops-agent", "transitous-runner"].map(
        (serviceId) => ({ ...result.services[0], serviceId }),
      ),
    };
    expect(parseOpsResult("system.inspect", complete)).toEqual(complete);
    expect(() =>
      parseOpsResult("system.inspect", {
        ...complete,
        services: [...complete.services, complete.services[0]],
      }),
    ).toThrow();
    for (const invalid of [
      { ...result, services: [{ ...result.services[0], state: "up-to-date" }] },
      { ...result, services: [{ ...result.services[0], localImageId: null }] },
      { ...result, release: { ...result.release, untrustedField: "unexpected" } },
      { ...result, containerName: "openmapx-api-1" },
    ]) {
      expect(() => parseOpsResult("system.inspect", invalid)).toThrow();
    }
  });

  it("accepts a storage result and refuses one with an unknown filesystem", () => {
    const result = {
      measuredAt: "2026-11-25T10:00:00.000Z",
      filesystems: [
        {
          id: "data",
          totalBytes: 100,
          freeBytes: 50,
          totalInodes: null,
          freeInodes: null,
          sharedWith: ["docker"],
          level: "ok",
        },
      ],
    };
    expect(parseOpsResult("host.storage.inspect", result)).toEqual(result);
    expect(() =>
      parseOpsResult("host.storage.inspect", {
        ...result,
        filesystems: [{ ...result.filesystems[0], id: "home" }],
      }),
    ).toThrow();
    expect(OPS_KIND_POLICIES["host.storage.inspect"]).toEqual({
      role: "api",
      execution: "sync",
      timeoutMs: 15_000,
      maxResultBytes: 16_384,
      emitsEvents: false,
    });
  });

  describe.each(["motis.primary.stop", "motis.staging.stop"] as const)(
    "%s confirmation",
    (kind) => {
      it.each([
        { changed: true, state: "stopped" },
        { changed: false, state: "stopped" },
        { changed: false, state: "absent" },
        { changed: true, state: "absent" },
      ])("accepts a confirmed result %j", (result) => {
        expect(parseOpsResult(kind, result)).toEqual(result);
      });

      it.each([
        { changed: true },
        { changed: false, state: "running" },
        { changed: false, state: "unknown" },
        { changed: true, state: "stopped", environment: ["SECRET=value"] },
      ])("rejects legacy or unconfirmed result %j", (result) => {
        expect(() => parseOpsResult(kind, result)).toThrow();
      });

      it("keeps stop authority limited to the data-manager", () => {
        expect(authorizeOpsOperation("data-manager", kind)).toBe(true);
        expect(authorizeOpsOperation("api", kind)).toBe(false);
      });
    },
  );

  it("gives the api role a read-only view of the Transitous pins, and nothing of the lock", () => {
    expect(authorizeOpsOperation("api", "transitousPin.inspect")).toBe(true);
    expect(authorizeOpsOperation("data-manager", "transitousPin.inspect")).toBe(false);
    for (const kind of [
      "transitousLock.inspect",
      "transitousLock.propose",
      "transitousLock.approve",
    ] as const) {
      expect(authorizeOpsOperation("api", kind)).toBe(false);
    }
    const pin = {
      ref: `main@${"a".repeat(40)}`,
      submodules: { "transitland-atlas": "b".repeat(40) },
      lockedAt: "2026-10-25T00:00:00.000Z",
      lockedBy: "dev@example.test",
    };
    expect(parseOpsResult("transitousPin.inspect", { release: pin, active: pin })).toEqual({
      release: pin,
      active: pin,
    });
    expect(() =>
      parseOpsResult("transitousPin.inspect", { release: pin, active: pin, proposed: pin }),
    ).toThrow();
  });

  it("authorizes roles from the operation kind without inspecting operation arguments", () => {
    expect(authorizeOpsOperation("api", "catalogPins.inspect")).toBe(true);
    expect(authorizeOpsOperation("data-manager", "catalogPins.inspect")).toBe(true);
    expect(authorizeOpsOperation("data-manager", "configuration.inspect")).toBe(false);
    expect(authorizeOpsOperation("api", "service.start")).toBe(true);
    expect(authorizeOpsOperation("api", "motis.primary.restart")).toBe(false);
    expect(authorizeOpsOperation("data-manager", "motis.primary.restart")).toBe(true);
    expect(authorizeOpsOperation("data-manager", "service.start")).toBe(false);
  });

  it("returns bounded error classes without retaining secret exception text", () => {
    const envelope = redactedOpsError(
      "ops1_0123456789abcdef",
      "runtime",
      new Error("Bearer super-secret docker stderr"),
    );
    expect(envelope).toEqual({
      version: 1,
      requestId: "ops1_0123456789abcdef",
      ok: false,
      error: { class: "runtime", message: "Operation failed" },
    });
  });

  it("strictly validates the fixed Dawarich provisioning inspection", () => {
    const inspection = {
      services: [
        { serviceId: "dawarich-app", state: "running" },
        { serviceId: "dawarich-sidekiq", state: "running" },
        { serviceId: "dawarich-postgis", state: "running" },
        { serviceId: "dawarich-redis", state: "running" },
      ],
      appliedGenerations: {
        app: "0123456789abcdef0123456789abcdef",
        worker: null,
      },
    };
    expect(parseOpsResult("dawarich.provisioning.inspect", inspection)).toEqual(inspection);
    expect(() =>
      parseOpsResult("dawarich.provisioning.inspect", {
        ...inspection,
        services: [{ serviceId: "redis", state: "running" }],
      }),
    ).toThrow();
    expect(() =>
      parseOpsResult("dawarich.provisioning.inspect", {
        ...inspection,
        appliedGenerations: { app: "../../secret", worker: null },
      }),
    ).toThrow();
    expect(() =>
      parseOpsResult("dawarich.provisioning.inspect", { ...inspection, environment: [] }),
    ).toThrow();
  });

  it("binds community repository operations to exact, bounded identities", () => {
    const publish = {
      kind: "serviceRepository.publish",
      url: "https://github.com/example/maps-services",
      commit: "a".repeat(40),
      extensionId: "maps-bundle",
      recovery: { selectionBefore: null, touchedServiceIds: [], previouslyEnabledServiceIds: [] },
      serviceIds: ["maps-tiles", "maps-router"],
      approvedGrants: { "maps-tiles": ["gpu", "privileged"] },
    };
    expect(parseOpsRequest(request(publish), { role: "api" }).operation).toEqual(publish);
    const inspect = {
      kind: "serviceRepository.inspect",
      url: publish.url,
      serviceIds: ["maps-tiles"],
    };
    expect(parseOpsRequest(request(inspect), { role: "api" }).operation).toEqual(inspect);
    const { serviceIds: _serviceIds, ...withoutServiceIds } = publish;
    const { approvedGrants: _approvedGrants, ...withoutGrants } = publish;
    for (const operation of [
      withoutServiceIds,
      withoutGrants,
      { ...publish, serviceIds: [] },
      { ...publish, serviceIds: ["maps-tiles", "maps-tiles"] },
      { ...publish, serviceIds: Array.from({ length: 65 }, (_, i) => `svc-${i}`) },
      { ...publish, approvedGrants: { "maps-other": ["gpu"] } },
      { ...publish, approvedGrants: { "maps-tiles": ["root"] } },
      { ...publish, approvedGrants: { "maps-tiles": ["privileged", "gpu"] } },
      { ...publish, approvedGrants: { "maps-tiles": ["gpu", "gpu"] } },
      { ...inspect, serviceIds: [] },
      { ...inspect, serviceIds: ["Bad_Id"] },
      { ...publish, url: "http://github.com/example/maps-services" },
      { ...publish, url: "ssh://git@github.com/example/maps-services" },
      { ...publish, url: "https://github.com/example/maps services" },
      { ...publish, url: "https://github.com/example/maps-services?ref=main" },
      { ...publish, commit: "a".repeat(7) },
      { ...publish, commit: "A".repeat(40) },
      { ...publish, recovery: { ...publish.recovery, touchedServiceIds: ["../x"] } },
      { ...publish, recovery: { ...publish.recovery, directory: "/tmp" } },
      { kind: "serviceRepository.inspect", url: publish.url, ref: "--upload-pack=x" },
      {
        kind: "serviceRepository.settle",
        repository: "0123456789abcdef",
        transactionId: "txn1_short",
        outcome: "commit",
      },
      {
        kind: "serviceRepository.settle",
        repository: "0123456789abcdef",
        transactionId: `txn1_${"b".repeat(24)}`,
        outcome: "discard",
      },
      { kind: "serviceRepository.remove", repository: "../services", extensionId: "maps-bundle" },
      { kind: "communityServices.inspect", repository: "0123456789abcdef" },
    ]) {
      expect(
        () => parseOpsRequest(request(operation), { role: "api" }),
        JSON.stringify(operation),
      ).toThrow(OpsContractError);
    }
    expect(() => parseOpsRequest(request(publish), { role: "data-manager" })).toThrow(
      OpsContractError,
    );
    expect(
      opsResourceId({
        kind: "serviceRepository.remove",
        repository: "0123456789abcdef",
        extensionId: "maps-bundle",
      }),
    ).toBe("0123456789abcdef");
  });

  it("carries only an extension id, and role names, into the extension resource operations", () => {
    for (const kind of [
      "extensionDatabase.provision",
      "extensionDatabase.remove",
      "extensionVolumes.inspect",
      "extensionVolumes.remove",
      "extensionNetworks.remove",
    ] as const) {
      expect(() => parseOpsRequest(request(samples[kind]), { role: "api" })).not.toThrow();
      for (const operation of [
        { kind, extensionId: "demo-ext", volume: "openmapx_openmapx-pgdata" },
        { kind, extensionId: "../x" },
        { kind },
      ]) {
        expect(
          () => parseOpsRequest(request(operation), { role: "api" }),
          JSON.stringify(operation),
        ).toThrow(OpsContractError);
      }
      expect(() => parseOpsRequest(request(samples[kind]), { role: "data-manager" })).toThrow(
        OpsContractError,
      );
    }
    for (const roles of [
      ["Robert'); DROP"],
      [],
      Array.from({ length: 65 }, (_, i) => `role_${i}`),
    ]) {
      expect(
        () =>
          parseOpsRequest(
            request({ kind: "extensionDatabase.remove", extensionId: "demo-ext", roles }),
            { role: "api" },
          ),
        JSON.stringify(roles),
      ).toThrow(OpsContractError);
    }
    expect(
      parseOpsRequest(
        request({
          kind: "extensionVolumes.inspect",
          extensionId: "demo-ext",
          volumes: ["openmapx-demo-data"],
        }),
        { role: "api" },
      ).operation,
    ).toEqual({
      kind: "extensionVolumes.inspect",
      extensionId: "demo-ext",
      volumes: ["openmapx-demo-data"],
    });
    const keep = { kind: "extensionVolumes.remove", extensionId: "demo-ext" } as const;
    expect(
      parseOpsRequest(request({ ...keep, keep: ["openmapx_openmapx-demo-data"] }), { role: "api" })
        .operation,
    ).toEqual({ ...keep, keep: ["openmapx_openmapx-demo-data"] });
    for (const names of [["../data"], ["a b"], Array.from({ length: 257 }, (_, i) => `v${i}`)])
      expect(
        () => parseOpsRequest(request({ ...keep, keep: names }), { role: "api" }),
        JSON.stringify(names),
      ).toThrow(OpsContractError);
  });

  it("returns refusals an operator reads as results of the extension resource operations", () => {
    expect(
      parseOpsResult("extensionDatabase.provision", {
        roles: [{ name: "demo_writer", created: true, schemas: ["demo"] }],
        refused: [{ role: "other_role", reason: "foreign-owner" }],
      }),
    ).toEqual({
      roles: [{ name: "demo_writer", created: true, schemas: ["demo"] }],
      refused: [{ role: "other_role", reason: "foreign-owner" }],
    });
    expect(
      parseOpsResult("extensionDatabase.remove", {
        removedRoles: ["demo_writer"],
        removedSchemas: ["demo"],
        refused: [],
      }),
    ).toEqual({ removedRoles: ["demo_writer"], removedSchemas: ["demo"], refused: [] });
    expect(
      parseOpsResult("extensionVolumes.remove", { removed: ["a"], inUse: [], platformOwned: [] }),
    ).toEqual({ removed: ["a"], inUse: [], platformOwned: [] });
    expect(parseOpsResult("extensionNetworks.remove", { removed: [], inUse: ["b"] })).toEqual({
      removed: [],
      inUse: ["b"],
    });
    const inspected = {
      labelled: ["openmapx_openmapx-demo-data"],
      foreign: [
        { volume: "openmapx-demo-db-data", extensionId: "other-ext" },
        { volume: "openmapx-demo-odd", extensionId: null },
      ],
    };
    expect(parseOpsResult("extensionVolumes.inspect", inspected)).toEqual(inspected);
    for (const [kind, result] of [
      ["extensionDatabase.provision", { roles: [], refused: [{ role: "x", reason: "taken" }] }],
      ["extensionDatabase.provision", { roles: [], refused: [], password: "a".repeat(64) }],
      [
        "extensionDatabase.remove",
        { removedRoles: ["Robert'); DROP"], removedSchemas: [], refused: [] },
      ],
      ["extensionVolumes.remove", { removed: [], inUse: [] }],
      ["extensionVolumes.inspect", { labelled: ["../escape"], foreign: [] }],
      ["extensionVolumes.inspect", { labelled: [] }],
      [
        "extensionVolumes.inspect",
        { labelled: [], foreign: [{ volume: "v", extensionId: "Not An Id" }] },
      ],
    ] as const) {
      expect(() => parseOpsResult(kind, result), JSON.stringify(result)).toThrow();
    }
  });

  it("bounds community repository inspection results", () => {
    const inspection = {
      url: "https://github.com/example/maps-services",
      repository: "0123456789abcdef",
      commit: "a".repeat(40),
      valid: false,
      problems: ["service.json: invalid"],
      missingHostPaths: ["/srv/tiles"],
      services: [{ path: "tiles", manifest: { id: "maps-tiles" } }],
    };
    expect(parseOpsResult("serviceRepository.inspect", inspection)).toEqual(inspection);
    for (const missingHostPaths of [["relative/path"], ["/srv/a b"], undefined])
      expect(() =>
        parseOpsResult("serviceRepository.inspect", { ...inspection, missingHostPaths }),
      ).toThrow();
    expect(() =>
      parseOpsResult("serviceRepository.inspect", {
        ...inspection,
        problems: Array.from({ length: 65 }, () => "x"),
      }),
    ).toThrow();
    expect(() =>
      parseOpsResult("serviceRepository.inspect", { ...inspection, checkout: "/srv" }),
    ).toThrow();
  });

  it("reports each installed community service with its extension and approved grants", () => {
    const service = {
      repository: "0123456789abcdef",
      directory: "/srv/openmapx/infra/docker/state/ops-agent/community/0123456789abcdef/tiles",
      manifest: { id: "maps-tiles" },
      extensionId: "maps-bundle",
      approvedGrants: ["gpu", "privileged"],
    };
    const result = {
      revisionId: `authority1_${"a".repeat(43)}`,
      repositories: [],
      services: [service, { ...service, extensionId: null, approvedGrants: [] }],
      incompatible: [],
    };
    expect(parseOpsResult("communityServices.inspect", result)).toEqual(result);
    for (const entry of [
      { ...service, extensionId: undefined },
      { ...service, approvedGrants: undefined },
      { ...service, extensionId: "Bad_Id" },
      { ...service, approvedGrants: ["root"] },
      { ...service, approvedGrants: Array.from({ length: 65 }, (_, i) => `device:/dev/d${i}`) },
    ]) {
      expect(
        () => parseOpsResult("communityServices.inspect", { ...result, services: [entry] }),
        JSON.stringify(entry),
      ).toThrow();
    }
  });

  it("reports the services of recorded repositories this release cannot run", () => {
    const retired = {
      repository: "0123456789abcdef",
      serviceId: "old-svc",
      extensionId: "example",
      requiredPlatform: "9.0",
      reason: "platform",
      hasContainer: true,
    };
    const result = {
      revisionId: `authority1_${"a".repeat(43)}`,
      repositories: [],
      services: [],
      incompatible: [retired, { ...retired, extensionId: null, reason: "rules" }],
    };
    expect(parseOpsResult("communityServices.inspect", result)).toEqual(result);
    expect(() =>
      parseOpsResult("communityServices.inspect", { ...result, incompatible: undefined }),
    ).toThrow();
    for (const entry of [
      { ...retired, reason: "webPlatform" },
      { ...retired, hasContainer: undefined },
      { ...retired, serviceId: "Bad_Id" },
      { ...retired, requiredPlatform: "9".repeat(34) },
      { ...retired, directory: "/srv" },
    ])
      expect(
        () => parseOpsResult("communityServices.inspect", { ...result, incompatible: [entry] }),
        JSON.stringify(entry),
      ).toThrow();
  });

  describe("reading a result from an agent of the previous release", () => {
    // Exactly what that agent sends: none of the fields this release added.
    const previousCommunityServices = {
      revisionId: `authority1_${"a".repeat(43)}`,
      repositories: [],
      services: [
        {
          repository: "0123456789abcdef",
          directory: "/srv/openmapx/infra/docker/state/ops-agent/community/0123456789abcdef/tiles",
          manifest: { id: "maps-tiles" },
        },
      ],
    };
    const previousRepositoryInspection = {
      url: "https://github.com/example/maps-services",
      repository: "0123456789abcdef",
      commit: "a".repeat(40),
      valid: true,
      problems: [],
      services: [{ path: "tiles", manifest: { id: "maps-tiles" } }],
    };
    const direct = { available: true, execution: "direct", reason: null, workflow: null };
    const previousServices = {
      services: [
        {
          serviceId: "motis",
          state: "running",
          actions: Object.fromEntries(
            ["start", "stop", "restart", "update", "build", "logs", "pull", "apply"].map((a) => [
              a,
              direct,
            ]),
          ),
        },
      ],
    };

    it("reads missing community service fields as nothing approved and nothing incompatible", () => {
      expect(
        parseReceivedOpsResult("communityServices.inspect", previousCommunityServices),
      ).toEqual({
        ...previousCommunityServices,
        services: [
          { ...previousCommunityServices.services[0], extensionId: null, approvedGrants: [] },
        ],
        incompatible: [],
      });
    });

    it("leaves unchecked host paths absent instead of reading them as present", () => {
      const read = parseReceivedOpsResult(
        "serviceRepository.inspect",
        previousRepositoryInspection,
      );
      expect(read).toEqual(previousRepositoryInspection);
      expect("missingHostPaths" in read).toBe(false);
    });

    it("reads a release inspection without extension compatibility as unknown, not compatible", () => {
      const previous = { configuredSelector: "main", availableReleaseId: "v1.2.0" };
      const read = parseReceivedOpsResult("release.inspect", previous);
      expect(read).toEqual(previous);
      expect(read.availableExtensionProtocols).toBeUndefined();
      const named = {
        ...previous,
        availableExtensionProtocols: { platform: "1.0", webPlatform: "2.0" },
        availableIncompatibleExtensions: [
          {
            extensionId: "maps",
            kind: "integration",
            id: "overlay",
            reason: "webPlatform",
            required: "1.0",
          },
        ],
      };
      expect(parseOpsResult("release.inspect", named)).toEqual(named);
      expect(
        parseOpsResult("system.inspect", {
          dockerReachable: true,
          composeReady: true,
          maintenanceReady: true,
          release: named,
          services: [],
        }).release,
      ).toEqual(named);
      for (const entry of [
        { extensionId: "maps", kind: "extension", id: "x", reason: "platform", required: "1.0" },
        { extensionId: "maps", kind: "service", id: "x", reason: "rules", required: "1.0" },
        {
          extensionId: "maps",
          kind: "service",
          id: "x",
          reason: "platform",
          required: "1".repeat(34),
        },
      ])
        expect(() =>
          parseOpsResult("release.inspect", { ...named, availableIncompatibleExtensions: [entry] }),
        ).toThrow();
    });

    it("the agent's own result check refuses an unknown field, while received results drop unknown keys and refuse unknown enums", () => {
      const inspected = {
        configuredSelector: "stable",
        checkedSelector: "stable",
        checkedAt: "2026-12-01T00:00:00.000Z",
        currentSequence: 12,
        availableSequence: 13,
        relation: "newer" as const,
        refusal: { code: "below_floor" as const, message: "Update to 1.2.0 first." },
        migratesDatabase: true,
        availableImpacts: ["migration", "operator-action"],
        availableReleases: ["1.2.0", "1.3.0"],
        availableCreatedAt: "2026-12-01T00:00:00.000Z",
        availableSourceRevision: "a".repeat(40),
        currentImagesBytes: 123_456,
      };
      expect(parseOpsResult("release.inspect", inspected)).toEqual(inspected);
      expect(
        parseOpsResult("system.inspect", {
          dockerReachable: true,
          composeReady: true,
          maintenanceReady: true,
          release: inspected,
          services: [],
        }).release,
      ).toEqual(inspected);
      expect(() =>
        parseOpsResult("release.inspect", { configuredSelector: "stable", laterField: 1 }),
      ).toThrow();
      const received = parseReceivedOpsResult("release.inspect", {
        ...inspected,
        laterField: 1,
      });
      expect(received).toEqual(inspected);
      expect("laterField" in received).toBe(false);
      expect(() =>
        parseReceivedOpsResult("release.inspect", {
          configuredSelector: "stable",
          relation: "sideways",
        }),
      ).toThrow();
      expect(() =>
        parseReceivedOpsResult("release.inspect", {
          configuredSelector: "stable",
          refusal: { code: "unknown_reason", message: "Refused" },
        }),
      ).toThrow();
    });

    it("the agent's own result check refuses an unknown release.status field, and only update, progress and open are required", () => {
      const schema = OPS_RESULT_SCHEMAS["release.status"];
      expect(
        schema.safeParse({ update: null, progress: null, open: false, extra: 1 }).success,
      ).toBe(false);
      expect(schema.safeParse({ update: null, progress: null, open: false }).success).toBe(true);
      const update = {
        version: 1,
        updateId: "11111111-1111-4111-8111-111111111111",
        apiJobId: null,
        maintenanceId: null,
        from: {
          releaseId: "1.0.0",
          manifestDigest: `sha256:${"1".repeat(64)}`,
          ociDigest: null,
          revisionId: `cfg1_${"0".repeat(43)}`,
          agentImageId: `sha256:${"2".repeat(64)}`,
        },
        to: {
          releaseId: "1.1.0",
          manifestDigest: `sha256:${"3".repeat(64)}`,
          ociDigest: null,
          imagePrefix: "ghcr.io/openmapx",
          helperImageId: `sha256:${"4".repeat(64)}`,
        },
        backupId: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      };
      const progress = {
        version: 1,
        updateId: update.updateId,
        attemptId: "22222222-2222-4222-8222-222222222222",
        outcome: "partial",
        phase: "",
        fingerprintBefore: null,
        committedRevisionId: null,
        failedService: null,
        message: null,
        services: [
          {
            id: "api",
            phase: "replaced",
            imageId: null,
            containerId: null,
            generation: null,
            state: null,
            health: null,
          },
        ],
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const status = { update, progress, open: true, hardlinks: "failed" };
      expect(parseOpsResult("release.status", status)).toEqual(status);
      expect(
        schema.safeParse({ ...status, update: { ...update, to: { ...update.to, manifest: "{}" } } })
          .success,
      ).toBe(false);
      expect(
        schema.safeParse({ ...status, progress: { ...progress, laterField: 1 } }).success,
      ).toBe(false);
      const received = parseReceivedOpsResult("release.status", {
        ...status,
        laterStatusField: [],
        update: { ...update, laterField: 1 },
      });
      expect(received).toEqual(status);
      expect("laterStatusField" in received).toBe(false);
      expect(() =>
        parseReceivedOpsResult("release.status", { ...status, hardlinks: "skipped" }),
      ).toThrow();
      expect(() =>
        parseReceivedOpsResult("release.status", {
          ...status,
          progress: { ...progress, outcome: "sideways" },
        }),
      ).toThrow();
    });

    it("accepts release.status with engineHolds and still refuses an unknown field", () => {
      const base = { update: null, progress: null, open: false };
      const hold = { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: "img" };
      expect(
        OPS_RESULT_SCHEMAS["release.status"].safeParse({ ...base, engineHolds: [hold] }).success,
      ).toBe(true);
      expect(
        OPS_RESULT_SCHEMAS["release.status"].safeParse({
          ...base,
          engineHolds: [{ ...hold, extra: 1 }],
        }).success,
      ).toBe(false);
      expect(
        parseReceivedOpsResult("release.status", {
          ...base,
          engineHolds: [{ ...hold, extra: 1 }],
        }),
      ).toEqual({ ...base, engineHolds: [hold] });
    });

    it("accepts release.status with environmentChanged and refuses a non-boolean", () => {
      const base = { update: null, progress: null, open: false };
      expect(
        OPS_RESULT_SCHEMAS["release.status"].safeParse({ ...base, environmentChanged: true })
          .success,
      ).toBe(true);
      expect(
        OPS_RESULT_SCHEMAS["release.status"].safeParse({ ...base, environmentChanged: "yes" })
          .success,
      ).toBe(false);
      expect(
        parseReceivedOpsResult("release.status", { ...base, environmentChanged: false }),
      ).toEqual({ ...base, environmentChanged: false });
      expect(() =>
        parseReceivedOpsResult("release.status", { ...base, environmentChanged: "yes" }),
      ).toThrow();
    });

    it("accepts the running release's source revision in release.inspect and system.inspect", () => {
      const currentSourceRevision = "c".repeat(40);
      expect(
        OPS_RESULT_SCHEMAS["release.inspect"].safeParse({ currentSourceRevision }).success,
      ).toBe(true);
      expect(
        OPS_RESULT_SCHEMAS["release.inspect"].safeParse({ currentSourceRevision: "main" }).success,
      ).toBe(false);
      const inspection = {
        dockerReachable: true,
        composeReady: true,
        maintenanceReady: true,
        release: { currentSourceRevision },
        services: [],
      };
      expect(parseOpsResult("system.inspect", inspection)).toEqual(inspection);
    });

    it("accepts the running release's creation time in release.inspect and system.inspect", () => {
      const currentCreatedAt = "2026-11-01T00:00:00.000Z";
      expect(OPS_RESULT_SCHEMAS["release.inspect"].safeParse({ currentCreatedAt }).success).toBe(
        true,
      );
      expect(
        OPS_RESULT_SCHEMAS["release.inspect"].safeParse({ currentCreatedAt: "yesterday" }).success,
      ).toBe(false);
      const inspection = {
        dockerReachable: true,
        composeReady: true,
        maintenanceReady: true,
        release: { currentCreatedAt },
        services: [],
      };
      expect(parseOpsResult("system.inspect", inspection)).toEqual(inspection);
    });

    it("accepts release.status with revertEnvironmentChanged and refuses a non-boolean", () => {
      const base = { update: null, progress: null, open: false };
      expect(
        OPS_RESULT_SCHEMAS["release.status"].safeParse({ ...base, revertEnvironmentChanged: true })
          .success,
      ).toBe(true);
      expect(
        parseReceivedOpsResult("release.status", { ...base, revertEnvironmentChanged: false }),
      ).toEqual({ ...base, revertEnvironmentChanged: false });
      expect(() =>
        parseReceivedOpsResult("release.status", { ...base, revertEnvironmentChanged: "yes" }),
      ).toThrow();
    });

    it("drops an engine hold it cannot read, such as wider bounds a later agent sends, and keeps the rest", () => {
      const base = { update: null, progress: null, open: false };
      const hold = { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: "img" };
      const status = {
        ...base,
        engineHolds: [
          hold,
          { ...hold, imageMajor: 0 },
          { ...hold, serviceId: "Later_Service" },
          { ...hold, foundMajors: Array.from({ length: 17 }, (_, index) => index + 1) },
          { ...hold, heldImage: "later image" },
          { serviceId: "redis" },
          { ...hold, serviceId: "postgis-two", laterField: 1 },
        ],
      };
      expect(OPS_RESULT_SCHEMAS["release.status"].safeParse(status).success).toBe(false);
      expect(parseReceivedOpsResult("release.status", status)).toEqual({
        ...base,
        engineHolds: [hold, { ...hold, serviceId: "postgis-two" }],
      });
      expect(parseReceivedOpsResult("release.status", base)).not.toHaveProperty("engineHolds");
      expect(() =>
        parseReceivedOpsResult("release.status", { ...base, engineHolds: "none" }),
      ).toThrow();
    });

    it("drops a held root it cannot read, such as a later reason, and keeps the rest of release.status", () => {
      const known = {
        leaseId: "33333333-3333-4333-8333-333333333333",
        reason: "attempts_unreadable",
        since: "2026-12-08T10:00:00.000Z",
      };
      const status = {
        update: null,
        progress: null,
        open: false,
        heldRoots: [
          known,
          { ...known, leaseId: "44444444-4444-4444-8444-444444444444", reason: "later_reason" },
          { leaseId: "not-a-uuid" },
          { ...known, leaseId: "55555555-5555-4555-8555-555555555555", laterField: 1 },
        ],
      };
      expect(OPS_RESULT_SCHEMAS["release.status"].safeParse(status).success).toBe(false);
      expect(parseReceivedOpsResult("release.status", status)).toEqual({
        update: null,
        progress: null,
        open: false,
        heldRoots: [known, { ...known, leaseId: "55555555-5555-4555-8555-555555555555" }],
      });
      expect(
        parseReceivedOpsResult("release.status", { update: null, progress: null, open: false }),
      ).not.toHaveProperty("heldRoots");
      expect(() =>
        parseReceivedOpsResult("release.status", { ...status, heldRoots: "none" }),
      ).toThrow();
    });

    it("fits the largest release.status the schemas allow within its result budget", () => {
      // Control characters cost six bytes each once encoded as JSON.
      const escaped = (length: number) => "\u0001".repeat(length);
      const longId = (fill: string) => `a${fill.repeat(127)}`;
      const updateId = "11111111-1111-4111-8111-111111111111";
      const update = {
        version: 1,
        updateId,
        apiJobId: escaped(128),
        maintenanceId: "33333333-3333-4333-8333-333333333333",
        from: {
          releaseId: longId("1"),
          manifestDigest: `sha256:${"1".repeat(64)}`,
          ociDigest: `sha256:${"5".repeat(64)}`,
          revisionId: `cfg1_${"0".repeat(43)}`,
          agentImageId: `sha256:${"2".repeat(64)}`,
        },
        to: {
          releaseId: longId("2"),
          manifestDigest: `sha256:${"3".repeat(64)}`,
          ociDigest: `sha256:${"6".repeat(64)}`,
          imagePrefix: `ghcr.io/${"o".repeat(247)}`,
          helperImageId: `sha256:${"4".repeat(64)}`,
        },
        backupId: longId("b"),
        createdAt: "2026-12-01T00:00:00.000Z",
      };
      const serviceId = (index: number) =>
        `${String(index).padStart(3, "0")}${"s".repeat(45)}`.slice(0, 48);
      const progress = {
        version: 1,
        updateId,
        attemptId: "22222222-2222-4222-8222-222222222222",
        outcome: "partial",
        phase: escaped(64),
        fingerprintBefore: {
          newestMigrationAt: Number.MAX_SAFE_INTEGER,
          extensionMigrations: {
            count: Number.MAX_SAFE_INTEGER,
            newestAppliedAt: Number.MAX_SAFE_INTEGER,
          },
        },
        committedRevisionId: `cfg1_${"9".repeat(43)}`,
        failedService: serviceId(0),
        message: escaped(1024),
        services: Array.from({ length: 128 }, (_, index) => ({
          id: serviceId(index),
          phase: escaped(64),
          imageId: `sha256:${"7".repeat(64)}`,
          containerId: "c".repeat(64),
          generation: `cfg1_${"8".repeat(43)}`,
          state: escaped(16),
          health: escaped(16),
        })),
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const engineHolds = Array.from({ length: 64 }, (_, index) => ({
        serviceId: `${String(index).padStart(2, "0")}${"h".repeat(62)}`,
        imageMajor: Number.MAX_SAFE_INTEGER,
        foundMajors: Array.from({ length: 16 }, () => Number.MAX_SAFE_INTEGER),
        heldImage: `r${"i".repeat(511)}`,
      }));
      const heldRoots = Array.from({ length: 64 }, (_, index) => ({
        leaseId: `${String(index).padStart(8, "0")}-4444-4444-8444-444444444444`,
        reason: "maintenance_unreadable",
        since: "2026-12-01T00:00:00.000000000+14:00",
      }));
      const status = {
        update,
        progress,
        open: true,
        hardlinks: "unchanged",
        engineHolds,
        heldRoots,
      };
      const bytes = new TextEncoder().encode(
        JSON.stringify(parseOpsResult("release.status", status)),
      ).byteLength;
      expect(bytes).toBeGreaterThan(64 * 1024);
      expect(bytes).toBeLessThanOrEqual(OPS_KIND_POLICIES["release.status"].maxResultBytes);
      expect(parseBoundedOpsResult("release.status", status)).toEqual(status);
    });

    it("reads a pull result with or without the helper's plan, and refuses an unpinned plan image", () => {
      const images = [{ image: "api" as const, imageId: `sha256:${"a".repeat(64)}` }];
      const plan = {
        images: [`ghcr.io/baosystems/postgis:18-3.6@sha256:${"b".repeat(64)}`],
        recreate: ["postgis", "api", "ops-agent"],
      };
      expect(parseOpsResult("release.images.pull", { images, plan })).toEqual({ images, plan });
      expect(parseReceivedOpsResult("release.images.pull", { images })).toEqual({ images });
      expect(
        parseReceivedOpsResult("release.images.pull", {
          images,
          plan: { ...plan, laterField: 1 },
        }),
      ).toEqual({ images, plan });
      expect(() =>
        parseOpsResult("release.images.pull", {
          images,
          plan: { ...plan, images: ["busybox:latest"] },
        }),
      ).toThrow();
    });

    it("the agent's own result check refuses an unknown field of a finish or revert, which the API drops", () => {
      const attemptId = "3a111111-1111-4111-8111-111111111111";
      for (const kind of ["release.finish", "release.revert"] as const) {
        expect(parseOpsResult(kind, { attemptId })).toEqual({ attemptId });
        expect(() => parseOpsResult(kind, { attemptId, extra: 1 })).toThrow();
        expect(parseReceivedOpsResult(kind, { attemptId, extra: 1 })).toEqual({ attemptId });
        expect(() => parseReceivedOpsResult(kind, { attemptId: "not-a-uuid" })).toThrow();
      }
    });

    it("reads service state without the container details added later", () => {
      expect(parseReceivedOpsResult("services.inspect", previousServices)).toEqual(
        previousServices,
      );
    });

    it("reads them through a terminal job status and a sync answer alike", () => {
      const status = {
        version: 1,
        admittedAt: 1,
        deadlineAt: 2,
        fingerprint: "f".repeat(64),
        operationId: `job1_${"a".repeat(16)}`,
        operationKey: `opk1_${"b".repeat(16)}`,
        kind: "serviceRepository.inspect",
        resourceId: "0123456789abcdef",
        state: "succeeded",
        submittedAt: "2026-08-23T18:00:00.000Z",
        updatedAt: "2026-08-23T18:00:01.000Z",
        result: previousRepositoryInspection,
      };
      expect(parseOpsJobStatus(status).result).toEqual(previousRepositoryInspection);
      expect(parseOpsJobStatusForKind("serviceRepository.inspect", status).result).toEqual(
        previousRepositoryInspection,
      );
      expect(
        parseBoundedReceivedOpsResult("communityServices.inspect", previousCommunityServices)
          .incompatible,
      ).toEqual([]);
    });

    it("still requires the producing agent to send every field", () => {
      expect(() =>
        parseOpsResult("communityServices.inspect", previousCommunityServices),
      ).toThrow();
      expect(() =>
        parseOpsResult("serviceRepository.inspect", previousRepositoryInspection),
      ).toThrow();
    });

    it("still refuses a value no release sends", () => {
      expect(() =>
        parseReceivedOpsResult("communityServices.inspect", {
          ...previousCommunityServices,
          services: [{ ...previousCommunityServices.services[0], approvedGrants: ["root"] }],
        }),
      ).toThrow();
      expect(() =>
        parseReceivedOpsResult("communityServices.inspect", {
          ...previousCommunityServices,
          incompatible: null,
        }),
      ).toThrow();
    });
  });

  describe("reading a result from an agent of a later release", () => {
    const LATER = "addedByALaterRelease";
    type Schema = { _zod: { def: Record<string, unknown> } };
    const def = (schema: unknown) => (schema as Schema)._zod.def;
    const WRAPPERS = new Set([
      "optional",
      "nullable",
      "default",
      "prefault",
      "readonly",
      "catch",
      "nonoptional",
    ]);
    function unwrap(schema: unknown): unknown {
      const d = def(schema);
      if (WRAPPERS.has(d.type as string)) return unwrap(d.innerType);
      if (d.type === "lazy") return unwrap((d.getter as () => unknown)());
      if (d.type === "pipe") return unwrap(d.in);
      return schema;
    }
    // The object a value of this schema starts from: for a union its first
    // object branch, with that branch's discriminator so the branch is chosen.
    function objectOf(schema: unknown): { shape: Record<string, unknown>; base: object } | null {
      const d = def(unwrap(schema));
      if (d.type === "object") return { shape: d.shape as Record<string, unknown>, base: {} };
      if (d.type !== "union") return null;
      for (const option of d.options as unknown[]) {
        const branch = objectOf(option);
        if (!branch) continue;
        const discriminator = d.discriminator as string | undefined;
        if (!discriminator) return branch;
        const tag = def(unwrap(branch.shape[discriminator]));
        const value = (tag.values as unknown[] | undefined)?.[0];
        return { shape: branch.shape, base: { ...branch.base, [discriminator]: value } };
      }
      return null;
    }
    // A key under which a record holds its values.
    function recordKey(schema: unknown): string | null {
      const d = def(unwrap(schema));
      if (d.type === "string") return "k";
      if (d.type === "enum") return Object.values(d.entries as Record<string, string>)[0] ?? null;
      if (d.type === "literal") return String((d.values as unknown[])[0]);
      return null;
    }
    // The first object below this field, at any depth: directly, as the element
    // of an array or as the value of a record. Returns the value that carries
    // the unknown key there, and its path below the field.
    function nestedBelow(
      field: unknown,
      depth = 0,
    ): { value: unknown; path: (string | number)[] } | null {
      if (depth > 4) return null;
      const inner = unwrap(field);
      const d = def(inner);
      if (d.type === "array") {
        const below = nestedBelow(d.element, depth + 1);
        return below && { value: [below.value], path: [0, ...below.path] };
      }
      if (d.type === "record") {
        const key = recordKey(d.keyType);
        if (key === null) return null;
        const below = nestedBelow(d.valueType, depth + 1);
        return below && { value: { [key]: below.value }, path: [key, ...below.path] };
      }
      const object = objectOf(inner);
      return object && { value: { ...object.base, [LATER]: 1 }, path: [] };
    }
    function firstNested(
      shape: Record<string, unknown>,
      base: object,
    ): { value: object; path: (string | number)[] } | null {
      for (const [key, field] of Object.entries(shape)) {
        const below = nestedBelow(field);
        if (below) return { value: { ...base, [key]: below.value }, path: [key, ...below.path] };
      }
      return null;
    }
    // A result skeleton with an unknown key at the top and in the first nested
    // object, and the nested path.
    function withLaterKeys(schema: unknown): { value: object; nested: (string | number)[] | null } {
      const top = objectOf(schema);
      if (!top) throw new Error("every result is an object");
      const nested = firstNested(top.shape, top.base);
      if (!nested) return { value: { ...top.base, [LATER]: 1 }, nested: null };
      return { value: { ...nested.value, [LATER]: 1 }, nested: nested.path };
    }
    type Issue = { code: string; path: PropertyKey[]; keys?: string[]; errors?: Issue[][] };
    function flatten(issues: readonly Issue[], prefix: PropertyKey[] = []): Issue[] {
      return issues.flatMap((issue) => [
        { ...issue, path: [...prefix, ...issue.path] },
        ...(issue.errors ?? []).flatMap((branch) => flatten(branch, [...prefix, ...issue.path])),
      ]);
    }
    function unknownKeyPaths(schema: unknown, value: unknown): string[] {
      const parsed = (schema as z.ZodType).safeParse(value);
      if (parsed.success) return [];
      return flatten(parsed.error.issues as unknown as Issue[])
        .filter((issue) => issue.code === "unrecognized_keys" && issue.keys?.includes(LATER))
        .map((issue) => issue.path.join("."));
    }

    it("ignores a key a later release added, at the top and inside a nested object, for every operation", () => {
      let withNested = 0;
      for (const kind of OPS_OPERATION_KINDS) {
        const { value, nested } = withLaterKeys(OPS_RESULT_SCHEMAS[kind]);
        const expected = nested ? ["", nested.join(".")] : [""];
        if (nested) withNested += 1;
        expect(new Set(unknownKeyPaths(OPS_RESULT_SCHEMAS[kind], value)), kind).toEqual(
          new Set(expected),
        );
        expect(unknownKeyPaths(OPS_RECEIVED_RESULT_SCHEMAS[kind], value), kind).toEqual([]);
      }
      // Many results are flat (`{ changed }`); the search must still reach the
      // nested objects of the others.
      expect(withNested).toBeGreaterThan(30);
    });

    it("reads a complete result with later keys as the same result without them", () => {
      const services = {
        services: [
          {
            serviceId: "motis",
            state: "running",
            actions: Object.fromEntries(
              ["start", "stop", "restart", "update", "build", "logs", "pull", "apply"].map((a) => [
                a,
                { available: true, execution: "direct", reason: null, workflow: null, [LATER]: 1 },
              ]),
            ),
            health: "healthy",
            [LATER]: { anything: true },
          },
        ],
        [LATER]: [1, 2],
      };
      expect(() => parseOpsResult("services.inspect", services)).toThrow();
      const read = parseReceivedOpsResult("services.inspect", services);
      expect(read).toEqual({
        services: [
          {
            serviceId: "motis",
            state: "running",
            actions: Object.fromEntries(
              ["start", "stop", "restart", "update", "build", "logs", "pull", "apply"].map((a) => [
                a,
                { available: true, execution: "direct", reason: null, workflow: null },
              ]),
            ),
            health: "healthy",
          },
        ],
      });
      const community = {
        revisionId: `authority1_${"a".repeat(43)}`,
        repositories: [
          {
            repository: "0123456789abcdef",
            url: null,
            commit: null,
            extensionId: "maps",
            pending: null,
            [LATER]: "x",
          },
        ],
        services: [],
        incompatible: [
          {
            repository: "0123456789abcdef",
            serviceId: "maps-tiles",
            extensionId: "maps",
            requiredPlatform: "9.0",
            reason: "platform",
            hasContainer: true,
            [LATER]: true,
          },
        ],
        [LATER]: 1,
      };
      const status = {
        version: 1,
        admittedAt: 1,
        deadlineAt: 2,
        fingerprint: "f".repeat(64),
        operationId: `job1_${"a".repeat(16)}`,
        operationKey: `opk1_${"b".repeat(16)}`,
        kind: "communityServices.inspect",
        resourceId: "0123456789abcdef",
        state: "succeeded",
        submittedAt: "2026-08-23T18:00:00.000Z",
        updatedAt: "2026-08-23T18:00:01.000Z",
        result: community,
      };
      const received = parseOpsJobStatusForKind("communityServices.inspect", status).result;
      expect(parseOpsJobStatus(status).result).toEqual(received);
      expect(received).toEqual({
        revisionId: community.revisionId,
        repositories: [
          {
            repository: "0123456789abcdef",
            url: null,
            commit: null,
            extensionId: "maps",
            pending: null,
          },
        ],
        services: [],
        incompatible: [
          {
            repository: "0123456789abcdef",
            serviceId: "maps-tiles",
            extensionId: "maps",
            requiredPlatform: "9.0",
            reason: "platform",
            hasContainer: true,
          },
        ],
      });
      expect(
        parseBoundedReceivedOpsResult("communityServices.inspect", community).incompatible,
      ).toHaveLength(1);
    });

    it("still refuses a known key with a value no release sends", () => {
      expect(() =>
        parseReceivedOpsResult("services.inspect", {
          services: [{ serviceId: "motis", state: "exploded", actions: {} }],
          [LATER]: 1,
        }),
      ).toThrow();
    });
  });

  it("reports the largest set of installed integrations the agent admits in one inspection", () => {
    // 256 integrations with the longest ids, reason and artifact URL, each with
    // one file of quotes so that the inventory budget is used to the byte.
    const id = (prefix: string, i: number) => `${prefix.repeat(44)}${String(i).padStart(4, "0")}`;
    const url = `https://artifacts.example.test/${"u".repeat(2048 - 31)}`;
    const integrations = Array.from({ length: 256 }, (_, i) => ({
      integrationId: id("a", i),
      extensionId: id("e", i),
      status: "needs_reinstall" as const,
      reason: "r".repeat(1_024),
      source: { kind: "artifact" as const, url, sha256: "0".repeat(64) },
      files: [{ path: '"'.repeat(207), sha256: "0".repeat(64) }],
      pending: { transactionId: `itx1_${"0".repeat(24)}` },
    }));
    expect(
      integrations.reduce(
        (total, entry) =>
          total + recordedInventoryBytes(entry.files) + recordedSourceBytes(entry.source),
        0,
      ),
    ).toBe(MAX_RECORDED_INVENTORY_BYTES);
    const result = {
      integrations,
      unrecorded: Array.from({ length: 256 }, (_, i) => id("d", i)),
    };
    const bytes = new TextEncoder().encode(
      JSON.stringify(parseOpsResult("installedIntegrations.inspect", result)),
    ).byteLength;
    expect(bytes).toBeLessThan(OPS_KIND_POLICIES["installedIntegrations.inspect"].maxResultBytes);
    expect(() => parseBoundedOpsResult("installedIntegrations.inspect", result)).not.toThrow();
  });
});

it("reads only a current-version admission with its execution identity", () => {
  const admission = {
    version: 1,
    execution: "async",
    operationId: "job1_0123456789abcdef",
    operationKey: "opk1_0123456789abcdef",
    kind: "service.build",
    state: "queued",
    admittedAt: 1,
    deadlineAt: 2,
    fingerprint: "a".repeat(64),
  };
  expect(parseOpsAdmission(admission)).toEqual(admission);
  const { version: _version, admittedAt: _admittedAt, ...withoutIdentity } = admission;
  for (const candidate of [
    withoutIdentity,
    { ...admission, version: 2 },
    { ...admission, deadlineAt: 1 },
    { ...admission, execution: "sync" },
  ])
    expect(() => parseOpsAdmission(candidate)).toThrow();
});

describe("reading what an agent of a later release sends", () => {
  const LATER = "addedByALaterRelease";
  type Def = Record<string, unknown> & { type: string };
  const isSchema = (value: unknown): value is { _zod: { def: Def } } =>
    typeof value === "object" && value !== null && "_zod" in value;
  // Every object below a schema, at any depth and through any node type, that
  // refuses keys it does not declare. The walk is generic on purpose: a node
  // type the reading derivation does not know still has its children visited.
  function strictObjects(root: unknown): number {
    const seen = new Set<unknown>();
    let count = 0;
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (!isSchema(value) || seen.has(value)) return;
      seen.add(value);
      const def = value._zod.def;
      if (def.type === "object") {
        const catchall = def.catchall;
        if (isSchema(catchall) && catchall._zod.def.type === "never") count += 1;
        for (const field of Object.values(def.shape as Record<string, unknown>)) visit(field);
      }
      if (def.type === "lazy") visit((def.getter as () => unknown)());
      for (const [key, child] of Object.entries(def)) {
        if (key === "checks" || key === "shape" || key === "getter") continue;
        visit(child);
      }
    };
    visit(root);
    return count;
  }
  const received = {
    ...OPS_RECEIVED_RESULT_SCHEMAS,
    ...OPS_RECEIVED_STATUS_SCHEMAS,
    ...OPS_RECEIVED_ENVELOPE_SCHEMAS,
    failureResult: receivedOpsFailureResultSchema,
    diagnostics: receivedProcessDiagnosticsSchema,
  };
  const strict = {
    ...OPS_RESULT_SCHEMAS,
    ...OPS_STATUS_SCHEMAS,
    ...OPS_ENVELOPE_SCHEMAS,
    failureResult: opsFailureResultSchema,
    diagnostics: processDiagnosticsSchema,
  };

  it("leaves no object that refuses an unknown key in any schema a caller reads with", () => {
    for (const [name, schema] of Object.entries(received)) {
      expect(strictObjects(schema), name).toBe(0);
    }
    // The walk does find them where they are kept: the agent's own checks.
    for (const [name, schema] of Object.entries(strict)) {
      expect(strictObjects(schema), name).toBeGreaterThan(0);
    }
  });

  const failed = {
    version: 1,
    admittedAt: 1,
    deadlineAt: 2,
    fingerprint: "f".repeat(64),
    operationId: `job1_${"a".repeat(16)}`,
    operationKey: `opk1_${"b".repeat(16)}`,
    kind: "service.pull",
    resourceId: "redis",
    state: "failed",
    submittedAt: "2026-08-23T18:00:00.000Z",
    updatedAt: "2026-08-23T18:00:01.000Z",
    errorClass: "runtime",
    diagnostics: { tail: [{ stream: "stderr", message: "pull failed" }], truncated: false },
    failureResult: {
      diagnostics: { tail: [{ stream: "stdout", message: "layer" }], truncated: true },
    },
  };
  const withLaterKeys = {
    ...failed,
    [LATER]: { progress: 0.5 },
    diagnostics: {
      ...failed.diagnostics,
      tail: [{ ...failed.diagnostics.tail[0], [LATER]: 1 }],
      [LATER]: true,
    },
    failureResult: {
      [LATER]: "x",
      diagnostics: {
        ...failed.failureResult.diagnostics,
        tail: [{ ...failed.failureResult.diagnostics.tail[0], [LATER]: [1] }],
        [LATER]: null,
      },
    },
  };

  it("reads a status with later keys in the envelope, its diagnostics and its failure result as the status without them", () => {
    expect(parseOpsJobStatus(withLaterKeys)).toEqual(parseOpsJobStatus(failed));
    expect(parseOpsJobStatusForKind("service.pull", withLaterKeys)).toEqual(
      parseOpsJobStatus(failed),
    );
    expect(controlTerminalReceiptDigest(parseOpsJobStatus(withLaterKeys) as never)).toBe(
      controlTerminalReceiptDigest(parseOpsJobStatus(failed) as never),
    );
  });

  it("still refuses a status of another protocol version or with a known key out of range", () => {
    expect(() => parseOpsJobStatus({ ...withLaterKeys, version: 2 })).toThrow();
    expect(() => parseOpsJobStatus({ ...withLaterKeys, state: "exploded" })).toThrow();
    expect(() =>
      parseOpsJobStatus({
        ...withLaterKeys,
        failureResult: { diagnostics: { tail: [], truncated: "yes" } },
      }),
    ).toThrow();
    expect(() => parseOpsJobStatus({ ...withLaterKeys, state: "running" })).toThrow(
      "Invalid failure evidence",
    );
  });

  it("reads an event page with later keys in the page and in an event", () => {
    const page = {
      version: 1,
      operationId: failed.operationId,
      nextCursor: 2,
      terminal: true,
      truncated: false,
      events: [
        { cursor: 1, type: "state", state: "running" },
        { cursor: 2, type: "log", stream: "stdout", message: "done" },
      ],
    };
    const later = {
      ...page,
      [LATER]: 1,
      events: page.events.map((event) => ({ ...event, [LATER]: { any: true } })),
    };
    expect(parseOpsEventBatch(later, { operationId: failed.operationId })).toEqual(page);
    expect(() =>
      parseOpsEventBatch({ ...later, events: [{ cursor: 1, type: "progress", [LATER]: 1 }] }),
    ).toThrow();
  });

  it("reads an admission with a later key as the admission without it", () => {
    const admission = {
      version: 1,
      execution: "async",
      operationId: failed.operationId,
      operationKey: failed.operationKey,
      kind: "service.build",
      state: "queued",
      admittedAt: 1,
      deadlineAt: 2,
      fingerprint: "a".repeat(64),
    };
    expect(parseOpsAdmission({ ...admission, [LATER]: { parent: {} } })).toEqual(admission);
  });
});

it("bounds every protocol number an agent reports by the length of the longest valid one", () => {
  expect(MAX_PROTOCOL_NUMBER_LENGTH).toBe(33);
  const longest = `${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}`;
  const release = (required: string) => ({
    availableExtensionProtocols: { platform: required, webPlatform: required },
    availableIncompatibleExtensions: [
      { extensionId: "maps", kind: "service", id: "maps-tiles", reason: "platform", required },
    ],
  });
  const community = (requiredPlatform: string) => ({
    revisionId: `authority1_${"a".repeat(43)}`,
    repositories: [],
    services: [],
    incompatible: [
      {
        repository: "0123456789abcdef",
        serviceId: "maps-tiles",
        extensionId: "maps",
        requiredPlatform,
        reason: "platform",
        hasContainer: true,
      },
    ],
  });
  expect(() => parseOpsResult("release.inspect", release(longest))).not.toThrow();
  expect(() => parseOpsResult("communityServices.inspect", community(longest))).not.toThrow();
  expect(() => parseOpsResult("release.inspect", release(`${longest}0`))).toThrow();
  expect(() => parseOpsResult("communityServices.inspect", community(`${longest}0`))).toThrow();
});

it("refuses a request body of another protocol version", () => {
  expect(() =>
    parseOpsRequest(request({ kind: "docker.status" }, { version: 2 }), { role: "api" }),
  ).toThrow(OpsContractError);
});

it("gives a backup's create and restore twelve hours", () => {
  expect(opsExecutionBudget("backup.create").processMs).toBe(12 * 3600_000);
  expect(opsExecutionBudget("backup.restore").processMs).toBe(12 * 3600_000);
});

it("accepts backup.create with scope and labels and authorizes each scope service", async () => {
  const op = parseOpsRequest(
    request({
      kind: "backup.create",
      backupId: "pre-update-1",
      scope: { serviceIds: ["postgis"] },
      labels: { "openmapx.purpose": "pre-update" },
    }),
    { role: "api" },
  ).operation;
  const allowBackup = vi.fn(() => true);
  expect(
    await authorizeOpsResources(op, {
      allowBackup,
      allowService: (_k, id) => id === "postgis",
    }),
  ).toBe(true);
  expect(allowBackup).toHaveBeenCalledWith("backup.create", "pre-update-1", ["postgis"]);
  expect(
    await authorizeOpsResources(
      {
        kind: "backup.create",
        backupId: "pre-update-1",
        scope: { serviceIds: ["postgis", "other"] },
        labels: { "openmapx.purpose": "pre-update" },
      },
      { allowBackup: () => true, allowService: (_k, id) => id === "postgis" },
    ),
  ).toBe(false);
  expect(
    await authorizeOpsResources(
      {
        kind: "backup.create",
        backupId: "pre-update-1",
        scope: { serviceIds: ["traefik"] },
        labels: { "openmapx.purpose": "pre-update" },
      },
      { allowBackup: () => true, allowService: () => true },
    ),
  ).toBe(false);
});

it("accepts backup.restore with optional leaveStopped", () => {
  const parsed = parseOpsRequest(
    request({
      kind: "backup.restore",
      backupId: "pre-update-1",
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: true,
    }),
    { role: "api" },
  );
  expect(parsed.operation).toEqual({
    kind: "backup.restore",
    backupId: "pre-update-1",
    serviceIds: ["postgis"],
    stopRunning: true,
    leaveStopped: true,
  });
});

describe("backup inventory result budget", () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const at = "2026-12-01T04:23:00.000Z";
  const digest = "f".repeat(64);
  const longest = (index: number, length: number) =>
    `${String(index).padStart(3, "0")}${"b".repeat(length - 3)}`;
  // The longest recipient a received list may hold, of a type this release
  // does not know.
  const longestRecipient = `age1zz1${"q".repeat(AGE_RECIPIENT_MAX_LENGTH - 7)}`;

  // Every field at its schema maximum, with the characters JSON writes longest.
  const quotes = (length: number) => '"'.repeat(length);
  const worstEntry = {
    backupId: longest(0, OPS_MAX_BACKUP_ID_LENGTH),
    createdAt: at,
    expiresAt: at,
    release: "r".repeat(128),
    manifestDigest: digest,
    formatVersion: 1 as const,
    scope: `s${"x".repeat(31)}`,
    labels: Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `k${String(index).padStart(2, "0")}.${"k".repeat(124)}`,
        quotes(256),
      ]),
    ),
    components: Array.from({ length: 1_024 }, () => ({
      kind: `k${"x".repeat(63)}`,
      serviceId: `s${"x".repeat(47)}`,
      volumeId: `v${"x".repeat(254)}`,
      sizeBytes: Number.MAX_SAFE_INTEGER,
      sha256: digest,
    })),
    extensions: Array.from({ length: 512 }, (_, index) => ({
      id: `e${String(index).padStart(3, "0")}${"x".repeat(44)}`,
      version: quotes(256),
    })),
    checks: {
      integrity: { at, ok: false },
      restoreTest: { at, ok: false, durationMs: Number.MAX_SAFE_INTEGER, skipped: "disk" as const },
    },
    restorable: false,
    serviceCount: 256,
    volumeCount: 4_096,
    totalBytes: Number.MAX_SAFE_INTEGER,
    corrupt: true,
    corruptReason: "missing_manifest" as const,
  };
  const worstEnvelope = {
    backups: [],
    nextCursor: longest(1, OPS_MAX_BACKUP_ID_LENGTH),
    warningCount: BACKUP_STORE_MAX_ENTRIES,
    importLeftovers: Array.from(
      { length: 16 },
      (_, index) => `.import-${index.toString(16).padStart(16, "0")}`,
    ),
    // A control character is written as six bytes.
    lastPrune: { at, ok: false, problems: Array.from({ length: 16 }, () => "\u0001".repeat(128)) },
    retentionDays: 36_500,
    recipients: Array.from({ length: MAX_BACKUP_RECIPIENTS }, () => longestRecipient),
    verifying: false,
    restoreTests: Array.from({ length: BACKUP_RESTORE_TESTS_MAX }, (_, index) => ({
      at,
      backup: longest(index, OPS_MAX_BACKUP_ID_LENGTH),
      ok: false,
      durationMs: Number.MAX_SAFE_INTEGER,
      skipped: "disk" as const,
      message: "\u0001".repeat(BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH),
      reason: "digest_mismatch" as const,
    })),
    instanceId: "0b6a3f0e-6a8f-4c3e-9f4a-2d8c1e7b5a90",
  };

  it("reads received recipients of unknown kinds and mixed kinds", () => {
    const tag = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
    const classic = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
    for (const recipients of [[tag], [classic, tag], [classic, `age1pq1${"q".repeat(1952)}`]]) {
      const page = { ...worstEnvelope, recipients };
      expect(parseOpsResult("backup.list", page)).toEqual(page);
    }
    expect(() =>
      parseOpsResult("backup.list", { ...worstEnvelope, recipients: ["ssh-ed25519 AAAA"] }),
    ).toThrow();
  });

  it("keeps the worst page envelope within the reserve the agent leaves", () => {
    expect(parseOpsResult("backup.list", worstEnvelope)).toEqual(worstEnvelope);
    expect(bytes(worstEnvelope)).toBeLessThanOrEqual(OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES);
    // Eight post-quantum hybrid recipients at the longest a recipient may be.
    const hybrid = {
      ...worstEnvelope,
      recipients: Array.from(
        { length: MAX_BACKUP_RECIPIENTS },
        () => `age1pq1${"q".repeat(AGE_RECIPIENT_MAX_LENGTH - 7)}`,
      ),
    };
    expect(parseOpsResult("backup.list", hybrid)).toEqual(hybrid);
    expect(bytes(hybrid)).toBeLessThanOrEqual(OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES);
  });

  it("bounds the restore tests a page carries and the note each holds", () => {
    const [first] = worstEnvelope.restoreTests;
    expect(() =>
      parseOpsResult("backup.list", {
        ...worstEnvelope,
        restoreTests: [...worstEnvelope.restoreTests, first],
      }),
    ).toThrow();
    expect(() =>
      parseOpsResult("backup.list", {
        ...worstEnvelope,
        restoreTests: [
          { ...first, message: "x".repeat(BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH + 1) },
        ],
      }),
    ).toThrow();
    const { restoreTests: _absent, ...earlier } = worstEnvelope;
    expect(parseOpsResult("backup.list", earlier)).toEqual(earlier);
  });

  it("sends only known restore-test reasons and reads an unknown one as other", () => {
    const first = worstEnvelope.restoreTests[0] as (typeof worstEnvelope.restoreTests)[number];
    const { reason: _none, ...withoutReason } = first;
    const page = (tests: unknown[]) => ({ ...worstEnvelope, restoreTests: tests });
    expect(() => parseOpsResult("backup.list", page([{ ...first, reason: "later" }]))).toThrow();
    expect(parseOpsResult("backup.list", page([withoutReason]))).toEqual(page([withoutReason]));
    expect(
      parseReceivedOpsResult("backup.list", page([{ ...first, reason: "later" }])).restoreTests,
    ).toEqual([{ ...first, reason: "other" }]);
    for (const reason of ["cancelled", "other"] as const)
      expect(
        parseReceivedOpsResult("backup.list", page([{ ...first, reason }])).restoreTests?.[0]
          ?.reason,
      ).toBe(reason);
    const received = parseReceivedOpsResult("backup.list", page([withoutReason])).restoreTests;
    expect(received?.[0]?.reason).toBeUndefined();
  });

  it("reads a skip cause a later agent added as other, keeping the test and the page", () => {
    const first = worstEnvelope.restoreTests[0] as (typeof worstEnvelope.restoreTests)[number];
    const entry = inventoryEntry("b1");
    const later = { at, ok: false, durationMs: 0, skipped: "a_later_cause" };
    const page = {
      ...worstEnvelope,
      backups: [{ ...entry, checks: { ...entry.checks, restoreTest: later } }],
      nextCursor: null,
      restoreTests: [{ ...first, skipped: "a_later_cause" }],
    };
    const received = parseReceivedOpsResult("backup.list", page);
    expect(received.restoreTests).toEqual([{ ...first, skipped: "other" }]);
    expect(received.backups[0]?.checks?.restoreTest).toEqual({ ...later, skipped: "other" });
    const verify = parseReceivedOpsResult("backup.verify", {
      integrity: { at, ok: true },
      restoreTest: later,
    });
    expect(verify.restoreTest?.skipped).toBe("other");
    for (const malformed of [7, true])
      expect(() =>
        parseReceivedOpsResult("backup.list", {
          ...page,
          restoreTests: [{ ...first, skipped: malformed }],
        }),
      ).toThrow();
  });

  it("fits the worst entry beside the reserve, so every page carries at least one entry", () => {
    const page = { ...worstEnvelope, backups: [worstEntry] };
    expect(parseOpsResult("backup.list", page)).toEqual(page);
    expect(bytes(worstEntry)).toBeGreaterThan(800 * 1024);
    expect(OPS_KIND_POLICIES["backup.list"].maxResultBytes).toBe(1024 * 1024);
    expect(bytes(worstEntry) + OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES).toBeLessThanOrEqual(
      OPS_KIND_POLICIES["backup.list"].maxResultBytes,
    );
    expect(parseBoundedOpsResult("backup.list", page)).toEqual(page);
  });
});

describe("backup prune result budgets", () => {
  const ids = Array.from(
    { length: OPS_MAX_BACKUP_INVENTORY_ENTRIES },
    (_, index) => `${String(index).padStart(3, "0")}${"b".repeat(OPS_MAX_BACKUP_ID_LENGTH - 3)}`,
  );
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const digest = "f".repeat(64);

  it("holds a prune of a full store of backups with the longest names", () => {
    const result = {
      deleted: ids,
      retainedCount: Number.MAX_SAFE_INTEGER,
      inventoryDigest: digest,
    };
    const size = bytes(parseOpsResult("backup.prune", result));
    expect(size).toBeGreaterThan(64 * 1024);
    expect(size).toBeLessThanOrEqual(OPS_KIND_POLICIES["backup.prune"].maxResultBytes);
    expect(OPS_KIND_POLICIES["backup.prune"].maxResultBytes).toBe(128 * 1024);
    expect(parseBoundedOpsResult("backup.prune", result)).toEqual(result);
  });

  it("holds a preview in which every backup of a full store has the longest name and is corrupt", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const preview = {
      proof: {
        inventoryDigest: digest,
        policyRevision: digest,
        previewedAt: at,
        expiresAt: at,
        authenticator: digest,
      },
      cutoff: at,
      retentionDays: 36500,
      policySource: "database" as const,
      candidates: ids.map((backupId) => ({
        backupId,
        createdAt: at,
        expiresAt: at,
        totalBytes: Number.MAX_SAFE_INTEGER,
        corrupt: true,
      })),
      retainedCount: Number.MAX_SAFE_INTEGER,
      corruptBackups: ids,
    };
    const size = bytes(parseOpsResult("backup.prune.preview", preview));
    expect(size).toBeGreaterThan(128 * 1024);
    expect(size).toBeLessThanOrEqual(OPS_KIND_POLICIES["backup.prune.preview"].maxResultBytes);
    expect(OPS_KIND_POLICIES["backup.prune.preview"].maxResultBytes).toBe(256 * 1024);
    expect(parseBoundedOpsResult("backup.prune.preview", preview)).toEqual(preview);
  });
});

describe("diagnostic checks", () => {
  const check = (id: string, message = "ok") => ({ id, status: "pass" as const, message });
  const ids = ["service.health:pelias-pip", "storage:docker", "env.mode"];

  it("accepts 1,024 checks and refuses more, a capitalized id and a long message", () => {
    const checks = Array.from({ length: 1024 }, (_, index) =>
      check(ids[index % ids.length] ?? "env.mode"),
    );
    expect(parseOpsResult("system.diagnostics", { ok: true, checks }).checks).toHaveLength(1024);
    expect(() =>
      parseOpsResult("system.diagnostics", { ok: true, checks: [...checks, check("env.mode")] }),
    ).toThrow();
    expect(() =>
      parseOpsResult("system.diagnostics", { ok: true, checks: [check("Service:x")] }),
    ).toThrow();
    expect(() =>
      parseOpsResult("system.diagnostics", {
        ok: true,
        checks: [check("env.mode", "x".repeat(501))],
      }),
    ).toThrow();
    expect(
      parseOpsResult("system.diagnostics", {
        ok: true,
        checks: [check("env.mode", "x".repeat(500))],
      }).checks,
    ).toHaveLength(1);
  });

  it("names subjects after one colon only", () => {
    for (const id of ids) expect(DIAGNOSTIC_CHECK_ID_PATTERN.test(id), id).toBe(true);
    for (const id of ["Service:x", "storage:", "a:b:c", ":x", "service.health:-x", "1env"])
      expect(DIAGNOSTIC_CHECK_ID_PATTERN.test(id), id).toBe(false);
  });

  it("holds 1,024 of the longest checks within the result budget", () => {
    const checks = Array.from({ length: 1024 }, (_, index) => ({
      id: `service.health:${String(index).padStart(4, "0")}${"a".repeat(109)}`,
      service: `s${String(index).padStart(4, "0")}`,
      status: "fail" as const,
      message: "x".repeat(500),
    }));
    expect(checks[0]?.id).toHaveLength(128);
    const result = { ok: false, checks };
    expect(OPS_KIND_POLICIES["system.diagnostics"].maxResultBytes).toBe(1024 * 1024);
    expect(parseBoundedOpsResult("system.diagnostics", result)).toEqual(result);
  });

  it("refuses an unknown key in the agent and drops it in the API", () => {
    const result = {
      ok: true,
      checks: [{ ...check("storage:docker"), measuredBy: "agent" }, check("backup.copy:offsite")],
      summary: "later",
    };
    expect(() => parseOpsResult("system.diagnostics", result)).toThrow();
    expect(parseReceivedOpsResult("system.diagnostics", result)).toEqual({
      ok: true,
      checks: [check("storage:docker"), check("backup.copy:offsite")],
    });
    expect(() =>
      parseReceivedOpsResult("system.diagnostics", {
        ok: true,
        checks: [{ ...check("storage:docker"), status: "unknown" }],
      }),
    ).toThrow();
  });

  // Frozen once released: every later release must read this document, as
  // `openmapx check --json` printed it and as an agent returned it. Never edit
  // the fixture.
  it("reads the first check document", () => {
    const raw = readFileSync(new URL("./__fixtures__/check-document-v1.json", import.meta.url));
    expect(createHash("sha256").update(raw).digest("hex")).toBe(
      "9a93d7f5b78a92ed80bc7df5509103d476686ae604aff4e92f66b5f87833eff8",
    );
    const document = JSON.parse(raw.toString("utf8")) as unknown;
    const { checks } = diagnosticCheckDocumentSchema.parse(document);
    expect(checks.map((entry) => entry.id)).toContain("service.health:valhalla");
    expect(parseReceivedOpsResult("system.diagnostics", { ok: false, checks }).checks).toEqual(
      checks,
    );
  });
});
