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
import { controlChildReservationSchema } from "./lease-store";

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
