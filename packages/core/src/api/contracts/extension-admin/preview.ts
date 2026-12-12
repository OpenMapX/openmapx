import z from "zod/v4";
import { adminExtensionSecurityRatingSchema, adminExtensionTrustSchema } from "./common";

const confirmationSchema = z.string().regex(/^[a-f0-9]{64}$/);
/** Values an administrator enters for the extension's config[] entries, by key. */
const settingsInput = z.record(z.string().max(64), z.string().max(16_384));

/** Which extension to review: a catalog id or a direct manifest URL, nothing else. */
export const adminExtensionPreviewRequestSchema = z
  .strictObject({
    id: z.string().optional(),
    manifestUrl: z.string().optional(),
  })
  .refine(
    (input) => Boolean(input.id || input.manifestUrl),
    "Either id or manifestUrl is required",
  );
/** An install the administrator reviewed: the preview's confirmation and the settings entered. */
export const adminExtensionInstallRequestSchema = z
  .strictObject({
    id: z.string().optional(),
    manifestUrl: z.string().optional(),
    confirmation: confirmationSchema,
    settings: settingsInput.optional(),
  })
  .refine(
    (input) => Boolean(input.id || input.manifestUrl),
    "Either id or manifestUrl is required",
  );
export const adminExtensionUpdateRequestSchema = z
  .strictObject({
    /** Needed when the update asks for anything the installed version was not approved for. */
    confirmation: confirmationSchema.optional(),
    settings: settingsInput.optional(),
    /** Absent means true: back up before the update changes anything. */
    backup: z.boolean().optional(),
  })
  .optional();
const settingTarget = z.union([
  z.strictObject({ component: z.string(), key: z.string() }),
  z.strictObject({ capability: z.string() }),
]);
export const adminExtensionInstallPreviewSchema = z.strictObject({
  extension: z.strictObject({ id: z.string(), name: z.string(), version: z.string() }),
  sourceTrust: adminExtensionTrustSchema,
  /** Where the manifest was read from; null for a manifest without one. */
  sourceUrl: z.string().nullable(),
  changelog: z.string().nullable(),
  code: z.strictObject({ backend: z.boolean(), web: z.boolean() }),
  integrations: z.array(
    z.strictObject({
      id: z.string(),
      sha256: z.string(),
      backend: z.boolean(),
      web: z.boolean(),
    }),
  ),
  services: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      version: z.string(),
      optional: z.boolean(),
      repositoryCommit: z.string().regex(/^[a-f0-9]{40}$/),
      imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      hostPorts: z.array(
        z.strictObject({
          host: z.number().int().min(1).max(65535),
          container: z.number().int().min(1).max(65535),
          protocol: z.enum(["tcp", "udp"]),
          bindAddress: z.string(),
        }),
      ),
      grants: z.array(
        z.strictObject({
          id: z.string(),
          kind: z.string(),
          subject: z.string().optional(),
          risk: z.enum(["host", "elevated"]),
        }),
      ),
      securityRating: adminExtensionSecurityRatingSchema,
    }),
  ),
  /** The database roles the services get: the schemas each creates and its search path. */
  databaseRoles: z.array(
    z.strictObject({
      name: z.string(),
      serviceIds: z.array(z.string()),
      createSchemas: z.array(z.string()),
      searchPath: z.array(z.string()),
    }),
  ),
  /** Requested host directories that do not exist on this host; each is also a problem. */
  missingHostPaths: z.array(z.string()),
  /**
   * Each capability the services provide, with the other installed
   * extensions' services that already provide it. The platform reads one
   * provider of a capability, so a non-empty `otherProviders` is also a warning.
   */
  providedCapabilities: z.array(
    z.strictObject({
      capability: z.string(),
      serviceIds: z.array(z.string()),
      otherProviders: z.array(z.strictObject({ extensionId: z.string(), serviceId: z.string() })),
    }),
  ),
  settings: z.array(
    z.strictObject({
      key: z.string(),
      secret: z.boolean(),
      generated: z.boolean(),
      required: z.boolean(),
      hasValue: z.boolean(),
      targets: z.array(settingTarget),
    }),
  ),
  /** Null for a first install. For an update: what changed against what is installed and approved. */
  changes: z
    .strictObject({
      grants: z.array(
        z.strictObject({
          serviceId: z.string(),
          added: z.array(z.string()),
          removed: z.array(z.string()),
        }),
      ),
      addedHostPorts: z.array(z.string()),
      addedRequiredSettings: z.array(z.string()),
      /** Integrations the installed version does not have. */
      addedIntegrations: z.array(z.string()),
      /** Code that runs in the API or in the browser, in an integration that had none before. */
      addedCode: z.strictObject({ backend: z.boolean(), web: z.boolean() }),
      /** The source's trust level, when it differs from the one the installed version came with. */
      trustChange: z
        .strictObject({ from: adminExtensionTrustSchema, to: adminExtensionTrustSchema })
        .nullable(),
      reviewRequired: z.boolean(),
    })
    .nullable(),
  warnings: z.array(z.string()),
  warningDetails: z
    .array(z.strictObject({ code: z.string(), params: z.record(z.string(), z.string()) }))
    .optional(),
  /** Why this extension cannot be installed here; when there is any, there is no confirmation. */
  problems: z.array(z.string()),
  confirmation: confirmationSchema.nullable(),
});

export type AdminExtensionPreviewRequest = z.infer<typeof adminExtensionPreviewRequestSchema>;
export type AdminExtensionInstallRequest = z.infer<typeof adminExtensionInstallRequestSchema>;
export type AdminExtensionUpdateRequest = z.infer<typeof adminExtensionUpdateRequestSchema>;
export type AdminExtensionInstallPreview = z.infer<typeof adminExtensionInstallPreviewSchema>;
