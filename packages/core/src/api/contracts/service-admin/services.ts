import { credentialSetupSchema } from "@openmapx/extension-contracts/integration";
import { serviceManifestSchema } from "@openmapx/extension-contracts/service";
import z from "zod/v4";
import { serviceActionsSchema } from "../../../ops/service-results";
import { adminCountSchema, adminJsonValueSchema, adminTimestampSchema } from "../admin";
import { configurationOwnershipSchema } from "../configuration-ownership";
import { adminJsonWire, preserveManifestJson } from "../manifest-json";
import {
  adminServiceAcceptedSchema,
  adminServiceIdListSchema,
  adminServiceJsonObjectSchema,
} from "./common";

const gpu = serviceManifestSchema.shape.container.shape.gpu.unwrap();
const buildImages = serviceManifestSchema.shape.buildImages.unwrap();
const provides = serviceManifestSchema.shape.provides.unwrap().element;
/** Portable known validators, with authoring defaults removed from the raw wire view. */
const manifest = preserveManifestJson(
  serviceManifestSchema.extend({
    container: serviceManifestSchema.shape.container.extend({
      gpu: gpu
        .extend({
          driver: gpu.shape.driver.removeDefault().optional(),
          count: gpu.shape.count.removeDefault().optional(),
          capabilities: gpu.shape.capabilities.removeDefault().optional(),
        })
        .optional(),
    }),
    buildImages: z
      .record(buildImages.keyType, preserveManifestJson(buildImages.valueType))
      .optional(),
    provides: z
      .array(
        z.union([
          provides.options[0],
          provides.options[1].extend({ metadata: adminServiceJsonObjectSchema.optional() }),
        ]),
      )
      .optional(),
    configSchema: serviceManifestSchema.shape.configSchema
      .unwrap()
      .extend({
        properties: z.record(z.string(), adminJsonValueSchema),
      })
      .optional(),
  }),
);
/** Validate trusted schema structure only; configSchema remains inert JSON data. */
export const adminServiceManifestSchema = adminJsonWire(manifest);
export const adminServiceStatusSchema = z.enum([
  "running",
  "exited",
  "restarting",
  "created",
  "paused",
  "not-running",
  "unknown",
  "unverified",
]);
export const adminServiceDriftSchema = z.enum(["current", "definition", "image", "missing"]);
/**
 * Docker's health of a running container: `none` without a health check,
 * `unknown` when it is not running or the inspection gave none.
 */
export const adminServiceHealthSchema = z.enum([
  "healthy",
  "unhealthy",
  "starting",
  "none",
  "unknown",
]);
export const adminServiceAcquisitionSchema = z.union([
  z.strictObject({ state: z.literal("available"), reason: z.null() }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.literal("ops_unavailable") }),
]);
export const adminServiceSummarySchema = z.strictObject({
  id: serviceManifestSchema.shape.id,
  name: serviceManifestSchema.shape.name,
  version: serviceManifestSchema.shape.version,
  description: serviceManifestSchema.shape.description,
  quality: serviceManifestSchema.shape.quality,
  provides: z.array(z.string()),
  consumes: adminJsonWire(preserveManifestJson(serviceManifestSchema.shape.consumes.unwrap())),
  exposure: adminJsonWire(preserveManifestJson(serviceManifestSchema.shape.exposure)).optional(),
  enabled: z.boolean(),
  isBuiltIn: z.boolean(),
  status: adminServiceStatusSchema,
  health: adminServiceHealthSchema,
  restartCount: adminCountSchema.nullable(),
  startedAt: adminTimestampSchema.nullable(),
  drift: adminServiceDriftSchema.nullable(),
  actions: serviceActionsSchema,
});
export const adminServiceCapabilityInventorySchema = z.strictObject({
  recognized: z.array(z.string().max(256)).max(256),
  unrecognized: z
    .array(
      z.strictObject({
        capability: z.string().max(256),
        serviceIds: z.array(z.string().max(64)).max(256),
      }),
    )
    .max(4096),
});
export const adminServicePresetsSchema = z.strictObject({
  presets: z
    .array(
      z.strictObject({
        id: z.string().max(64),
        rootIds: z.array(z.string().max(64)).max(256),
        effectiveIds: z.array(z.string().max(64)).max(256),
        missingIds: z.array(z.string().max(64)).max(256),
      }),
    )
    .max(64),
});
export const adminServicesSchema = z.strictObject({
  acquisition: adminServiceAcquisitionSchema,
  services: z.array(adminServiceSummarySchema),
  capabilityInventory: adminServiceCapabilityInventorySchema,
  summary: z.strictObject({
    running: adminCountSchema,
    stopped: adminCountSchema,
    unverified: adminCountSchema.optional(),
    unknown: adminCountSchema,
    total: adminCountSchema,
  }),
});
export const adminServiceDetailSchema = z.strictObject({
  acquisition: adminServiceAcquisitionSchema,
  manifest: adminServiceManifestSchema,
  directory: z.string(),
  isBuiltIn: z.boolean(),
  enabled: z.boolean(),
  status: adminServiceStatusSchema,
  health: adminServiceHealthSchema,
  restartCount: adminCountSchema.nullable(),
  startedAt: adminTimestampSchema.nullable(),
  drift: adminServiceDriftSchema.nullable(),
  actions: serviceActionsSchema,
});
/**
 * One statistics sample of a service's running container, at most 30 seconds
 * old. `memoryLimitBytes` is null when the container has no memory limit.
 */
