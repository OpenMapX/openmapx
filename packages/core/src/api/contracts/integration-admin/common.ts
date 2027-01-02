import {
  dataSourceOutputSchema,
  dataSourceSchema,
  integrationManifestSchema,
} from "@openmapx/extension-contracts/integration";
import z from "zod/v4";
import { adminCountSchema, adminJsonValueSchema } from "../admin";
import { configurationOwnershipSchema } from "../configuration-ownership";
import { adminJsonWire, preserveManifestJson } from "../manifest-json";
import { integrationApplyReceiptSchema, integrationRuntimeEvidenceSchema } from "./application";
import {
  adminIntegrationConfigSourceSchema,
  adminIntegrationCredentialSchema,
} from "./credentials";
import { adminIntegrationHealthSummarySchema } from "./health";

export const adminIntegrationIdSchema = integrationManifestSchema.shape.id;
export const adminIntegrationParamsSchema = z.strictObject({ id: adminIntegrationIdSchema });
export const adminIntegrationRefParamsSchema = z.strictObject({
  integrationId: adminIntegrationIdSchema,
});
export const adminIntegrationBindingParamsSchema = adminIntegrationRefParamsSchema.extend({
  capability: z.string().min(1),
});
export const adminIntegrationCredentialParamsSchema = adminIntegrationRefParamsSchema.extend({
  key: z.string().min(1),
});
export const adminIntegrationJsonObjectSchema = adminJsonWire(
  z.record(z.string(), adminJsonValueSchema),
);
const manifest = preserveManifestJson(
  integrationManifestSchema.extend({
    configSchema: adminIntegrationJsonObjectSchema.optional(),
    dataSources: z.array(dataSourceOutputSchema).optional(),
  }),
).catchall(adminJsonValueSchema);
/** Complete wire JSON with typed metadata; authoring transforms must not rewrite it.
 * Provider configSchema remains data, never an executable route schema.
 */
export const adminIntegrationManifestSchema = adminJsonWire(manifest);
/**
 * The operator's provider order of each domain that has one: the stored
 * integration ids, and the integrations that serve the domain in effective
 * order. Where unlisted integrations are excluded they still appear, after the
 * listed ones and with `listed: false`, so they can be offered.
 */
