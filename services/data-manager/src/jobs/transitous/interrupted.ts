import {
  publishCatalogPinSet,
  readCatalogPins,
  readCatalogProposal,
  readCatalogValidation,
} from "@openmapx/core/catalog-pins";
import type { DataExecutionInput } from "@openmapx/core/data-manager-contracts";
import type { DataExecutionContext } from "../execution/runtime.js";
import { activationMatchesValidation } from "./catalog-validation-current.js";
import { catalogPinsDir } from "./internal.js";
import { settleFeedProxy } from "./proxy-transaction.js";
import { cancelAndSettleRetainedTransitousScripts } from "./script-runner.js";
import { readMotisSlotState, settleMotisSlots } from "./slot-state.js";

/**
 * Settles what a transit job whose worker is gone left in other containers:
 * the slots MOTIS serves and imports, the routes of the feed proxy, its
 * scripts on the runner, and an activation that stopped between its data and
 * its pins. Throws while MOTIS or the runner has not confirmed the end. A
 * feed-proxy reload needs no confirmation: the proxy only ever loads the
 * configuration that is on disk, and a later job's request replaces an
 * unanswered one.
 */
export async function settleInterruptedTransit(
  context: DataExecutionContext,
  input: DataExecutionInput,
): Promise<void> {
  if (!["transit-sync", "catalog.validate", "catalog.activate"].includes(input.kind)) return;
  // The slots and their routes first: MOTIS returns to the recorded data also while the runner is away.
  const unconfirmed = settleMotisSlots(context.dataRoot);
  settleFeedProxy(context.dataRoot);
  if ((await cancelAndSettleRetainedTransitousScripts(context)) === "pending")
    throw Error("Waiting for transitous-runner to confirm that the scripts of this job ended");
  if (unconfirmed.length)
    throw Error(
      `Waiting for ${unconfirmed.map((role) => (role === "live" ? "motis" : "motis-staging")).join(" and ")} to confirm the end of its work on the data of this job`,
    );
  if (input.kind === "catalog.activate") await selectActivatedPins(context, input);
}

/**
 * Selects the pins of an activation that ended after the slot record named its
 * data, which an activation does last before it selects them. A validated
 * dataset's epoch is the id of its validation. An activation that names another
 * proposal or older pins than its validation changed nothing: the data it finds
 * live is from an earlier one.
 */
async function selectActivatedPins(
  context: DataExecutionContext,
  input: Extract<DataExecutionInput, { kind: "catalog.activate" }>,
): Promise<void> {
  if (readMotisSlotState(context.dataRoot)?.datasetEpoch !== input.validationId) return;
  try {
    const pinsDir = catalogPinsDir(),
      proposal = readCatalogProposal({ pinsDir, proposalId: input.proposalId }),
      validation = readValidation(context, input);
    if (
      proposal &&
      validation &&
      activationMatchesValidation(input, validation, proposal, readCatalogPins(pinsDir))
    )
      await publishCatalogPinSet({
        pinsDir,
        pins: proposal.pins,
        expectedGenerationId: input.expectedGenerationId,
      });
  } catch (cause) {
    throw Error(
      `The transit data of this activation is live, but its catalog pins could not be selected: ${(cause as Error).message}`,
      { cause },
    );
  }
}
/** The validation an activation names, or null when its proposal has none by this id. */
function readValidation(
  { installation }: DataExecutionContext,
  { proposalId, validationId }: { proposalId: string; validationId: string },
) {
  try {
    return readCatalogValidation(installation, proposalId, validationId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
