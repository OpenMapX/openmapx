/**
 * Integration credentials, configuration, the enabled switch, provider order
 * and capability bindings belong to the application: the database and the
 * API's integration generation are their only owners, so no host operation
 * takes part.
 *
 * A change is read and validated, a generation is staged with the proposed
 * values, and the rows are saved in one transaction while that generation is
 * still invisible to requests. Only then does it start serving. A refused stage
 * or save leaves the saved rows and the serving generation as they were. A swap
 * that fails after the save leaves the saved rows for the next reload or
 * restart, and the result says so.
 */
import { AsyncResource } from "node:async_hooks";
import type { IntegrationApplyReceipt } from "@openmapx/core/api-contracts";
import { canonicalJson } from "@openmapx/core/ops";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import * as schema from "../db/schema";
import {
  getAllIntegrations,
  getIntegration,
  inspectIntegrationRuntime,
  isIntegrationHostInitialized,
  reloadIntegrations,
  type StagedIntegrationGeneration,
} from "../integration-host";
import { writeAuditLog } from "../utils/audit-log";
import { apiKeyedDigest } from "./admin-job-digest";
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
import {
  JobOwnershipLost,
  jobOwnership,
  mergeJobCheckpoint,
  readAdminJobProtocol,
} from "./admin-job-state";
import {
  type AdministrativeConfigurationReadContext,
  closeAdministrativeConfigurationRead,
  openAdministrativeConfigurationRead,
  withAdministrativeConfigurationReadScope,
} from "./administrative-configuration-context";
import {
  type AdministrativeConfigurationWriter,
  ConfigurationWriteCommitUnknown,
  type ConfigurationWriteTransaction,
  withAdministrativeConfigurationJob,
  withAdministrativeConfigurationRead,
  withAdministrativeConfigurationWriter,
  withConfigurationWriteTransaction,
} from "./administrative-configuration-writer";
import { cacheInvalidation } from "./cache-invalidation";
import { freeze } from "./configuration-candidate";
import { type Overlay, parseOverlay } from "./configuration-overlay";
import {
  IntegrationConfigurationConflict,
  integrationOwnershipSnapshot,
} from "./configuration-ownership-view";
import { mergeOverlay } from "./configuration-preview";
import {
  ConfigurationRowConflict,
  saveIntegrationConfigRow,
  saveIntegrationSecretRow,
} from "./configuration-row-store";
import {
  configurationSourceFingerprint,
  resolveIntegrationSnapshot,
} from "./configuration-source-fingerprint";
import { managedSettingTargets } from "./extension-settings";
import {
  assertBindingSource,
  bindingAuditDetails,
  IntegrationBindingConflict,
  type IntegrationBindingInput,
  type PreparedBinding,
  prepareBindingChange,
  recordBindingObservation,
  saveBindingChange,
  savedBindingExpectation,
} from "./integration-application";
import { integrationConfigRevision } from "./integration-runtime-evidence";
import {
  INTEGRATION_BINDING_NOT_ACTIVE,
  INTEGRATION_BINDING_NOT_APPLIED,
  INTEGRATION_BINDING_REPLACED,
  INTEGRATION_SETTINGS_NOT_ACTIVE,
  INTEGRATION_SETTINGS_NOT_APPLIED,
  type IntegrationSettingsResult,
  integrationSettingsJobResult,
  integrationSettingsResultSchema,
} from "./integration-settings-result";
import type { JobContext } from "./job-runner";

type Identity = {
  integrationId: string;
  actorId: string;
  operationKey: string;
  request: FastifyRequest;
};
export type IntegrationSettingsIntent = Identity &
  (
    | { kind: "credential"; key: string; action: "set"; value: string; expectedRevision: string }
    | { kind: "credential"; key: string; action: "delete"; expectedRevision: string }
    | { kind: "config"; set: Record<string, unknown> }
  );
/** A capability binding: a service ID, or null for automatic selection. */
export type IntegrationBindingIntent = Identity & {
  kind: "binding";
} & Omit<IntegrationBindingInput, "integrationId">;
type Intent = IntegrationSettingsIntent | IntegrationBindingIntent;

