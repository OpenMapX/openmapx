/** Fixed prepared-artifact consumer. Filesystem paths and Docker acquisition stay agent-local. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  buildArtifactSpec,
  controlDigest,
  type ExecutionHandle,
  inspectGenerationLinks,
  readGenerationHardlinkPlan,
  readPrivateRecord,
  writePrivateRecord,
} from "@openmapx/core/build-artifacts";
import {
  artifactPublicationFingerprint,
  inspectArtifactPublication,
  inspectSettledArtifactImport,
  publishValidatedBuild,
  retainUnstartedArtifactImport,
} from "@openmapx/core/build-artifacts/publication";
import {
  artifactImportPreviewSchema,
  type OpsOperation,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import {
  applyAgentGenerationLinks,
  assertConfigurationCoordinatorReady,
  configurationDataManagerTransport,
} from "../configuration-hardlinks-runtime";
import { type DockerRuntimeOptions, runContainedProcess } from "../docker-runtime";
import type { OwnedServiceResolver } from "../owned-services";
import { type OpsExecutionContext, OpsExecutionFailure, type OpsRuntime } from "../runtime";
import type { TrustedConfigurationAuthoritySnapshot } from "../trusted-config-runtime";
import { installPreparedExportRuntime } from "./export-runtime";
import { inspectMotisPortableDestination, materializeMotisPortableDestination } from "./motis";
import type { ArtifactTransferStore } from "./store";

type ImportOperation = Extract<OpsOperation, { kind: "artifactTransfer.import" }>;
interface Source {
  rootDir: string;
  infraDir: string;
  stack: services.StackPaths;
  ownedServices: OwnedServiceResolver;
  loadAuthority(): Promise<TrustedConfigurationAuthoritySnapshot>;
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
  store: ArtifactTransferStore;
}
const sources = new WeakMap<OpsRuntime, Source>();
const planSchema = z.strictObject({
  version: z.literal(1),
  preview: artifactImportPreviewSchema,
  targetFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  preparationId: z.uuid(),
  motisFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .default(null),
});
type ImportPlan = z.infer<typeof planSchema>;
const name = (a: ExecutionHandle) => `artifact-import-${a.execution.operationKey}.json`;
function originalImportPlan(authority: ExecutionHandle) {
  const owner = authority;
  if (owner.kind !== "artifactTransfer.import") throw Error("Original import owner required");
  const raw = readPrivateRecord(owner.installation, "observations", name(authority), 8192);
  return planSchema.parse(raw);
}
const configSchema = z.object({
  services: z.record(
    z.string(),
    z.object({
      image: z.string().min(1).max(4096).optional(),
      environment: z.record(z.string(), z.string().nullable()).optional(),
    }),
  ),
});
async function snapshot(
  source: Source,
  input: { stageId: string; ownerId: string },
  signal: AbortSignal,
) {
  return source.store.withPreparedArtifact(input, async (prepared) => {
    signal.throwIfAborted();
    const authority = await source.loadAuthority(),
      revisionId = services.currentConfigurationGeneration(source.infraDir),
      spec = buildArtifactSpec(prepared.bundle.manifest.service),
      ids = [prepared.bundle.manifest.service, ...spec.consumers];
    const installed = authority.services.find(
      (s) => s.manifest.id === prepared.bundle.manifest.service && s.isBuiltIn,
    );
    if (!installed) throw Error("Prepared target is not an installed built-in service");
    const args = services.stackComposeArgs(source.stack, existsSync);
    const parsed = configSchema.parse(
      JSON.parse(
        (
          await source.execFile("docker", [...args, "config", "--format", "json"], {
            signal,
            timeout: 30000,
            maxBuffer: 1024 * 1024,
            env: services.composeEnvironment(),
          })
        ).stdout,
      ),
    );
    if (Object.keys(parsed.services).length > 256)
      throw Error("Compose inventory exceeds its budget");
    if (!source.ownedServices.inspectInventory)
      throw Error("Owned container inventory unavailable");
    const inventory = await source.ownedServices.inspectInventory(signal);
    const runningConsumers = inventory.services
      .filter((s) => ids.includes(s.serviceId) && !["stopped", "created"].includes(s.state))
      .map((s) => s.serviceId)
      .sort();
    const runtimeImageMismatches = Object.entries(prepared.bundle.manifest.runtimeImages).flatMap(
      ([service, bundle]) => {
        const local = parsed.services[service]?.image ?? "(not configured)";
        return local === bundle ? [] : [{ service, bundle, local }];
      },
    );
    const blockers: string[] = [];
    if (!revisionId)
      blockers.push("Generate the current configuration before importing prepared data.");
    if (runningConsumers.length)
      blockers.push(
        "Stop the listed consumers before importing; import never stops or starts them.",
      );
    if (inventory.unverifiedServiceIds.some((id) => ids.includes(id)))
      blockers.push(
        "A target container has unverifiable provenance; reconcile it before importing.",
      );
    if (runtimeImageMismatches.length)
      blockers.push("Bundle runtime images differ from the current Compose configuration.");
    if (prepared.bundle.manifest.files.length + prepared.bundle.manifest.directories.length > 10000)
      blockers.push("Prepared publication supports at most 10,000 entries per bundle.");
    let motisFingerprint: string | null = null;
    if (prepared.bundle.manifest.service === "motis" && revisionId) {
      try {
        motisFingerprint = (
          await inspectMotisPortableDestination({
            rootDir: source.rootDir,
            infraDir: source.infraDir,
            stagingDir: join(prepared.stagingRoot, "motis/live"),
            configurationRevisionId: revisionId,
            dataManagerEnvironment: Object.fromEntries(
              Object.entries(parsed.services["data-manager"]?.environment ?? {}).filter(
                (entry): entry is [string, string] => entry[1] !== null,
              ),
            ),
            signal,
          })
        ).fingerprint;
      } catch {
        blockers.push(
          "MOTIS requires the same approved catalog pins, a portable recipe and complete destination-managed feed credentials.",
        );
      }
    }
    const targetFingerprint = await artifactPublicationFingerprint(
      join(source.infraDir, "data"),
      prepared.bundle.manifest.service,
    );
    const hardlinks = revisionId ? readGenerationHardlinkPlan(source.infraDir, revisionId) : null;
    if (hardlinks?.plan.length)
      try {
        await assertConfigurationCoordinatorReady(signal);
      } catch {
        blockers.push(
          "Start the data manager using its guarded controls before importing this nonempty hardlink plan.",
        );
      }
    const state = {
      stageSha256: prepared.stage.sha256,
      manifestSha256: prepared.bundle.manifestSha256,
      preparationId: prepared.preparationId,
      revisionId,
      authorityRevision: authority.revisionId,
      images: parsed.services,
      consumers: inventory.services.filter((s) => ids.includes(s.serviceId)),
      unverified: inventory.unverifiedServiceIds.filter((id) => ids.includes(id)),
      targetFingerprint,
      motisFingerprint,
      hardlinkDigest: hardlinks ? controlDigest(hardlinks) : null,
    };
    const preview = artifactImportPreviewSchema.parse({
      stageId: input.stageId,
      sha256: prepared.stage.sha256,
      serviceId: prepared.bundle.manifest.service,
      region: prepared.bundle.manifest.region ?? null,
      bytes: prepared.stage.bytes,
      requiredFreeBytes: 0,
      requiredCredentials:
        prepared.bundle.manifest.schemaVersion === 2
          ? (prepared.bundle.manifest.credentialRequirements ?? [])
          : [],
      runtimeImageMismatches,
      runningConsumers,
      blockers,
      fingerprint: controlDigest(state),
      currentRevisionId: revisionId,
      expiresAt: new Date(
        Math.min(Date.now() + 600000, Date.parse(prepared.stage.expiresAt)),
      ).toISOString(),
    });
    return { preview, targetFingerprint, preparationId: prepared.preparationId, motisFingerprint };
  });
}
/** Fixed source invoked by the actual server before signing the original root. */
export async function prepareArtifactImportAdmission(
  runtime: OpsRuntime,
  operation: ImportOperation,
): Promise<ImportPlan> {
  const source = sources.get(runtime);
  if (!source) throw Error("Prepared import runtime unavailable");
  const retained = source.store.readImportPreview(operation),
    current = await snapshot(source, operation, AbortSignal.timeout(120000));
  if (
    current.preview.blockers.length ||
    current.preview.fingerprint !== retained.preview.fingerprint ||
    current.preview.currentRevisionId !== operation.expectedCurrentRevisionId ||
    !operation.expectedCurrentRevisionId
  )
    throw new OpsExecutionFailure("conflict", {});
  const plan = planSchema.parse({ version: 1, ...current });
  if (Buffer.byteLength(JSON.stringify(plan)) > 7 * 1024)
    throw new OpsExecutionFailure("validation", {});
  return plan;
}
export function retainArtifactImportPlan(authority: ExecutionHandle, plan: ImportPlan) {
  const owner = authority;
  if (owner.kind !== "artifactTransfer.import") throw Error("Original import root required");
  writePrivateRecord(
    owner.installation,
    "observations",
    name(authority),
    planSchema.parse(plan),
    true,
  );
}
export function installPreparedImportRuntime(
  runtime: OpsRuntime,
  store: ArtifactTransferStore,
  options: Omit<Source, "store" | "execFile"> & { execFile?: Source["execFile"] },
) {
  const source: Source = { ...options, store, execFile: options.execFile ?? runContainedProcess };
  installPreparedExportRuntime(runtime, store, source);
  sources.set(runtime, source);
  runtime["artifactTransfer.previewImport"] = async (operation, context) => {
    const result = await snapshot(source, operation, context.signal);
    return store.saveImportPreview({ ...operation, ...result });
  };
  runtime["artifactTransfer.import"] = async (operation, context) => {
    const authority = context.controlAuthority,
      lease = context.ownedTargetLease;
    if (!authority || !lease) throw Error("Original import authority required");
    const plan = originalImportPlan(authority);
    if (
      plan.preview.fingerprint !== operation.previewFingerprint ||
      plan.preview.sha256 !== operation.expectedSha256
    )
      throw Error("Retained import intent differs");
    const published = inspectArtifactPublication(authority);
    if (!published) {
      const current = await snapshot(source, operation, context.signal);
      if (
        current.preview.fingerprint !== plan.preview.fingerprint ||
        current.preview.blockers.length
      )
        return {
          outcome: "not_committed" as const,
          reason: "conflict" as const,
          cleanupFailed: false,
        };
    }

    const claim = await store.claimStage(
      {
        ...operation,
        purpose: "prepared-artifact",
        use: "import-build",
        identity: {
          executionId: context.execution.executionId,
          operationKey: context.execution.operationKey,
          fingerprint: context.execution.fingerprint,
          executionDeadlineAt: new Date(context.execution.deadlineAt).toISOString(),
        },
      },
      context,
    );
    return store.withPreparedArtifact(operation, async (prepared) => {
      const materializeMotis =
        prepared.bundle.manifest.service === "motis" && !published
          ? async () => {
              if (!plan.motisFingerprint || !plan.preview.currentRevisionId)
                throw Error("Original MOTIS destination snapshot required");
              await store.reservePreparedMaterialization(operation);
              const config = configSchema.parse(
                JSON.parse(
                  (
                    await source.execFile(
                      "docker",
                      [
                        ...services.stackComposeArgs(source.stack, existsSync),
                        "config",
                        "--format",
                        "json",
                      ],
                      {
                        signal: context.signal,
                        timeout: 30000,
                        maxBuffer: 1024 * 1024,
                        env: services.composeEnvironment(),
                      },
                    )
                  ).stdout,
                ),
              );
              return (
                await materializeMotisPortableDestination({
                  rootDir: source.rootDir,
                  infraDir: source.infraDir,
                  stagingDir: join(prepared.stagingRoot, "motis/live"),
                  configurationRevisionId: plan.preview.currentRevisionId,
                  dataManagerEnvironment: Object.fromEntries(
                    Object.entries(config.services["data-manager"]?.environment ?? {}).filter(
                      (entry): entry is [string, string] => entry[1] !== null,
                    ),
                  ),
                  expectedFingerprint: plan.motisFingerprint,
                  archiveFingerprint: prepared.bundle.artifactFingerprint,
                  signal: context.signal,
                })
              ).materialization;
            }
          : undefined;
      const result = await publishValidatedBuild({
        ...prepared,
        stageId: operation.stageId,
        dataRoot: join(source.infraDir, "data"),
        authority,
        lease,
        expectedFingerprint: plan.targetFingerprint,
        materializeMotis,
        signal: context.signal,
        // The release a generation pins is part of its revision, which the
        // compatibility fingerprint names.
        beforePublication: async () => {
          const current = await snapshot(source, operation, context.signal);
          if (
            current.preview.blockers.length ||
            current.preview.fingerprint !== plan.preview.fingerprint
          )
            throw Error("Prepared compatibility changed");
          return () => {};
        },
      }).catch((cause) => {
        const failure = new OpsExecutionFailure("recovery_required", {});
        failure.cause = cause;
        throw failure;
      });
      if (result.outcome !== "committed") return result;
      // The current generation already names the producer paths; importing
      // changes their bytes, not configuration. Its plan is applied under the
      // import's own lease.
      const revisionId = operation.expectedCurrentRevisionId;
      if (!revisionId) throw Error("Prepared import generation required");
      try {
        if (readGenerationHardlinkPlan(source.infraDir, revisionId).plan.length)
          await assertConfigurationCoordinatorReady(context.signal);
        await applyAgentGenerationLinks({
          infraDir: source.infraDir,
          revisionId,
          execution: context.execution,
          lease,
          signal: context.signal,
        });
      } catch (error) {
        // An application data-manager never reported keeps the import's lease.
        if (error instanceof OpsExecutionFailure && error.errorClass === "recovery_required")
          throw error;
        // Files are committed and the plan was not applied. Preserve that
        // result; the caller must report failed follow-up explicitly.
        return { ...result, followUp: "failed" as const };
      }
      await store.completePreparedImport(context, claim, result);
      return { ...result, followUp: "complete" as const };
    });
  };
}

