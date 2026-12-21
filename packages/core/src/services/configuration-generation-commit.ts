import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import { canonicalJson } from "../ops";
import { type ConfigurationApplyResult, engineHoldSchema } from "../ops/contract";
import { hostBackupRetentionDays } from "./backup-retention";
import { withBackupRetentionPolicyChange } from "./backup-retention-store";
import { GENERATED_SECRETS_DIRNAME, renderCompose } from "./compose-renderer";
import {
  currentConfigurationGeneration,
  ensureConfigurationGenerationBase,
  generationDigest,
  initializeOwnedConfigurationGenerations,
  pointerTarget,
  readOwnGenerationFile,
  recordedServiceFileTrees,
  retainConfigurationGenerations,
  syncDirectory,
  writeDurable,
} from "./configuration-generation-fs";
import {
  cachedOciDigest,
  readAppliedComposeSelection,
  readAppliedPlatformConfiguration,
  readGenerationEnvironmentRecord,
  readGenerationUpdateFacts,
  readRecoveryRelease,
} from "./configuration-generation-readers";
import {
  renderConfiguration,
  renderStackRoutes,
  resolveInput,
  withProvisionedSecrets,
  writeStackFiles,
} from "./configuration-generation-render";
import {
  type CommitConfigurationOptions,
  type CommittedConfiguration,
  ConfigurationGenerationError,
  GENERATION_CLI_IMAGE_FILE,
  GENERATION_ENGINE_HOLDS_FILE,
  GENERATION_ENV_RECORD_FILE,
  GENERATION_IMAGES_FILE,
  type GenerationEnvironmentRecord,
  IMAGE_ID,
  OCI_DIGEST,
  RELEASE_MANIFEST_FILE,
  RELEASE_OCI_DIGEST_FILE,
  RESOLVED_CONFIG_FILE,
  RESOLVED_CONFIG_VERSION,
  REVISION,
  savedOsmQuerySettings,
  UNSAFE,
} from "./configuration-generation-types";
import { CORE_SERVICE_ID } from "./core-service-ids";
import {
  CONFIGURATION_GENERATIONS,
  CURRENT_CONFIGURATION,
  configurationGenerationBasePath,
  GENERATED_COMPOSE_FILE,
  GENERATED_HARDLINK_PLAN_FILE,
  invalidateAppliedSelection,
  publishAppliedSelection,
  SERVICE_SELECTION_FILE,
} from "./deployment";
import { ensureTraefikDynamicDirectory } from "./host-state";
import {
  platformConfigurationSchema,
  resolvePlatformConfiguration,
} from "./platform-configuration";
import { OVERRIDE_INPUTS, serializeOverrideInputs } from "./recovery-kit-services";
import { canonicalReleaseManifest, releaseManifestDigest } from "./release-manifest";
import {
  type ReleaseServiceFiles,
  releaseServiceFiles,
  ServiceFileError,
} from "./release-service-files";
import { assertNoRestoreInProgress } from "./restore-instance-state";
import { expandServiceSelection } from "./selection";
import { describeServiceFiles } from "./service-file-report";
import {
  collectServiceFileTrees,
  SERVICE_FILES_GENERATION_FILE,
  serializeGenerationServiceFiles,
  writeServiceFileTrees,
} from "./service-file-store";
import { staleOverrides, traefikDynamicOverrideNames } from "./service-overrides";
import {
  TRAEFIK_DYNAMIC_FILE_NAME,
  TRAEFIK_DYNAMIC_GENERATION_DIRECTORY,
  TRAEFIK_ROUTES_FILE,
  TRAEFIK_STATIC_GENERATION_FILE,
} from "./traefik-files";
import { seedMissingWritableCopies } from "./writable-copies";

// Mount a directory so atomic file replacements are visible to a running
// container. Never expose the generation tree, which includes service secrets.
function appliedDataPlan(infraDir: string) {
  return join(infraDir, "state/data-manager/applied/plan.json");
}

// Invalidate before moving the pointer. An interrupted switch must never leave
// a previous revision usable. Reapplying even the same generation repairs it.
export async function invalidateDataPlan(infraDir: string) {
  const path = appliedDataPlan(infraDir);
  if (!existsSync(path)) return;
  rmSync(path);
  await syncDirectory(dirname(path));
}

