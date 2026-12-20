/** Standalone inventory comes from the installation records in the host store. */
import z from "zod/v4";
import { COMPONENT_ID_PATTERN } from "../component-id";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const component = z.string().regex(COMPONENT_ID_PATTERN);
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
