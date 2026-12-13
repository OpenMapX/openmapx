/** Local stdin/stdout protocol between the host CLI and the installed API image.
 * No HTTP operation accepts these requests. */
import z from "zod/v4";
import { componentIdSchema } from "../../component-id";
import {
  adminExtensionInstallPreviewSchema,
  adminExtensionInstallRequestSchema,
  adminExtensionPreviewRequestSchema,
} from "./extension-admin/preview";

export const HOST_EXTENSION_REQUEST_BYTES = 1024 * 1024;
export const HOST_EXTENSION_RESPONSE_BYTES = 4 * 1024 * 1024;
function oneSelector(input: { id?: string; manifestUrl?: string }) {
  return (input.id === undefined) !== (input.manifestUrl === undefined);
}

const { confirmation, settings } = adminExtensionInstallRequestSchema.shape;
const installedTarget = z.strictObject({ id: componentIdSchema });
export const hostExtensionRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("enable"), target: installedTarget }),
  z.strictObject({ action: z.literal("disable"), target: installedTarget }),
  z.strictObject({ action: z.literal("purge"), target: installedTarget }),
  z.strictObject({
    action: z.literal("remove"),
    target: installedTarget.extend({ data: z.enum(["keep", "remove"]) }),
  }),
  z.strictObject({
    action: z.literal("preview"),
    target: adminExtensionPreviewRequestSchema.refine(oneSelector),
  }),
  z.strictObject({
    action: z.literal("install"),
    target: adminExtensionInstallRequestSchema.refine(oneSelector),
  }),
  z.strictObject({
    action: z.literal("update"),
    target: z.strictObject({
      id: componentIdSchema,
      confirmation,
      settings,
      backup: z.boolean().optional(),
    }),
  }),
]);

export const hostExtensionResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("preview"), preview: adminExtensionInstallPreviewSchema }),
  z.strictObject({ outcome: z.literal("queued"), jobId: z.uuid() }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum([
      "invalid",
      "unavailable",
      "busy",
      "not-offered",
      "not-installed",
      "already-installed",
      "review",
      "settings",
      "revoked",
      "incompatible",
      "update-open",
      "already-enabled",
      "already-disabled",
      "erasures-pending",
      "not-retained",
      "recovery",
    ]),
  }),
]);
export type HostExtensionRequest = z.infer<typeof hostExtensionRequestSchema>;
export type HostExtensionResponse = z.infer<typeof hostExtensionResponseSchema>;