export const adminServiceStatsSchema = z.strictObject({
  cpuPercent: z.number().nonnegative(),
  memoryBytes: adminCountSchema,
  memoryLimitBytes: z.number().int().positive().safe().nullable(),
  at: adminTimestampSchema,
});
export const adminServiceConfigSourceSchema = z.enum([
  "default",
  "database",
  "extension",
  "vault",
  "env",
]);
export const adminServiceResolvedConfigSchema = z.record(
  z.string(),
  z.strictObject({ value: adminJsonValueSchema, source: adminServiceConfigSourceSchema }),
);
export const adminServiceConfigSchema = z.strictObject({
  schema: adminServiceJsonObjectSchema.nullable(),
  resolvedConfig: adminServiceResolvedConfigSchema,
  envPrefix: z.string(),
  ownership: z.record(z.string(), configurationOwnershipSchema).optional(),
});
export const adminServiceConfigUpdateSchema = z.strictObject({
  config: adminServiceJsonObjectSchema,
});
export const adminServiceCredentialSetupSchema = credentialSetupSchema
  .extend({ email: credentialSetupSchema.shape.email.unwrap().strict().optional() })
  .strict();
export const adminServiceCredentialSchema = z.strictObject({
  key: z.string(),
  title: z.string(),
  description: z.string().optional(),
  setup: adminServiceCredentialSetupSchema.optional(),
  source: z.enum(["default", "database", "extension", "vault", "config.json", "env", "missing"]),
  ownership: configurationOwnershipSchema.optional(),
  managedBy: z.enum(["dawarich-provisioning", "transit.credentials"]).optional(),
  updatedAt: adminTimestampSchema.optional(),
  updatedBy: z.string().nullable(),
});
export const adminServiceCredentialsSchema = z.strictObject({
  serviceId: z.string(),
  secretsConfigured: z.boolean(),
  credentials: z.array(adminServiceCredentialSchema),
});
export const adminServiceCredentialSetSchema = z.strictObject({
  value: z.string().refine((value) => value.trim().length > 0, "value must be a non-empty string"),
});
export const adminServiceCredentialChangedSchema = z.union([
  adminServiceAcceptedSchema,
  z.strictObject({ ok: z.literal(true), needsRender: z.literal(true) }),
]);
export const adminServiceCredentialManagedSchema = z.strictObject({
  code: z.enum([
    "DAWARICH_CREDENTIAL_MANAGED",
    "MANAGED_BY_PLATFORM",
    "TRANSIT_CREDENTIALS_MANAGED",
  ]),
  error: z.string(),
});
export const adminServiceActionSchema = z.strictObject({
  action: z.enum(["start", "stop", "restart", "apply"]),
});
const selection = {
  serviceIds: adminServiceIdListSchema.optional(),
  presetIds: z.array(z.string().min(1).max(64)).max(64).optional(),
};
const hasSelection = (value: { serviceIds?: string[]; presetIds?: string[] }) =>
  Boolean(value.serviceIds?.length || value.presetIds?.length);
