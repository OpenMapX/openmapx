import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ControlInstallation } from "../build-artifacts/control-records";
import { controlDigest } from "../build-artifacts/control-records";
import {
  beginControlEffect,
  retainAdmittedControlExecution,
  retainControlEffectReceipt,
  verifyControlEffectSettlement,
} from "../build-artifacts/execution-record";
import {
  type ArtifactTargetLease,
  acquireArtifactTargetLease,
  closeArtifactTargetLeaseHandle,
  releaseArtifactTargetLease,
  settleArtifactTargetLeaseChild,
} from "../build-artifacts/target-lease";
import { createControlRootOperationKey } from "../ops/control-root-key";
import { executionFingerprint } from "../ops/execution-identity";
import { parseCatalogPinSet } from "./generation";
import { catalogPinsDirectory, initializeCatalogPins, readCatalogPinSet } from "./store";
import type { CatalogPinSet } from "./types";

/** Recovery only: the host CLI selects a recovery kit's pins in an empty store. */
export async function initializeManagedCatalogPins(options: {
  rootDir: string;
  installation: ControlInstallation;
  restored: CatalogPinSet;
}) {
  if (options.installation.role !== "host-cli")
    throw Error("Catalogue recovery requires the host CLI");
  const current = readCatalogPinSet(options.rootDir);
  if (current) return current;
  const restored = parseCatalogPinSet(options.restored);
  const operation = { kind: "catalog-pins.initialize" },
    admittedAt = Date.now(),
    deadlineAt = admittedAt + 60000,
    hash = controlDigest(operation);
  const authority = await retainAdmittedControlExecution(options.installation, {
    execution: {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      deadlineAt,
      operationFingerprint: hash,
      fingerprint: executionFingerprint({
        kind: operation.kind,
        operationFingerprint: hash,
        deadlineAt,
      }),
    },
    operation,
    kind: operation.kind,
    admittedAt,
    requestedDeadlineAt: deadlineAt,
    serviceIds: ["motis"],
  });
  let lease: ArtifactTargetLease | undefined;
  try {
    lease = await acquireArtifactTargetLease({ serviceIds: ["motis"], owner: authority });
    await beginControlEffect(authority);
    const pins = await initializeCatalogPins(
      catalogPinsDirectory(join(options.rootDir, "infra/docker")),
      restored,
    );
    await retainControlEffectReceipt(authority, {
      outcome: "committed",
      publication: "committed",
      receipt: { kind: "catalog-pins-initialized", generationId: pins.generationId },
    });
    await settleArtifactTargetLeaseChild(
      lease,
      await verifyControlEffectSettlement(options.installation, authority.execution),
    );
    await releaseArtifactTargetLease(lease);
    lease = undefined;
    return pins;
  } finally {
    if (lease) closeArtifactTargetLeaseHandle(lease);
  }
}