export async function publishDataPlan(infraDir: string, revisionId: string) {
  const path = appliedDataPlan(infraDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const facts = readGenerationUpdateFacts(infraDir, revisionId);
  const region = facts
    ? facts.region
    : resolvePlatformConfiguration({ saved: readAppliedPlatformConfiguration(infraDir) }).values
        .defaultRegion;
  const plan = JSON.parse(
    readOwnGenerationFile(
      join(infraDir, CONFIGURATION_GENERATIONS, revisionId, GENERATED_HARDLINK_PLAN_FILE),
      [0o400n, 0o600n],
    ),
  );
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeDurable(temporary, JSON.stringify({ revisionId, region, plan, facts }), 0o600);
    renameSync(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function commitOwnedConfigurationGeneration(
  options: CommitConfigurationOptions,
): Promise<CommittedConfiguration> {
  if (
    options.expectedCurrentRevisionId !== undefined &&
    options.expectedCurrentRevisionId !== null &&
    !REVISION.test(options.expectedCurrentRevisionId)
  )
    throw new Error("Bad expected current generation");
  options.signal?.throwIfAborted();
  const { infraDir } = options;
  assertNoRestoreInProgress(
    infraDir,
    options.restoreInstanceRunId === undefined ? {} : { runId: options.restoreInstanceRunId },
  );
  ensureTraefikDynamicDirectory(infraDir);
  const release = options.releaseServiceFiles ?? releaseServiceFiles(options.services);
  const rendered = renderConfiguration({ ...options, releaseServiceFiles: release });
  // Compose reads the deployment file on each invocation.
  // Resolve only retention here. The render already validated any overrides.
  const { sha256, names, hostRetention } = rendered.environment;
  const newDays = hostBackupRetentionDays(
    sha256 === null ? (options.env ?? process.env) : { RETENTION_BACKUP_DAYS: hostRetention },
  );
  // Validate the previous projection even though it cannot own retention.
  readAppliedPlatformConfiguration(infraDir);
  const current = currentConfigurationGeneration(infraDir);
  const previous = current === null ? null : readGenerationEnvironmentRecord(infraDir, current);
  const oldDays = previous?.backupRetentionDays ?? newDays;
  // An unchanged deployment file cannot have produced two different limits.
  if (sha256 !== null && previous?.sha256 === sha256 && oldDays !== newDays)
    throw new Error(UNSAFE);
  if (
    oldDays !== newDays &&
    options.expectedCurrentRevisionId !== undefined &&
    options.expectedCurrentRevisionId !== current
  )
    throw new ConfigurationGenerationError({
      outcome: "not_committed",
      reason: "conflict",
      currentRevisionId: current,
      cleanupFailed: false,
    });
  return withBackupRetentionPolicyChange(infraDir, oldDays, newDays, () =>
    commitOwnedConfigurationFiles(options, rendered, release, {
      version: 1,
      sha256,
      names,
      backupRetentionDays: newDays,
    }),
  );
}

async function commitOwnedConfigurationFiles(
  options: CommitConfigurationOptions,
  prepared: ReturnType<typeof renderConfiguration>,
  release: ReleaseServiceFiles,
  environmentRecord: GenerationEnvironmentRecord,
): Promise<CommittedConfiguration> {
  const { infraDir, input } = options;
  const { serviceFiles, overrides, release: pinned } = prepared;
  const recoveryRelease = pinned ? null : readRecoveryRelease(infraDir);
  let { resolved, context, rendered } = prepared;
  const {
    secrets,
    warnings: secretWarnings,
    omitted,
  } = withProvisionedSecrets(infraDir, resolved.serviceSecrets, resolved.enabled);
  if (omitted.size) {
    // Keep the desired selection intact. The applied roots must expand to the
    // same services as Compose, with no dangling depends_on entries.
    const selectedRoots = resolved.appliedRoots.filter((root) => {
      const closure = expandServiceSelection(resolved.allServices, [root], {
        externalProxyNetwork: context.externalProxyNetwork,
      });
      return !closure.enabledIdsOrdered.some((id) => omitted.has(id));
    });
    resolved = resolveInput(
      options.services,
      options.integrationSchemas,
      {
        ...input,
        selectedRoots,
        serviceSecrets: Array.from(resolved.serviceSecrets, ([serviceId, values]) => ({
          serviceId,
          values,
        })),
      },
      false,
      context.externalProxyNetwork,
      {},
    );
    const keys = new Map(context.serviceSecretKeys);
    for (const id of omitted) keys.delete(id);
    context = { ...context, allServices: resolved.allServices, serviceSecretKeys: keys };
    rendered = renderCompose(resolved.enabled, context);
  }
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  await retainConfigurationGenerations(
    infraDir,
    options.ownedServiceGenerations,
    options.observedServiceContainerIds,
  );
  await initializeOwnedConfigurationGenerations(infraDir);
  const nonce = randomUUID().replaceAll("-", "");
  const placeholder = options.revisionId ?? `cfg1_${"0".repeat(43)}`;
  if (!REVISION.test(placeholder)) throw new Error(`Bad generation name ${placeholder}`);
  let temporary: string | undefined = join(generations, `.${placeholder}.${nonce}.tmp`);
  let committed: CommittedConfiguration | undefined;
  let failure: unknown;
  let cleanupFailed = false;
  try {
    mkdirSync(temporary, { mode: 0o700 });
    await writeDurable(
      join(temporary, "data-update.json"),
      JSON.stringify(prepared.dataUpdate(resolved, rendered)),
      0o400,
    );
    await writeDurable(join(temporary, GENERATED_COMPOSE_FILE), rendered.composeYaml, 0o600);
    await writeDurable(
      join(temporary, GENERATED_HARDLINK_PLAN_FILE),
      `${JSON.stringify(rendered.hardlinkPlan, null, 2)}\n`,
      0o600,
    );
    await writeDurable(
      join(temporary, SERVICE_SELECTION_FILE),
      `${JSON.stringify({ selected: resolved.appliedRoots }, null, 2)}\n`,
      0o600,
    );
    await writeDurable(
      join(temporary, RESOLVED_CONFIG_FILE),
      `${JSON.stringify({
        version: RESOLVED_CONFIG_VERSION,
        ...(recoveryRelease ? { recoveryRelease } : {}),
        domain: input.domain,
        ...savedOsmQuerySettings(input),
        serviceConfigs: input.serviceConfigs,
        ...(input.platform ? { platform: platformConfigurationSchema.parse(input.platform) } : {}),
      })}\n`,
      0o600,
    );
    if (pinned) {
      await writeDurable(
        join(temporary, RELEASE_MANIFEST_FILE),
        canonicalReleaseManifest(pinned),
        0o600,
      );
      // Kept with the generation: the release cache drops older releases' digests.
      const ociDigest =
        options.releaseOciDigest === undefined
          ? cachedOciDigest(infraDir, releaseManifestDigest(pinned))
          : options.releaseOciDigest;
      if (ociDigest !== null) {
        if (!OCI_DIGEST.test(ociDigest)) throw new Error("Bad release OCI digest");
        await writeDurable(join(temporary, RELEASE_OCI_DIGEST_FILE), `${ociDigest}\n`, 0o400);
      }
    }
    const cliImage = pinned ? pinned.images.cli : "local";
    await writeDurable(join(temporary, GENERATION_CLI_IMAGE_FILE), `${cliImage}\n`, 0o400);
    await writeDurable(
      join(temporary, GENERATION_ENV_RECORD_FILE),
      `${JSON.stringify(environmentRecord, null, 2)}\n`,
      0o400,
    );
    if (options.engineHolds) {
      const holds = options.engineHolds.map((hold) => engineHoldSchema.parse(hold));
      await writeDurable(
        join(temporary, GENERATION_ENGINE_HOLDS_FILE),
        `${JSON.stringify({ version: 1, holds }, null, 2)}\n`,
        0o400,
      );
    }
    if (options.imageIds) {
      const composed =
        (
          loadYaml(rendered.composeYaml, { schema: JSON_SCHEMA }) as {
            services?: Record<string, { image?: unknown }>;
          }
        )?.services ?? {};
      const references = Object.fromEntries(
        resolved.enabled.flatMap((service) => {
          const image = composed[service.manifest.id]?.image;
          return typeof image === "string" ? [[service.manifest.id, image]] : [];
        }),
      );
      const ids = await options.imageIds(references);
      if (
        Object.entries(ids).some(
          ([serviceId, id]) => !Object.hasOwn(references, serviceId) || !IMAGE_ID.test(id),
        )
      )
        throw new Error("Generation image identities do not match its services");
      await writeDurable(
        join(temporary, GENERATION_IMAGES_FILE),
        `${canonicalJson({ images: ids })}\n`,
        0o600,
      );
    }
    // The service files its containers mount, in the store beside the
    // generations; the generation records which trees it uses.
    writeServiceFileTrees(infraDir, serviceFiles.trees.values());
    await writeDurable(
      join(temporary, SERVICE_FILES_GENERATION_FILE),
      serializeGenerationServiceFiles(serviceFiles.trees),
      0o600,
    );
    // A writable copy the generation mounts must be there before it commits;
    // one that is changes after (writeStackFiles).
    const enabledIds = new Set(resolved.enabled.map((service) => service.manifest.id));
    // Bind backups to the operator files this generation actually rendered.
    // Keep only names and hashes here. A rollback must never replay old credentials.
    await writeDurable(
      join(temporary, OVERRIDE_INPUTS),
      serializeOverrideInputs(serviceFiles, overrides, enabledIds),
      0o600,
    );
    seedMissingWritableCopies(
      infraDir,
      serviceFiles.writableCopies.filter((seed) => enabledIds.has(seed.serviceId)),
    );
    // Traefik's static configuration, read once at its start, belongs to the
    // generation; its dynamic directory, which it watches, stays put.
    if (
      resolved.enabled.some(
        (service) => service.isBuiltIn && service.manifest.id === CORE_SERVICE_ID.traefik,
      )
    ) {
      const staticConfiguration = serviceFiles.traefik.staticConfiguration;
      if (!staticConfiguration) {
        throw new ServiceFileError("The release has no services/traefik/config/traefik.yml");
      }
      mkdirSync(join(temporary, dirname(TRAEFIK_STATIC_GENERATION_FILE)), { mode: 0o700 });
      await writeDurable(
        join(temporary, TRAEFIK_STATIC_GENERATION_FILE),
        staticConfiguration,
        0o400,
      );
      await syncDirectory(join(temporary, dirname(TRAEFIK_STATIC_GENERATION_FILE)));
    }
    // The dynamic files this commit publishes from the release, and the
    // routes, kept so that making the generation current again republishes
    // the same bytes. An operator's overrides are edited by hand outside any
    // commit, so a generation never keeps them: restoring one could bring
    // back a password the operator has since changed.
    const routes = renderStackRoutes(resolved.enabled, context);
    const operatorDynamic = traefikDynamicOverrideNames(overrides);
    const dynamicDirectory = join(temporary, TRAEFIK_DYNAMIC_GENERATION_DIRECTORY);
    if (!existsSync(dirname(dynamicDirectory)))
      mkdirSync(dirname(dynamicDirectory), { mode: 0o700 });
    mkdirSync(dynamicDirectory, { mode: 0o700 });
    for (const [name, bytes] of [
      ...serviceFiles.traefik.dynamic,
      [TRAEFIK_ROUTES_FILE, Buffer.from(routes)] as const,
    ]) {
      if (!TRAEFIK_DYNAMIC_FILE_NAME.test(name))
        throw new ServiceFileError(`Unsupported Traefik dynamic file name ${name}`);
      if (operatorDynamic.has(name)) continue;
      await writeDurable(join(dynamicDirectory, name), bytes, 0o400);
    }
    await syncDirectory(dynamicDirectory);
    await syncDirectory(dirname(dynamicDirectory));
    const populatedSecrets = [...secrets].filter(([, values]) => Object.keys(values).length > 0);
    if (populatedSecrets.length > 0) {
      const secretsRoot = join(temporary, GENERATED_SECRETS_DIRNAME);
      mkdirSync(secretsRoot, { mode: 0o700 });
      for (const [serviceId, values] of populatedSecrets) {
        const serviceDirectory = join(secretsRoot, serviceId);
        mkdirSync(serviceDirectory, { mode: 0o700 });
        for (const [key, value] of Object.entries(values)) {
          // Compose bind-mounts a file secret with its host owner and mode (it
          // ignores `uid`/`mode` for file sources), so a container running as
          // another uid (an extension container may run as e.g. 1001) could not read an 0400
          // file. The 0700 directories above are the host-side boundary; the
          // file itself is readable by whichever container mounts it.
          await writeDurable(join(serviceDirectory, key), value, 0o444);
        }
        await syncDirectory(serviceDirectory);
      }
      await syncDirectory(secretsRoot);
    }
    await syncDirectory(temporary);
    const revisionId = options.revisionId ?? `cfg1_${randomBytes(32).toString("base64url")}`;
    const finalGeneration = join(generations, revisionId);
    await options.beforeCommit?.();
    options.signal?.throwIfAborted();
    if (existsSync(finalGeneration)) {
      if (generationDigest(finalGeneration) !== generationDigest(temporary)) {
        throw new Error(`Generation ${revisionId} exists with other content`);
      }
      rmSync(temporary, { recursive: true });
      temporary = undefined;
    } else {
      renameSync(temporary, finalGeneration);
      temporary = undefined;
      await syncDirectory(generations);
      await options.afterGenerationRename?.();
    }
    options.signal?.throwIfAborted();
    if (ensureConfigurationGenerationBase(infraDir, revisionId))
      await syncDirectory(dirname(configurationGenerationBasePath(infraDir, revisionId)));
    const currentRevisionId = currentConfigurationGeneration(infraDir);
    if (
      options.expectedCurrentRevisionId !== undefined &&
      options.expectedCurrentRevisionId !== currentRevisionId
    ) {
      throw new ConfigurationGenerationError({
        outcome: "not_committed",
        reason: "conflict",
        currentRevisionId,
        cleanupFailed: false,
      });
    }
    if (currentRevisionId !== revisionId) {
      const pointer = join(infraDir, CURRENT_CONFIGURATION);
      const pointerTemporary = join(dirname(pointer), `.${basename(pointer)}.${nonce}.tmp`);
      invalidateAppliedSelection(infraDir);
      await invalidateDataPlan(infraDir);
      symlinkSync(pointerTarget(revisionId), pointerTemporary);
      renameSync(pointerTemporary, pointer);
      // The rename is the commit point. Record evidence BEFORE any fallible sync/follow-up.
      committed = {
        revisionId,
        enabledServiceIds: resolved.enabledIdsOrdered,
        warnings: [...(rendered.warnings ?? []), ...secretWarnings],
        stackFileProblems: [],
        serviceFileReport: [],
      };
      await syncDirectory(dirname(join(infraDir, CURRENT_CONFIGURATION)));
    } else {
      committed = {
        revisionId,
        enabledServiceIds: resolved.enabledIdsOrdered,
        warnings: [...(rendered.warnings ?? []), ...secretWarnings],
        stackFileProblems: [],
        serviceFileReport: [],
      };
    }
    await publishDataPlan(infraDir, revisionId);
    publishAppliedSelection(
      infraDir,
      { revisionId, ...readAppliedComposeSelection(infraDir, revisionId) },
      options.env,
    );
    committed.serviceFileReport.push(
      ...describeServiceFiles({
        release,
        overrides,
        // This generation's overrides become the reviewed ones.
        stale: staleOverrides(infraDir, overrides, { record: true }),
      }),
    );
    committed.stackFileProblems.push(
      ...writeStackFiles(
        infraDir,
        resolved.enabled,
        routes,
        serviceFiles,
        rendered.writableBindDirs ?? [],
      ),
    );
    try {
      collectServiceFileTrees(
        infraDir,
        recordedServiceFileTrees(infraDir),
        options.containerBindMounts?.flatMap((mount) => mount.sources),
      );
    } catch (error) {
      // They take little space; the next render tries again.
      committed.stackFileProblems.push(
        `Service-file trees no generation uses were not removed: ${(error as Error).message}`,
      );
    }
    await options.afterCommit?.();
  } catch (error) {
    failure =
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  try {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  } catch (error) {
    cleanupFailed = true;
    failure ??=
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  if (failure) {
    const result: ConfigurationApplyResult = committed
      ? {
          outcome: "committed",
          revisionId: committed.revisionId,
          enabledServiceIds: committed.enabledServiceIds,
          followUp: "failed",
          cleanupFailed,
        }
      : failure instanceof ConfigurationGenerationError
        ? { ...failure.result, cleanupFailed: failure.result.cleanupFailed || cleanupFailed }
        : { outcome: "not_committed", reason: "failed", cleanupFailed };
    throw new ConfigurationGenerationError(result, failure);
  }
  if (!committed) throw new Error("Configuration generation did not produce commit evidence");
  return committed;
}
