import { createHash } from "node:crypto";
import {
  type DataExecutionStatus,
  dataExecutionStatusSchema,
  dataFingerprintSchema,
  dataOperationKeySchema,
  dataUpdateStepSchema,
  isDataExecutionTerminal,
  normalizeDataExecutionInput,
  ordinaryDataExecutionInputSchema,
} from "@openmapx/core/data-manager-contracts";
import * as dm from "@openmapx/core/data-manager-sdk";
import {
  dataExecutionDiagnostic,
  safeProcessDiagnostic,
  scrubPersonalData,
} from "@openmapx/core/diagnostics";
import {
  canonicalJson,
  createControlRootOperationKey,
  executionFingerprint,
  opsExecutionBudget,
} from "@openmapx/core/ops";
import z from "zod/v4";
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
export type AdminJobCancellationOutcome = "canceled" | "completed" | "already_terminal" | "pending";
interface CancelAdminJobOperationsOptions {
  signal?: AbortSignal;
  onEvidence?: (evidence: Record<string, unknown>) => Promise<void>;
}

import type { DataOperation } from "./admin-operation-catalog";
import {
  resolveUpdatePlan,
  restoreUpdatePlan,
  staleUpdate,
  UpdateConflict,
} from "./admin-update-plan";
import { dataManagerOptions } from "./data-manager-options";
import type { JobContext } from "./job-runner";

const defaultsSchema = z.strictObject({
  revisionId: z.string().nullable(),
  region: z.string().nullable(),
  countries: z.array(z.string()).max(256),
});
const childSchema = z.strictObject({
  operationKey: dataOperationKeySchema,
  fingerprint: dataFingerprintSchema,
  deadlineAt: z.number().int().positive(),
  kind: dataExecutionStatusSchema.shape.kind,
  id: z.uuid().optional(),
  state: z.enum(["attempted", "observing", "terminal"]),
  status: dataExecutionStatusSchema.shape.status.optional(),
  publication: dataExecutionStatusSchema.shape.publication.optional(),
});
type Child = z.infer<typeof childSchema>;
function childrenFor(result: unknown) {
  const parsed = z
    .array(childSchema)
    .max(dataUpdateStepSchema.options.length + 1)
    .safeParse((result as { _dataExecutions?: unknown } | null)?._dataExecutions ?? []);
  if (!parsed.success) throw new JobObservationPending("invalid_identity");
  return parsed.data;
}
function match(child: Child, value: unknown): DataExecutionStatus {
  let status: DataExecutionStatus;
  try {
    status = dm.matchDataExecutionIdentity(
      {
        id: child.id ?? dataExecutionStatusSchema.shape.id.parse((value as DataExecutionStatus).id),
        operationKey: child.operationKey,
        fingerprint: child.fingerprint,
      },
      value,
    );
  } catch {
    throw new JobObservationPending("invalid_identity");
  }
  if (status.kind !== child.kind || status.deadlineAt !== child.deadlineAt)
    throw new JobObservationPending("invalid_identity");
  Object.assign(child, {
    id: status.id,
    status: status.status,
    publication: status.publication,
    state: isDataExecutionTerminal(status) ? "terminal" : "observing",
  });
  return status;
}
async function lookup(child: Child, signal?: AbortSignal) {
  try {
    const response = await dm.lookupDataExecution(child.operationKey, dataManagerOptions(signal));
    if (!child.id && child.state === "attempted" && response.status === 404) {
      if (response.data.code === "DATA_EXECUTION_EXPIRED") return "expired" as const;
      if (response.data.code === "DATA_EXECUTION_NOT_FOUND") return null;
    }
    return match(child, dm.unwrapDataManagerResponse(response));
  } catch (error) {
    if (error instanceof JobObservationPending) throw error;
    throw new JobObservationPending("transport");
  }
}
function diagnostic(message: string) {
  return scrubPersonalData(safeProcessDiagnostic(dataExecutionDiagnostic(message).message), {})
    .replace(/\s+/g, " ")
    .slice(0, 1024);
}
// Version 1 updates may only observe the original fixed sequence.
function targetedOrLegacySteps(operation: DataOperation, defaults: z.infer<typeof defaultsSchema>) {
  const { kind, failFast: _failFast, ...input } = operation;
  const region = operation.region ?? defaults.region;
  const link = { kind: "link-current", revisionId: defaults.revisionId };
  const requests =
    kind === "update"
      ? [
          { kind: "download-osm", region },
          { kind: "transit-sync", countries: operation.countries ?? defaults.countries },
          { kind: "download-fonts" },
          link,
        ]
      : kind === "link"
        ? [link]
        : kind === "clean"
          ? [{ kind: "clean-data", target: input.target }]
          : kind === "download-osm" || kind === "convert-overpass"
            ? [{ kind, region }]
            : [{ kind, ...input }];
  return requests.map((request) =>
    ordinaryDataExecutionInputSchema.parse(normalizeDataExecutionInput(request)),
  );
}

