import z from "zod/v4";
import { adminCommonResponses, adminJson, httpErrorSchema } from "../admin";
export const adminPlatformConfigurationSchema = z.strictObject({
  values: z.strictObject({
    domain: z.string().min(1).max(253),
    acmeEmail: z.email().max(320),
    defaultRegion: z.string().max(128).nullable(),
  }),
});
export const platformAdminOperations = {
  getAdminPlatformConfiguration: {
    method: "GET",
    path: "/api/admin/platform/configuration",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: adminJson(adminPlatformConfigurationSchema),
      503: adminJson(httpErrorSchema),
    },
  },
} as const;
