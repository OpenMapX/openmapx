import { dataFingerprintSchema } from "@openmapx/core/data-manager-contracts";
import { runAdminDataOperation } from "./admin-data-children";
import { getAdminOperation, parseAdminOperationInput } from "./admin-operation-catalog";
import type { JobContext } from "./job-runner";

/** Payload the operations route enqueues for `data.operation` jobs. */
export interface DataOperationJobPayload {
  operation: string;
  version: number;
  previewDigest?: string;
  input: Record<string, unknown>;
}

export async function handleDataOperationJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as Partial<DataOperationJobPayload>;
  const id = typeof payload.operation === "string" ? payload.operation : "";
  const definition = getAdminOperation(id);
  if (!definition) throw new Error(`Unsupported data operation: ${id || "(missing)"}`);
  const legacy =
    id === "update" && payload.version === 1 && ctx.checkpointResult?._dataDefaults !== undefined;
  if (payload.version !== definition.version && !legacy) {
    throw new Error(
      `Data operation ${id} was queued for catalog version ${String(payload.version)}; current is ${definition.version}`,
    );
  }
  // The route validated this input already. Re-parsing here means a payload
  // that reached the table by any other path still cannot escape the schema.
  const parsed = parseAdminOperationInput(definition, payload.input);
  if (!parsed.ok) throw new Error(`Invalid input for data operation ${id}: ${parsed.error}`);

  if (id === "update" && !legacy && !dataFingerprintSchema.safeParse(payload.previewDigest).success)
    throw new Error("Missing or invalid refresh preview digest");
  const operation = definition.effect(parsed.input);
  const update = await runAdminDataOperation(ctx, operation);
  const resourceId =
    operation.kind === "update" ? undefined : (operation.region ?? operation.target);
  return {
    operation: id,
    ...(update ? { builds: update.builds, followUp: update.followUp } : {}),
    ...(typeof resourceId === "string" && resourceId ? { resourceId } : {}),
  };
}