async function acceptedUpdate(ctx: JobContext, operation: DataOperation) {
  const saved = ctx.checkpointResult?._dataUpdate;
  if (saved !== undefined) {
    try {
      const plan = restoreUpdatePlan(operation, (saved as { evidence: unknown }).evidence);
      if (
        plan.update.digest !== ctx.payload.previewDigest ||
        canonicalJson(saved) !== canonicalJson(plan.checkpoint)
      )
        throw new JobObservationPending("invalid_identity");
      return plan;
    } catch {
      throw new JobObservationPending("invalid_identity");
    }
  }
  if (
    ctx.checkpointResult?._dataExecutions !== undefined ||
    ctx.checkpointResult?._dataDefaults !== undefined
  )
    throw new JobObservationPending("invalid_identity");
  return checkLiveUpdate(ctx, operation);
}

async function checkLiveUpdate(ctx: JobContext, operation: DataOperation) {
  try {
    const plan = await resolveUpdatePlan(operation, ctx.signal);
    if (plan.update.digest !== ctx.payload.previewDigest) throw new UpdateConflict(staleUpdate);
    return plan;
  } catch (error) {
    if (error instanceof UpdateConflict) throw new AdminJobFailure(error.message, {});
    throw error;
  }
}

export async function runAdminDataOperation(ctx: JobContext, operation: DataOperation) {
  const children = childrenFor(ctx.checkpointResult);
  const options = dataManagerOptions(ctx.signal);
  const legacy = operation.kind === "update" && ctx.payload.version === 1;
  if (
    legacy &&
    (!ctx.checkpointResult?._dataDefaults || ctx.checkpointResult._dataUpdate !== undefined)
  )
    throw new AdminJobFailure(staleUpdate, {});
  const plan =
    operation.kind === "update" && !legacy ? await acceptedUpdate(ctx, operation) : undefined;
  const needsDefaults =
    operation.kind === "link" ||
    (!operation.region && ["download-osm", "convert-overpass"].includes(operation.kind));
  const configured =
    !ctx.checkpointResult?._dataDefaults && needsDefaults
      ? dm.unwrapDataManagerResponse(await dm.getDataOperationDefaults(options))
      : undefined;
  const defaults = defaultsSchema.parse(
    ctx.checkpointResult?._dataDefaults ?? {
      region: configured?.region ?? null,
      countries: configured?.countries ?? [],
      revisionId: configured?.revisionId ?? null,
    },
  );
  if ((operation.kind === "link" || legacy) && !defaults.revisionId)
    throw new AdminJobFailure("Apply a configuration on the host before syncing hardlinks", {});
  const inputs = plan?.inputs ?? targetedOrLegacySteps(operation, defaults);
  if (
    children.length > inputs.length ||
    ((children.length || ctx.checkpointResult?._dataUpdate !== undefined) &&
      ctx.checkpointResult?._dataStepCount !== inputs.length) ||
    children.some(
      (child, index) =>
        child.kind !== inputs[index]?.kind ||
        (index < children.length - 1 && child.state !== "terminal"),
    )
  )
    throw new JobObservationPending("invalid_identity");
  const first = inputs[0];
  if (!first) throw new AdminJobFailure("There is no source data to refresh.", {});
  const until = children[0]?.deadlineAt ?? Date.now() + opsExecutionBudget(first.kind).processMs;
  const save = () =>
    ctx.checkpoint({
      ...(plan ? { _dataUpdate: plan.checkpoint } : { _dataDefaults: defaults }),
      _dataExecutions: structuredClone(children),
      _dataStepCount: inputs.length,
    });
  let failed = false;
  // Recovered source results are read by their original execution keys. Bind
  // any later link to exactly those files, even when the filenames are reused.
  const expectedSources: { osm?: string; fonts?: string } = {};
  for (const [index, item] of inputs.entries()) {
    let input = item;
    if (plan && item.kind === "link-current") input = { ...item, expectedSources };
    if (plan && item.kind === "transit-sync") {
      const osm = children.find((child) => child.kind === "download-osm");
      if (plan.update.steps.includes("osm") && !osm)
        throw new JobObservationPending("invalid_identity");
      input = {
        ...item,
        refresh: {
          revisionId: plan.update.revisionId,
          ...(osm ? { osmOperationKey: osm.operationKey } : {}),
        },
      };
    }
    const blocked =
      failed &&
      (operation.failFast ||
        input.kind === "link-current" ||
        (plan && input.kind !== "download-fonts"));
    if (blocked && !children[index]) {
      // Transit needs the street input. Glyphs are independent.
      break;
    }
    const prior = children[index];
    const deadlineAt =
      prior?.deadlineAt ?? Math.min(until, Date.now() + opsExecutionBudget(input.kind).processMs);
    const fingerprint = executionFingerprint({
      kind: input.kind,
      operationFingerprint: createHash("sha256").update(canonicalJson(input)).digest("hex"),
      deadlineAt,
    });
    const operationKey = childKey(ctx.jobId, index, fingerprint, deadlineAt);
    if (
      prior &&
      (prior.operationKey !== operationKey ||
        prior.fingerprint !== fingerprint ||
        prior.kind !== input.kind)
    )
      throw new JobObservationPending("invalid_identity");
    const child: Child = prior ?? {
      kind: input.kind,
      operationKey,
      fingerprint,
      deadlineAt,
      state: "attempted",
    };
    const recovered = prior ? await lookup(child, ctx.signal) : null;
    if (recovered === "expired") {
      children.pop();
      await save();
      throw new AdminJobFailure("Data operation expired before admission", {});
    }
    let status = recovered;
    if (!status) {
      // Observe admitted children even after a policy or revision change. An
      // authenticated miss is still ambiguous until the original key expires.
      if (legacy || blocked) {
        if (prior) throw new JobObservationPending("recovery_required");
        throw new AdminJobFailure(staleUpdate, {});
      }
      if (ctx.signal.aborted) throw new JobObservationPending("transport");
      if (ctx.protocol?.cancelRequestedAt || Date.now() >= deadlineAt) {
        if (prior) throw new JobObservationPending("transport");
        throw new AdminJobFailure("Data operation stopped before the next step", {});
      }
      if (!prior) {
        await ctx.log(`Starting ${input.kind}`);
        children.push(child);
      }
      // A retry after an authenticated miss uses the original key, body and deadline.
      await save();
      if (plan) {
        try {
          const live = await checkLiveUpdate(ctx, operation);
          if (
            input.kind === "transit-sync" &&
            plan.update.steps.includes("osm") &&
            (!expectedSources.osm || live.osmIdentity !== expectedSources.osm)
          )
            throw new AdminJobFailure(
              "Street input changed. Review a new refresh before starting transit.",
              {},
            );
          if (ctx.signal.aborted || ctx.protocol?.cancelRequestedAt || Date.now() >= deadlineAt)
            throw new AdminJobFailure("Data operation stopped before the next step", {});
        } catch (error) {
          if (prior) throw new JobObservationPending("recovery_required");
          // Only the just-created, definitely unsent attempt can be discarded.
          children.pop();
          await save();
          throw error;
        }
      }
      let response: Awaited<ReturnType<typeof dm.startDataExecution>> | undefined;
      try {
        response = await dm.startDataExecution(
          { operationKey, input, requestedDeadlineAt: deadlineAt },
          options,
        );
      } catch {
        // A transport failure can follow admission. Look up this identity first.
      }
      if (response?.status === 202) status = match(child, response.data);
      else if (response?.status === 409 && response.data.code === "DATA_ADMISSION_IN_PROGRESS")
        throw new JobObservationPending("transport");
      else if (
        response &&
        (response.status < 500 ||
          (response.status === 503 && response.data.code === "DATA_RECEIVER_UNAVAILABLE"))
      ) {
        children.pop();
        await save();
        const reason = ("message" in response.data && response.data.message) || response.data.error;
        const id =
          "jobId" in response.data
            ? dataExecutionStatusSchema.shape.id.safeParse(response.data.jobId).data
            : undefined;
        const message = `Data Manager refused ${input.kind} (HTTP ${response.status})${id ? ` (${id})` : ""}: ${diagnostic(reason)}`;
        await ctx.log(message, "stderr");
        throw new AdminJobFailure(message, {});
      }
      if (!status) {
        const observed = await lookup(child, ctx.signal);
        if (!observed || observed === "expired") throw new JobObservationPending("transport");
        status = observed;
      }
    }
    if (!isDataExecutionTerminal(status)) {
      await save();
      let last = -1;
      try {
        status = await dm.observeDataExecution(
          { id: status.id, operationKey, fingerprint },
          {
            ...options,
            observerDeadlineAt: deadlineAt,
            onProgress: async (current) => {
              match(child, current);
              const progress = Math.floor(
                (100 * (index + (current.progress ?? 0))) / inputs.length,
              );
              if (progress !== last) {
                await ctx.setProgress(progress);
                last = progress;
              }
            },
          },
        );
      } catch {
        throw new JobObservationPending("transport");
      }
    }
    match(child, status);
    await save();
    const success = status.status === "succeeded" && status.publication === "committed";
    const reason = success ? undefined : status.diagnostics.tail.at(-1)?.message;
    await ctx.log(
      `${input.kind} (${status.id}): ${status.status}${reason ? `: ${diagnostic(reason)}` : ""}`,
      success ? "stdout" : "stderr",
      `data:${status.id}`,
    );
    if (!success) failed = true;
    if (operation.kind === "update" && success) {
      const result = status.result;
      if (result?.kind === "download-osm" && result.sourceIdentity)
        expectedSources.osm = result.sourceIdentity;
      if (result?.kind === "download-fonts" && result.sourceIdentity)
        expectedSources.fonts = result.sourceIdentity;
      if (
        !result ||
        result.kind !== input.kind ||
        (result.kind === "link-current" && !result.hardlinks.applied) ||
        (input.kind === "download-osm" &&
          (result.kind !== "download-osm" || result.region !== input.region)) ||
        (input.kind === "transit-sync" &&
          (result.kind !== "transit-sync" ||
            result.finalStatus !== "succeeded" ||
            canonicalJson([...result.countries].sort()) !== canonicalJson(input.countries)))
      )
        throw new AdminJobFailure("Data Manager did not confirm the requested update inputs", {});
    }
  }
  if (failed) throw new AdminJobFailure("Data operation failed. Check the job log.", {});
  return plan?.update;
}

