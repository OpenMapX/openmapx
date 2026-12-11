/** Image pulls from the images the configuration names, with no generation
 * publication, container lifecycle or target lease. A coordinator update pulls
 * data-manager's image first; its maintenance commits the image the pull
 * reports into the generation, and its recreate is checked against it. */
import { readFileSync } from "node:fs";
import {
  assertControlExecutionForward,
  assertCoordinatorPullLeaseCompatibility,
  beginControlEffect,
  retainConfigurationPreEffectRefusal,
  verifyConfigurationSourceWitness,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  coordinatorLifecycleMetadataSchema,
  type PreparedConfigurationRecord,
  type ProcessDiagnostics,
  servicePullResultSchema,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  type ConfigurationCandidateSource,
  readConfigurationCandidate,
} from "./configuration-candidate-source";
import { assertConfigurationCoordinatorReady } from "./configuration-hardlinks-runtime";
import {
  type DockerRuntimeOptions,
  imagePullEnvironment,
  imagePullRunner,
  runContainedProcess,
} from "./docker-runtime";
import type { OwnedServiceResolver } from "./owned-services";
import { createBoundedProcessOutput, safeProcessDiagnostic } from "./process-output";
import type { OpsRuntime } from "./runtime";
import { OpsExecutionFailure } from "./runtime";
import type { TrustedConfigurationAuthoritySnapshot } from "./trusted-config-runtime";

export function coordinatorCandidateMetadata(record: PreparedConfigurationRecord) {
  const fixed = coordinatorLifecycleMetadataSchema.parse(record.privateCoordinatorLifecycle);
  if (
    record.apiFollowUp !== `coordinator-${fixed.action}` ||
    !record.maintenanceId ||
    !record.prepareOperationKey ||
    canonicalJson(record.affectedServiceIds) !== '["data-manager"]'
  )
    throw Error("Fixed coordinator candidate provenance required");
  return fixed;
}
export function renderCoordinatorCandidate(
  candidate: Awaited<ReturnType<typeof readConfigurationCandidate>>,
  authority: TrustedConfigurationAuthoritySnapshot,
  infraDir: string,
) {
  const fixed = coordinatorCandidateMetadata(candidate.record),
    operation = candidate.operation;
  if (
    operation.kind !== "stack.render" ||
    !operation.maintenanceId ||
    operation.candidateId !== candidate.record.candidateId ||
    operation.coordinatorMode !== "ensure-running" ||
    canonicalJson(candidate.record.privateOverlay) !==
      canonicalJson({ purpose: "render", coordinatorMode: "ensure-running", changes: [] })
  )
    throw Error("Fixed unchanged coordinator render required");
  const desired = services.readDesiredSelection(infraDir),
    rendered = services.renderConfiguration({
      infraDir,
      services: authority.services,
      integrationSchemas: authority.integrationSchemas,
      input: {
        ...candidate.payload,
        selectedRoots: candidate.payload.selectedRoots ?? desired.roots,
      },
      allowMissingSelected:
        candidate.payload.defaultSelection === true ||
        (!candidate.payload.selectedRoots && desired.source === "default"),
    }),
    selected = services.readServiceReleaseImageSelection(infraDir, "data-manager"),
    imageReference =
      selected.imageReference ??
      services.configurationImageReference(rendered.rendered.composeYaml, "data-manager");
  return {
    fixed,
    rendered,
    imageReference,
    releaseSelectionDigest: selected.releaseSelectionDigest,
  };
}
interface ServicePullSource {
  infraDir: string;
  candidateSource?: ConfigurationCandidateSource;
  loadAuthority(): Promise<TrustedConfigurationAuthoritySnapshot>;
  ownedServices: OwnedServiceResolver;
  execFile?: DockerRuntimeOptions["execFile"];
}
function pullDiagnostics(
  message: string,
  onLine?: (stream: "stdout" | "stderr", line: string) => void,
): { diagnostics: ProcessDiagnostics } {
  const output = createBoundedProcessOutput({
    onLine: onLine ?? (() => undefined),
    redact: safeProcessDiagnostic,
  });
  output.write("stderr", Buffer.from(message, "utf8"));
  return { diagnostics: output.end() };
}

function errorStderrText(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim().length > 0) return stderr;
    if (Buffer.isBuffer(stderr) && stderr.length > 0) {
      const text = stderr.toString("utf8");
      if (text.trim().length > 0) return text;
    }
  }
  return "";
}