/** A settled import's publication and its hardlink follow-up, read back for a claim. */
export function inspectSettledImport(
  runtime: OpsRuntime,
  authority: ExecutionHandle,
  revisionId: string | null | undefined,
) {
  const source = sources.get(runtime);
  if (!source) throw Error("Prepared import runtime unavailable");
  return inspectSettledArtifactImport(authority, {
    transport: configurationDataManagerTransport(),
    infraDir: source.infraDir,
    revisionId: revisionId ?? undefined,
  });
}

/** Settlement-only restart consumer. It never imports again or dispatches a child. */
export async function recoverPreparedImportFiles(
  runtime: OpsRuntime,
  context: OpsExecutionContext,
) {
  const source = sources.get(runtime),
    authority = context.controlAuthority,
    lease = context.ownedTargetLease,
    operation = context.claim.operation;
  if (
    !source ||
    !authority ||
    !lease ||
    operation.kind !== "artifactTransfer.import" ||
    opsOperationFingerprint(operation) !== authority.execution.operationFingerprint ||
    controlDigest(context.execution) !== controlDigest(authority.execution)
  )
    throw Error("Original prepared import recovery source required");
  const published = inspectArtifactPublication(authority);
  if (!published)
    return services.withConfigurationGenerationWriter(source.infraDir, async () => {
      await retainUnstartedArtifactImport(authority);
      return { outcome: "not_committed" as const, reason: "failed" as const, cleanupFailed: false };
    });
  if (published.phase === "committed") {
    // The hardlink application the import may have sent, read back by its key.
    // One data-manager still runs keeps the import, and its lease, unresolved.
    const links = operation.expectedCurrentRevisionId
      ? await inspectGenerationLinks({
          infraDir: source.infraDir,
          transport: configurationDataManagerTransport(),
          issuer: authority.execution,
          revisionId: operation.expectedCurrentRevisionId,
          signal: context.signal,
        })
      : "complete";
    if (links === "pending") throw Error("Prepared import hardlink application remains unresolved");
    const followUp = links === "complete" ? ("complete" as const) : ("failed" as const);
    const result = {
      outcome: "committed" as const,
      serviceId: published.serviceId,
      artifactFingerprint: published.artifactFingerprint,
      cleanupFailed: false,
      followUp,
    };
    await source.store.completeRecoveredPreparedImport(context, result);
    return result;
  }
  if (published.phase === "restored")
    return { outcome: "not_committed" as const, reason: "failed" as const, cleanupFailed: false };
  const plan = originalImportPlan(authority);
  return source.store.withPreparedArtifact(operation, (prepared) =>
    publishValidatedBuild({
      ...prepared,
      stageId: operation.stageId,
      dataRoot: join(source.infraDir, "data"),
      authority,
      lease,
      expectedFingerprint: plan.targetFingerprint,
    }),
  );
}
export async function finishRestoredPreparedImport(
  runtime: OpsRuntime,
  context: OpsExecutionContext,
) {
  const source = sources.get(runtime);
  if (!source) throw Error("Prepared import source unavailable");
  if (!context.controlAuthority) throw Error("Original import recovery required");
  return source.store.reconcileReleasedPreparedImport(context.controlAuthority);
}
