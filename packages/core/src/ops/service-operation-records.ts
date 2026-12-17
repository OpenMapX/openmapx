/** Fixed service input/result data. Decoding confers no execution authority. */
import { serviceImageReferenceSchema } from "@openmapx/extension-contracts/service";
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";

const revision = z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/);
export const servicePullOperationSchema = z.strictObject({
  kind: z.literal("service.pull"),
  serviceId: z.string().regex(COMPONENT_ID_PATTERN),
  expectedConfigurationRevisionId: revision,
});
/**
 * The host operator's `openmapx services update`, which the host CLI records as
 * its own root execution. It is no operation of the agent's protocol: neither
 * credential can request it, and only a host CLI installation admits it.
 */
export const hostServiceStartOperationSchema = z.strictObject({
  kind: z.literal("service.start"),
  serviceId: z.string().regex(COMPONENT_ID_PATTERN),
  expectedConfigurationRevisionId: revision,
});
export type HostServiceStartOperation = z.infer<typeof hostServiceStartOperationSchema>;
export const hostServiceUpdateOperationSchema = z.strictObject({
  kind: z.literal("service.update"),
  serviceId: z.string().regex(COMPONENT_ID_PATTERN),
  expectedConfigurationRevisionId: revision,
  noDeps: z.boolean().optional(),
});
export type HostServiceUpdateOperation = z.infer<typeof hostServiceUpdateOperationSchema>;
export const servicePullResultSchema = z.strictObject({
  changed: z.literal(true),
  revisionId: revision,
  imageReference: serviceImageReferenceSchema,
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  releaseSelectionDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
export type ServicePullResult = z.infer<typeof servicePullResultSchema>;
