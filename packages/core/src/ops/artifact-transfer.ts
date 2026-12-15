/** The host CLI's own artifact import and export: the operations its control records retain. */
import z from "zod/v4";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const owner = z.string().min(1).max(128);
export const artifactPublicationResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("committed"),
    artifactFingerprint: digest,
    serviceId: z.string().max(64),
    followUp: z.enum(["complete", "failed"]),
    cleanupFailed: z.boolean(),
  }),
  z.strictObject({
    outcome: z.literal("not_committed"),
    reason: z.enum(["conflict", "busy", "invalid", "failed"]),
    cleanupFailed: z.boolean(),
  }),
]);
export const artifactImportOperationSchema = z.strictObject({
  kind: z.literal("artifactTransfer.import"),
  stageId: z.uuid(),
  ownerId: owner,
  expectedSha256: digest,
  previewFingerprint: digest,
  expectedCurrentRevisionId: z
    .string()
    .regex(/^cfg1_[A-Za-z0-9_-]{43}$/)
    .nullable(),
});
export const artifactExportOperationSchema = z.strictObject({
  kind: z.literal("artifactTransfer.export"),
  serviceId: z.enum(["tileserver", "osrm", "otp", "pelias", "motis"]),
  ownerId: owner,
  expectedArtifactFingerprint: digest,
});
export type ArtifactImportOperation = z.infer<typeof artifactImportOperationSchema>;
export type ArtifactExportOperation = z.infer<typeof artifactExportOperationSchema>;
export type ArtifactPublicationResult = z.infer<typeof artifactPublicationResultSchema>;
