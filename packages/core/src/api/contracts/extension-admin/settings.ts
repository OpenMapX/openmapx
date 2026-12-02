import z from "zod/v4";

/** A non-secret value fits in one configuration payload string (8 KiB). */
export const EXTENSION_SETTING_VALUE_MAX_LENGTH = 8192;
export const EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH = 16384;

const extensionSettingTargetSchema = z.union([
  z.strictObject({ component: z.string(), key: z.string() }),
  z.strictObject({ capability: z.string() }),
]);

/**
 * A stored value that no longer reaches its targets: an update tightened a
 * target field (`value-refused`), or changed whether the setting is secret
 * (`value-must-be-entered-again`). It is left out of every configuration until
 * an administrator enters a new value.
 */
export const adminExtensionSettingAttentionSchema = z.strictObject({
  code: z.enum(["value-refused", "value-must-be-entered-again"]),
  message: z.string(),
});

/** One `config[]` entry of an installed extension; a secret's value never leaves the server. */
export const adminExtensionSettingSchema = z.strictObject({
  key: z.string(),
  secret: z.boolean(),
  generated: z.boolean(),
  required: z.boolean(),
  hasValue: z.boolean(),
  value: z.string().optional(),
  attention: adminExtensionSettingAttentionSchema.optional(),
  targets: z.array(extensionSettingTargetSchema),
});
export const adminExtensionSettingsSchema = z.strictObject({
  settings: z.array(adminExtensionSettingSchema),
});
export const adminExtensionSettingsUpdateSchema = z.strictObject({
  values: z.record(z.string().max(64), z.string().max(EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH)),
});
/**
 * A retry with the same key and values stores nothing again and answers the
 * same jobs; the same key with other values is refused with 409
 * `IDEMPOTENCY_KEY_REUSED`.
 */
export const adminExtensionIdempotencyHeadersSchema = z.object({
  "idempotency-key": z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/),
});
export const adminExtensionSettingsAcceptedSchema = z.strictObject({
  jobIds: z.array(z.string().min(1)),
});

export type AdminExtensionSettingAttention = z.infer<typeof adminExtensionSettingAttentionSchema>;
export type AdminExtensionSetting = z.infer<typeof adminExtensionSettingSchema>;
export type AdminExtensionSettings = z.infer<typeof adminExtensionSettingsSchema>;
export type AdminExtensionSettingsUpdate = z.infer<typeof adminExtensionSettingsUpdateSchema>;
export type AdminExtensionSettingsAccepted = z.infer<typeof adminExtensionSettingsAcceptedSchema>;
