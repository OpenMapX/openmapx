import z from "zod/v4";
import { type AdminOperation, adminCommonResponses, adminJson, httpErrorSchema } from "../admin";
import {
  adminExtensionCatalogDetailSchema,
  adminExtensionCatalogQuerySchema,
  adminExtensionCatalogSchema,
} from "./catalog";
import {
  adminExtensionAcceptedSchema,
  adminExtensionEmptyMutationSchema,
  adminExtensionEnableRequestSchema,
  adminExtensionOkSchema,
  adminExtensionParamsSchema,
  adminExtensionPrereleasesRequestSchema,
  adminExtensionRefreshSchema,
  adminExtensionRemoveRequestSchema,
  adminExtensionRetainedSchema,
  adminExtensionSourceAddSchema,
  adminExtensionSourceRemoveSchema,
  adminExtensionSourcesSchema,
  enableConflictSchema,
  removeConflictSchema,
} from "./common";
import { adminExtensionInstalledListSchema } from "./installed";
import {
  adminExtensionInstallPreviewSchema,
  adminExtensionInstallRequestSchema,
  adminExtensionPreviewRequestSchema,
  adminExtensionUpdateRequestSchema,
} from "./preview";
import {
  adminExtensionIdempotencyHeadersSchema,
  adminExtensionSettingsAcceptedSchema,
  adminExtensionSettingsSchema,
  adminExtensionSettingsUpdateSchema,
} from "./settings";

export * from "./catalog";
export * from "./common";
export * from "./installed";
export * from "./platform-contracts";
export * from "./preview";
export * from "./settings";

/** Complete finite JSON family. Authentication metadata never grants access. */
export const extensionAdminOperations = {
  listAdminExtensionCatalog: {
    method: "GET",
    path: "/api/admin/extensions/catalog",
    auth: "admin",
    request: { query: adminExtensionCatalogQuerySchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionCatalogSchema) },
  },
  getAdminExtensionCatalogEntry: {
    method: "GET",
    path: "/api/admin/extensions/catalog/:id",
    auth: "admin",
    request: { params: adminExtensionParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminExtensionCatalogDetailSchema),
      404: adminJson(httpErrorSchema),
    },
  },
  listAdminInstalledExtensions: {
    method: "GET",
    path: "/api/admin/extensions/installed",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionInstalledListSchema) },
  },
  previewAdminExtensionInstall: {
    method: "POST",
    path: "/api/admin/extensions/install-preview",
    auth: "admin",
    request: { body: adminExtensionPreviewRequestSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminExtensionInstallPreviewSchema),
      404: adminJson(httpErrorSchema),
    },
  },
  installAdminExtension: {
    method: "POST",
    path: "/api/admin/extensions/install",
    auth: "admin",
    request: { body: adminExtensionInstallRequestSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  updateAdminExtension: {
    method: "POST",
    path: "/api/admin/extensions/:id/update",
    auth: "admin",
    request: { params: adminExtensionParamsSchema, body: adminExtensionUpdateRequestSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  removeAdminExtension: {
    method: "DELETE",
    path: "/api/admin/extensions/:id",
    auth: "admin",
    request: { params: adminExtensionParamsSchema, body: adminExtensionRemoveRequestSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(z.union([removeConflictSchema, httpErrorSchema])),
    },
  },
  enableAdminExtension: {
    method: "POST",
    path: "/api/admin/extensions/:id/enable",
    auth: "admin",
    request: { params: adminExtensionParamsSchema, body: adminExtensionEnableRequestSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(enableConflictSchema),
    },
  },
  disableAdminExtension: {
    method: "POST",
    path: "/api/admin/extensions/:id/disable",
    auth: "admin",
    request: { params: adminExtensionParamsSchema, body: adminExtensionEmptyMutationSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  purgeAdminExtension: {
    method: "POST",
    path: "/api/admin/extensions/:id/purge",
    auth: "admin",
    request: { params: adminExtensionParamsSchema, body: adminExtensionEmptyMutationSchema },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  listAdminRetainedExtensions: {
    method: "GET",
    path: "/api/admin/extensions/retained",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionRetainedSchema) },
  },
  setAdminExtensionPrereleases: {
    method: "PUT",
    path: "/api/admin/extensions/:id/prereleases",
    auth: "admin",
    request: { params: adminExtensionParamsSchema, body: adminExtensionPrereleasesRequestSchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionOkSchema) },
  },
  listAdminExtensionSources: {
    method: "GET",
    path: "/api/admin/extensions/sources",
    auth: "admin",
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionSourcesSchema) },
  },
  addAdminExtensionSource: {
    method: "POST",
    path: "/api/admin/extensions/sources",
    auth: "admin",
    request: { body: adminExtensionSourceAddSchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionOkSchema) },
  },
  removeAdminExtensionSource: {
    method: "DELETE",
    path: "/api/admin/extensions/sources",
    auth: "admin",
    request: { body: adminExtensionSourceRemoveSchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionOkSchema) },
  },
  getAdminExtensionSettings: {
    method: "GET",
    path: "/api/admin/extensions/:id/settings",
    auth: "admin",
    request: { params: adminExtensionParamsSchema },
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminExtensionSettingsSchema),
      404: adminJson(httpErrorSchema),
    },
  },
  updateAdminExtensionSettings: {
    method: "PUT",
    path: "/api/admin/extensions/:id/settings",
    auth: "admin",
    request: {
      params: adminExtensionParamsSchema,
      body: adminExtensionSettingsUpdateSchema,
      headers: adminExtensionIdempotencyHeadersSchema,
    },
    responses: {
      ...adminCommonResponses,
      202: adminJson(adminExtensionSettingsAcceptedSchema),
      404: adminJson(httpErrorSchema),
      409: adminJson(httpErrorSchema),
    },
  },
  refreshAdminExtensionCatalog: {
    method: "POST",
    path: "/api/admin/extensions/refresh-catalog",
    auth: "admin",
    request: { body: adminExtensionEmptyMutationSchema },
    responses: { ...adminCommonResponses, 200: adminJson(adminExtensionRefreshSchema) },
  },
} as const satisfies Record<string, AdminOperation>;
export type ExtensionAdminOperationId = keyof typeof extensionAdminOperations;
