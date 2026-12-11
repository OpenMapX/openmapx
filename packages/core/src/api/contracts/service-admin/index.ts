import { backupMaintenanceAdminOperations } from "./backup-maintenance";
import { releaseControlAdminOperations } from "./release-controls";

export * from "./backup-maintenance";

export * from "./release-controls";

import { auditAdminOperations } from "./audit";
import { cacheAdminOperations } from "./cache";
import { coverageAdminOperations } from "./coverage";
import { providerHealthAdminOperations } from "./provider-health";
import { settingsAdminOperations } from "./settings";
import { systemAdminOperations } from "./system";

export * from "./audit";
export * from "./audit-actions";
export * from "./cache";
export * from "./coverage";
export * from "./provider-health";
export * from "./settings";
export * from "./system";

import { artifactTransferAdminOperations } from "./artifact-transfers";
import { platformAdminOperations } from "./platform";

export * from "./artifact-transfers";
export * from "./platform";

import z from "zod/v4";
import {
  type AdminOperation,
  adminBytes,
  adminCommonResponses,
  adminEmpty,
  adminJson,
  adminStream,
  adminText,
  httpErrorSchema,
} from "../admin";
import {
  configurationSourceOwnedSchema,
  managedByExtensionSettingSchema,
} from "../configuration-ownership";
import {
  adminServiceAcceptedSchema,
  adminServiceCredentialParamsSchema,
  adminServiceEmptyMutationSchema,
  adminServiceFailureSchema,
  adminServiceIdempotencyHeadersSchema,
  adminServiceOkSchema,
  adminServiceParamsSchema,
  adminServiceValidationErrorSchema,
} from "./common";
import {
  adminBackupDownloadHeadersSchema,
  adminBackupDownloadRedirectHeadersSchema,
  adminBackupStatusSchema,
  adminServiceBackupCreateSchema,
  adminServiceBackupDeleteSchema,
  adminServiceBackupParamsSchema,
  adminServiceBackupRestoreSchema,
  adminServiceBackupsSchema,
  adminServiceBackupVerifySchema,
  adminServiceDataQuerySchema,
  adminServiceDataSchema,
  adminServiceSelectionSchema,
  adminServiceSelectionSetSchema,
  adminServiceSelectionUpdatedSchema,
} from "./data";
import {
  adminOperationInputErrorSchema,
  adminOperationInputSchema,
  adminOperationParamsSchema,
  adminOperationPreviewSchema,
  adminOperationsSchema,
} from "./operations";
import {
  adminServiceActionSchema,
  adminServiceConfigSchema,
  adminServiceConfigUpdateSchema,
  adminServiceCredentialChangedSchema,
  adminServiceCredentialManagedSchema,
  adminServiceCredentialSetSchema,
  adminServiceCredentialsSchema,
  adminServiceDetailSchema,
  adminServiceLogsQuerySchema,
  adminServicePresetsSchema,
  adminServiceStatsSchema,
  adminServicesBulkActionSchema,
  adminServicesCheckedSchema,
  adminServicesSchema,
} from "./services";
import {
  adminComposePreviewHeadersSchema,
  adminComposeRenderInputSchema,
  adminDawarichBundleConflictSchema,
  adminDawarichConfirmationErrorSchema,
  adminDawarichConflictSchema,
  adminDawarichInvalidHostSchema,
  adminDawarichProvisionSchema,
  adminDawarichRotateSchema,
  adminDawarichStatusSchema,
  adminDawarichUnavailableSchema,
  adminServiceComposeStartedSchema,
  adminServiceDeploymentSchema,
  adminServiceSharedMobilitySchema,
} from "./workflows";

export * from "./common";
export * from "./data";
export * from "./operations";
export * from "./services";
export * from "./workflows";

