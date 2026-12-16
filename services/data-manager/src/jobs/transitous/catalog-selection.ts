/** A proposal becomes a pipeline input only through its actual admitted owner. */
import { assertControlExecutionForward, controlDigest } from "@openmapx/core/build-artifacts";
import {
  type CatalogProposal,
  type CatalogRuntimeInputs,
  parseCatalogPinSet,
  readCatalogPins,
  readCatalogProposal,
} from "@openmapx/core/catalog-pins";
import type { DataExecutionContext } from "../execution/runtime.js";
import { dataExecutionInputFingerprint } from "../execution/store.js";
import { inspectCatalogRuntimeInputs } from "./catalog-inputs.js";
import { catalogPinsDir } from "./internal.js";
import type { MotisOperationsPolicy } from "./operations-profile.js";
import type { JobContext } from "./types.js";

declare const selectionBrand: unique symbol;
export type ReviewedCatalogSelection = Readonly<{
  proposalId: string;
  catalogRevisionId: string;
  [selectionBrand]: true;
}>;
const selections = new WeakMap<
  object,
  { context: DataExecutionContext; proposal: CatalogProposal; runtimeInputs: CatalogRuntimeInputs }
>();
export async function loadOwnedCatalogSelection(
  context: DataExecutionContext,
  proposalId: string,
  inputs: { dataDir: string; policy: MotisOperationsPolicy },
): Promise<ReviewedCatalogSelection> {
  const owner = context.authority,
    record = await context.record();
  await assertControlExecutionForward(context.authority);
  await context.assertForward();
  if (
    owner.kind !== "catalog.validate" ||
    record.input.kind !== "catalog.validate" ||
    record.input.proposalId !== proposalId ||
    dataExecutionInputFingerprint(record.input) !== owner.execution.operationFingerprint ||
    controlDigest(owner.execution) !== controlDigest(context.execution)
  )
    throw Error("Original catalog validation execution required");
  const pinsDir = catalogPinsDir(),
    proposal = readCatalogProposal({ pinsDir, proposalId });
  if (!proposal) throw Error("Catalog proposal is unavailable");
  if (proposal.baseGenerationId !== (readCatalogPins(pinsDir)?.generationId ?? null))
    throw Error("Catalog proposal base changed");
  const runtimeInputs = await inspectCatalogRuntimeInputs({
    ...inputs,
    pins: proposal.pins,
    signal: context.signal,
  });
  const handle = Object.freeze({
    proposalId,
    catalogRevisionId: proposal.pins.generationId,
  }) as ReviewedCatalogSelection;
  selections.set(handle, { context, proposal, runtimeInputs });
  return handle;
}
export async function selectedCatalogPins(ctx: JobContext) {
  const selected = ctx.reviewedCatalog && selections.get(ctx.reviewedCatalog);
  if (
    !selected ||
    selected.context !== ctx.executionContext ||
    selected.context.execution.executionId !== ctx.jobId
  )
    throw Error("Verified owned catalog proposal required");
  await assertControlExecutionForward(selected.context.authority);
  await selected.context.assertForward();
  return parseCatalogPinSet(structuredClone(selected.proposal.pins));
}

export async function ownedCatalogSelectionEvidence(
  handle: ReviewedCatalogSelection,
  context: DataExecutionContext,
) {
  const selected = selections.get(handle);
  if (!selected || selected.context !== context) throw Error("Original catalog selection required");
  await assertControlExecutionForward(context.authority);
  return {
    proposal: structuredClone(selected.proposal),
    runtimeInputs: structuredClone(selected.runtimeInputs),
  };
}
