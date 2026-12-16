import { createHash } from "node:crypto";
import {
  type DataExecutionStatus,
  dataExecutionStatusSchema,
  dataFingerprintSchema,
  dataOperationKeySchema,
  isDataExecutionTerminal,
  normalizeDataExecutionInput,
  ordinaryDataExecutionInputSchema,
} from "@openmapx/core/data-manager-contracts";
import * as dm from "@openmapx/core/data-manager-sdk";
import {
  canonicalJson,
  createControlRootOperationKey,
  executionFingerprint,
  opsExecutionBudget,
} from "@openmapx/core/ops";
import z from "zod/v4";
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
import type { AdminJobCancellationOutcome, CancelAdminJobOperationsOptions } from "./admin-job-ops";
import type { DataOperation } from "./admin-operation-catalog";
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
    .max(4)
    .safeParse((result as { _dataExecutions?: unknown } | null)?._dataExecutions ?? []);
  if (!parsed.success) throw new JobObservationPending("invalid_identity");
  return parsed.data;
}
function match(child: Child, value: unknown): DataExecutionStatus {
  const parsed = dataExecutionStatusSchema.safeParse(value);
  if (!parsed.success) throw new JobObservationPending("invalid_identity");
  const status = parsed.data;
  if (
    status.operationKey !== child.operationKey ||
    status.fingerprint !== child.fingerprint ||
    status.kind !== child.kind ||
    status.deadlineAt !== child.deadlineAt ||
    (child.id && child.id !== status.id)
  )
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
    return match(
      child,
      dm.unwrapDataManagerResponse(
        await dm.lookupDataExecution(child.operationKey, dataManagerOptions(signal)),
      ),
    );
  } catch (error) {
    if (error instanceof JobObservationPending) throw error;
    throw new JobObservationPending("transport");
  }
}
function steps(operation: DataOperation, defaults: z.infer<typeof defaultsSchema>) {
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
          ? [{ kind: "clean-data", target: input.target?.toLowerCase() }]
          : kind === "download-osm" || kind === "convert-overpass"
            ? [{ kind, region }]
            : [{ kind, ...input }];
  return requests.map((request) =>
    ordinaryDataExecutionInputSchema.parse(normalizeDataExecutionInput(request)),
  );
}

export async function runAdminDataOperation(ctx: JobContext, operation: DataOperation) {
  const children = childrenFor(ctx.checkpointResult);
  const options = dataManagerOptions(ctx.signal);
  const needsDefaults =
    operation.kind === "update" ||
    operation.kind === "link" ||
    (!operation.region && ["download-osm", "convert-overpass"].includes(operation.kind));
  const configured = ctx.checkpointResult?._dataDefaults
    ? undefined
    : needsDefaults
      ? dm.unwrapDataManagerResponse(await dm.getDataOperationDefaults(options))
      : undefined;
  if (
    configured &&
    operation.kind === "update" &&
    (operation.countries ?? configured.countries).some(
      (country) => !configured.allowedCountries.includes(country),
    )
  )
    throw new AdminJobFailure("Transit countries outside the deployment allow-list", {});
  const defaults = defaultsSchema.parse(
    ctx.checkpointResult?._dataDefaults ?? {
      region: configured?.region ?? null,
      countries: configured?.countries ?? [],
      revisionId: configured?.revisionId ?? null,
    },
  );
  if ((operation.kind === "link" || operation.kind === "update") && !defaults.revisionId)
    throw new AdminJobFailure("Apply a configuration on the host before syncing hardlinks", {});
  const inputs = steps(operation, defaults);
  const first = inputs[0];
  if (!first) throw Error("Empty operation");
  const until = children[0]?.deadlineAt ?? Date.now() + opsExecutionBudget(first.kind).processMs;
  const save = () =>
    ctx.checkpoint({
      _dataDefaults: defaults,
      _dataExecutions: children,
      _dataStepCount: inputs.length,
    });
  let failed = false;
  for (const [index, input] of inputs.entries()) {
    if (failed && (operation.failFast || input.kind === "link-current")) break;
    const prior = children[index];
    const deadlineAt =
      prior?.deadlineAt ?? Math.min(until, Date.now() + opsExecutionBudget(input.kind).processMs);
    const fingerprint = executionFingerprint({
      kind: input.kind,
      operationFingerprint: createHash("sha256").update(canonicalJson(input)).digest("hex"),
      deadlineAt,
    });
    const operationKey = createControlRootOperationKey({
      notAfter: deadlineAt,
      nonce: createHash("sha256")
        .update(`admin-data:${ctx.jobId}:${index}:${fingerprint}`)
        .digest()
        .subarray(0, 16),
    });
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
    let status: DataExecutionStatus | undefined;
    if (!prior) {
      if (ctx.protocol?.cancelRequestedAt || Date.now() >= deadlineAt)
        throw new AdminJobFailure("Data operation stopped before the next step", {});
      await ctx.log(`Starting ${input.kind}`);
      children.push(child);
      // Reserve under the running job claim. After a lost reply only observe this key.
      await save();
      let response: Awaited<ReturnType<typeof dm.startDataExecution>> | undefined;
      try {
        response = await dm.startDataExecution(
          { operationKey, input, requestedDeadlineAt: deadlineAt },
          { transport: options.transport },
        );
      } catch {
        /* The receiver may have accepted the request. */
      }
      if (response?.status === 202) status = match(child, response.data);
      else if (response && (response.status < 500 || response.status === 503)) {
        children.pop();
        await save();
        throw new AdminJobFailure(
          `Data Manager refused ${input.kind} (HTTP ${response.status})`,
          {},
        );
      }
    }
    status ??= await lookup(child, ctx.signal);
    if (!isDataExecutionTerminal(status)) await save();
    let last = -1;
    while (!isDataExecutionTerminal(status)) {
      const progress = Math.floor((100 * (index + (status.progress ?? 0))) / inputs.length);
      if (progress !== last) {
        await ctx.setProgress(progress);
        last = progress;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      status = await lookup(child, ctx.signal);
    }
    await save();
    await ctx.log(`${input.kind}: ${status.status}`, "stdout", `data:${status.id}`);
    if (status.status !== "succeeded" || status.publication !== "committed") failed = true;
    if (operation.kind === "update" && !failed) {
      const result = status.result;
      if (
        !result ||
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
}

export async function cancelAdminDataChildren(
  result: unknown,
  options: CancelAdminJobOperationsOptions,
): Promise<AdminJobCancellationOutcome> {
  const children = childrenFor(result);
  const child = children.at(-1);
  if (!child) return "canceled";
  let status = await lookup(child, options.signal);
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
