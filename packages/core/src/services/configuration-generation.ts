import { randomUUID } from "node:crypto";
import { renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ConfigurationApplyResult } from "../ops/contract";
import {
  commitOwnedConfigurationGeneration,
  invalidateDataPlan,
  publishDataPlan,
} from "./configuration-generation-commit";
import {
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
  ensureConfigurationGenerationBase,
  initializeOwnedConfigurationGenerations,
  pointerTarget,
  readOwnGenerationFile,
  syncDirectory,
} from "./configuration-generation-fs";
import {
  readAppliedComposeSelection,
  readGenerationConfiguration,
  readGenerationSelectedRoots,
  readGenerationServiceVolumes,
  readGenerationTraefikDynamic,
  repairSelectionView,
} from "./configuration-generation-readers";
import { renderConfiguration, writeStackFiles } from "./configuration-generation-render";
import {
  type CommitConfigurationOptions,
  type CommittedConfiguration,
  ConfigurationGenerationConflictError,
  ConfigurationGenerationError,
  type ConfigurationGenerationWriter,
} from "./configuration-generation-types";
import {
  acquireConfigurationOwnership,
  ConfigurationWriterBusyError,
} from "./configuration-ownership";
import {
  CURRENT_CONFIGURATION,
  configurationGenerationBasePath,
  type DesiredSelection,
  invalidateAppliedSelection,
  publishAppliedSelection,
  removeServiceSelectionFile,
  writeServiceSelectionFile,
} from "./deployment";
import { OVERRIDE_INPUTS, serializeOverrideInputs } from "./recovery-kit-services";
import { releaseServiceFiles } from "./release-service-files";
import { assertNoRestoreInProgress } from "./restore-instance-state";
import { parseServiceIdList, SERVICE_SELECTION_ENV } from "./selection";
import { readTraefikDynamicOverrideNames, staleOverrides } from "./service-overrides";
import { writeTraefikDynamicDirectory } from "./traefik-files";

export {
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
} from "./configuration-generation-fs";
export {
  appliedServiceFile,
  composeServiceVolumes,
  environmentDifference,
  inspectLocalImageIds,
  readAppliedComposeServiceIds,
  readAppliedConfiguration,
  readAppliedPlatformConfiguration,
  readAppliedRelease,
  readAppliedServiceIds,
  readAppliedServiceSelection,
  readGenerationCliImage,
  readGenerationConfiguration,
  readGenerationEngineHolds,
  readGenerationEnvironmentRecord,
  readGenerationImageIds,
  readGenerationRelease,
  readGenerationServiceVolumes,
  readPreviousReleaseGeneration,
  readRecoveryRelease,
  retainedRevisionIds,
} from "./configuration-generation-readers";
export { renderConfiguration } from "./configuration-generation-render";
export {
  type CommitConfigurationOptions,
  type CommittedConfiguration,
  ConfigurationGenerationConflictError,
  ConfigurationGenerationError,
  type ConfigurationGenerationWriter,
  type ConfigurationInput,
  type EnvironmentDifference,
  GENERATION_CLI_IMAGE_FILE,
  GENERATION_ENGINE_HOLDS_FILE,
  GENERATION_ENV_RECORD_FILE,
  type GenerationEnvironmentRecord,
  type GenerationRelease,
  type MissingServiceSettings,
  type RenderConfigurationOptions,
  RequiredServiceSettingsError,
  savedOsmQuerySettings,
} from "./configuration-generation-types";

const liveWriters = new WeakSet<ConfigurationGenerationWriter>();
const writerCommits = new WeakMap<ConfigurationGenerationWriter, CommittedConfiguration>();
declare const nonCommitBrand: unique symbol;
export type OriginalConfigurationGenerationNonCommit = Readonly<{ [nonCommitBrand]: true }>;
type NonCommitSource = Readonly<{
  infraDir: string;
  installationId: string;
  operationKey: string;
  revisionId: string;
  expectedCurrentRevisionId: string;
  result: Extract<ConfigurationApplyResult, { outcome: "not_committed" }>;
}>;
const pendingNonCommits = new WeakMap<Error, NonCommitSource>(),
  nonCommitErrors = new WeakMap<Error, OriginalConfigurationGenerationNonCommit>(),
  nonCommitSources = new WeakMap<OriginalConfigurationGenerationNonCommit, NonCommitSource>();

