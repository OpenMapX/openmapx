import { createHash, randomUUID } from "node:crypto";
import {
  apiJobChildAttemptSchema,
  canonicalJson,
  createControlRootOperationKey,
  type OpsOperation,
  type OpsOperationKind,
  opsExecutionBudget,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";

export { type ApiJobChildAttempt, apiJobChildAttemptSchema } from "@openmapx/core/ops";

import type { ApiJobChildAttempt } from "@openmapx/core/ops";

function parentJobBudget(ctx: JobContext, kind: OpsOperationKind): number {
  if (ctx.jobType === "system.update")
    return (
      opsExecutionBudget("release.resolve").processMs +
      opsExecutionBudget("release.inspect").processMs +
      60_000
    );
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
