import z from "zod/v4";
import { adminCountSchema, httpErrorSchema } from "../admin";

export const adminExtensionTrustSchema = z.enum(["built-in", "verified", "community"]);
export const adminExtensionComponentKindSchema = z.enum(["service", "integration"]);
// Lookup identity and source URL admission remain producer/domain decisions.
export const adminExtensionParamsSchema = z.strictObject({ id: z.string().min(1) });
export const adminExtensionEmptyMutationSchema = z.strictObject({}).optional();
/** Application job acceptance, never a terminal install/remove result. */
export const adminExtensionAcceptedSchema = z.strictObject({ jobId: z.string().min(1) });
export const adminExtensionOkSchema = z.strictObject({ ok: z.literal(true) });
export const adminExtensionRefreshSchema = z.strictObject({
  entries: adminCountSchema,
  /** Entries the refresh left out of the store, and why. */
  warnings: z.array(z.string()),
});
export const adminExtensionSourceSchema = z.strictObject({
  url: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
});
export const adminExtensionSourcesSchema = z.strictObject({
  sources: z.array(adminExtensionSourceSchema),
});
export const adminExtensionSourceAddSchema = z.strictObject({
  url: z.string().min(1),
  label: z.string().min(1),
});
export const adminExtensionSourceRemoveSchema = z.strictObject({ url: z.string().min(1) });
/** A critical advisory; without `maxVersion` it covers every version. */
export const adminExtensionCriticalAdvisorySchema = z.strictObject({
  reason: z.string(),
  maxVersion: z.string().optional(),
});
/** Lower-case SHA-256 hex pattern for an advisory identity key. */
export const ADVISORY_KEY_PATTERN = /^[a-f0-9]{64}$/;
/** Closed set of reasons an installed extension is disabled. */
export const EXTENSION_DISABLED_REASONS = ["admin", "advisory", "incompatible"] as const;
export type ExtensionDisabledReason = (typeof EXTENSION_DISABLED_REASONS)[number];
/** An advisory key: SHA-256 in lower-case hexadecimal of the advisory's identity. */
export const adminExtensionAdvisoryKeySchema = z.string().regex(ADVISORY_KEY_PATTERN);
/**
 * Why an enable was refused. Under a security advisory the answer names the
 * advisory, so the administrator can read it and acknowledge exactly it.
 */
export const enableConflictSchema = z.union([
  httpErrorSchema,
  z.strictObject({
    code: z.literal("EXTENSION_ADVISORY_UNACKNOWLEDGED"),
    error: z.string(),
    advisory: z.strictObject({
      key: adminExtensionAdvisoryKeySchema,
      reason: z.string(),
      maxVersion: z.string().nullable(),
    }),
  }),
]);
/** A keep-data uninstall refused while erasures of the extension's data are owed. */
export const removeConflictSchema = z.strictObject({
  code: z.literal("EXTENSION_ERASURES_PENDING"),
  error: z.string(),
  pendingErasures: z.number().int().min(1),
});
export const adminExtensionEnableRequestSchema = z
  .strictObject({ acknowledgeAdvisory: adminExtensionAdvisoryKeySchema.optional() })
  .optional();
export const adminExtensionRemoveRequestSchema = z.strictObject({
  data: z.enum(["keep", "remove"]),
});
export const adminExtensionPrereleasesRequestSchema = z.strictObject({ show: z.boolean() });
/** Extensions whose data an uninstall kept, which a purge removes. */
export const adminExtensionRetainedSchema = z.strictObject({
  retained: z.array(z.strictObject({ extensionId: z.string() })),
});
export const adminExtensionSecurityRatingSchema = z.strictObject({
  score: z.number().int().min(1).max(8),
  grants: z.array(z.string()),
  hostPorts: adminCountSchema,
  secretCount: adminCountSchema,
  deploymentVariables: z.array(z.string()),
  factors: z.array(z.string()),
  factorDetails: z
    .array(
      z.strictObject({
        delta: z.number(),
        code: z.string(),
        params: z.record(z.string(), z.string()),
      }),
    )
    .optional(),
});

export type AdminExtensionSource = z.infer<typeof adminExtensionSourceSchema>;
export type AdminExtensionSecurityRating = z.infer<typeof adminExtensionSecurityRatingSchema>;