/** Record the saved change once. Whether it is serving is reported separately. */
function writeSettingsAudit(tx: ConfigurationWriteTransaction, intent: Intent) {
  const identity = {
    actorId: intent.actorId,
    targetId: intent.integrationId,
    request: intent.request,
  };
  if (intent.kind === "binding")
    return writeAuditLog(
      {
        ...identity,
        action: intent.serviceId ? "integration.binding.set" : "integration.binding.remove",
        details: bindingAuditDetails(intent, intent.operationKey),
      },
      tx,
    );
  if (intent.kind === "credential")
    return writeAuditLog(
      {
        ...identity,
        action:
          intent.action === "set" ? "integration.credential.set" : "integration.credential.delete",
        details: { key: intent.key, database: "retained" },
      },
      tx,
    );
  if (typeof intent.set.enabled === "boolean")
    return writeAuditLog(
      {
        ...identity,
        action: intent.set.enabled ? "integration.enable" : "integration.disable",
      },
      tx,
    );
  return writeAuditLog(
    {
      ...identity,
      action: "integration.config.update",
      details: { keys: Object.keys(intent.set) },
    },
    tx,
  );
}

/** The handler's own progress: `committed` is written with the rows, in their transaction. */
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const stagingSchema = z.strictObject({
  version: z.literal(1),
  integrationId: z.string().min(1).max(64),
  kind: z.enum(["credential", "config", "binding"]),
  phase: z.literal("staging"),
});
const committedSchema = z.union([
  stagingSchema.extend({
    kind: z.enum(["credential", "config"]),
    phase: z.literal("committed"),
    settingsDigest: revisionSchema,
  }),
  // The binding revision its transaction saved; a later binding is another change.
  stagingSchema.extend({
    kind: z.literal("binding"),
    phase: z.literal("committed"),
    bindingRevision: revisionSchema,
  }),
]);
const progressSchema = z.union([stagingSchema, committedSchema]);
type Staging = z.infer<typeof stagingSchema>;
type Committed = z.infer<typeof committedSchema>;

const HELD_BACK = new Set(["disabled", "safe-mode", "incompatible"]);

function settingsOverlay(intent: IntegrationSettingsIntent): Overlay {
  const { integrationId } = intent;
  if (intent.kind === "config")
    return parseOverlay({
      purpose: "integration-config",
      coordinatorMode: "ensure-running",
      changes: [{ kind: "integration-config", integrationId, set: intent.set, unset: [] }],
    });
  const common = {
    kind: "integration-secret" as const,
    integrationId,
    key: intent.key,
    expectedRevision: intent.expectedRevision,
  };
  return parseOverlay({
    purpose: "integration-secret",
    coordinatorMode: "ensure-running",
    changes: [
      intent.action === "set"
        ? { ...common, action: "set", value: intent.value }
        : { ...common, action: "delete" },
    ],
  });
}

function changedKeys(overlay: Overlay): string[] {
  return overlay.changes.flatMap((change) =>
    change.kind === "integration-config"
      ? Object.keys(change.set)
      : change.kind === "integration-secret"
        ? [change.key]
        : [],
  );
}

/** A key an installed extension's settings manage is changed there, never here. */
function assertUnmanaged(
  integrationId: string,
  overlay: Overlay,
  settings: AdministrativeConfigurationReadContext["extensionSettingRows"],
): void {
  if (!settings) throw Error("Extension settings were not captured");
  const managed = managedSettingTargets(settings);
  if (changedKeys(overlay).some((key) => managed.has(`integration:${integrationId}:${key}`)))
    throw new IntegrationConfigurationConflict();
}

type Staged = {
  fingerprint: string;
  overlay: Overlay;
  /** Present for a binding change: what it was validated against. */
  binding?: PreparedBinding;
  rows: Awaited<ReturnType<typeof mergeOverlay>>;
  read: Pick<AdministrativeConfigurationReadContext, "integrationRows" | "integrationSecretRows">;
  values: NonNullable<AdministrativeConfigurationReadContext["integrationReloadSnapshot"]>;
  /** The proposed state every integration of the generation is set up with. */
  proposed: AdministrativeConfigurationReadContext;
};

/** Validates the change against one consistent read and resolves the values the
 * staged generation will use. Conflicts and host-owned fields refuse here. A
 * binding is validated against the same read its overlay is merged into. */
