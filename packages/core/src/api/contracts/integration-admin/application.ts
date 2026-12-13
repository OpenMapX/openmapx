import z from "zod/v4";
/** Live host evidence, independent of the desired database binding. */
export const integrationRuntimeEvidenceSchema = z.strictObject({
  generationId: z.uuid(),
  bindings: z.record(z.string(), z.string().nullable()),
  configRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type IntegrationRuntimeEvidence = z.infer<typeof integrationRuntimeEvidenceSchema>;
export const integrationApplyReceiptSchema = z.strictObject({
  operationId: z.string().min(1).max(256),
  integrationId: z.string().min(1).max(64),
  desiredRevision: z.string().regex(/^[a-f0-9]{64}$/),
  database: z.literal("retained"),
  runtime: z.enum(["applied", "pending", "failed", "unknown"]),
  runtimeGenerationId: z.uuid().nullable(),
  reason: z.enum(["integration_disabled", "reload_failed"]).optional(),
});
export type IntegrationApplyReceipt = z.infer<typeof integrationApplyReceiptSchema>;