export const adminProviderOrderSchema = z.strictObject({
  domains: z.array(
    z.strictObject({
      domain: z.string(),
      orchestratorId: z.string(),
      unlisted: z.enum(["append", "exclude"]),
      stored: z.array(z.string()),
      effective: z.array(
        z.strictObject({
          integrationId: z.string(),
          name: z.string(),
          isBuiltIn: z.boolean(),
          listed: z.boolean(),
        }),
      ),
    }),
  ),
});
export const adminIntegrationSummarySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: integrationManifestSchema.shape.description,
  version: integrationManifestSchema.shape.version,
  domains: integrationManifestSchema.shape.domains,
  quality: integrationManifestSchema.shape.quality.unwrap(),
  isBuiltIn: z.boolean(),
  loadState: z.enum(["loaded", "disabled", "incompatible", "failed", "safe-mode"]),
  loadError: z.string().nullable(),
  /**
   * The step at which the integration's code failed to load, beside
   * `loadError`; `platform` when the host could not try its code at all.
   */
  loadErrorPhase: z.enum(["import", "migrate", "setup", "deadline", "platform"]).nullable(),
  /**
   * One status every client shows: `failed` when its code could not load (so
   * no health check result can make it healthy), `disabled` when the operator
   * switched it or its extension off, `safe-mode` when it is installed and the
   * API runs in safe mode, `incompatible` when this release cannot run it
   * (`loadError` names the version it needs), then the cached health check
   * and the credentials decide.
   */
  status: z.enum([
    "healthy",
    "unhealthy",
    "unconfigured",
    "disabled",
    "failed",
    "safe-mode",
    "incompatible",
  ]),
  enabled: z.boolean(),
  configured: z.boolean(),
  hasHealthCheck: z.boolean(),
  health: adminIntegrationHealthSummarySchema.nullable(),
  dependencies: z.array(z.string()),
  requires: integrationManifestSchema.shape.requires.unwrap(),
  infrastructure: integrationManifestSchema.shape.infrastructure.unwrap().nullable(),
  /** The names of the providers it contacts once it is switched on. */
  recipients: z.array(z.string()),
});
export const adminIntegrationResolvedConfigSchema = z.record(
  z.string(),
  z.strictObject({ value: adminJsonValueSchema, source: adminIntegrationConfigSourceSchema }),
);
export const adminIntegrationDetailSchema = adminIntegrationSummarySchema.extend({
  endpointSources: z
    .record(z.string(), z.enum(["service", "operator", "setting", "default"]))
    .optional(),
  recipientDetails: z.array(
    z.strictObject({
      sourceId: z.string(),
      name: z.string(),
      url: z.string(),
      commercialUse: dataSourceSchema.shape.commercialUse,
      /** Whether the requests can carry what a visitor asks for, or are the same for everyone. */
      requests: z.enum(["query", "fixed"]),
      /**
       * `unconfigured` while a setting this provider needs is missing,
       * `excluded` while the data use settings leave it out.
       */
      state: z.enum(["active", "unconfigured", "excluded"]),
      /** What it is sent, by language. */
      dataSent: z.record(z.string(), z.string()),
    }),
  ),
  author: integrationManifestSchema.shape.author,
  license: integrationManifestSchema.shape.license,
  documentation: integrationManifestSchema.shape.documentation,
  manifest: adminIntegrationManifestSchema,
  resolvedConfig: adminIntegrationResolvedConfigSchema,
  ownership: z.record(z.string(), configurationOwnershipSchema).optional(),
  configurationRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  runtime: integrationRuntimeEvidenceSchema.nullable().optional(),
  application: integrationApplyReceiptSchema.nullable().optional(),
  dependencyStatus: z.array(
    z.strictObject({ id: z.string(), loaded: z.boolean(), enabled: z.boolean() }),
  ),
  credentialStatus: z.array(adminIntegrationCredentialSchema),
  secretsConfigured: z.boolean(),
});
export const adminIntegrationEnvVarSchema = z.strictObject({
  key: z.string(),
  name: z.string(),
  title: z.string(),
  description: z.string().optional(),
  secret: z.boolean(),
  present: z.boolean(),
  defaultValue: adminJsonValueSchema.optional(),
});
export const adminIntegrationEnvVarsSchema = z.strictObject({
  integrations: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      envVars: z.array(adminIntegrationEnvVarSchema),
    }),
  ),
});
export const adminIntegrationConfigPatchSchema = adminIntegrationJsonObjectSchema.refine(
  (value) => Object.keys(value).length > 0 && !Object.hasOwn(value, "enabled"),
  "Provide non-secret config fields; use enable/disable to change enabled",
);
export const adminIntegrationReloadResultSchema = z.strictObject({
  ok: z.literal(true),
  message: z.string(),
  reloaded: adminCountSchema,
  enabled: adminCountSchema,
});
export const adminIntegrationConfigUpdatedSchema = adminIntegrationReloadResultSchema.extend({
  updated: z.array(z.string()),
});
/** Enqueue acknowledgement, never a terminal job result. Existing routes return HTTP 200. */
export const adminIntegrationReloadAcceptedSchema = z.strictObject({
  ok: z.literal(true),
  jobId: z.string(),
});
export const adminIntegrationBindingSchema = z.strictObject({
  capability: z.string(),
  serviceId: z.string(),
});
export const adminIntegrationBindingsSchema = z.strictObject({
  bindings: z.array(adminIntegrationBindingSchema),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  desiredRevision: z.string().regex(/^[a-f0-9]{64}$/),
  runtime: integrationRuntimeEvidenceSchema.nullable(),
  lastApplication: integrationApplyReceiptSchema.nullable(),
});
export const adminIntegrationBindingDeleteSchema = z.strictObject({
  expectedServiceId: z.string().min(1).max(64).nullable(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const adminIntegrationBindingSetSchema = adminIntegrationBindingDeleteSchema.extend({
  serviceId: z.string().min(1).max(64),
});
export const adminIntegrationEmptyMutationSchema = z.strictObject({}).optional();
/**
 * Whether the API keeps installed integrations out, and why: `env` when
 * `OPENMAPX_SAFE_MODE=1` forces it, `operator` when an operator turned it on,
 * `automatic` when the API stopped repeatedly while installed code ran,
 * naming the integration it blames in `integrationId` when one is known.
 */
export const adminSafeModeStateSchema = z.strictObject({
  active: z.boolean(),
  reason: z.enum(["env", "operator", "automatic"]).nullable(),
  integrationId: z.string().nullable(),
});
export const adminIntegrationIdempotencyHeadersSchema = z.object({
  "idempotency-key": z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/),
});
export const adminIntegrationValidationErrorSchema = z.strictObject({
  error: z.string(),
  errors: z.array(z.string()),
});
export const adminIntegrationVaultUnavailableSchema = z.strictObject({
  error: z.string(),
  hint: z.string(),
});

export type AdminIntegrationManifest = z.infer<typeof adminIntegrationManifestSchema>;
export type AdminIntegrationSummary = z.infer<typeof adminIntegrationSummarySchema>;
export type AdminIntegrationResolvedConfig = z.infer<typeof adminIntegrationResolvedConfigSchema>;
export type AdminIntegrationDetail = z.infer<typeof adminIntegrationDetailSchema>;
export type AdminProviderOrder = z.infer<typeof adminProviderOrderSchema>;
export type AdminSafeModeState = z.infer<typeof adminSafeModeStateSchema>;
export type AdminIntegrationEnvVar = z.infer<typeof adminIntegrationEnvVarSchema>;
export type AdminIntegrationEnvVars = z.infer<typeof adminIntegrationEnvVarsSchema>;
export type AdminIntegrationConfigPatch = z.infer<typeof adminIntegrationConfigPatchSchema>;
export type AdminIntegrationReloadResult = z.infer<typeof adminIntegrationReloadResultSchema>;
export type AdminIntegrationConfigUpdated = z.infer<typeof adminIntegrationConfigUpdatedSchema>;
export type AdminIntegrationReloadAccepted = z.infer<typeof adminIntegrationReloadAcceptedSchema>;
export type AdminIntegrationBinding = z.infer<typeof adminIntegrationBindingSchema>;
export type AdminIntegrationBindings = z.infer<typeof adminIntegrationBindingsSchema>;
export type AdminIntegrationBindingSet = z.infer<typeof adminIntegrationBindingSetSchema>;
export type AdminIntegrationValidationError = z.infer<typeof adminIntegrationValidationErrorSchema>;
export type AdminIntegrationVaultUnavailable = z.infer<
  typeof adminIntegrationVaultUnavailableSchema
>;
