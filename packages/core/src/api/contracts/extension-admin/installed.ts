import z from "zod/v4";
import { adminCountSchema, adminTimestampSchema } from "../admin";
import {
  adminExtensionAdvisoryKeySchema,
  adminExtensionComponentKindSchema,
  adminExtensionCriticalAdvisorySchema,
  adminExtensionSecurityRatingSchema,
  adminExtensionTrustSchema,
  EXTENSION_DISABLED_REASONS,
} from "./common";

export const adminExtensionInstalledSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  sourceTrust: adminExtensionTrustSchema,
  installedVersion: z.string(),
  sourceUrl: z.string().nullable(),
  installedAt: adminTimestampSchema,
  updatedAt: adminTimestampSchema,
  components: z.array(
    z.strictObject({
      kind: adminExtensionComponentKindSchema,
      componentId: z.string(),
      enabled: z.boolean().optional(),
      securityRating: adminExtensionSecurityRatingSchema.optional(),
    }),
  ),
  // null means no catalog version is available for comparison.
  hasUpdate: z.boolean().nullable(),
  latestVersion: z.string().nullable(),
  // The advisory that covers the installed version; null when none does or
  // the catalog could not be read.
  critical: adminExtensionCriticalAdvisorySchema.nullable(),
  enabled: z.boolean(),
  /**
   * Why a disabled extension is disabled, computed now: `incompatible` when
   * this release cannot run it, else `advisory` when a critical advisory of
   * the revocation feed covers the installed version, else `admin`; null
   * while it is enabled.
   */
  disabledReason: z.enum(EXTENSION_DISABLED_REASONS).nullable(),
  /** The key of the feed's critical advisory that covers the installed version. */
  advisoryKey: adminExtensionAdvisoryKeySchema.nullable(),
  /** An administrator acknowledged that very advisory. */
  advisoryAcknowledged: z.boolean(),
  /** Erasures still owed over the extension's data; a keep-data uninstall waits for them. */
  pendingErasures: adminCountSchema,
  showPrereleases: z.boolean(),
  prereleaseAvailable: z.boolean(),
  changelog: z.string().nullable(),
  /** The installed manifest declares settings. */
  hasSettings: z.boolean(),
});
export const adminExtensionInstalledListSchema = z.strictObject({
  extensions: z.array(adminExtensionInstalledSchema),
});

export type AdminInstalledExtension = z.infer<typeof adminExtensionInstalledSchema>;
