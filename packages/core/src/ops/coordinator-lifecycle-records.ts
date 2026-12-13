/** What a coordinator Apply candidate records about its own job. The Apply
 * recreates data-manager from the image the current generation already names;
 * updating data-manager's image is a host step (`openmapx update apply` or
 * `openmapx system converge`), never a candidate's. */
import { z } from "zod";

export const coordinatorLifecycleMetadataSchema = z.strictObject({
  version: z.literal(1),
  serviceId: z.literal("data-manager"),
  action: z.literal("apply"),
  originalOrdinal: z.null(),
  noDeps: z.literal(false),
});
export type CoordinatorLifecycleMetadata = z.infer<typeof coordinatorLifecycleMetadataSchema>;
