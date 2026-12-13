/**
 * Shapes the API and configuration migration still read about standalone
 * integrations: the provenance a ledger row recorded and the inventory entries
 * an admin listing or a migration reports. The agent no longer installs,
 * removes or inventories standalone integrations; the host operator's CLI
 * installs through `catalogIntegration.*`.
 */
import z from "zod/v4";
import { COMPONENT_ID_PATTERN } from "../component-id";
import { assertAllowedGitUrl } from "../git-url";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const component = z.string().regex(COMPONENT_ID_PATTERN);
const remote = z
  .url()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search
      );
    } catch {
      return false;
    }
  });
const repository = remote.refine((value) => {
  try {
    assertAllowedGitUrl(value);
    return true;
  } catch {
    return false;
  }
});
export const standaloneIntegrationProvenanceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("artifact"),
    url: remote,
    artifactSha256: digest,
    contentDigest: digest,
  }),
  z.strictObject({
    kind: z.literal("source"),
    url: repository,
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    contentDigest: digest,
  }),
  z.strictObject({
    kind: z.literal("uploaded-artifact"),
    stageId: z.uuid(),
    artifactSha256: digest,
    contentDigest: digest,
  }),
]);
export type StandaloneIntegrationProvenance = z.infer<typeof standaloneIntegrationProvenanceSchema>;
export const standaloneFilesystemEntrySchema = z.strictObject({
  integrationId: component,
  version: z.string().max(128).nullable(),
  contentDigest: digest.nullable(),
  valid: z.boolean(),
  denialReason: z.string().max(256).nullable(),
  pendingTransactionId: z.uuid().optional(),
});
export type StandaloneFilesystemEntry = z.infer<typeof standaloneFilesystemEntrySchema>;
export const standaloneInventoryEntrySchema = standaloneFilesystemEntrySchema
  .omit({ valid: true })
  .extend({
    ownership: z.enum(["extension", "standalone", "unmanaged", "conflict"]),
    extensionId: z.string().max(128).nullable(),
    /** Recorded source of a standalone install; null without a standalone owner record. */
    provenance: z.enum(["artifact", "source", "uploaded-artifact"]).nullable(),
    removable: z.boolean(),
  });
export type StandaloneInventoryEntry = z.infer<typeof standaloneInventoryEntrySchema>;
