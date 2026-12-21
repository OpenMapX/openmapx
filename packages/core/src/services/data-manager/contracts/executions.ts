import z from "zod/v4";
import {
  DATA_JOB_STATUSES,
  DATA_JOB_TERMINAL_STATUSES,
  type DataJobTerminalStatus,
} from "../../../jobs/vocabulary";
import { controlOriginSchema } from "../../../ops/control-root-key";
import { executionRefSchema } from "../../../ops/execution-ref";
import { processDiagnosticsSchema } from "../../../ops/job-evidence";
import { hardlinkApplySummarySchema } from "../../../ops/service-results";
import { regionSchema } from "./common";
import { hardlinkEntrySchema } from "./datasets";
import { transitDesiredSourceMutationSchema, transitPreflightBindingSchema } from "./transit";

export const dataOperationKeySchema = z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/);
export const dataFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const dataEpochSchema = z.number().int().nonnegative().safe();
export const dataRevisionSchema = z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/);
export const dataCoordinatorModeSchema = z.enum(["ensure-running", "require-running"]);
const regional = <K extends string>(kind: K) =>
  z.strictObject({ kind: z.literal(kind), region: regionSchema });
const countries = z.array(z.string().regex(/^[A-Za-z]{2,3}$/)).max(256);
export const cleanupTargetSchema = z.enum([
  "all",
  "osm",
  "osm-bz2",
  "overpass",
  "fonts",
  "mbtiles",
  "tiles",
  "osm-pbf",
  "osm-pbf-bz2",
  "gtfs",
  "tile-fonts",
  "tile-mbtiles",
  "osrm-graph",
  "otp-graph",
  "pelias-placeholder-data",
  "pelias-whosonfirst-data",
]);
const ordinaryInputs = [
  z.strictObject({ kind: z.literal("catalog.validate"), proposalId: z.uuid(), countries }),
  z.strictObject({
    kind: z.literal("catalog.activate"),
    proposalId: z.uuid(),
    validationId: z.uuid(),
    expectedGenerationId: dataFingerprintSchema.nullable(),
    diffDigest: dataFingerprintSchema,
    acknowledgeLicenseChanges: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("link-current"),
    revisionId: dataRevisionSchema,
    expectedSources: z
      .strictObject({
        osm: dataFingerprintSchema.optional(),
        fonts: dataFingerprintSchema.optional(),
      })
      .optional(),
    sources: z
      .array(z.enum(["osm", "fonts"]))
      .min(1)
      .max(2)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("clean-data"),
    target: cleanupTargetSchema,
  }),
  regional("download-osm"),
  z.strictObject({ kind: z.literal("download-fonts") }),
  regional("convert-overpass"),
  z.strictObject({
    kind: z.literal("transit-sync"),
    countries,
    refresh: z
      .strictObject({
        revisionId: dataRevisionSchema,
        osmOperationKey: dataOperationKeySchema.optional(),
      })
      .optional(),
    sourceMutation: transitDesiredSourceMutationSchema.optional(),
    preflight: transitPreflightBindingSchema.optional(),
  }),
  regional("overture-pull"),
  regional("overture-ingest"),
  regional("overture-extract"),
  regional("overture-conflate").extend({ restart: z.boolean().optional() }),
  regional("overture-sync"),
  regional("search-index-build"),
  z.strictObject({ kind: z.literal("notable-places-build") }),
] as const;
const maintenance = z.strictObject({
  kind: z.literal("transit-maintenance"),
  action: z.enum(["restart-primary", "reload-feed-proxy"]),
});
/** Work data-manager runs in its own process. Only the frequent live traffic
 * refresh may overlap an exclusive update. Extract and prediction work is heavy. */
