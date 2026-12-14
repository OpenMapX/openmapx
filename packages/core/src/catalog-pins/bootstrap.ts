import { randomBytes, randomUUID } from "node:crypto";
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
import {
  initializeCatalogPinSet,
  preflightCatalogPinInitialization,
  readCatalogPinSet,
} from "./store";
import type { CatalogPinSet } from "./types";

/** Local startup/CLI bootstrap only: no HTTP operation, child edge or activation. */
export async function initializeManagedCatalogPins(options: {
  rootDir: string;
  installation: ControlInstallation;
  /** A validated recovery-kit selection takes precedence over checkout defaults. */
  restored?: CatalogPinSet;
}) {
  const role = options.installation.role;
  if (options.restored && role !== "host-cli")
    throw Error("Catalogue recovery requires the host CLI");
  const current = readCatalogPinSet(options.rootDir);
  if (current) return current;
  const restored = options.restored && parseCatalogPinSet(options.restored);
  if (!restored && !preflightCatalogPinInitialization(options.rootDir)) return null;
  if (role !== "ops-agent" && role !== "host-cli")
    throw Error("Catalog initialization is host-owned");
  const operation = { kind: "catalog-pins.initialize" },
    admittedAt = Date.now(),
    deadlineAt = admittedAt + 60000,
    hash = controlDigest(operation);
  const authority = await retainAdmittedControlExecution(options.installation, {
    execution: {
      executor: role,
      principal: role === "ops-agent" ? "api" : "host-cli",
      executionId: role === "ops-agent" ? `job1_${randomUUID().replaceAll("-", "")}` : randomUUID(),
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
    const pins = await initializeCatalogPinSet({ rootDir: options.rootDir, lease, restored });
    await retainControlEffectReceipt(authority, {
      outcome: "committed",
      publication: "committed",
      receipt: { kind: "catalog-pins-initialized", generationId: pins?.generationId ?? null },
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
