import { createHash, randomUUID } from "node:crypto";
import {
  apiJobChildAttemptSchema,
  CONFIGURATION_MAINTENANCE_BUDGET_MS,
  canonicalJson,
  createControlRootOperationKey,
  type OpsOperation,
  type OpsOperationKind,
  opsExecutionBudget,
  opsOperationFingerprint,
  RELEASE_MAINTENANCE_BUDGET_MS,
} from "@openmapx/core/ops";
import { HEALTH_WAIT_DEADLINE_MS } from "./extension-health-wait";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";

export { type ApiJobChildAttempt, apiJobChildAttemptSchema } from "@openmapx/core/ops";

import type { ApiJobChildAttempt } from "@openmapx/core/ops";

function parentJobBudget(ctx: JobContext, kind: OpsOperationKind): number {
  if (ctx.jobType === "standalone.remove")
    return (
      opsExecutionBudget("integration.inspectOwnership").processMs +
      opsExecutionBudget("integration.remove").processMs +
      opsExecutionBudget("integration.settle").processMs +
      60000
    );
  if (ctx.jobType === "standalone.install")
    return (
      opsExecutionBudget("integration.install").processMs +
      opsExecutionBudget("integration.settle").processMs +
      60000
    );
  if (ctx.jobType === "extension.remove") return 24 * 60 * 60_000;
  // Its payload names no manifest to size it from, and it pulls images.
  if (ctx.jobType === "extension.enable") return 24 * 60 * 60_000;
  if (ctx.jobType === "extension.disable" || ctx.jobType === "extension.purge") return 60 * 60_000;
  if (ctx.jobType === "extension.install") {
    const manifest = ctx.payload.manifest as
      | { services?: unknown[]; integrations?: unknown[] }
      | undefined;
    const services = manifest?.services?.length ?? 0,
      integrations = manifest?.integrations?.length ?? 0;
    if (services > 256 || integrations > 256)
      throw Error("Extension exceeds the bounded job capacity");
    const serviceBudget = [
      "serviceRepository.publish",
      "serviceRepository.settle",
      "service.pull",
      "stack.render",
      "generation-link",
      "service.start",
    ].reduce((sum, kind) => sum + opsExecutionBudget(kind).processMs, 60_000);
    const integrationBudget =
      opsExecutionBudget("catalogIntegration.publish").processMs +
      opsExecutionBudget("catalogIntegration.settle").processMs;
    // Once per install: the extension's database roles, the removal of its
    // volumes and networks on a rollback, the wait for healthy services, and
    // an update's backup before it changes anything.
    const extensionBudget =
      [
        "backup.create",
        "extensionDatabase.provision",
        "extensionDatabase.remove",
        "extensionVolumes.remove",
        "extensionNetworks.remove",
      ].reduce((sum, kind) => sum + opsExecutionBudget(kind).processMs, 0) +
      HEALTH_WAIT_DEADLINE_MS;
    // Freeze once at the first admission. Child normalization and all recovered
    // attempts still use their original shorter absolute deadlines.
    return Math.min(
      24 * 60 * 60_000,
      120_000 +
        extensionBudget +
        Math.max(1, services) * serviceBudget +
        integrations * integrationBudget,
    );
  }
  // A revert's 26-hour root is admitted after the job starts, so its parent
  // gets an update's longer budget rather than the root's own.
  if (ctx.jobType === "system.update" || ctx.jobType === "system.revert")
    return opsExecutionBudget("system.update").processMs;
  // A converge reads the drift first, then runs a configuration maintenance
  // under its own root, which the first, short read must not bound.
  if (ctx.jobType === "system.converge") return 2 * CONFIGURATION_MAINTENANCE_BUDGET_MS;
  // A release selection pulls its images first, then runs its maintenance
  // under a full release root, which the release helper's attempts need.
  if (ctx.jobType === "platform.apply")
    return opsExecutionBudget("release.images.pull").processMs + RELEASE_MAINTENANCE_BUDGET_MS;
  if (ctx.jobType === "service.start" || ctx.jobType === "service.apply") {
    // Fixed current workflow: render, inspect, start the coordinator, await its
    // one-minute readiness window, apply hardlinks, then start/recreate service.
    return [
      "stack.render",
      "configuration.hardlinks.inspect",
      "service.start",
      "generation-link",
      ctx.jobType === "service.apply" ? "service.recreate" : "service.start",
    ].reduce((sum, kind) => sum + opsExecutionBudget(kind).processMs, 60_000);
  }
  if (ctx.jobType === "service.image.pull") {
    const ids = ctx.payload.serviceIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 64)
      throw Error("Invalid image-stage batch");
    return ids.length * opsExecutionBudget("service.image.stage").processMs + 60000;
  }
  if (ctx.jobType === "service.batch.run") return opsExecutionBudget("services.buildAll").processMs;
  // The backup's own root, after the job's backup listing and its other steps.
  if (ctx.jobType === "backup.operation.run" || ctx.jobType === "backup.schedule.run")
    return opsExecutionBudget("backup.create").processMs + 5 * 60_000;
  return opsExecutionBudget(kind).processMs;
}
export interface ApiPreparedRoot {
  operationKey: string;
  requestedDeadlineAt: number;
  parent: { operationKey: string; fingerprint: string; deadlineAt: number };
}
/** Pure preparation. Sealed configuration claims need the final key before
 * preparing their body; the complete candidate is still committed in one CAS. */
