import z from "zod/v4";

export const subjectDataFields = {
  storesPersonalData: z.boolean(),
  strategy: z.enum(["collector", "operator_task", "not_personal"]),
  registrationIds: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)).max(64),
  operatorInstructions: z.string().min(1).max(2_000).nullable(),
};

export function checkSubjectData(
  value: z.infer<z.ZodObject<typeof subjectDataFields>>,
  ctx: z.RefinementCtx,
  owner: "integration" | "service",
) {
  if (value.storesPersonalData && value.strategy === "not_personal") {
    ctx.addIssue({
      code: "custom",
      path: ["strategy"],
      message: "personal data cannot be not_personal",
    });
  }
  if (
    value.storesPersonalData &&
    value.strategy === "collector" &&
    value.registrationIds.length === 0
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["registrationIds"],
      message: "collector needs a registration id",
    });
  }
  if (
    value.storesPersonalData &&
    value.strategy === "operator_task" &&
    !value.operatorInstructions
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["operatorInstructions"],
      message: "operator_task needs instructions",
    });
  }
  if (
    !value.storesPersonalData &&
    (value.registrationIds.length > 0 || value.operatorInstructions)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["registrationIds"],
      message: `non-personal ${owner} cannot declare subject data`,
    });
  }
}
