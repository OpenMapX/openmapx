/** The original transit owner detaches mutable build inputs from active/rollback generations. */
import { statfsSync } from "node:fs";
import {
  assertArtifactTargetLeaseExecution,
  assertArtifactTargetLeaseForward,
  controlDigest,
} from "@openmapx/core/build-artifacts";
import { isolateArtifactHardlinks } from "../../../../../packages/core/src/build-artifacts/copy-tree";
import { AnchoredDirectory } from "../../../../../packages/core/src/build-artifacts/filesystem";
import { ownedLease } from "../execution/owned-lease";
import type { DataExecutionContext } from "../execution/runtime";
import { dataExecutionWorkerContext, publishDataChange } from "../execution/worker-scope";
import { availableTransitBytes, producerLimits } from "./producer-capacity";

export async function isolateOwnedTransitProducer(
  context: DataExecutionContext,
  minimumFreeBytes: number,
): Promise<void> {
  if (dataExecutionWorkerContext() !== context) throw Error("Original transit worker required");
  await context.assertForward();
  const owner = context.authority,
    record = await context.record();
  await assertArtifactTargetLeaseForward(ownedLease(context));
  await assertArtifactTargetLeaseExecution(ownedLease(context), context.execution);
  if (
    owner.installation.installation.role !== "data-manager" ||
    !["transit-sync", "catalog.validate"].includes(owner.kind) ||
    controlDigest(record.execution) !== controlDigest(owner.execution) ||
    controlDigest(record.input) !== owner.execution.operationFingerprint ||
    ownedLease(context).mode !== "owner" ||
    !["motis", "motis-staging", "motis-feed-proxy"].every((id) =>
      ownedLease(context).serviceIds.includes(id),
    )
  )
    throw Error("Original complete transit target owner required");
  const data = new AnchoredDirectory(owner.installation.dataRoot, undefined, "shared-data");
  let producer: AnchoredDirectory | undefined;
  try {
    try {
      producer = data.directory("gtfs");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const source = producer;
    await publishDataChange(() =>
      isolateArtifactHardlinks({
        source,
        minimumFreeBytes,
        signal: context.signal,
        ...producerLimits,
        availableBytes: availableTransitBytes(statfsSync(source.anchor)),
      }),
    );
    // A canceled copy has settled and only identical producer bytes were published.
    // Record that containment before the original cancellation stops the pipeline.
    await context.assertForward();
  } finally {
    producer?.close();
    data.close();
  }
}
