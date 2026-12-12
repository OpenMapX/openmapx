import z from "zod/v4";

export const ATTENTION_SEVERITIES = ["info", "warning", "critical"] as const;
export type AttentionSeverity = (typeof ATTENTION_SEVERITIES)[number];
/** How an item ends: `condition` only when its source clears it, `acknowledge` also when an administrator acknowledges it. */
export const ATTENTION_CLEARANCES = ["condition", "acknowledge"] as const;
export type AttentionClearance = (typeof ATTENTION_CLEARANCES)[number];
export const ATTENTION_KEY_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,199}$/;
export const ATTENTION_TITLE_MAX_LENGTH = 200;
export const ATTENTION_DETAIL_MAX_LENGTH = 2_000;
export const ATTENTION_OCCURRENCE_REF_MAX_LENGTH = 128;
// An item is shown to administrators, so its link stays inside the admin area
// and can never become an outbound link. A `.` or `..` segment is refused: the
// browser resolves it, so `/admin/../api` would leave the area.
export const attentionActionSchema = z.strictObject({
  label: z.string().min(1).max(120),
  href: z
    .string()
    .max(512)
    .regex(/^\/admin(?:\/(?!\.\.?(?:[/?]|$))[A-Za-z0-9._~-]+)*(?:\?[A-Za-z0-9._~=&-]*)?$/),
});
export type AttentionAction = z.infer<typeof attentionActionSchema>;
const translationFields = {
  code: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .optional(),
  params: z
    .record(z.string(), z.union([z.string().max(ATTENTION_TITLE_MAX_LENGTH), z.number()]))
    .optional(),
};
export const attentionInputSchema = z.strictObject({
  key: z.string().regex(ATTENTION_KEY_PATTERN),
  severity: z.enum(ATTENTION_SEVERITIES),
  source: z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),
  title: z.string().min(1).max(ATTENTION_TITLE_MAX_LENGTH),
  ...translationFields,
  detail: z.string().min(1).max(ATTENTION_DETAIL_MAX_LENGTH).optional(),
  action: attentionActionSchema.optional(),
  clearance: z.enum(ATTENTION_CLEARANCES).optional(),
  occurrenceRef: z.string().min(1).max(ATTENTION_OCCURRENCE_REF_MAX_LENGTH).optional(),
});
export type AttentionInput = z.infer<typeof attentionInputSchema>;
export const attentionItemSchema = z.strictObject({
  key: z.string(),
  severity: z.enum(ATTENTION_SEVERITIES),
  source: z.string(),
  title: z.string(),
  ...translationFields,
  detail: z.string().nullable(),
  action: attentionActionSchema.nullable(),
  clearance: z.enum(ATTENTION_CLEARANCES),
  acknowledgedAt: z.string().nullable(),
  raisedAt: z.string(),
  updatedAt: z.string(),
});
export type AttentionItem = z.infer<typeof attentionItemSchema>;

/** An item that still asks for something: an acknowledged `acknowledge` item is done. */
const isOpen = (item: AttentionItem) =>
  item.clearance !== "acknowledge" || item.acknowledgedAt === null;

/**
 * The instance's health from its stored items: every open item except an
 * information one counts, even an acknowledged `condition` item, whose cause
 * remains. `down` with a critical one, `degraded` with a warning one.
 */
export function attentionHealth(items: readonly AttentionItem[]): {
  status: "pass" | "degraded" | "down";
  unhealthyCount: number;
} {
  const counted = items.filter((item) => item.severity !== "info" && isOpen(item));
  const status = counted.some((item) => item.severity === "critical")
    ? "down"
    : counted.length > 0
      ? "degraded"
      : "pass";
  return { status, unhealthyCount: counted.length };
}

/** What still waits for an administrator: unacknowledged warning and critical items, coloured by the highest. */
export function attentionBadge(items: readonly AttentionItem[]): {
  count: number;
  color: "error" | "warning" | null;
} {
  const waiting = items.filter((item) => item.severity !== "info" && item.acknowledgedAt === null);
  const color = waiting.some((item) => item.severity === "critical")
    ? "error"
    : waiting.length > 0
      ? "warning"
      : null;
  return { count: waiting.length, color };
}

export const adminAttentionListSchema = z.strictObject({ items: z.array(attentionItemSchema) });
export const adminAttentionKeyParamsSchema = z.strictObject({
  key: z.string().regex(ATTENTION_KEY_PATTERN),
});
/** `skipped`: the channel is off, mail is not configured, or no webhook URL is set. */
export const ATTENTION_TEST_NOTIFICATION_OUTCOMES = ["sent", "skipped", "failed"] as const;
export type AttentionTestNotificationOutcome =
  (typeof ATTENTION_TEST_NOTIFICATION_OUTCOMES)[number];
export const adminAttentionTestNotificationRequestSchema = z.strictObject({}).optional();
export const adminAttentionTestNotificationSchema = z.strictObject({
  email: z.enum(ATTENTION_TEST_NOTIFICATION_OUTCOMES),
  webhook: z.enum(ATTENTION_TEST_NOTIFICATION_OUTCOMES),
});
export type AdminAttentionTestNotification = z.infer<typeof adminAttentionTestNotificationSchema>;