export const adminServicesBulkActionSchema = z.union([
  z
    .strictObject({
      action: z.enum(["start", "stop", "restart"]),
      ...selection,
      continueOnError: z.boolean().optional(),
    })
    .refine(hasSelection, "A service or preset selection is required"),
  z
    .strictObject({
      action: z.literal("update"),
      ...selection,
      noDeps: z.boolean().optional(),
      continueOnError: z.boolean().optional(),
    })
    .refine(hasSelection, "A service or preset selection is required"),
  z
    .strictObject({
      action: z.literal("build"),
      ...selection,
      all: z.boolean().optional(),
      region: z.string().trim().optional(),
      continueOnError: z.boolean().optional(),
    })
    .refine(
      (value) => value.all === true || hasSelection(value),
      "Build requires a selection or all: true",
    ),
]);
export const adminServicesCheckedSchema = z.strictObject({
  acquisition: adminServiceAcquisitionSchema,
  statuses: z.array(z.strictObject({ service: z.string(), state: adminServiceStatusSchema })),
  checkedAt: adminTimestampSchema,
});
export const adminServiceLogsQuerySchema = z.strictObject({
  lines: z
    .union([z.number().int().min(1).max(1000), z.string().regex(/^(?:[1-9]\d{0,2}|1000)$/)])
    .optional(),
  follow: z.union([z.boolean(), z.enum(["true", "false"])]).optional(),
  maxDurationSeconds: z
    .union([z.number().int().min(1).max(900), z.string().regex(/^(?:[1-9]\d?|[1-8]\d{2}|900)$/)])
    .optional(),
  /** Answers the snapshot as an attachment; needs `follow=false`. */
  download: z.union([z.boolean(), z.enum(["true", "false"])]).default(false),
});

export type AdminServiceManifest = z.infer<typeof adminServiceManifestSchema>;
export type AdminServiceStatus = z.infer<typeof adminServiceStatusSchema>;
export type AdminServiceDrift = z.infer<typeof adminServiceDriftSchema>;
export type AdminServiceHealth = z.infer<typeof adminServiceHealthSchema>;
export type AdminServiceStats = z.infer<typeof adminServiceStatsSchema>;
export type AdminServiceSummary = z.infer<typeof adminServiceSummarySchema>;
export type AdminServices = z.infer<typeof adminServicesSchema>;
export type AdminServiceDetail = z.infer<typeof adminServiceDetailSchema>;
export type AdminServiceConfigSource = z.infer<typeof adminServiceConfigSourceSchema>;
export type AdminServiceResolvedConfig = z.infer<typeof adminServiceResolvedConfigSchema>;
export type AdminServiceConfig = z.infer<typeof adminServiceConfigSchema>;
export type AdminServiceConfigUpdate = z.infer<typeof adminServiceConfigUpdateSchema>;
export type AdminServiceCredentialSetup = z.infer<typeof adminServiceCredentialSetupSchema>;
export type AdminServiceCredential = z.infer<typeof adminServiceCredentialSchema>;
export type AdminServiceCredentials = z.infer<typeof adminServiceCredentialsSchema>;
export type AdminServiceCredentialSet = z.infer<typeof adminServiceCredentialSetSchema>;
export type AdminServiceCredentialChanged = z.infer<typeof adminServiceCredentialChangedSchema>;
export type AdminServiceCredentialManaged = z.infer<typeof adminServiceCredentialManagedSchema>;
export type AdminServiceAction = z.infer<typeof adminServiceActionSchema>;
export type AdminServicesBulkAction = z.infer<typeof adminServicesBulkActionSchema>;
export type AdminServicesChecked = z.infer<typeof adminServicesCheckedSchema>;
export type AdminServiceLogsQuery = z.infer<typeof adminServiceLogsQuerySchema>;

export { getProvidedCapabilityNames } from "@openmapx/extension-contracts/service";
