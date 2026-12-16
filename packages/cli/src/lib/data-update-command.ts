/** Concrete Full Update adapter for the host operator. */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import type { DataManagerTransport } from "@openmapx/core/data-manager-sdk";
import * as ops from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { renderComposeWithWriter } from "../commands/compose";
import {
  cliControlContext,
  pruneHostControlRecords,
  withHostDataControlContext,
} from "./control-context";
import { ensureCliCoordinatorReady } from "./coordinator-ready";
import { runOwnedDataStep } from "./data-execution";
import { DataUpdateFailure, runDataUpdate } from "./data-update";
import { cliAcquisitionOptions } from "./execution-deadline";
import { log } from "./output";
import { repoPaths } from "./paths";
import {
  assertBuildConsumersStopped,
  BuildConsumerCheckFailed,
  buildServices,
  planServiceBuilds,
  ServiceBuildExecutionError,
} from "./service-builds";

export async function runCliDataUpdate(options: {
  region?: string;
  countries: string[];
  failFast: boolean;
  transport: DataManagerTransport;
}): Promise<ops.DataWorkflowReceipt> {
  const paths = repoPaths();
  let context = cliControlContext(),
    installation: control.ControlInstallation | undefined;
  if (!context) {
    mkdirSync(join(paths.infraDir, "data"), { recursive: true });
    control.provisionControlDirectories(paths.infraDir);
    const registry = new services.ServiceRegistry({ rootDir: paths.root });
    await registry.load();
    const targets = registry
      .list()
      .map((s) => s.manifest.id)
      .sort();
    installation = control.openControlInstallation({
      infraDir: paths.infraDir,
      role: "host-cli",
      serviceIds: targets,
    });
    await pruneHostControlRecords(installation);
    const operation = {
        kind: "data.update" as const,
        ...(options.region ? { regionId: options.region } : {}),
        countryCodes: options.countries.map((country) => country.toUpperCase()),
        failFast: options.failFast,
      },
      admittedAt = Date.now(),
      deadlineAt = admittedAt + ops.opsExecutionBudget(operation.kind).processMs,
      operationFingerprint = control.hostDataCommandFingerprint(operation);
    const execution = {
      executor: "host-cli" as const,
      principal: "host-cli" as const,
      executionId: randomUUID(),
      operationKey: ops.createControlRootOperationKey({
        notAfter: deadlineAt,
        nonce: randomBytes(16),
      }),
      operationFingerprint,
      deadlineAt,
      fingerprint: ops.executionFingerprint({
        kind: operation.kind,
        operationFingerprint,
        deadlineAt,
      }),
    };
    try {
      const plan = control.planDataUpdate({
        infraDir: paths.infraDir,
        parent: execution,
        operation,
        serviceIds: targets,
        defaultRegion: process.env.OPENMAPX_REGION,
      });
      const authority = await control.retainAdmittedControlExecution(installation, {
        execution,
        operation,
        kind: operation.kind,
        admittedAt,
        requestedDeadlineAt: deadlineAt,
        serviceIds: targets,
        reservations: plan.dataChildren,
      });
      control.retainDataUpdatePlan(authority, plan);
      return await withHostDataControlContext(installation, authority, () =>
        runCliDataUpdate(options),
      );
    } finally {
      control.closeControlInstallation(installation);
    }
  }
  const { authority } = context,
    plan = control.readDataUpdatePlan(authority);
  const store = await services.openAdminDataWorkflow({
    dataRoot: join(paths.infraDir, "data"),
    operationKey: authority.execution.operationKey,
    fingerprint: authority.execution.fingerprint,
    authority,
  });
  if (store.read()) throw Error("Retained Full Update permits observation only");
  let lease: control.TargetLeaseAuthority | undefined = context.lease;
  let ordinaryFailure = false;
  const settle = async (receipt: ops.DataWorkflowReceipt, completed: boolean) => {
    // All three source jobs published before target acquisition. A refused
    // build is contained, never evidence that the whole update did nothing.
    await control.retainControlEffectReceipt(authority, {
      outcome: completed ? "committed" : "contained",
      publication: "committed",
      receipt: { kind: "ops-result", result: { completed, dataWorkflow: receipt } },
    });
    if (lease) {
      await control.settleArtifactTargetLeaseChild(
        lease,
        await control.verifyControlEffectSettlement(context.installation, authority.execution),
      );
      await releaseOwned(lease);
    }
  };
  try {
    const receipt = await runDataUpdate(
      {
        region: plan.region,
        countries: plan.countries,
        failFast: plan.operation.kind === "data.update" && plan.operation.failFast === true,
        execution: authority.execution,
        signal: cliAcquisitionOptions().signal,
      },
      {
        checkpoint: (receipt) => store.checkpoint(receipt),
        runDataStep: (phase, input) => {
          let last = "";
          return runOwnedDataStep(input, options.transport, phase, async (status) => {
            const message = `Full Update ${phase}: ${status.status}${status.progress === null ? "" : ` (${Math.round(status.progress * 100)}%)`}`;
            if (message !== last) {
              log.info(message);
              last = message;
            }
          });
        },
        async build(input) {
          control.assertDataUpdateSources(authority);
          try {
            const builds = await planServiceBuilds({ mode: "all" });
            await assertBuildConsumersStopped(builds.map((item) => item.id));
            if (!lease)
              lease = await control.acquireArtifactTargetLease({
                serviceIds: control.controlRegisteredServiceIds(context.installation),
                owner: authority,
                dataManager: options.transport,
                signal: cliAcquisitionOptions().signal,
              });
            const batch = (
              await buildServices({
                mode: "all",
                region: input.region,
                continueOnError: input.continueOnError,
              })
            ).serviceBatch;
            ordinaryFailure = batch.outcome !== "success";
            return batch;
          } catch (error) {
            if (error instanceof BuildConsumerCheckFailed) ordinaryFailure = true;
            if (error instanceof ServiceBuildExecutionError && !error.interrupted) {
              ordinaryFailure = true;
              return error.result.serviceBatch;
            }
            throw error;
          }
        },
        async prepare({ coordinatorMode }) {
          const finalizationLease = lease;
          if (!finalizationLease) throw Error("Full Update finalization lease required");
          control.assertDataUpdateSources(authority);
          return services.withConfigurationGenerationWriter(
            paths.infraDir,
            (writer) =>
              services.withVerifiedLifecycleOwnership(
                { writer, lease: finalizationLease, authority },
                async (ownership) => {
                  control.assertDataUpdateSources(authority);
                  if (
                    control.readGenerationHardlinkPlan(paths.infraDir, plan.revisionId).plan.length
                  ) {
                    const registry = new services.ServiceRegistry({ rootDir: paths.root });
                    await registry.load();
                    const selected = services.readAppliedServiceIds(
                      paths.infraDir,
                      registry.list(),
                      { ignoredIds: registry.retiredServiceIds() },
                    );
                    if (!selected?.has("data-manager"))
                      throw Error("Configuration coordinator must be enabled");
                    await ensureCliCoordinatorReady({
                      ownership,
                      transport: options.transport,
                      mode: coordinatorMode,
                    });
                  }
                  const rendered = await renderComposeWithWriter(
                    {
                      domain: plan.domain,
                      expectedCurrentRevisionId: plan.revisionId,
                      revisionId: plan.finalRevisionId,
                    },
                    writer,
                  );
                  const hardlinks = await control.applyGenerationLinks({
                    infraDir: paths.infraDir,
                    revisionId: rendered.revisionId,
                    transport: options.transport,
                    issuer: authority.execution,
                    leaseId: finalizationLease.leaseId,
                    signal: cliAcquisitionOptions().signal,
                  });
                  return { revisionId: rendered.revisionId, coordinatorMode, hardlinks };
                },
              ),
            cliAcquisitionOptions().signal,
          );
        },
      },
    );
    await settle(receipt, true);
    return receipt;
  } catch (error) {
    if (error instanceof DataUpdateFailure) {
      if (
        ordinaryFailure &&
        (error.receipt.phase === "build" ||
          (error.receipt.phase === "link" && error.receipt.revisionId))
      )
        await settle(error.receipt, false);
      throw error;
    }
    throw new DataUpdateFailure(
      store.read() ?? {
        version: 1,
        phase: "osm",
        children: [],
        completedBuildIds: [],
        failedBuildIds: [],
        skippedBuildIds: [],
      },
      error,
    );
  } finally {
    if (lease && !context.lease) control.closeArtifactTargetLeaseHandle(lease);
  }
}

async function releaseOwned(lease: control.TargetLeaseAuthority) {
  if (lease.mode !== "owner") throw Error("Original host Full Update root required");
  await control.releaseArtifactTargetLease(lease);
}
