import {
  createServiceBatchResult,
  type OpsResultFor,
  serviceBatchResultSchema,
} from "@openmapx/core/ops";
import { JobObservationPending } from "./admin-job-failure";
import { executeAdminJobOperation } from "./admin-job-ops";
import { JobOwnershipLost } from "./admin-job-state";
import { getAdminOperation, parseAdminOperationInput } from "./admin-operation-catalog";
import { assertKnownServiceIds, assertRegion } from "./admin-operation-input";
import type { JobContext } from "./job-runner";
import { ApiOpsError, OpsObservationPending } from "./ops-client";
import { requireBulkServiceAction } from "./service-batch-action";
import { checkpointServiceBatch, finishServiceBatch } from "./service-batch-result";
import { prepareServiceGeneration } from "./service-preparation";

/** Payload the operations route enqueues for `data.operation` jobs. */
export interface DataOperationJobPayload {
  operation: string;
  version: number;
  input: Record<string, unknown>;
}

function nonEmptyString(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((id) => id.length > 0);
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

export async function handleServiceBulkJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as {
    action?: unknown;
    serviceIds?: string[];
    all?: boolean;
    region?: string;
    continueOnError?: boolean;
  };

  // A retained job may predate the current admission checks.
  const action = requireBulkServiceAction(payload.action);
  const serviceIds = toIdList(payload.serviceIds);
  assertKnownServiceIds(serviceIds);

  if (action === "build") {
    const region = nonEmptyString(payload.region);
    if (region) assertRegion(region);
    if (payload.all === true || serviceIds.length === 0) {
      let result: OpsResultFor<"services.buildAll">;
      try {
        result = await executeAdminJobOperation(
          ctx,
          {
            kind: "services.buildAll",
            ...(region ? { regionId: region } : {}),
            ...(payload.continueOnError === false ? { failFast: true } : {}),
          },
          "admin-job.services.build-all",
        );
      } catch (error) {
        const batch = serviceBatchResultSchema.safeParse(
          error instanceof ApiOpsError ? error.failureResult?.serviceBatch : undefined,
        );
        if (batch.success) {
          if (ctx.signal.aborted) await checkpointServiceBatch(ctx, batch.data);
          else await finishServiceBatch(ctx, batch.data);
        }
        throw error;
      }
      const serviceBatch = await finishServiceBatch(
        ctx,
        createServiceBatchResult(
          [...result.completedServiceIds, ...result.failedServiceIds],
          result.completedServiceIds,
          result.failedServiceIds,
          [],
        ),
      );
      return {
        action,
        completedServiceIds: result.completedServiceIds,
        failedServiceIds: result.failedServiceIds,
        serviceBatch,
      };
    } else {
      createServiceBatchResult(serviceIds, [], [], serviceIds);
      const completedServiceIds: string[] = [];
      const failedServiceIds: string[] = [];
      for (const [index, serviceId] of serviceIds.entries()) {
        let attempted = false;
        try {
          ctx.signal.throwIfAborted();
          attempted = true;
          await executeAdminJobOperation(
            ctx,
            {
              kind: "service.build",
              serviceId,
              ...(region ? { regionId: region } : {}),
            },
            "admin-job.service.build",
            { durableIdentity: serviceId },
          );
          completedServiceIds.push(serviceId);
        } catch (error) {
          // continueOnError applies only to settled failures. An unknown child
          // or lost ownership cannot authorize the next mutation in the batch.
          if (
            error instanceof OpsObservationPending ||
            error instanceof JobObservationPending ||
            error instanceof JobOwnershipLost ||
            (error instanceof ApiOpsError &&
              (error.errorClass === "recovery_required" || error.errorClass === "timeout")) ||
            (error instanceof Error && error.name === "AbortError") ||
            ctx.signal.aborted
          ) {
            await checkpointServiceBatch(
              ctx,
              createServiceBatchResult(
                serviceIds,
                completedServiceIds,
                failedServiceIds,
                serviceIds.slice(index + (attempted ? 1 : 0)),
              ),
            );
            throw error;
          }
          failedServiceIds.push(serviceId);
          if (payload.continueOnError !== true)
            await finishServiceBatch(
              ctx,
              createServiceBatchResult(
                serviceIds,
                completedServiceIds,
                failedServiceIds,
                serviceIds.slice(index + 1),
              ),
            );
          await ctx.log(`Build failed for ${serviceId}`, "stderr");
        }
        await checkpointServiceBatch(
          ctx,
          createServiceBatchResult(
            serviceIds,
            completedServiceIds,
            failedServiceIds,
            serviceIds.slice(index + 1),
          ),
        );
        await ctx.setProgress(Math.round(((index + 1) / serviceIds.length) * 100));
      }
      const serviceBatch = await finishServiceBatch(
        ctx,
        createServiceBatchResult(serviceIds, completedServiceIds, failedServiceIds, []),
      );
      return { action, completedServiceIds, failedServiceIds, serviceBatch };
    }
  } else {
    if (serviceIds.length === 0) {
      throw new Error(`Bulk action "${action}" requires one or more services`);
    }
    const completedServiceIds: string[] = [];
    const prepared =
      action === "start"
        ? await prepareServiceGeneration(ctx, "bulk-start", { coordinatorMode: "ensure-running" })
        : undefined;
    for (const [index, serviceId] of serviceIds.entries()) {
      if (action === "start") {
        if (!prepared) throw new Error("Bulk start has no prepared revision");
        await executeAdminJobOperation(
          ctx,
          {
            kind: "service.start",
            serviceId,
            expectedConfigurationRevisionId: prepared.revisionId,
          },
          "admin-job.service.start",
          { durableIdentity: serviceId },
        );
      } else {
        const kind = action === "stop" ? "service.stop" : "service.restart";
        await executeAdminJobOperation(ctx, { kind, serviceId }, `admin-job.${kind}`, {
          durableIdentity: serviceId,
        });
      }
      completedServiceIds.push(serviceId);
      // A stop that fails part-way still records which services it stopped,
      // so monitoring counts those as stopped by an administrator.
      if (action === "stop")
        await ctx.checkpoint({
          ...ctx.checkpointResult,
          action,
          completedServiceIds: [...completedServiceIds],
          failedServiceIds: [],
        });
      await ctx.setProgress(Math.round(((index + 1) / serviceIds.length) * 100));
    }
    return { action, completedServiceIds, failedServiceIds: [] };
  }
}