export const LOCAL_DATA_EXECUTION_KINDS = [
  "traffic-live",
  "traffic-maintenance",
  "traffic-predicted",
  "transit-proposal",
  "data-reload",
  "ambient-publication",
  "generation-link",
] as const;
export type LocalDataExecutionKind = (typeof LOCAL_DATA_EXECUTION_KINDS)[number];
export const SHORT_DATA_EXECUTION_KINDS: readonly string[] = [
  "traffic-live",
] satisfies LocalDataExecutionKind[];
const localInputs = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("traffic-live") }),
  z.strictObject({
    kind: z.literal("traffic-maintenance"),
    task: z.enum(["extract-startup", "extract-guard", "ways-to-edges"]),
  }),
  z.strictObject({ kind: z.literal("traffic-predicted") }),
  z.strictObject({ kind: z.literal("transit-proposal"), proposalId: z.uuid() }),
  z.strictObject({ kind: z.literal("data-reload") }),
  z.strictObject({
    kind: z.literal("ambient-publication"),
    action: z.enum(["build", "resume", "discard", "enable", "disable", "rollback"]),
  }),
  // A generation link uses the sending host CLI lease or takes its own Data Manager lease.
  z.strictObject({
    kind: z.literal("generation-link"),
    revisionId: dataRevisionSchema,
    planDigest: dataFingerprintSchema,
    leaseId: z.uuid().nullable(),
  }),
]);
export const ordinaryDataExecutionInputSchema = z.discriminatedUnion("kind", ordinaryInputs);
export const dataExecutionInputSchema = z.union([
  ordinaryDataExecutionInputSchema,
  maintenance,
  localInputs,
]);
export type DataExecutionInput = z.output<typeof dataExecutionInputSchema>;
export function normalizeDataExecutionInput(value: unknown): DataExecutionInput {
  const input = dataExecutionInputSchema.parse(value);
  if (
    input.kind === "transit-sync" &&
    input.sourceMutation &&
    new TextEncoder().encode(JSON.stringify(input.sourceMutation)).byteLength > 16 * 1024
  )
    throw Object.assign(
      new Error(
        "Transit source metadata is too large (maximum 16 KiB). Use a license URL and shorter attribution.",
      ),
      { statusCode: 413 },
    );
  return input.kind === "transit-sync" || input.kind === "catalog.validate"
    ? {
        ...input,
        countries: [...new Set(input.countries.map((country) => country.toLowerCase()))].sort(),
      }
    : input;
}
export const dataExecutionMetricsSchema = z.strictObject({
  processed: dataEpochSchema.optional(),
  inserted: dataEpochSchema.optional(),
  updated: dataEpochSchema.optional(),
  skipped: dataEpochSchema.optional(),
  sizeBytes: dataEpochSchema.optional(),
});
export type DataExecutionMetrics = z.infer<typeof dataExecutionMetricsSchema>;
const metricsResult = <K extends string>(kind: K) =>
  regional(kind).extend({
    metrics: dataExecutionMetricsSchema,
    release: z
      .string()
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
      .optional(),
  });
export const dataExecutionResultSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("catalog.validate"),
      proposalId: z.uuid(),
      validationId: z.uuid(),
      status: z.enum(["passed", "failed"]),
      expiresAt: z.iso.datetime({ offset: true }),
    }),
    z.strictObject({
      kind: z.literal("catalog.activate"),
      proposalId: z.uuid(),
      validationId: z.uuid(),
      outcome: z.enum(["activated", "not_activated", "unknown"]),
      generationId: dataFingerprintSchema.nullable(),
      reason: z.string().max(1024).nullable(),
    }),
    z.strictObject({ kind: z.literal("link-current"), hardlinks: hardlinkApplySummarySchema }),
    z.strictObject({ kind: z.literal("clean-data") }),
    regional("download-osm").extend({
      sourceIdentity: dataFingerprintSchema.optional(),
      sizeBytes: dataEpochSchema,
      md5: z
        .string()
        .regex(/^[a-f0-9]{32}$/)
        .optional(),
    }),
    z.strictObject({
      kind: z.literal("download-fonts"),
      completed: z.literal(true),
      sourceIdentity: dataFingerprintSchema.optional(),
    }),
    regional("convert-overpass").extend({ sizeBytes: dataEpochSchema }),
    z.strictObject({
      kind: z.literal("transit-sync"),
      finalStatus: z.enum(["succeeded", "partially_succeeded", "failed"]),
      sourceRevision: z.string().min(1).max(512),
      countries,
    }),
    metricsResult("overture-pull"),
    metricsResult("overture-ingest"),
    metricsResult("overture-extract"),
    metricsResult("overture-conflate"),
    metricsResult("overture-sync"),
    regional("search-index-build").extend({ metrics: dataExecutionMetricsSchema }),
    z.strictObject({
      kind: z.literal("notable-places-build"),
      metrics: dataExecutionMetricsSchema,
    }),
    z.strictObject({
      kind: z.literal("generation-link"),
      hardlinks: hardlinkApplySummarySchema,
    }),
    z.strictObject({
      kind: z.literal("transit-maintenance"),
      action: z.enum(["restart-primary", "reload-feed-proxy"]),
      changed: z.literal(true),
    }),
    ...LOCAL_DATA_EXECUTION_KINDS.filter(
      (kind): kind is Exclude<LocalDataExecutionKind, "generation-link"> =>
        kind !== "generation-link",
    ).map((kind) => z.strictObject({ kind: z.literal(kind) })),
  ])
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 32 * 1024);
export type DataExecutionResult = z.infer<typeof dataExecutionResultSchema>;
export const dataExecutionStatusSchema = z
  .strictObject({
    id: z.uuid(),
    operationKey: dataOperationKeySchema,
    fingerprint: dataFingerprintSchema,
    admittedAt: dataEpochSchema,
    deadlineAt: dataEpochSchema,
    kind: z.enum([
      "catalog.validate",
      "catalog.activate",
      "link-current",
      "clean-data",
      "download-osm",
      "download-fonts",
      "convert-overpass",
      "transit-sync",
      "overture-pull",
      "overture-ingest",
      "overture-extract",
      "overture-conflate",
      "overture-sync",
      "search-index-build",
      "notable-places-build",
      "transit-maintenance",
      ...LOCAL_DATA_EXECUTION_KINDS,
    ]),
    status: z.enum(DATA_JOB_STATUSES),
    cancellationRequestedAt: z.iso.datetime({ offset: true }).nullable(),
    progress: z.number().finite().min(0).max(1).nullable(),
    diagnostics: processDiagnosticsSchema,
    publication: z.enum(["not_started", "committed", "unknown"]),
    result: dataExecutionResultSchema.optional(),
  })
  .refine(
    (value) =>
      value.deadlineAt > value.admittedAt && (!value.result || value.result.kind === value.kind),
  );
