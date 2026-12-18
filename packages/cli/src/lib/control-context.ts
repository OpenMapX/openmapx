import { AsyncLocalStorage } from "node:async_hooks";
import {
  assertArtifactTargetLeaseForward,
  assertControlExecutionForward,
  type BorrowedArtifactTargetLease,
  type ControlInstallation,
  type ExecutionHandle,
  pruneControlRecords,
} from "@openmapx/core/build-artifacts";

const contexts = new AsyncLocalStorage<{
  authority: ExecutionHandle;
  installation: ControlInstallation;
  lease?: BorrowedArtifactTargetLease;
}>();

/** Short-lived standalone commands prune their own finished control records.
 * Fixed children do not call this; their parent prunes. */
export async function pruneHostControlRecords(installation: ControlInstallation): Promise<void> {
  try {
    await pruneControlRecords(installation);
  } catch (error) {
    process.stderr.write(`Control record prune failed: ${String(error)}\n`);
  }
}
export function completeCliCommand(code = 0): never {
  process.exit(code);
}
export function cliControlContext() {
  return contexts.getStore();
}
export function withHostDataControlContext<T>(
  installation: ControlInstallation,
  authority: ExecutionHandle,
  run: () => Promise<T>,
): Promise<T> {
  if (contexts.getStore()) throw Error("Existing CLI control context");
  return contexts.run({ installation, authority }, run);
}

/** Restriction at actual host mutation boundaries; observation remains usable
 * after cancellation and cannot acquire authority through this helper. */
export async function assertCliControlForward(): Promise<void> {
  const context = contexts.getStore();
  if (!context) return;
  await assertControlExecutionForward(context.authority);
  if (context.lease) await assertArtifactTargetLeaseForward(context.lease);
}
