import z from "zod/v4";

export const adminServiceDeploymentSchema = z.strictObject({
  selfHosted: z.boolean(),
  dockerAvailable: z.boolean(),
  hostControlConfigured: z.boolean(),
  hostDir: z.string().nullable(),
  composeRendered: z.boolean(),
  infraDir: z.string(),
});
export const ADMIN_COMPOSE_REVISION_HEADER = "x-openmapx-current-configuration";
export const adminComposeRenderInputSchema = z.strictObject({
  expectedCurrentRevisionId: z
    .string()
    .regex(/^cfg1_[A-Za-z0-9_-]{43}$/)
    .nullable(),
  confirmed: z.literal(true),
});
export const adminComposePreviewHeadersSchema = z.object({
  [ADMIN_COMPOSE_REVISION_HEADER]: z.union([
    z.literal("none"),
    z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
  ]),
});
export const adminServiceSharedMobilityCategorySchema = z.enum(["bike", "scooter", "car"]);
export const adminServiceSharedMobilityDecisionSchema = z.strictObject({
  local: z.enum(["healthy", "partial", "error"]),
  calledAdapters: z.array(z.string()),
  partial: z.boolean(),
});
export const adminServiceSharedMobilitySchema = z.strictObject({
  decisions: z.array(
    z.strictObject({
      category: adminServiceSharedMobilityCategorySchema,
      recordedAt: z.string(),
      decision: adminServiceSharedMobilityDecisionSchema,
    }),
  ),
});

export type AdminServiceDeployment = z.infer<typeof adminServiceDeploymentSchema>;
export type AdminServiceSharedMobilityCategory = z.infer<
  typeof adminServiceSharedMobilityCategorySchema
>;
export type AdminServiceSharedMobilityDecision = z.infer<
  typeof adminServiceSharedMobilityDecisionSchema
>;
export type AdminServiceSharedMobility = z.infer<typeof adminServiceSharedMobilitySchema>;
