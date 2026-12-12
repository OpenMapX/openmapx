import z from "zod/v4";
import { COMPONENT_ID_PATTERN } from "../../../component-id";
import { type AdminOperation, adminCommonResponses, adminJson } from "../admin";
import { adminServiceAcceptedSchema, adminServiceIdempotencyHeadersSchema } from "./common";
export const adminImageStageInputSchema = z.strictObject({
  serviceIds: z
    .array(z.string().regex(COMPONENT_ID_PATTERN))
    .min(1)
    .max(64)
    .refine((ids) => new Set(ids).size === ids.length),
});
export const releaseControlAdminOperations = {
  pullAdminServiceImages: {
    method: "POST",
    path: "/api/admin/services/images/pull",
    auth: "admin",
    request: { headers: adminServiceIdempotencyHeadersSchema, body: adminImageStageInputSchema },
    responses: {
      202: adminJson(adminServiceAcceptedSchema),
      409: adminJson(z.strictObject({ error: z.string() })),
      503: adminJson(z.strictObject({ error: z.string() })),
      ...adminCommonResponses,
    },
  },
} as const satisfies Record<string, AdminOperation>;
