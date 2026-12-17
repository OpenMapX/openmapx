/** Local stdin/stdout protocol between the host CLI and the installed API image.
 * No HTTP operation accepts these requests. */
import {
  EXTENSION_CONFIG_KEY_PATTERN,
  extensionLocatorSchema,
  extensionManifestSchema,
} from "@openmapx/extension-contracts/extension";
import z from "zod/v4";
import { componentIdSchema } from "../../component-id";
import {
  adminExtensionInstallPreviewSchema,
  adminExtensionInstallRequestSchema,
  adminExtensionPreviewRequestSchema,
} from "./extension-admin/preview";
import { EXTENSION_SETTING_VALUE_MAX_LENGTH } from "./extension-admin/settings";

// A review can carry fields from the trusted integration registry (4 MiB),
// community manifests (768 KiB), repository paths and observation metadata.
export const HOST_EXTENSION_REQUEST_BYTES = 6 * 1024 * 1024;
export const HOST_EXTENSION_RESPONSE_BYTES = 4 * 1024 * 1024;
function oneSelector(input: { id?: string; manifestUrl?: string }) {
  return (input.id === undefined) !== (input.manifestUrl === undefined);
}

const { confirmation, settings } = adminExtensionInstallRequestSchema.shape;
const installedTarget = z.strictObject({ id: componentIdSchema });
// Only observations travel from the operator. Manifest identity and trust
// are resolved again in the API. The command bounds the entire input too.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const hostInspections = z.strictObject({
  identity: digest,
  repositories: z
    .array(
      z.strictObject({
        url: z.string().max(2048),
        commit: z.string().regex(/^[a-f0-9]{40}$/),
        missingHostPaths: z.array(z.string().max(4096)).max(64),
        services: z
          .array(
            z.strictObject({
              path: z.string().max(512),
              manifest: z.record(z.string(), z.unknown()),
            }),
          )
          .max(64),
      }),
    )
    .max(256),
  integrations: z
    .array(
      z.strictObject({
        id: componentIdSchema,
        sha256: digest,
        backend: z.boolean(),
        web: z.boolean(),
        configSchema: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .max(256),
});
export type HostExtensionInspections = z.infer<typeof hostInspections>;
const encoded = z.string().regex(/^[A-Za-z0-9+/_=-]{1,32768}$/);
const key = z.string().max(64).regex(EXTENSION_CONFIG_KEY_PATTERN);
export const hostExtensionValues = z
  .array(
    z.union([
      z.strictObject({ key, value: z.string().max(EXTENSION_SETTING_VALUE_MAX_LENGTH) }),
      z.strictObject({
        key,
        sealed: z.strictObject({
          ciphertext: encoded,
          iv: encoded,
          tag: encoded,
          keyVersion: z.int().nonnegative(),
        }),
      }),
    ]),
  )
  .max(256);
export const extensionClaims = z
  .array(
    z.strictObject({
      kind: z.enum(["extension", "service", "integration", "database-role", "database-schema"]),
      name: z.string().min(1).max(256),
      source: z.string().min(1).max(8192),
    }),
  )
  .max(2048);
export const hostExtensionRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("preflight"),
    target: installedTarget.extend({
      operation: z.enum(["enable", "disable", "remove", "purge", "settings", "resume"]),
      transactionId: z
        .string()
        .regex(/^txn1_[a-f0-9]{24}$/)
        .optional(),
    }),
  }),
  z.strictObject({
    action: z.literal("reconcile"),
    target: z.strictObject({
      id: componentIdSchema,
      transactionId: z.string().regex(/^txn1_[a-f0-9]{24}$/),
      deltas: hostExtensionValues,
    }),
  }),
  z.strictObject({ action: z.literal("enable"), target: installedTarget }),
  z.strictObject({ action: z.literal("disable"), target: installedTarget }),
  z.strictObject({ action: z.literal("purge"), target: installedTarget }),
  z.strictObject({
    action: z.literal("remove"),
    target: installedTarget.extend({ data: z.enum(["keep", "remove"]) }),
  }),
  z.strictObject({
    action: z.literal("resolve"),
    target: adminExtensionPreviewRequestSchema.refine(oneSelector),
  }),
  z.strictObject({
    action: z.literal("preview"),
    inspections: hostInspections,
    includeTransfers: z.literal(true).optional(),
    target: adminExtensionPreviewRequestSchema.refine(oneSelector),
  }),
  z.strictObject({
    action: z.literal("install"),
    target: adminExtensionInstallRequestSchema.refine(oneSelector),
  }),
  z.strictObject({
    action: z.literal("update"),
    target: z.strictObject({ id: componentIdSchema, confirmation, settings }),
  }),
]);

export const hostExtensionResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("resolved"),
    manifest: extensionManifestSchema,
    sourceTrust: z.enum(["community", "verified"]),
    sourceUrl: extensionLocatorSchema.optional(),
    catalogUrl: extensionLocatorSchema.optional(),
    installedVersion: z.string().nullable(),
  }),
  z.strictObject({
    outcome: z.literal("preview"),
    preview: adminExtensionInstallPreviewSchema,
    transfers: hostExtensionValues.optional(),
  }),
  z.strictObject({ outcome: z.literal("admitted"), claims: extensionClaims }),
  z.strictObject({ outcome: z.literal("reconciled") }),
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
      "erasures-pending",
      "not-retained",
      "recovery",
      "inventory-repair",
    ]),
  }),
]);
export type HostExtensionRequest = z.infer<typeof hostExtensionRequestSchema>;
export type HostExtensionResponse = z.infer<typeof hostExtensionResponseSchema>;
