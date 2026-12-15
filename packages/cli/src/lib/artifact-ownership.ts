/** Standalone host-CLI roots for the two fixed artifact operations. */
import { randomBytes, randomUUID } from "node:crypto";
import * as control from "@openmapx/core/build-artifacts";
import type {
  ArtifactExportOperation,
  ArtifactImportOperation,
  ArtifactPublicationResult,
} from "@openmapx/core/ops";
import {
  artifactExportOperationSchema,
  artifactImportOperationSchema,
  createControlRootOperationKey,
  executionFingerprint,
  opsExecutionBudget,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { cliControlContext, pruneHostControlRecords } from "./control-context";
import { cliAcquisitionOptions, cliProcessOptions } from "./execution-deadline";
import { repoPaths } from "./paths";

export async function openCliArtifactOwner(
  operation: ArtifactImportOperation | ArtifactExportOperation,
  rootDir?: string,
) {
  if (cliControlContext())
    throw Error("Artifact transfers require their standalone original host owner");
  const paths = repoPaths(rootDir),
    registry = new services.ServiceRegistry({ rootDir: paths.root });
  await registry.load();
  const targets = registry
    .list()
    .map((service) => service.manifest.id)
    .sort();
  control.provisionControlDirectories(paths.infraDir);
  const installation = control.openControlInstallation({
    infraDir: paths.infraDir,
    role: "host-cli",
    serviceIds: targets,
  });
  let lease: control.TargetLeaseAuthority | undefined;
  try {
    await pruneHostControlRecords(installation);
    const admittedAt = Date.now(),
      budget =
        cliProcessOptions(opsExecutionBudget(operation.kind).processMs).timeout ??
        opsExecutionBudget(operation.kind).processMs,
      deadlineAt = admittedAt + budget,
      operationFingerprint = control.controlDigest(
        operation.kind === "artifactTransfer.import"
          ? artifactImportOperationSchema.parse(operation)
          : artifactExportOperationSchema.parse(operation),
      ),
      execution = {
        executor: "host-cli" as const,
        principal: "host-cli" as const,
        executionId: randomUUID(),
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: randomBytes(16),
        }),
        operationFingerprint,
        deadlineAt,
        fingerprint: executionFingerprint({
          kind: operation.kind,
          operationFingerprint,
          deadlineAt,
        }),
      };
    const cliSignal = cliAcquisitionOptions().signal;
    const signal = AbortSignal.any([
      AbortSignal.timeout(budget),
      ...(cliSignal ? [cliSignal] : []),
    ]);
    // An import into the current generation applies that generation's plan
    // once its files are committed.
    const hardlinks =
      operation.kind === "artifactTransfer.import" && operation.expectedCurrentRevisionId
        ? {
            revisionId: operation.expectedCurrentRevisionId,
            plan: control.readGenerationHardlinkPlan(
              paths.infraDir,
              operation.expectedCurrentRevisionId,
            ).plan,
          }
        : undefined;
    const authority = await control.retainAdmittedControlExecution(installation, {
      execution,
      operation,
      kind: operation.kind,
      admittedAt,
      requestedDeadlineAt: deadlineAt,
      serviceIds: targets,
    });
    lease = await control.acquireArtifactTargetLease({
      serviceIds: targets,
      owner: authority,
      signal,
    });
    return { paths, authority, installation, lease, signal, hardlinks };
  } catch (error) {
    if (lease) control.closeArtifactTargetLeaseHandle(lease);
    control.closeControlInstallation(installation);
    throw error;
  }
}
/** Export reads managed targets; it publishes no managed files. The fixed
 * caller invokes this only after its external output stream has completed. */
export async function settleCliReadOnlyExport(owner: CliArtifactOwner) {
  if (owner.authority.kind !== "artifactTransfer.export")
    throw Error("Original read-only export required");
  await control.retainControlEffectReceipt(owner.authority, {
    outcome: "failed_without_effect",
    publication: "not_started",
    receipt: { kind: "not-started" },
  });
  await control.settleArtifactTargetLeaseChild(
    owner.lease,
    await control.verifyControlEffectSettlement(owner.installation, owner.authority.execution),
  );
  await control.releaseArtifactTargetLease(owner.lease);
}
export type CliArtifactOwner = Awaited<ReturnType<typeof openCliArtifactOwner>>;
export async function settleCliArtifactOwner(
  owner: CliArtifactOwner,
  result: ArtifactPublicationResult,
) {
  const notCommitted = "outcome" in result && result.outcome === "not_committed";
  await control.retainControlEffectReceipt(owner.authority, {
    outcome: notCommitted ? "contained" : "committed",
    publication: notCommitted ? "not_started" : "committed",
    receipt: { kind: "ops-result", result },
  });
  await control.settleArtifactTargetLeaseChild(
    owner.lease,
    await control.verifyControlEffectSettlement(owner.installation, owner.authority.execution),
  );
  await control.releaseArtifactTargetLease(owner.lease);
}
export function closeCliArtifactOwner(owner: CliArtifactOwner) {
  control.closeArtifactTargetLeaseHandle(owner.lease);
  control.closeControlInstallation(owner.installation);
}
