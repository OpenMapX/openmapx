/** The agent's one file per configuration maintenance: the record the transition
 * table changes, beside what the agent planned at admission and runs its steps
 * with. Only the agent writes it; the kernel reads it for the maintenance root. */
import { z } from "zod";
import { persistedMaintenanceRecordSchema } from "../ops/configuration-maintenance-record";
import { ownedServiceSnapshotSchema } from "../ops/owned-service-records";
import { MAX_STACK_SERVICES } from "../services/service-limits";
import { fixedConfigurationMaintenancePlanSchema } from "./fixed-configuration-maintenance";

export const MAINTENANCE_NAMESPACE = "maintenance";

export const maintenanceFileSchema = z.strictObject({
  version: z.literal(1),
  /** Read tolerantly: an agent of either release reads the record the other
   * wrote, and a changed record keeps the fields this release does not know.
   * Results built from it pick the known fields (`toMaintenanceResult`). */
  record: persistedMaintenanceRecordSchema,
  plan: z.lazy(() => fixedConfigurationMaintenancePlanSchema),
  /** The containers as the preparation found them; each recreate replaces one. */
  originalContainers: z.array(ownedServiceSnapshotSchema).max(MAX_STACK_SERVICES),
});
export type MaintenanceFile = z.infer<typeof maintenanceFileSchema>;

export const maintenanceFileName = (maintenanceId: string) =>
  `${z.uuid().parse(maintenanceId)}.json`;

/** Parses a file read from the namespace and checks it names `maintenanceId`. */
export function parseMaintenanceFile(raw: unknown, maintenanceId: string): MaintenanceFile {
  const file = maintenanceFileSchema.parse(raw);
  if (file.record.maintenanceId !== maintenanceId)
    throw Error("Maintenance record identity changed");
  return file;
}
