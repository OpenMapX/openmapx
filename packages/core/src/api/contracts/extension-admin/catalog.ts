import { extensionManifestSchema } from "@openmapx/extension-contracts/extension";
import z from "zod/v4";
import { adminCountSchema, adminJsonValueSchema, adminTimestampSchema } from "../admin";
import { adminJsonWire, preserveManifestJson } from "../manifest-json";
import {
  adminExtensionComponentKindSchema,
  adminExtensionCriticalAdvisorySchema,
  adminExtensionTrustSchema,
} from "./common";

// Unknown scalar choices retain the producer's filtering/sorting fallback semantics.
export const adminExtensionCatalogQuerySchema = z.strictObject({
  q: z.string().optional(),
  category: z.string().optional(),
  trust: z.string().optional(),
  type: z.string().optional(),
  sort: z.string().optional(),
});
const service = preserveManifestJson(
  extensionManifestSchema.shape.services.unwrap().element,
).catchall(adminJsonValueSchema);
const integration = preserveManifestJson(
  extensionManifestSchema.shape.integrations.unwrap().element,
).catchall(adminJsonValueSchema);
// Catalog entries are spread onto the wire. Preserve inert JSON at those boundaries,
// while validating portable component fields; never parse them as a full manifest.
const base = z
  .object({
    id: z.string(),
    name: z.string(),
    summary: z.string().optional(),
    description: z.string().optional(),
    author: z.string().optional(),
    homepage: z.string().optional(),
    icon: z.string().optional(),
    screenshots: z.array(z.string()).optional(),
    categories: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
    version: z.string().optional(),
    minPlatform: z.string().optional(),
    /** The web protocol the extension's browser code needs; `compatible` accounts for it. */
    minWebPlatform: z.string().optional(),
    lastUpdated: z.string().optional(),
    manifest: z.string().optional(),
    manifestSha256: extensionManifestSchema.shape.integrations
      .unwrap()
      .element.shape.sha256.optional(),
    services: z.array(service).optional(),
    integrations: z.array(integration).optional(),
    featured: z.boolean().optional(),
    /** The entry shown is a pre-release; listed only for an extension the administrator opted in. */
    prerelease: z.boolean().optional(),
    /** Release notes as an https link; any other link is dropped by the host. */
    changelog: z.string().optional(),
    trust: adminExtensionTrustSchema.optional(),
  })
  .catchall(adminJsonValueSchema);
const projection = {
  compatible: z.boolean(),
  platformVersion: z.string(),
  removed: z.string().nullable(),
  /** The advisory that covers the version the catalog offers. */
  critical: adminExtensionCriticalAdvisorySchema.nullable(),
  /** A pre-release entry exists for the extension, whether or not it is the one shown. */
  prereleaseAvailable: z.boolean(),
};
export const adminExtensionCatalogStatusSchema = z.enum([
  "verified",
  "community",
  "revoked",
  "stale-revocation-data",
]);
export const adminExtensionCatalogEntrySchema = adminJsonWire(
  base.extend({
    ...projection,
    components: z.strictObject({ services: adminCountSchema, integrations: adminCountSchema }),
    installed: z.boolean(),
    installedVersion: z.string().nullable(),
    /** The advisory that covers the installed version, which may differ from `critical`. */
    installedCritical: adminExtensionCriticalAdvisorySchema.nullable(),
    hasUpdate: z.boolean(),
    status: adminExtensionCatalogStatusSchema,
    /** The entry shown is a pre-release. */
    prerelease: z.boolean(),
    /** The administrator opted in to this extension's pre-releases. */
    showPrereleases: z.boolean(),
    changelog: z.string().nullable(),
  }),
);
export const adminExtensionCatalogDetailSchema = adminJsonWire(
  base.extend({
    ...projection,
    componentList: z.array(
      z.strictObject({ kind: adminExtensionComponentKindSchema, id: z.string() }),
    ),
  }),
);
export const adminExtensionCatalogSchema = z.strictObject({
  entries: z.array(adminExtensionCatalogEntrySchema),
  total: adminCountSchema,
  revocationDataStale: z.boolean(),
  /** When the revocation feed was last read successfully; null when it never was. */
  revocationCheckedAt: adminTimestampSchema.nullable(),
  /** The daily read of the revocation feed is on (`extensions.revocationCheck`). */
  revocationCheckEnabled: z.boolean(),
  /**
   * Which default catalogue the store reads (`mode`, the `extensions.catalogSource`
   * setting or `override` for `EXTENSION_CATALOG_URL`) and which address the
   * entries came from. `read` is `pinned-fallback` when the catalogue's default
   * branch could not be used and the commit this release records was read
   * instead: the store shows an older catalogue and says so. It is
   * `unavailable` when neither address could be read and only the operator's
   * sources are listed, without any verified entry.
   */
  catalogSource: z.strictObject({
    mode: z.enum(["latest", "pinned", "override"]),
    read: z.enum(["latest", "pinned", "pinned-fallback", "override", "unavailable"]),
  }),
});

export type AdminExtensionCatalogQuery = z.infer<typeof adminExtensionCatalogQuerySchema>;
export type AdminExtensionCatalogEntry = z.infer<typeof adminExtensionCatalogEntrySchema>;
export type AdminExtensionCatalogDetail = z.infer<typeof adminExtensionCatalogDetailSchema>;