async function stageSettings(
  integrationId: string,
  change: { overlay: Overlay } | { binding: IntegrationBindingInput },
  signal: AbortSignal,
): Promise<Staged> {
  return withAdministrativeConfigurationRead({ signal }, async (context) => {
    const fingerprint = await configurationSourceFingerprint(context);
    let binding: PreparedBinding | undefined, overlay: Overlay;
    if ("binding" in change) {
      binding = prepareBindingChange(context, change.binding);
      overlay = binding.overlay;
    } else overlay = change.overlay;
    assertUnmanaged(integrationId, overlay, context.extensionSettingRows);
    const rows = await mergeOverlay(context, overlay);
    const read = openAdministrativeConfigurationRead(rows);
    let values: Staged["values"];
    try {
      values = await withAdministrativeConfigurationReadScope(read, () =>
        resolveIntegrationSnapshot(read),
      );
    } finally {
      closeAdministrativeConfigurationRead(read);
    }
    freeze(values);
    return {
      fingerprint,
      overlay,
      ...(binding ? { binding } : {}),
      rows,
      read: {
        integrationRows: context.integrationRows,
        integrationSecretRows: context.integrationSecretRows,
      },
      values,
      proposed: openAdministrativeConfigurationRead({
        ...rows,
        integrationReloadSnapshot: values,
        integrationBindingSnapshot: rows.integrationBindingSnapshot,
      }),
    };
  });
}

/**
 * Runs while the staged generation is invisible: refuses a target that did not
 * start, then saves the rows and the job's `committed` progress in one
 * transaction, provided nothing they were prepared from changed.
 */
async function saveStagedSettings(
  writer: AdministrativeConfigurationWriter,
  ctx: JobContext,
  progress: Staging,
  staged: Staged,
  generation: StagedIntegrationGeneration,
  intent: Intent,
): Promise<Committed> {
  const { integrationId } = progress,
    { overlay, binding } = staged;
  const target = generation.integrations.get(integrationId);
  const wanted = staged.values[integrationId]?.enabled?.value !== false;
  if (!target || (wanted && target.loadState === "failed"))
    throw Error("Integration did not start with the proposed settings");
  if (
    binding?.input.serviceId &&
    target.enabled &&
    target.resolvedServices?.[binding.input.capability]?.serviceId !== binding.input.serviceId
  )
    throw new IntegrationBindingConflict("BINDING_SOURCE_CHANGED");
  const committed = await withConfigurationWriteTransaction(writer, async (tx, context) => {
    // A binding names the more precise conflict first: its own rows, then its
    // integration and service, then anything else the generation was staged from.
    if (binding) assertBindingSource(context, binding);
    if ((await configurationSourceFingerprint(context)) !== staged.fingerprint)
      throw binding
        ? new IntegrationBindingConflict("BINDING_SOURCE_CHANGED")
        : new IntegrationConfigurationConflict();
    assertUnmanaged(integrationId, overlay, context.extensionSettingRows);
    let marker: Committed;
    if (binding)
      marker = {
        ...progress,
        kind: "binding",
        phase: "committed",
        bindingRevision: await saveBindingChange(tx, binding, {
          operationId: writer.operationKey,
          actorId: writer.actorId,
          jobId: ctx.jobId,
        }),
      };
    else if (progress.kind === "binding") throw Error("Unexpected integration settings change");
    else {
      try {
        for (const change of overlay.changes) {
          if (change.kind === "integration-config")
            await saveIntegrationConfigRow(tx, change, staged.rows, staged.read);
          else if (change.kind === "integration-secret")
            await saveIntegrationSecretRow(tx, change, staged.rows, staged.read);
          else throw Error("Unexpected integration settings change");
        }
      } catch (error) {
        if (error instanceof ConfigurationRowConflict) throw new IntegrationConfigurationConflict();
        throw error;
      }
      marker = {
        ...progress,
        kind: progress.kind,
        phase: "committed",
        settingsDigest: apiKeyedDigest("integration-settings", staged.values[integrationId]),
      };
    }
    await writeSettingsAudit(tx, intent);
    const [owned] = await tx
      .update(schema.adminJob)
      .set(mergeJobCheckpoint({ _integrationSettings: marker }))
      .where(jobOwnership(ctx.jobId, ctx.execution))
      .returning({ id: schema.adminJob.id });
    if (!owned) throw new JobOwnershipLost();
    return marker;
  });
  ctx.checkpointResult = { ...ctx.checkpointResult, _integrationSettings: committed };
  ctx.protocol = {
    ...ctx.protocol,
    handler: { ...readAdminJobProtocol(ctx.protocol).handler, _integrationSettings: committed },
  };
  return committed;
}