export type DataExecutionStatus = z.infer<typeof dataExecutionStatusSchema>;
/** A host CLI data step runs under the parent deadline without borrowing a lease. */
export const dataControlDelegationSchema = z.strictObject({
  leaseId: z.uuid().nullable(),
  childKey: z.uuid(),
  owner: executionRefSchema,
  parent: executionRefSchema,
  execution: executionRefSchema,
  kind: z.string().min(1).max(128),
  phase: z.string().min(1).max(64),
  targets: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/))
    .max(256)
    .refine((values) => values.every((value, i) => i === 0 || (values[i - 1] ?? value) < value)),
  origin: controlOriginSchema,
});
export type DataControlDelegation = z.infer<typeof dataControlDelegationSchema>;
export const startDataExecutionSchema = z.strictObject({
  operationKey: dataOperationKeySchema,
  input: ordinaryDataExecutionInputSchema,
  requestedDeadlineAt: dataEpochSchema.optional(),
  delegation: dataControlDelegationSchema.optional(),
});
/** A generation's hardlink plan as the host freezes it. */
export const generationHardlinksPlanSchema = z.strictObject({
  plan: z.array(hardlinkEntrySchema).max(256),
  prune: z.literal(true),
});
export const dataExecutionIdentitySchema = z.strictObject({
  id: z.uuid(),
  operationKey: dataOperationKeySchema,
  fingerprint: dataFingerprintSchema,
});
export type DataExecutionIdentity = z.infer<typeof dataExecutionIdentitySchema>;
export const cancelDataExecutionSchema = dataExecutionIdentitySchema.omit({ id: true });
export const dataChildAttemptSchema = z
  .strictObject({
    phase: z.enum(["osm", "transit", "fonts", "data-step"]),
    operationKey: dataOperationKeySchema,
    input: dataExecutionInputSchema,
    operationFingerprint: dataFingerprintSchema,
    requestedDeadlineAt: dataEpochSchema,
    parentExecution: executionRefSchema,
    state: z.enum(["prepared", "attempted", "observing", "terminal", "unknown"]),
    id: z.uuid().optional(),
    fingerprint: dataFingerprintSchema.optional(),
    deadlineAt: dataEpochSchema.optional(),
  })
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 8192);
export type DataChildAttempt = z.infer<typeof dataChildAttemptSchema>;
export function isDataExecutionTerminal(status: DataExecutionStatus): boolean {
  return (
    (DATA_JOB_TERMINAL_STATUSES as readonly string[]).includes(status.status) &&
    status.publication !== "unknown"
  );
}

/** The terminal of a dispatcher that returned `result` (or none), for a run
 * whose cancellation was or was not requested. */
export function dataExecutionTerminalStatus(
  result: DataExecutionResult | undefined,
  options: { partial: boolean; cancelled: boolean },
): DataJobTerminalStatus {
  if (!result) return options.cancelled ? "cancelled" : "failed";
  if (result.kind === "catalog.validate" && result.status === "failed") return "failed";
  if (result.kind === "catalog.activate" && result.outcome !== "activated") return "failed";
  if (result.kind === "transit-sync") return result.finalStatus;
  return options.partial ? "partially_succeeded" : "succeeded";
}