export function prepareApiJobRoot(
  ctx: JobContext,
  kind: OpsOperationKind,
  stepAddress: string,
  /** `budgetMs` requests a shorter or longer root than the kind's own budget, never past the parent. */
  options?: { budgetMs?: number },
): ApiPreparedRoot {
  if (!ctx.execution) throw Error("A durable administrative job owner is required");
  const retained = ctx.checkpointResult?._parentExecution as ApiPreparedRoot["parent"] | undefined;
  const parent = retained ?? {
    operationKey: createDurableOpsKey("admin-job.parent", ctx.jobId),
    fingerprint: createHash("sha256")
      .update(canonicalJson({ jobId: ctx.jobId }))
      .digest("hex"),
    deadlineAt: Date.now() + parentJobBudget(ctx, kind),
  };
  const requestedDeadlineAt = Math.min(
    parent.deadlineAt,
    Date.now() + (options?.budgetMs ?? opsExecutionBudget(kind).processMs),
  );
  const nonce = createHash("sha256")
    .update("openmapx-api-control-root-nonce-v1\0")
    .update(canonicalJson({ jobId: ctx.jobId, stepAddress }))
    .digest()
    .subarray(0, 16);
  return {
    operationKey: createControlRootOperationKey({ notAfter: requestedDeadlineAt, nonce }),
    requestedDeadlineAt,
    parent,
  };
}
/** These non-secret fields are checkpointed before the assertion is minted. */
export function prepareApiJobChildAttempt(
  ctx: JobContext,
  operation: OpsOperation,
  key: string,
  prepared?: ApiPreparedRoot,
): ApiJobChildAttempt | undefined {
  if (!ctx.execution) return undefined;
  const root = prepared ?? prepareApiJobRoot(ctx, operation.kind, key);
  return apiJobChildAttemptSchema.parse({
    version: 1,
    apiJobId: ctx.jobId,
    apiOwnerVersion: ctx.execution.version,
    parentOperationKey: root.parent.operationKey,
    parentFingerprint: root.parent.fingerprint,
    parentDeadlineAt: root.parent.deadlineAt,
    childOperationKey: key,
    childOperationFingerprint: opsOperationFingerprint(operation),
    requestedDeadlineAt: root.requestedDeadlineAt,
    attemptId: randomUUID(),
  });
}
/** The parent binding the agent checks; the request's bearer token authenticates it. */
export function issueApiJobChildAssertion(attempt: ApiJobChildAttempt): string {
  // Exact schema order used by verifyApiJobParentExecution.
  return Buffer.from(JSON.stringify(apiJobChildAttemptSchema.parse(attempt))).toString("base64url");
}