/** What the serving generation does with the saved change, from a fresh read. */
async function observeSettings(
  committed: Committed,
  operationId: string,
): Promise<IntegrationApplyReceipt> {
  const { integrationId } = committed;
  return withAdministrativeConfigurationRead({}, async (read) => {
    const snapshot = await integrationOwnershipSnapshot(integrationId, read);
    // The writer releases its lock when the process dies. A later change may
    // already be serving, and cannot prove that the interrupted one is active.
    let binding: ReturnType<typeof savedBindingExpectation> | undefined;
    if (committed.kind === "binding")
      binding = savedBindingExpectation(read, integrationId, committed.bindingRevision);
    else if (apiKeyedDigest("integration-settings", snapshot.resolved) !== committed.settingsDigest)
      throw new IntegrationConfigurationConflict();
    const config = Object.fromEntries(
      Object.entries(snapshot.resolved).map(([key, entry]) => [key, entry.value]),
    );
    const live = inspectIntegrationRuntime(integrationId),
      loaded = getIntegration(integrationId);
    const base = {
      operationId,
      integrationId,
      desiredRevision: binding?.desiredRevision ?? snapshot.revision,
      database: "retained" as const,
    };
    // A binding is active only if every requirement is served by the provider
    // the saved bindings resolve to now, automatic choices included.
    if (
      live &&
      live.configRevision === integrationConfigRevision(config) &&
      (!binding ||
        (binding.explicitMatches &&
          canonicalJson(loaded?.resolvedServices ?? {}) === canonicalJson(binding.expected)))
    )
      return { ...base, runtime: "applied", runtimeGenerationId: live.generationId };
    if (
      loaded &&
      !loaded.enabled &&
      (config.enabled === false || HELD_BACK.has(loaded.loadState ?? ""))
    )
      return {
        ...base,
        runtime: "pending",
        runtimeGenerationId: null,
        reason: "integration_disabled",
      };
    return {
      ...base,
      runtime: "failed",
      runtimeGenerationId: live?.generationId ?? null,
      reason: "reload_failed",
    };
  });
}

/** A temporary failure after commit must leave the job open for observation.
 * Retrying never starts another integration or repeats the save. */
async function observeAndRecord(
  writer: AdministrativeConfigurationWriter,
  ctx: JobContext,
  committed: Committed,
): Promise<IntegrationApplyReceipt> {
  try {
    const application = await observeSettings(committed, writer.operationKey);
    if (committed.kind === "binding")
      await withConfigurationWriteTransaction(writer, (tx) =>
        recordBindingObservation(tx, ctx.jobId, application),
      );
    return application;
  } catch (error) {
    if (
      error instanceof IntegrationConfigurationConflict ||
      error instanceof IntegrationBindingConflict
    )
      throw error;
    throw new JobObservationPending("recovery_required");
  }
}

async function conclude(
  ctx: JobContext,
  kind: Intent["kind"],
  result: IntegrationSettingsResult,
): Promise<IntegrationSettingsResult> {
  await ctx.checkpoint({ ...ctx.checkpointResult, ...integrationSettingsJobResult(kind, result) });
  return result;
}

function reloadSummary() {
  const all = getAllIntegrations();
  return {
    message: "Integrations reloaded",
    reloaded: all.length,
    enabled: all.filter((integration) => integration.enabled).length,
  };
}

