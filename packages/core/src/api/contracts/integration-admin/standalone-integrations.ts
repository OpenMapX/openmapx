import z from "zod/v4";
import { standaloneInventoryEntrySchema } from "../../../ops/standalone-integrations";
import { type AdminOperation, adminCommonResponses, adminJson } from "../admin";

export const standaloneIntegrationAdminOperations = {
  listAdminStandaloneIntegrations: {
    method: "GET",
    path: "/api/admin/standalone-integrations",
    auth: "admin",
    responses: {
      ...adminCommonResponses,
      200: adminJson(
        z.strictObject({ entries: z.array(standaloneInventoryEntrySchema).max(2048) }),
      ),
    },
  },
} as const satisfies Record<string, AdminOperation>;

export {
  type StandaloneInventoryEntry,
  standaloneInventoryEntrySchema,
} from "../../../ops/standalone-integrations";
