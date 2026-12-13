/** The outcome of an application-only integration settings change, as its job keeps it. */
import { integrationApplyReceiptSchema } from "@openmapx/core/api-contracts";
import { z } from "zod";
import { JobObservationPending } from "./admin-job-failure";

export const INTEGRATION_SETTINGS_NOT_APPLIED =
  "These settings were not applied. Nothing was saved, and the previous settings remain active.";
export const INTEGRATION_SETTINGS_NOT_ACTIVE =
  "The settings were saved, but the integrations could not be reloaded with them. The previous settings stay active until a reload succeeds.";
export const INTEGRATION_BINDING_NOT_APPLIED =
  "This binding was not applied. Nothing was saved, and the previous service is still in use.";
export const INTEGRATION_BINDING_NOT_ACTIVE =
  "The binding was saved, but the integrations could not be reloaded with it. The previous service stays in use until a reload succeeds.";
export const INTEGRATION_BINDING_REPLACED =
  "The binding was changed again after this request saved it. Check the current binding.";

/** A binding change that saved nothing: the route answers 409 with the message. */
export class IntegrationBindingNotApplied extends Error {
  constructor() {
    super(INTEGRATION_BINDING_NOT_APPLIED);
  }
}

const count = z.number().int().nonnegative();
const reloadSummarySchema = z.strictObject({
  message: z.string(),
  reloaded: count,
  enabled: count,
});
/**
 * `applied`: saved and serving (or waiting for the integration to be enabled).
 * `saved`: saved, while the serving generation still has the previous values.
 * `not_applied`: nothing was saved. Never carries a value or an error text.
 */
export const integrationSettingsResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("applied"),
    application: integrationApplyReceiptSchema,
    reload: reloadSummarySchema,
  }),
  z.strictObject({ outcome: z.literal("saved"), application: integrationApplyReceiptSchema }),
  z.strictObject({ outcome: z.literal("not_applied") }),
]);
export type IntegrationSettingsResult = z.infer<typeof integrationSettingsResultSchema>;

/** The job's public result. Credential receipts also feed the latest-application view. */
export function integrationSettingsJobResult(
  kind: "credential" | "config" | "binding",
  result: IntegrationSettingsResult,
): Record<string, unknown> {
  return {
    integrationSettings: result,
    ...(kind === "credential" && result.outcome !== "not_applied"
      ? { integrationApplication: result.application }
      : {}),
  };
}

export function restoreIntegrationSettingsResult(
  result: Record<string, unknown>,
): IntegrationSettingsResult {
  const parsed = integrationSettingsResultSchema.safeParse(result.integrationSettings);
  if (!parsed.success) throw new JobObservationPending("recovery_required");
  return parsed.data;
}
