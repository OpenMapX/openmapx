/** Pure closed maintenance graph construction. Plans are data; only the actual
 * production admission/store may turn one into original owner authority. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";
import {
  configurationMaintenancePrepareSchema,
  configurationMaintenanceStepSchema,
} from "../ops/configuration-maintenance";
import { executionRefSchema, retainedParentExecutionSchema } from "../ops/execution-identity";
import { servicePullResultSchema } from "../ops/service-operation-records";
import { dataConfigurationFencePrepareSchema } from "../services/data-manager/contracts/configuration-maintenance";
import { generationHardlinksPlanSchema } from "../services/data-manager/contracts/executions";
import { strictlyAscending } from "../utils/strictlyAscending";
import { configurationReleaseSnapshotSchema } from "./configuration-release-snapshot";
import {
  type ControlChildReservation,
  controlChildOperationKey,
  controlChildReservationSchema,
} from "./lease-store";

const ids = z
  .array(z.string().regex(COMPONENT_ID_PATTERN))
  .min(1)
  .max(256)
  .refine(strictlyAscending);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// The coordinator Apply's image, as the current generation names it; the
// maintenance never pulls or updates data-manager's image.
const coordinatorImageSchema = z.strictObject({
  action: z.literal("apply"),
  noDeps: z.literal(false),
  imageReference: servicePullResultSchema.shape.imageReference,
  imageId: servicePullResultSchema.shape.imageId,
  releaseSelectionDigest: servicePullResultSchema.shape.releaseSelectionDigest,
});
export const fixedConfigurationMaintenancePlanSchema = z.strictObject({
  version: z.literal(1),
  prepare: executionRefSchema,
  operation: configurationMaintenancePrepareSchema,
  apiParent: retainedParentExecutionSchema.refine((value) => value.issuer === "api"),
  candidateRecordDigest: digest,
  sourceAuthorityRevision: z.string().min(1).max(128),
  previewDigest: digest,
  coordinatorImage: coordinatorImageSchema.optional(),
  release: configurationReleaseSnapshotSchema.optional(),
  serviceIds: ids,
  planDigest: digest,
  hardlinkPlan: generationHardlinksPlanSchema,
  steps: z.array(configurationMaintenanceStepSchema).min(1).max(32),
  reservations: z
    .array(z.lazy(() => controlChildReservationSchema))
    .min(2)
    .max(33),
  dmPrepare: dataConfigurationFencePrepareSchema,
});
export type FixedConfigurationMaintenancePlan = z.infer<
  typeof fixedConfigurationMaintenancePlanSchema
>;
/** The fixed execution address of the child `phase`/`ordinal` under the operation key `root`. */
export function fixedChildAddress(
  root: string,
  phase: string,
  ordinal: number,
  executor: "ops-agent" | "data-manager" | "host-cli",
) {
  const bytes = createHash("sha256")
    .update(`openmapx-fixed-configuration-maintenance-v1\0${root}\0${phase}\0${ordinal}`)
    .digest();
  const executionId =
    executor === "ops-agent"
      ? `job1_${bytes.toString("base64url").slice(0, 32)}`
      : (() => {
          const value = Buffer.from(bytes.subarray(0, 16));
          value[6] = (value.readUInt8(6) & 15) | 64;
          value[8] = (value.readUInt8(8) & 63) | 128;
          const h = value.toString("hex");
          return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        })();
  return {
    executor,
    principal: executor === "host-cli" ? ("host-cli" as const) : ("api" as const),
    executionId,
    operationKey: controlChildOperationKey(
      root,
      phase as ControlChildReservation["phase"],
      ordinal,
    ),
  };
}