function childKey(jobId: string, index: number, fingerprint: string, deadlineAt: number) {
  return createControlRootOperationKey({
    notAfter: deadlineAt,
    nonce: createHash("sha256")
      .update(`admin-data:${jobId}:${index}:${fingerprint}`)
      .digest()
      .subarray(0, 16),
  });
}

export async function cancelAdminDataChildren(
  result: unknown,
  options: CancelAdminJobOperationsOptions & { jobId: string },
): Promise<AdminJobCancellationOutcome> {
  const children = childrenFor(result);
  const child = children.at(-1);
  if (!child) return "canceled";
  if (
    children.some(
      (item, index) =>
        item.operationKey !== childKey(options.jobId, index, item.fingerprint, item.deadlineAt),
    )
  )
    return "pending";
  let status = await lookup(child, options.signal);
  if (!status) return "pending";
  if (status === "expired") {
    children.pop();
    await options.onEvidence?.({ _dataExecutions: children });
    return "canceled";
  }
  if (!isDataExecutionTerminal(status)) {
    try {
      status = match(
        child,
        await dm.requestDataExecutionCancellation(
          { id: status.id, operationKey: child.operationKey, fingerprint: child.fingerprint },
          dataManagerOptions(options.signal),
        ),
      );
    } catch {
      return "pending";
    }
  }
  if (!isDataExecutionTerminal(status)) return "pending";
  await options.onEvidence?.({ _dataExecutions: children });
  if (
    status.status === "cancelled" ||
    children.length !== (result as { _dataStepCount: number })._dataStepCount
  )
    return "canceled";
  return status.status === "succeeded" ? "completed" : "already_terminal";
}
