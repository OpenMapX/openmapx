/** Activate exactly one reviewed candidate, then select its pins. */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { assertDataManagerTerminal, controlDigest } from "@openmapx/core/build-artifacts";
import {
  publishCatalogPinSet,
  readCatalogPins,
  readCatalogProposal,
  readCatalogValidation,
  readCurrentCatalogValidation,
  sameCatalogRuntimeInputs,
  scopeCatalogRuntimeInputs,
} from "@openmapx/core/catalog-pins";
import type { DataExecutionResult } from "@openmapx/core/data-manager-contracts";
import { AnchoredDirectory } from "../../../../../packages/core/src/build-artifacts/filesystem";
import { asJobLogger, jobChildLogger } from "../../logger.js";
import type { StateStore } from "../../state.js";
import { dataExecutionDiagnostic } from "../execution/diagnostics.js";
import type { DataExecutionContext } from "../execution/runtime.js";
import { DataPublicationUnknown, publishDataChange } from "../execution/worker-scope.js";
import { CANDIDATE_MANIFEST_FILENAME, verifyCandidateManifestAsync } from "./candidate.js";
import { inspectCatalogRuntimeInputs } from "./catalog-inputs.js";
import { catalogPinsDir } from "./internal.js";
import { run as checkHealth } from "./motis-health.js";
import { run as startImport } from "./motis-import.js";
import type { MotisOperationsPolicy } from "./operations-profile.js";
import { stopTransitStaging } from "./owned-ops.js";
import { makePersistingOnStageComplete } from "./persistence.js";
import { buildJobContext } from "./pipeline.js";
import { run as promote } from "./promote.js";
import { rollbackProxyTransaction, run as stageProxy } from "./proxy-transaction.js";
import { readMotisSlotState } from "./slot-state.js";
export async function runCatalogActivation(options: {
  context: DataExecutionContext;
  dataDir: string;
  store: StateStore;
  operationsPolicy: MotisOperationsPolicy;
}): Promise<Extract<DataExecutionResult, { kind: "catalog.activate" }>> {
  const { context, dataDir } = options,
    record = await context.record();
  if (record.input.kind !== "catalog.activate" || !record.input.acknowledgeLicenseChanges)
    throw Error("Acknowledge the complete catalog diff before activation");
  const input = record.input,
    validation = readCatalogValidation(context.installation, input.proposalId, input.validationId),
    passed = validation.validation;
  if (
    passed.status !== "passed" ||
    Date.now() >= Date.parse(passed.expiresAt) ||
    Date.parse(passed.completedAt) > Date.now() ||
    Date.parse(passed.expiresAt) > Date.parse(passed.completedAt) + 86400000
  )
    throw Error("Catalog validation is failed or expired");
  const currentValidation = readCurrentCatalogValidation(context.installation);
  if (
    currentValidation?.selected?.proposalId !== input.proposalId ||
    currentValidation.selected.validationId !== input.validationId ||
    currentValidation.selected.validationDigest !== controlDigest(validation)
  )
    throw Error("Validation was invalidated before slot reuse; validate again");
  const validated = await context.store.lookup(validation.sourceExecution.operationKey),
    terminal = validated
      ? assertDataManagerTerminal(validation.sourceExecution, validated.status)
      : null;
  if (
    !terminal ||
    terminal.status !== "succeeded" ||
    terminal.result?.kind !== "catalog.validate" ||
    terminal.result.status !== "passed" ||
    terminal.result.validationId !== input.validationId
  )
    throw Error("Original successful validation completion required");
  const pinsDir = catalogPinsDir(),
    proposal = readCatalogProposal({ pinsDir, proposalId: input.proposalId });
  if (
    !proposal ||
    controlDigest(proposal) !== validation.proposalDigest ||
    proposal.pins.generationId !== passed.pinDigest ||
    proposal.diffDigest !== input.diffDigest ||
    proposal.baseGenerationId !== input.expectedGenerationId ||
    (readCatalogPins(pinsDir)?.generationId ?? null) !== input.expectedGenerationId ||
    !sameCatalogRuntimeInputs(
      validation.runtimeInputs,
      scopeCatalogRuntimeInputs(
        await inspectCatalogRuntimeInputs({
          dataDir,
          policy: options.operationsPolicy,
          pins: proposal.pins,
          signal: context.signal,
        }),
        passed.countries,
      ),
    )
  )
    throw Error("Catalog validation inputs changed; validate again");
  const initial = readMotisSlotState(dataDir);
  if (!initial || initial.activeSlot === passed.slot)
    throw Error("Validated inactive slot is no longer available");
  const logger = asJobLogger(
    jobChildLogger({ job: "catalog.activate", jobId: context.execution.executionId }),
  );
  const ctx = await publishDataChange(() =>
    buildJobContext({
      dataDir,
      store: options.store,
      countries: passed.countries,
      source: options.operationsPolicy.acquisition,
      operationsPolicy: { ...options.operationsPolicy, countries: passed.countries },
      jobId: context.execution.executionId,
      executionContext: context,
      abortSignal: context.signal,
      logger,
      onStageComplete: async (stage) => {
        await makePersistingOnStageComplete(
          context.sql,
          context.execution.executionId,
          logger,
        )(stage);
        const diagnostic = dataExecutionDiagnostic(stage.message ?? stage.stage);
        await context.checkpoint({
          diagnostics: {
            tail: [{ stream: "stdout", message: diagnostic.message }],
            truncated: diagnostic.truncated,
          },
        });
      },
    }),
  );
  const manifest = await verifyCandidateManifestAsync(ctx.motisStagingDataDir, context.signal),
    directory = new AnchoredDirectory(realpathSync(ctx.motisStagingDataDir));
  try {
    if (
      manifest.epoch !== passed.epoch ||
      createHash("sha256")
        .update(directory.read(CANDIDATE_MANIFEST_FILENAME, 32 * 1024 * 1024, false))
        .digest("hex") !== passed.manifestHash
    )
      throw Error("Validated candidate was replaced");
  } finally {
    directory.close();
  }
  ctx.state.catalogPins = proposal.pins;
  ctx.state.transitousLock = proposal.pins.transitous;
  try {
    const proxy = await stageProxy(ctx);
    await ctx.onStageComplete(proxy);
    await context.checkpoint({ progress: 0.2 });
    if (proxy.status !== "succeeded") throw Error("Candidate proxy preparation failed");
    const started = await startImport(ctx);
    await ctx.onStageComplete(started);
    if (started.status !== "succeeded") throw Error("Validated candidate could not be started");
    const health = await checkHealth(ctx);
    await ctx.onStageComplete(health);
    await context.checkpoint({ progress: 0.5 });
    if (health.status !== "succeeded")
      throw Error("Validated candidate no longer passes staging probes");
    const result = await promote(ctx);
    await ctx.onStageComplete(result);
    await context.checkpoint({ progress: 0.8 });
    if (result.status !== "succeeded") throw Error("Candidate promotion did not complete");
  } catch (error) {
    if (error instanceof DataPublicationUnknown) throw error;
    await context.assertForward();
    await rollbackProxyTransaction(ctx);
    await stopTransitStaging(ctx);
    const current = readMotisSlotState(dataDir);
    if (
      current?.activeSlot !== initial.activeSlot ||
      current?.datasetEpoch !== initial.datasetEpoch
    )
      throw Error("The active MOTIS slot changed during a failed activation");
    return {
      kind: input.kind,
      proposalId: input.proposalId,
      validationId: input.validationId,
      outcome: "not_activated",
      generationId: input.expectedGenerationId,
      reason:
        "Candidate probes or promotion failed; the previous active slot and catalog pins remain selected.",
    };
  }
  // From here the dataset is active. A failed pin publication leaves its
  // outcome unknown and the execution fenced, never reported as rolled back.
  const committed = await publishDataChange(() =>
    publishCatalogPinSet({
      pinsDir,
      pins: proposal.pins,
      expectedGenerationId: input.expectedGenerationId,
      beforeCommit: () => context.assertForward(),
    }),
  );
  return {
    kind: input.kind,
    proposalId: input.proposalId,
    validationId: input.validationId,
    outcome: "activated",
    generationId: committed.generationId,
    reason: null,
  };
}