export function configurationGenerationNonCommitForError(
  error: unknown,
): OriginalConfigurationGenerationNonCommit | undefined {
  return error instanceof Error ? nonCommitErrors.get(error) : undefined;
}

export function originalConfigurationGenerationNonCommitSource(
  value: OriginalConfigurationGenerationNonCommit,
): NonCommitSource {
  const source = nonCommitSources.get(value);
  if (!source) throw Error("Actual completed configuration writer noncommit required");
  return source;
}

export function assertConfigurationGenerationWriter(writer: ConfigurationGenerationWriter): void {
  if (!liveWriters.has(writer)) throw Error("Configuration writer is not available");
}

/** Exact evidence from this live writer, never a competing current-pointer read. */
export function configurationGenerationWriterCommit(
  writer: ConfigurationGenerationWriter,
): Readonly<CommittedConfiguration> | undefined {
  assertConfigurationGenerationWriter(writer);
  return writerCommits.get(writer);
}

/** Hold ownership before reading state used to construct a write, through all follow-up work. */
export async function withConfigurationGenerationWriter<T>(
  infraDir: string,
  run: (writer: ConfigurationGenerationWriter) => Promise<T>,
  signal?: AbortSignal,
  selectionEnv?: CommitConfigurationOptions["env"],
): Promise<T> {
  let release: (() => void) | undefined;
  let committed: CommittedConfiguration | undefined;
  let failure: unknown;
  let value!: T;
  let active = true;
  let pending: Promise<CommittedConfiguration> | undefined;
  let writer: ConfigurationGenerationWriter | undefined;
  try {
    release = await acquireConfigurationOwnership(infraDir, signal);
    const ownWriter: ConfigurationGenerationWriter = {
      commit: (options) => {
        if (!active || pending) throw new Error("Configuration writer is not available");
        selectionEnv = options.env ?? selectionEnv;
        pending = commitOwnedConfigurationGeneration({
          ...options,
          infraDir,
          signal: options.signal ?? signal,
        })
          .then((result) => {
            committed = result;
            writerCommits.set(ownWriter, result);
            return result;
          })
          .catch((error) => {
            if (
              error instanceof ConfigurationGenerationError &&
              error.result.outcome === "committed"
            )
              writerCommits.set(ownWriter, {
                revisionId: error.result.revisionId,
                enabledServiceIds: error.result.enabledServiceIds,
                warnings: [],
                stackFileProblems: [],
                serviceFileReport: [],
              });
            // Only this awaited native writer attempt, without an injected hook,
            // can record conclusive nonpublication while ownership is still held.
            if (
              error instanceof ConfigurationGenerationError &&
              error.result.outcome === "not_committed" &&
              !error.result.cleanupFailed &&
              options.revisionId &&
              options.expectedCurrentRevisionId &&
              options.operationKey &&
              options.installationId &&
              /^opk1_[A-Za-z0-9_-]{16,64}$/.test(options.operationKey) &&
              !options.beforeCommit &&
              !options.afterGenerationRename &&
              !options.afterCommit
            ) {
              try {
                if (currentConfigurationGeneration(infraDir) === options.expectedCurrentRevisionId)
                  pendingNonCommits.set(
                    error,
                    Object.freeze({
                      infraDir,
                      installationId: options.installationId,
                      operationKey: options.operationKey,
                      revisionId: options.revisionId,
                      expectedCurrentRevisionId: options.expectedCurrentRevisionId,
                      result: Object.freeze({ ...error.result }),
                    }),
                  );
              } catch {
                /* An unreadable pointer cannot prove nonpublication. */
              }
            }
            throw error;
          });
        return pending;
      },
    };
    writer = ownWriter;
    liveWriters.add(writer);
    value = await run(writer);
  } catch (error) {
    failure =
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  active = false;
  if (writer) liveWriters.delete(writer);
  // Even a misbehaving callback that did not await commit cannot release its fence early.
  try {
    await pending;
  } catch (error) {
    if (error instanceof ConfigurationGenerationError && error.result.outcome === "committed") {
      failure = new ConfigurationGenerationError(error.result, failure ?? error);
    } else {
      failure ??=
        error instanceof Error
          ? error
          : new Error("Configuration generation failed", { cause: error });
    }
  }
  if (failure && release) {
    // A failed switch can leave either side of the rename current. Repair
    // before unlocking so rollback can read the selection it must undo.
    try {
      repairSelectionView(infraDir, selectionEnv);
    } catch {
      // Preserve the original commit evidence. Startup retries the repair.
    }
  }
  const followUpFailed = failure !== undefined;
  let cleanupFailed = false;
  try {
    release?.();
  } catch (error) {
    cleanupFailed = true;
    failure ??=
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  if (failure) {
    const result: ConfigurationApplyResult =
      failure instanceof ConfigurationGenerationError
        ? failure.result
        : committed
          ? {
              outcome: "committed",
              revisionId: committed.revisionId,
              enabledServiceIds: committed.enabledServiceIds,
              followUp: followUpFailed ? "failed" : "complete",
              cleanupFailed: false,
            }
          : {
              outcome: "not_committed",
              reason: failure instanceof ConfigurationWriterBusyError ? "busy" : "failed",
              cleanupFailed: false,
            };
    const wrapped = new ConfigurationGenerationError(
      { ...result, cleanupFailed: result.cleanupFailed || cleanupFailed },
      failure,
    );
    const original = failure instanceof Error ? pendingNonCommits.get(failure) : undefined;
    if (
      original &&
      !cleanupFailed &&
      wrapped.result.outcome === "not_committed" &&
      !wrapped.result.cleanupFailed
    ) {
      const proof = Object.freeze({}) as OriginalConfigurationGenerationNonCommit;
      nonCommitSources.set(proof, original);
      nonCommitErrors.set(wrapped, proof);
    }
    throw wrapped;
  }
  return value;
}

/**
 * Create the generations directory, drop interrupted writes and prune old
 * generations. The applied generation is never pruned.
 */
export async function initializeConfigurationGenerations(infraDir: string): Promise<void> {
  return withConfigurationGenerationWriter(infraDir, async () => {
    await initializeOwnedConfigurationGenerations(infraDir);
    repairSelectionView(infraDir);
  });
}

/**
 * Render a generation from the manifests and `input`, make it the applied one
 * and bring the files that follow it up to date.
 */
export async function commitConfigurationGeneration(
  options: CommitConfigurationOptions,
): Promise<CommittedConfiguration> {
  return withConfigurationGenerationWriter(
    options.infraDir,
    (writer) => writer.commit(options),
    options.signal,
  );
}

/**
 * Moves `current` to a retained generation, writes its applied roots back to
 * service-selection.json unless OPENMAPX_ENABLED_SERVICES sets the selection,
 * and republishes the Traefik dynamic files its commit published from the
 * release, and its routes, byte for byte. The files the operator's overrides
 * supply now (`auth.yml`) stay exactly as they are: neither replaced by an
 * older copy nor removed because the generation lacks them. Renders nothing,
 * so every recreate afterwards uses the bytes that generation ran with. A
 * generation committed before its dynamic files were kept leaves the dynamic
 * directory as it is: `routesRestored` is false. Running it again after an
 * interruption reaches the same state. With `expectedCurrentRevisionId`, it
 * changes nothing and throws {@link ConfigurationGenerationConflictError}
 * unless `current` names that generation, checked under the writer lock.
 */
export async function makeGenerationCurrent(
  infraDir: string,
  revisionId: string,
  options: {
    expectedCurrentRevisionId?: string | null;
    /** Preserve separately saved roots while repairing a switch under an existing writer. */
    desiredSelection?: DesiredSelection;
    /** Complete the post-pointer work for the interrupted extension switch only. */
    finishStack?: Pick<CommitConfigurationOptions, "services" | "releaseServiceFiles">;
    writer?: ConfigurationGenerationWriter;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<{ previousRevisionId: string | null; routesRestored: boolean }> {
  let switched: string[] | undefined;
  const switchGeneration = async () => {
    // Switching would start an old generation and overwrite the kit's selection.
    assertNoRestoreInProgress(infraDir);
    // Validates the name and that the generation is still retained under generations/.
    configurationGenerationComposeFile(infraDir, revisionId);
    if (options.expectedCurrentRevisionId !== undefined) {
      const current = currentConfigurationGeneration(infraDir);
      // Thrown once the writer is released, so the caller sees the conflict itself.
      if (current !== options.expectedCurrentRevisionId) return { conflict: current };
    }
    const roots = readGenerationSelectedRoots(infraDir, revisionId);
    const dynamic = readGenerationTraefikDynamic(infraDir, revisionId);
    const operatorDynamic = dynamic ? readTraefikDynamicOverrideNames(infraDir) : new Set<string>();
    if (ensureConfigurationGenerationBase(infraDir, revisionId))
      await syncDirectory(dirname(configurationGenerationBasePath(infraDir, revisionId)));
    const previousRevisionId = currentConfigurationGeneration(infraDir);
    if (previousRevisionId !== revisionId) {
      const enabled = Object.keys(readGenerationServiceVolumes(infraDir, revisionId));
      const pointer = join(infraDir, CURRENT_CONFIGURATION);
      const nonce = randomUUID().replaceAll("-", "");
      const pointerTemporary = join(dirname(pointer), `.${basename(pointer)}.${nonce}.tmp`);
      invalidateAppliedSelection(infraDir);
      await invalidateDataPlan(infraDir);
      symlinkSync(pointerTarget(revisionId), pointerTemporary);
      try {
        renameSync(pointerTemporary, pointer);
        switched = enabled;
      } catch (error) {
        rmSync(pointerTemporary, { force: true });
        throw error;
      }
      await syncDirectory(dirname(pointer));
    }
    await publishDataPlan(infraDir, revisionId);
    if (!parseServiceIdList((options.env ?? process.env)[SERVICE_SELECTION_ENV]))
      if (options.desiredSelection?.source === "default") removeServiceSelectionFile(infraDir);
      else writeServiceSelectionFile(infraDir, options.desiredSelection?.roots ?? roots);
    publishAppliedSelection(
      infraDir,
      { revisionId, ...readAppliedComposeSelection(infraDir, revisionId) },
      options.env,
    );
    if (options.finishStack && dynamic) {
      const input = readGenerationConfiguration(infraDir, revisionId);
      const release =
        options.finishStack.releaseServiceFiles ??
        releaseServiceFiles(options.finishStack.services);
      const { serviceFiles, overrides, resolved, rendered } = renderConfiguration({
        infraDir,
        services: options.finishStack.services,
        input,
        release: input.release,
        releaseServiceFiles: release,
        allowMissingSelected: options.desiredSelection?.source === "default",
      });
      const expected = readOwnGenerationFile(
        join(dirname(configurationGenerationComposeFile(infraDir, revisionId)), OVERRIDE_INPUTS),
        [0o400n, 0o600n],
      );
      if (
        serializeOverrideInputs(serviceFiles, overrides, new Set(resolved.enabledIdsOrdered)) !==
        expected
      )
        throw Error("Service overrides changed since the extension generation was committed");
      staleOverrides(infraDir, overrides, { record: true });
      const problems = writeStackFiles(
        infraDir,
        resolved.enabled,
        dynamic.routes.toString("utf8"),
        serviceFiles,
        rendered.writableBindDirs ?? [],
      );
      if (problems.length) throw Error(problems.join("\n"));
    } else if (dynamic)
      writeTraefikDynamicDirectory(infraDir, dynamic.files, dynamic.routes, operatorDynamic);
    return { previousRevisionId, routesRestored: dynamic !== null };
  };
  if (options.writer) assertConfigurationGenerationWriter(options.writer);
  const result = await (options.writer
    ? switchGeneration()
    : withConfigurationGenerationWriter(infraDir, switchGeneration, undefined, options.env)
  ).catch((error: unknown) => {
    if (!switched) throw error;
    throw new ConfigurationGenerationError(
      {
        outcome: "committed",
        revisionId,
        enabledServiceIds: switched,
        followUp: "failed",
        cleanupFailed: error instanceof ConfigurationGenerationError && error.result.cleanupFailed,
      },
      error,
    );
  });
  if ("conflict" in result) throw new ConfigurationGenerationConflictError(result.conflict ?? null);
  return result;
}