/** Complete service/workflow family. Authentication metadata never grants access. */
export const serviceAdminOperations = {
  ...releaseControlAdminOperations,
  ...backupMaintenanceAdminOperations,
  ...cacheAdminOperations,
  ...providerHealthAdminOperations,
  ...settingsAdminOperations,
  ...auditAdminOperations,
  ...systemAdminOperations,
  ...coverageAdminOperations,
  ...artifactTransferAdminOperations,
  ...platformAdminOperations,
  listAdminServicePresets: {
    method: "GET",
    path: "/api/admin/services/presets",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServicePresetsSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  listAdminServices: {
    method: "GET",
    path: "/api/admin/services",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminServicesSchema) },
  },
  getAdminService: {
    method: "GET",
    path: "/api/admin/services/:id",
    auth: "admin",
    request: { params: adminServiceParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceDetailSchema),
      404: adminJson(httpErrorSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  getAdminServiceStats: {
    method: "GET",
    path: "/api/admin/services/:id/stats",
    auth: "admin",
    request: { params: adminServiceParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceStatsSchema),
      404: adminJson(httpErrorSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  getAdminServiceConfig: {
    method: "GET",
    path: "/api/admin/services/:id/config",
    auth: "admin",
    request: { params: adminServiceParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceConfigSchema),
      404: adminJson(httpErrorSchema),
    },
  },
  updateAdminServiceConfig: {
    method: "POST",
    path: "/api/admin/services/:id/config",
    auth: "admin",
    request: {
      params: adminServiceParamsSchema,
      body: adminServiceConfigUpdateSchema,
      headers: adminServiceIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceOkSchema),
      409: adminJson(
        z.union([managedByExtensionSettingSchema, httpErrorSchema, configurationSourceOwnedSchema]),
      ),
      404: adminJson(httpErrorSchema),
      400: adminJson(z.union([httpErrorSchema, adminServiceValidationErrorSchema])),
    },
  },
  getAdminServiceCredentials: {
    method: "GET",
    path: "/api/admin/services/:id/credentials",
    auth: "admin",
    request: { params: adminServiceParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceCredentialsSchema),
      404: adminJson(httpErrorSchema),
    },
  },
  setAdminServiceCredential: {
    method: "PUT",
    path: "/api/admin/services/:id/credentials/:key",
    auth: "admin",
    request: {
      params: adminServiceCredentialParamsSchema,
      body: adminServiceCredentialSetSchema,
      headers: adminServiceIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceCredentialChangedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(
        z.union([
          adminServiceCredentialManagedSchema,
          managedByExtensionSettingSchema,
          httpErrorSchema,
          configurationSourceOwnedSchema,
        ]),
      ),
    },
  },
  deleteAdminServiceCredential: {
    method: "DELETE",
    path: "/api/admin/services/:id/credentials/:key",
    auth: "admin",
    request: {
      params: adminServiceCredentialParamsSchema,
      body: adminServiceEmptyMutationSchema,
      headers: adminServiceIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceCredentialChangedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(
        z.union([
          adminServiceCredentialManagedSchema,
          managedByExtensionSettingSchema,
          httpErrorSchema,
          configurationSourceOwnedSchema,
        ]),
      ),
    },
  },
  streamAdminServiceLogs: {
    method: "GET",
    path: "/api/admin/services/:id/logs",
    auth: "admin",
    request: {
      params: adminServiceParamsSchema,
      query: adminServiceLogsQuerySchema,
      headers: adminServiceIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminStream("text/plain"),
      404: adminJson(httpErrorSchema),
      409: adminJson(z.union([httpErrorSchema, configurationSourceOwnedSchema])),
      503: adminJson(httpErrorSchema),
    },
  },
  runAdminServiceAction: {
    method: "POST",
    path: "/api/admin/services/:id/action",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema,
      params: adminServiceParamsSchema,
      body: adminServiceActionSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      409: adminJson(httpErrorSchema),
      404: adminJson(httpErrorSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  runAdminServicesBulkAction: {
    method: "POST",
    path: "/api/admin/services/bulk-action",
    auth: "admin",
    request: { headers: adminServiceIdempotencyHeadersSchema, body: adminServicesBulkActionSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  checkAdminServices: {
    method: "POST",
    path: "/api/admin/services/check",
    auth: "admin",
    request: { body: adminServiceEmptyMutationSchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminServicesCheckedSchema) },
  },
  getAdminServiceData: {
    method: "GET",
    path: "/api/admin/services/data",
    auth: "admin",
    request: { query: adminServiceDataQuerySchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminServiceDataSchema) },
  },
  getAdminServiceSelection: {
    method: "GET",
    path: "/api/admin/services/selection",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceSelectionSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  setAdminServiceSelection: {
    method: "PUT",
    path: "/api/admin/services/selection",
    auth: "admin",
    request: {
      body: adminServiceSelectionSetSchema,
      headers: adminServiceIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceSelectionUpdatedSchema),
      409: adminJson(z.union([httpErrorSchema, configurationSourceOwnedSchema])),
      503: adminJson(httpErrorSchema),
    },
  },
  listAdminServiceBackups: {
    method: "GET",
    path: "/api/admin/services/backups",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminServiceBackupsSchema) },
  },
  getAdminBackupStatus: {
    method: "GET",
    path: "/api/admin/services/backups/status",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminBackupStatusSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  createAdminServiceBackup: {
    method: "POST",
    path: "/api/admin/services/backups",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema,
      body: adminServiceBackupCreateSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  restoreAdminServiceBackup: {
    method: "POST",
    path: "/api/admin/services/backups/:name/restore",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema,
      params: adminServiceBackupParamsSchema,
      body: adminServiceBackupRestoreSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(z.union([httpErrorSchema, configurationSourceOwnedSchema])),
    },
  },
  deleteAdminServiceBackup: {
    method: "DELETE",
    path: "/api/admin/services/backups/:name",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema,
      params: adminServiceBackupParamsSchema,
      body: adminServiceBackupDeleteSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      409: adminJson(httpErrorSchema),
      404: adminJson(httpErrorSchema),
    },
  },
  copyAdminServiceBackup: {
    method: "POST",
    path: "/api/admin/services/backups/:name/copy",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema,
      params: adminServiceBackupParamsSchema,
      body: adminServiceEmptyMutationSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  verifyAdminServiceBackup: {
    method: "POST",
    path: "/api/admin/services/backups/:name/verify",
    auth: "admin",
    request: {
      headers: adminServiceIdempotencyHeadersSchema,
      params: adminServiceBackupParamsSchema,
      body: adminServiceBackupVerifySchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  downloadAdminServiceBackup: {
    method: "GET",
    path: "/api/admin/services/backups/:name/download",
    auth: "admin",
    request: { params: adminServiceBackupParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminBytes("application/octet-stream", adminBackupDownloadHeadersSchema, true),
      303: adminEmpty(adminBackupDownloadRedirectHeadersSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  getAdminDeployment: {
    method: "GET",
    path: "/api/admin/deployment",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminServiceDeploymentSchema) },
  },
  getAdminComposePreview: {
    method: "GET",
    path: "/api/admin/compose/preview",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: { ...adminText(z.string(), "text/yaml"), headers: adminComposePreviewHeadersSchema },
      503: adminJson(httpErrorSchema),
    },
  },
  startAdminCompose: {
    method: "POST",
    path: "/api/admin/compose/up",
    auth: "admin",
    request: {
      body: adminServiceEmptyMutationSchema,
      headers: adminServiceIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceComposeStartedSchema),
      409: adminJson(z.union([httpErrorSchema, configurationSourceOwnedSchema])),
      400: adminJson(z.union([httpErrorSchema, adminServiceFailureSchema])),
    },
  },
  renderAdminComposeConfiguration: {
    method: "POST",
    path: "/api/admin/compose/render",
    auth: "admin",
    request: { headers: adminServiceIdempotencyHeadersSchema, body: adminComposeRenderInputSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminServiceAcceptedSchema),
      409: adminJson(httpErrorSchema),
      503: adminJson(httpErrorSchema),
    },
  },
  stopAdminCompose: {
    method: "POST",
    path: "/api/admin/compose/down",
    auth: "admin",
    request: { body: adminServiceEmptyMutationSchema },
    responses: { ...adminCommonResponses, 503: adminJson(adminServiceFailureSchema) },
  },
  listAdminOperations: {
    method: "GET",
    path: "/api/admin/operations",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminOperationsSchema) },
  },
  previewAdminOperation: {
    method: "POST",
    path: "/api/admin/operations/:id/preview",
    auth: "admin",
    request: { params: adminOperationParamsSchema, body: adminOperationInputSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminOperationPreviewSchema),
      400: adminJson(z.union([httpErrorSchema, adminOperationInputErrorSchema])),
      404: adminJson(adminServiceFailureSchema),
    },
  },
  runAdminOperation: {
    method: "POST",
    path: "/api/admin/operations/:id/run",
    auth: "admin",
    request: { params: adminOperationParamsSchema, body: adminOperationInputSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminServiceAcceptedSchema),
      400: adminJson(z.union([httpErrorSchema, adminOperationInputErrorSchema])),
      404: adminJson(adminServiceFailureSchema),
    },
  },
  getAdminSharedMobility: {
    method: "GET",
    path: "/api/admin/shared-mobility",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminServiceSharedMobilitySchema) },
  },
  getAdminDawarich: {
    method: "GET",
    path: "/api/admin/dawarich",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminDawarichStatusSchema),
      409: adminJson(adminDawarichConflictSchema),
      422: adminJson(adminDawarichInvalidHostSchema),
      503: adminJson(z.union([httpErrorSchema, adminDawarichUnavailableSchema])),
    },
  },
  provisionAdminDawarich: {
    method: "POST",
    path: "/api/admin/dawarich/provision",
    auth: "admin",
    request: { body: adminDawarichProvisionSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminDawarichStatusSchema),
      409: adminJson(adminDawarichBundleConflictSchema),
      422: adminJson(adminDawarichInvalidHostSchema),
      503: adminJson(z.union([httpErrorSchema, adminDawarichUnavailableSchema])),
    },
  },
  rotateAdminDawarichOidcSecret: {
    method: "POST",
    path: "/api/admin/dawarich/rotate-oidc-secret",
    auth: "admin",
    request: { body: adminDawarichRotateSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminDawarichStatusSchema),
      409: adminJson(adminDawarichBundleConflictSchema),
      422: adminJson(adminDawarichInvalidHostSchema),
      503: adminJson(z.union([httpErrorSchema, adminDawarichUnavailableSchema])),
      400: adminJson(z.union([httpErrorSchema, adminDawarichConfirmationErrorSchema])),
    },
  },
} as const satisfies Record<string, AdminOperation>;
export type ServiceAdminOperationId = keyof typeof serviceAdminOperations;

export * from "./platform";
