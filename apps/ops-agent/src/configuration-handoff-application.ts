/** The configuration helper's Docker effects: it replaces each handoff target
 * with the generation the maintenance committed and checks the result. Only
 * Docker process I/O is replaceable in tests. A release is applied by the
 * candidate's release helper, never by this one. */
import { join } from "node:path";
import type { ControlInstallation } from "@openmapx/core/build-artifacts";
import { canonicalJson } from "@openmapx/core/ops";
import { repoPaths, services } from "@openmapx/core/server";
import { composeImageNeeds } from "./compose-images";
import {
  awaitAppliedContainerHealth,
  inspectMaintenanceDockerRuntime,
} from "./configuration-maintenance-docker-inspection";
import {
  type DockerRuntimeOptions,
  imagePullEnvironment,
  imagePullRunner,
  runContainedProcess,
} from "./docker-runtime";
import type { HandoffHelperHost } from "./handoff-helper";
import { type MaintenanceFile, readMaintenance } from "./maintenance";
import { createOwnedServiceResolver } from "./owned-services";
import { createTrustedConfigurationAuthorityLoader } from "./trusted-configuration-authority";

/** The handoff step's operation in the plan. */
function handoffOperation(file: MaintenanceFile) {
  const step = file.plan.steps.find((value) => value.phase === "maintenance-handoff");
  if (step?.operation.kind !== "configurationHandoff.prepare")
    throw Error("Maintenance has no handoff step");
  return step.operation;
}

export async function createConfigurationHandoffHost(input: {
  installation: ControlInstallation;
  rootDir: string;
  execFile?: DockerRuntimeOptions["execFile"];
}): Promise<HandoffHelperHost> {
  const execFile = input.execFile ?? runContainedProcess,
    stack = repoPaths(input.rootDir);
  if (stack.infraDir !== join(input.rootDir, "infra/docker"))
    throw Error("Configuration helper checkout required");
  const capture = await services.captureReleaseServiceAuthority(input.rootDir),
    loadAuthority = createTrustedConfigurationAuthorityLoader({
      rootDir: input.rootDir,
      builtInServices: capture.services,
      builtInAuthorityDigest: capture.digest,
    }),
    owned = createOwnedServiceResolver({ stack, execFile, loadAuthority });
  /** The maintenance still applies the generation this helper replaces services
   * with, and has not recorded the handoff's outcome. */
  const current = (file: MaintenanceFile) => {
    const now = readMaintenance(input.installation, file.record.maintenanceId);
    if (
      now.record.state !== "applying" ||
      now.record.generation !== "committed" ||
      now.record.handoff?.handoffId !== file.record.handoff?.handoffId ||
      now.record.steps.at(-1)?.state !== "attempted"
    )
      throw Error("Configuration maintenance is no longer applying");
    return now;
  };
  const inspectTarget = async (id: string, signal: AbortSignal) =>
    (await owned.inspectOwnedServices(signal)).find((value) => value.serviceId === id);
  return {
    async replace(file, id, beforeEffect, signal) {
      const operation = handoffOperation(file),
        deadlineAt = file.plan.prepare.deadlineAt;
      if ((await loadAuthority()).revisionId !== file.plan.sourceAuthorityRevision)
        throw Error("Configuration helper authority changed");
      const target = await inspectTarget(id, signal),
        original = file.originalContainers.find((value) => value.serviceId === id);
      if (
        !target ||
        !original ||
        target.containerId !== original.containerId ||
        target.state !== "running" ||
        target.provenance.imageId !== operation.expectedImageIdentities[id]
      )
        throw Error("Configuration helper target changed");
      const args = await services.withConfigurationGenerationWriter(
        stack.infraDir,
        async () => {
          current(file);
          if (
            (await loadAuthority()).revisionId !== file.plan.sourceAuthorityRevision ||
            services.currentConfigurationGeneration(stack.infraDir) !==
              operation.expectedCurrentRevisionId
          )
            throw Error("Configuration helper generation changed");
          const fresh = await inspectTarget(id, signal);
          if (!fresh || canonicalJson(fresh) !== canonicalJson(target))
            throw Error("Configuration helper target raced");
          const args = [
            ...services.stackComposeArgs(stack),
            "up",
            "-d",
            "--force-recreate",
            "--no-deps",
            id,
          ];
          await services.ensureImages(composeImageNeeds(args, (await loadAuthority()).services), {
            infraDir: stack.infraDir,
            env: imagePullEnvironment(),
            signal,
            run: imagePullRunner({ execFile, signal, timeoutMs: () => deadlineAt - Date.now() }),
          });
          current(file);
          if (
            (await loadAuthority()).revisionId !== file.plan.sourceAuthorityRevision ||
            services.currentConfigurationGeneration(stack.infraDir) !==
              operation.expectedCurrentRevisionId
          )
            throw Error("Configuration helper generation changed while ensuring images");
          // The progress records the attempt before Compose replaces the container.
          beforeEffect();
          return args;
        },
        signal,
      );
      await execFile("docker", args, {
        signal,
        timeout: Math.max(1, deadlineAt - Date.now()),
        maxBuffer: 1024 * 1024,
        env: services.composeEnvironment(),
      });
      // A recreated service with a healthcheck reports `starting` at first;
      // the readiness check below refuses it until it is healthy.
      const applied = (await owned.inspectOwnedServices(signal)).find(
        (value) => value.serviceId === id,
      );
      if (applied)
        await awaitAppliedContainerHealth({
          containerId: applied.containerId,
          execFile,
          signal,
          deadlineAt,
        });
      const containers = await owned.inspectOwnedServices(signal);
      await inspectMaintenanceDockerRuntime({
        stack,
        execFile,
        owner: current(file),
        containers,
        signal,
        handoffTargetId: id,
      });
      const observed = containers.find((value) => value.serviceId === id);
      if (!observed) throw Error("Applied helper container unavailable");
      return observed.containerId;
    },
    async verifyAll(file, signal) {
      await inspectMaintenanceDockerRuntime({
        stack,
        execFile,
        owner: current(file),
        containers: await owned.inspectOwnedServices(signal),
        signal,
      });
    },
  };
}