export function installServicePullRuntime(runtime: OpsRuntime, options: ServicePullSource) {
  runtime["service.pull"] = async (operation, context) => {
    if (operation.serviceId === "data-manager" && !operation.candidateId)
      throw new OpsExecutionFailure(
        "configuration_prerequisite",
        pullDiagnostics("Coordinator pull requires an update candidate"),
      );
    try {
      return await services.withConfigurationGenerationWriter(
        options.infraDir,
        async () => {
          const authority = context.controlAuthority;
          if (!authority || !context.execution || context.artifactLease || context.ownedTargetLease)
            throw new OpsExecutionFailure(
              "configuration_prerequisite",
              pullDiagnostics("Normal pull admission without a target lease required"),
            );
          await assertControlExecutionForward(authority);
          const admitted = authority;
          if (
            services.currentConfigurationGeneration(options.infraDir) !==
            operation.expectedConfigurationRevisionId
          )
            throw new OpsExecutionFailure(
              "conflict",
              pullDiagnostics("Pull configuration revision changed"),
            );
          const registry = await options.loadAuthority();
          let imageReference: string, releaseSelectionDigest: string | null;
          if (operation.candidateId) {
            // The image the coordinator update's candidate renders, pulled only
            // as that update's own first step while the old coordinator runs.
            if (!options.candidateSource)
              throw new OpsExecutionFailure(
                "configuration_prerequisite",
                pullDiagnostics("Original pull candidate unavailable"),
              );
            const candidate = await readConfigurationCandidate(
                options.candidateSource,
                operation.candidateId,
              ),
              source = renderCoordinatorCandidate(candidate, registry, options.infraDir),
              fixed = source.fixed;
            if (
              fixed.action !== "update" ||
              candidate.operation.kind !== "stack.render" ||
              candidate.operation.expectedCurrentRevisionId !==
                operation.expectedConfigurationRevisionId
            )
              throw new OpsExecutionFailure(
                "conflict",
                pullDiagnostics("Coordinator update candidate required"),
              );
            verifyConfigurationSourceWitness({
              installation: admitted.installation.installation,
              infraDir: options.infraDir,
              sourceRevision: candidate.record.expectedSourceRevision,
              expectedCurrentRevisionId: operation.expectedConfigurationRevisionId,
              authorityRevision: registry.revisionId,
            });
            ({ imageReference, releaseSelectionDigest } = source);
            if (
              (await options.ownedServices.inspectOwnedServices(context.signal)).find(
                (s) => s.serviceId === "data-manager",
              )?.state !== "running"
            )
              throw new OpsExecutionFailure(
                "configuration_prerequisite",
                pullDiagnostics("Ready old coordinator required before image pull"),
              );
            await assertConfigurationCoordinatorReady(context.signal);
          } else {
            const selected = services.readServiceReleaseImageSelection(
              options.infraDir,
              operation.serviceId,
            );
            imageReference =
              selected.imageReference ??
              services.configurationImageReference(
                readFileSync(
                  services.configurationGenerationComposeFile(
                    options.infraDir,
                    operation.expectedConfigurationRevisionId,
                  ),
                  "utf8",
                ),
                operation.serviceId,
              );
            releaseSelectionDigest = selected.releaseSelectionDigest;
          }
          const remaining = () => {
            const value = context.execution.deadlineAt - Date.now();
            if (value <= 0 || context.signal.aborted) throw new OpsExecutionFailure("timeout", {});
            return value;
          };
          if (operation.serviceId === "data-manager") {
            // A maintenance holding data-manager would recreate it from a
            // generation whose image this pull could move under it.
            try {
              assertCoordinatorPullLeaseCompatibility(authority);
            } catch {
              await retainConfigurationPreEffectRefusal(authority);
              throw new OpsExecutionFailure("busy", {});
            }
            await beginControlEffect(authority);
          }
          const service = registry.services.find(
            (value) => value.manifest.id === operation.serviceId,
          );
          if (!service) throw Error("Registered image source required");
          try {
            await services.pullImage(imageReference, services.pullCredentialsFor(service), {
              infraDir: options.infraDir,
              env: imagePullEnvironment(),
              signal: context.signal,
              extensionId: service.extension?.id,
              run: imagePullRunner({
                execFile: options.execFile,
                signal: context.signal,
                timeoutMs: () => Math.min(15 * 60000, remaining()),
                emitLog: context.emitLog,
              }),
            });
          } catch (error) {
            if (error instanceof OpsExecutionFailure) throw error;
            if (error instanceof services.ImagePullError) {
              // The message is already scrubbed and bounded, and is the line the
              // API hands to the job that asked for the pull.
              context.emitLog("stderr", error.message);
              throw new OpsExecutionFailure("runtime", {
                diagnostics: {
                  tail: [{ stream: "stderr", message: error.message }],
                  truncated: false,
                },
              });
            }
            throw new OpsExecutionFailure(
              "runtime",
              pullDiagnostics(errorStderrText(error), context.emitLog),
            );
          }
          const imageId = (
            await (options.execFile ?? runContainedProcess)(
              "docker",
              ["image", "inspect", "--format", "{{.Id}}", imageReference],
              { signal: context.signal, timeout: Math.min(15000, remaining()), maxBuffer: 4096 },
            )
          ).stdout.trim();
          context.signal.throwIfAborted();
          await assertControlExecutionForward(authority);
          if (
            (await options.loadAuthority()).revisionId !== registry.revisionId ||
            services.currentConfigurationGeneration(options.infraDir) !==
              operation.expectedConfigurationRevisionId
          )
            throw new OpsExecutionFailure("conflict", pullDiagnostics("Pull source changed"));
          return servicePullResultSchema.parse({
            changed: true,
            revisionId: operation.expectedConfigurationRevisionId,
            imageReference,
            imageId,
            releaseSelectionDigest,
          });
        },
        context.signal,
      );
    } catch (error) {
      if (
        error instanceof services.ConfigurationGenerationError &&
        error.result.outcome === "not_committed" &&
        !error.result.cleanupFailed &&
        error.cause instanceof OpsExecutionFailure
      )
        throw error.cause;
      throw error;
    }
  };
}