export async function runIntegrationSettingsChange(
  ctx: JobContext,
  intent: Intent,
): Promise<IntegrationSettingsResult> {
  let change: { overlay: Overlay } | { binding: IntegrationBindingInput };
  if (intent.kind === "binding") {
    const { integrationId, capability, serviceId, expectedServiceId, expectedRevision } = intent;
    change = {
      binding: { integrationId, capability, serviceId, expectedServiceId, expectedRevision },
    };
  } else
    try {
      change = { overlay: settingsOverlay(intent) };
    } catch {
      // A validation message can quote the value; the job keeps none of it.
      throw Error("Invalid integration settings change");
    }
  const progress: Staging = {
    version: 1,
    integrationId: intent.integrationId,
    kind: intent.kind,
    phase: "staging",
  };
  // Setup code, and the timers it starts, run outside the writer's scope; only
  // the save goes back into it.
  const outsideWriter = AsyncResource.bind(<T>(run: () => Promise<T>) => run());
  await ctx.checkpoint({ ...ctx.checkpointResult, _integrationSettings: progress });
  return withAdministrativeConfigurationJob(ctx, () =>
    withAdministrativeConfigurationWriter(
      {
        actorId: intent.actorId,
        operationKey: intent.operationKey,
        integrationIds: [intent.integrationId],
        signal: ctx.signal,
      },
      async (writer) => {
        const staged = await stageSettings(intent.integrationId, change, ctx.signal);
        const save = AsyncResource.bind((generation: StagedIntegrationGeneration) =>
          saveStagedSettings(writer, ctx, progress, staged, generation, intent),
        );
        let saving = false,
          committed = undefined as Committed | undefined,
          reload: Awaited<ReturnType<typeof reloadIntegrations>> | undefined;
        try {
          reload = await outsideWriter(() =>
            withAdministrativeConfigurationReadScope(staged.proposed, () =>
              reloadIntegrations(staged.proposed, async (generation) => {
                saving = true;
                committed = await save(generation);
              }),
            ),
          );
        } catch (error) {
          if (!committed) {
            const failure = (error as { failure?: unknown })?.failure;
            if (error instanceof IntegrationBindingConflict) throw error;
            if (failure instanceof IntegrationBindingConflict) throw failure;
            if (
              error instanceof IntegrationConfigurationConflict ||
              failure instanceof IntegrationConfigurationConflict
            )
              throw new IntegrationConfigurationConflict();
            // Whether the rows were saved is read back from the job before anything is reported.
            if (error instanceof ConfigurationWriteCommitUnknown)
              throw new JobObservationPending("recovery_required");
            // A setup exception or a database error can contain the submitted value.
            intent.request.log.warn(
              { integrationId: intent.integrationId, phase: saving ? "save" : "stage" },
              "Integration settings could not be applied",
            );
            return conclude(ctx, intent.kind, { outcome: "not_applied" });
          }
        } finally {
          closeAdministrativeConfigurationRead(staged.proposed);
        }
        if (!committed) throw new JobObservationPending("recovery_required");
        await cacheInvalidation.settingsChanged();
        // A failure after the save may still have left the new generation serving.
        const application = await observeAndRecord(writer, ctx, committed);
        return conclude(
          ctx,
          intent.kind,
          application.runtime === "failed"
            ? { outcome: "saved", application }
            : { outcome: "applied", application, reload: reload ?? reloadSummary() },
        );
      },
    ),
  );
}

/**
 * Continues a job the API stopped running: its saved rows are only observed,
 * never set up again. Without the `committed` progress nothing was saved.
 */
export async function resumeIntegrationSettingsChange(
  ctx: JobContext,
  identity: { actorId: string; operationKey: string },
): Promise<Record<string, unknown>> {
  const progress = progressSchema.safeParse(ctx.checkpointResult?._integrationSettings);
  if (!progress.success && ctx.checkpointResult?._integrationSettings !== undefined)
    throw new JobObservationPending("recovery_required");
  const kind = progress.success ? progress.data.kind : "config";
  let result: IntegrationSettingsResult;
  const concluded = integrationSettingsResultSchema.safeParse(
    ctx.checkpointResult?.integrationSettings,
  );
  if (concluded.success) result = concluded.data;
  else if (!progress.success || progress.data.phase !== "committed")
    result = await conclude(ctx, kind, { outcome: "not_applied" });
  else {
    const committed = progress.data;
    await cacheInvalidation.settingsChanged();
    // Only a serving host can say whether it applies the saved settings.
    if (!isIntegrationHostInitialized()) throw new JobObservationPending("transport");
    result = await withAdministrativeConfigurationJob(ctx, () =>
      withAdministrativeConfigurationWriter(
        { ...identity, integrationIds: [committed.integrationId], signal: ctx.signal },
        async (writer) => {
          const application = await observeAndRecord(writer, ctx, committed).catch((error) => {
            if (error instanceof IntegrationConfigurationConflict)
              throw new AdminJobFailure(error.message, { errorCode: error.code });
            if (error instanceof IntegrationBindingConflict)
              throw new AdminJobFailure(INTEGRATION_BINDING_REPLACED, {
                integrationBindingConflict: error.code,
              });
            throw error;
          });
          return conclude(
            ctx,
            kind,
            application.runtime === "failed"
              ? { outcome: "saved", application }
              : { outcome: "applied", application, reload: reloadSummary() },
          );
        },
      ),
    );
  }
  const record = integrationSettingsJobResult(kind, result);
  if (result.outcome === "not_applied")
    throw new AdminJobFailure(
      kind === "binding" ? INTEGRATION_BINDING_NOT_APPLIED : INTEGRATION_SETTINGS_NOT_APPLIED,
      record,
    );
  if (result.outcome === "saved")
    throw new AdminJobFailure(
      kind === "binding" ? INTEGRATION_BINDING_NOT_ACTIVE : INTEGRATION_SETTINGS_NOT_ACTIVE,
      record,
    );
  return record;
}
