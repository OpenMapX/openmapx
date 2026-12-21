/** Concrete Full Update adapter for the host operator. */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  type DataManagerTransport,
  getDataUpdateFacts,
  unwrapDataManagerResponse,
} from "@openmapx/core/data-manager-sdk";
import * as ops from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { refreshSourceIdentity } from "@openmapx/hardlinks";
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
import { buildLinkTypes } from "./hardlinks";
import { log } from "./output";
import { repoPaths } from "./paths";
import {
  assertBuildConsumersStopped,
  BuildConsumerCheckFailed,
  buildServices,
  consumersBlockingBuild,
  planServiceBuilds,
  ServiceBuildExecutionError,
} from "./service-builds";
import { tileserverBasemapMode } from "./tile-mbtiles";

export function previewCliDataUpdate(options: { region?: string; countries?: string[] }) {
  const paths = repoPaths();
  const selected = control.previewDataUpdate(paths.infraDir, options);
  const files = (name: string) => {
    try {
      return readdirSync(join(paths.infraDir, "data", name), { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  if (
    (selected.enabled.includes("regol-server") ||
      (selected.linkStreets && selected.enabled.includes("nominatim"))) &&
    selected.region &&
    files("osm").some(
      (name) =>
        name.endsWith(".pbf") && name !== `${selected.region?.replaceAll("/", "-")}.osm.pbf`,
    )
  )
    throw Error(
      "Regional search requires one matching PBF. Resolve other extracts before updating.",
    );
  if (
    selected.builds.includes("otp") &&
    !selected.steps.includes("transit") &&
    !files("gtfs").some((name) => name.endsWith(".zip"))
  )
    throw Error("Prepare GTFS archives for OTP before updating.");
  if (
    selected.builds.includes("tileserver") &&
    tileserverBasemapMode(process.env) !== selected.basemap
  )
    throw Error(
      "TileServer basemap differs from applied configuration. Apply configuration first.",
    );
  return {
    ...selected,
    stopBeforeBuild: consumersBlockingBuild(selected.builds),
    ...(selected.steps.includes("transit")
      ? {
          transit:
            "Promotion restarts the live MOTIS server. Schedule downtime and pass --allow-transit-restart.",
          staging: selected.enabled.includes("motis-staging"),
        }
      : {}),
    serving: "Verify after preparation with openmapx check",
  };
}

export async function runCliDataUpdate(options: {
  region?: string;
  countries?: string[];
  allowTransitRestart?: boolean;
  failFast: boolean;
  transport: DataManagerTransport;
}): Promise<ops.DataWorkflowReceipt | { phase: "empty" }> {
  const paths = repoPaths();
  let context = cliControlContext(),
    installation: control.ControlInstallation | undefined;
  if (!context) {
    const selected = previewCliDataUpdate(options);
    if (!selected.steps.length) return { phase: "empty" };
    if (selected.steps.includes("transit") && !options.allowTransitRestart)
      throw Error(
        "MOTIS promotion can interrupt transit. Schedule downtime and pass --allow-transit-restart.",
      );
    if (selected.builds.length) {
      const builds = await planServiceBuilds({ mode: "explicit", serviceIds: selected.builds });
      await assertBuildConsumersStopped(builds.map((item) => item.id));
    }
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
        ...(selected.region ? { regionId: selected.region } : {}),
        countryCodes: selected.countries,
        selection: {
          revisionId: selected.revisionId,
          steps: selected.steps,
          builds: selected.builds,
        },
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
  if (plan.version !== 2) throw Error("Legacy Full Update permits observation only");
  const { steps, builds } = plan.operation.selection;
  const store = await services.openAdminDataWorkflow({
    dataRoot: join(paths.infraDir, "data"),
    operationKey: authority.execution.operationKey,
    fingerprint: authority.execution.fingerprint,
    authority,
  });
  if (store.read()) throw Error("Retained Full Update permits observation only");
  let lease: control.TargetLeaseAuthority | undefined = context.lease;
  let ordinaryFailure = false;
  const expectedSources: { osm?: string; fonts?: string } = {};
  async function checkStreetInput() {
    if (!steps.includes("osm")) return;
    if (!expectedSources.osm)
      throw Error(
        "Street acquisition has no source identity. Upgrade Data Manager before refreshing.",
      );
    const live = unwrapDataManagerResponse(
      await getDataUpdateFacts({
        transport: options.transport,
        signal: cliAcquisitionOptions().signal,
      }),
    );
    if (live.applied?.revisionId !== plan.revisionId || live.osmIdentity !== expectedSources.osm)
      throw Error("Street input or applied configuration changed during refresh");
  }
  const settle = async (receipt: ops.DataWorkflowReceipt, completed: boolean) => {
    // Selected source jobs published before target acquisition. A refused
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
        steps,
        buildIds: builds,
        revisionId: plan.revisionId,
        region: plan.region,
        countries: plan.countries,
        failFast: plan.operation.kind === "data.update" && plan.operation.failFast === true,
        execution: authority.execution,
        signal: cliAcquisitionOptions().signal,
      },
      {
        checkpoint: (receipt) => store.checkpoint(receipt),
        runDataStep: async (phase, input) => {
          if (phase === "transit") await checkStreetInput();
          control.assertDataUpdateSources(authority);
          let last = "";
          const terminal = await runOwnedDataStep(
            input,
            options.transport,
            phase,
            async (status) => {
              const message = `Full Update ${phase}: ${status.status}${status.progress === null ? "" : ` (${Math.round(status.progress * 100)}%)`}`;
              if (message !== last) {
                log.info(message);
                last = message;
              }
            },
          );
          const result = terminal.result;
          if (result?.kind === "download-osm" && result.sourceIdentity)
            expectedSources.osm = result.sourceIdentity;
          if (result?.kind === "download-fonts" && result.sourceIdentity)
            expectedSources.fonts = result.sourceIdentity;
          return terminal;
        },
        async acquire() {
          control.assertDataUpdateSources(authority);
          if (!lease)
            lease = await control.acquireArtifactTargetLease({
              serviceIds: control.controlRegisteredServiceIds(context.installation),
              owner: authority,
              dataManager: options.transport,
              signal: cliAcquisitionOptions().signal,
            });
        },
        async build(input) {
          control.assertDataUpdateSources(authority);
          try {
            await checkStreetInput();
            const batch = (
              await buildServices({
                mode: "explicit",
                serviceIds: builds,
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
                  const selection = control.previewDataUpdate(paths.infraDir, {
                    region: plan.region || undefined,
                    countries: plan.countries,
                  });
                  const refreshTypes = [
                    ...(steps.includes("osm") && selection.linkStreets ? ["osm-pbf" as const] : []),
                    ...(steps.includes("fonts") ? ["tile-fonts" as const] : []),
                    ...buildLinkTypes(builds),
                  ];
                  const targets = (revision: string) =>
                    control
                      .readGenerationHardlinkPlan(paths.infraDir, revision)
                      .plan.filter((entry) => refreshTypes.some((type) => type === entry.dataType));
                  const admitted = targets(plan.revisionId);
                  if (admitted.length) {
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
                  const rendered = !builds.length
                    ? { revisionId: plan.revisionId }
                    : await renderComposeWithWriter(
                        {
                          services: selection.roots,
                          domain: plan.domain,
                          expectedCurrentRevisionId: plan.revisionId,
                          revisionId: plan.finalRevisionId,
                        },
                        writer,
                      );
                  if (
                    ops.canonicalJson(targets(rendered.revisionId)) !== ops.canonicalJson(admitted)
                  )
                    throw Error(
                      "Refresh targets changed during preparation. Check the applied configuration.",
                    );
                  const hardlinks = await control.applyGenerationLinks({
                    expectedSources,
                    refreshTypes,
                    sourceIdentity: (entries) =>
                      refreshSourceIdentity(entries, join(paths.infraDir, "data")),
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
