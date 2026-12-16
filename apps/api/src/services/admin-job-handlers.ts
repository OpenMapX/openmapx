import { executeAdminJobOperation } from "./admin-job-ops";
import { getAdminOperation, parseAdminOperationInput } from "./admin-operation-catalog";
import type { JobContext } from "./job-runner";

/** Payload the operations route enqueues for `data.operation` jobs. */
export interface DataOperationJobPayload {
  operation: string;
  version: number;
  input: Record<string, unknown>;
}

export async function handleDataOperationJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as Partial<DataOperationJobPayload>;
  const id = typeof payload.operation === "string" ? payload.operation : "";
  const definition = getAdminOperation(id);
  if (!definition) throw new Error(`Unsupported data operation: ${id || "(missing)"}`);
  if (payload.version !== definition.version) {
    throw new Error(
      `Data operation ${id} was queued for catalog version ${String(payload.version)}; current is ${definition.version}`,
    );
  }
  // The route validated this input already. Re-parsing here means a payload
  // that reached the table by any other path still cannot escape the schema.
  const parsed = parseAdminOperationInput(definition, payload.input);
  if (!parsed.ok) throw new Error(`Invalid input for data operation ${id}: ${parsed.error}`);

  const operation = definition.effect(parsed.input);
  const result: unknown = await executeAdminJobOperation(ctx, operation, `admin-job.data.${id}`);
  const resourceId =
    typeof result === "object" && result !== null && "resourceId" in result
      ? result.resourceId
      : undefined;
  return {
    operation: id,
    ...(typeof resourceId === "string" && resourceId ? { resourceId } : {}),
  };
}
