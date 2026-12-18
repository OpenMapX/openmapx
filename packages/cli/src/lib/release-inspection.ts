import { accessSync, constants, lstatSync } from "node:fs";
import { join } from "node:path";
import type { OpsResultFor } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { releaseIncompatibilities } from "./release-extension-compatibility";
import {
  createImageInspection,
  type DockerCommandContext,
  type DockerCommandRunner,
} from "./release-images";

/**
 * A Compose file must be a real, readable, non-symlinked regular file before it
 * can be treated as an input. Directories, dangling symlinks, and unreadable
 * entries are reported as absent rather than ready.
 */
function isRegularComposeFile(path: string): boolean {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
function infraDirectory(rootDir: string): string {
  return join(rootDir, "infra", "docker");
}

function stackBindings(rootDir: string) {
  const infraDir = infraDirectory(rootDir);
  const repositoryPaths: coreServices.StackPaths = {
    infraDir,
    composePath: coreServices.currentConfigurationFile(
      infraDir,
      coreServices.GENERATED_COMPOSE_FILE,
    ),
  };
  return {
    repositoryPaths,
    stackArgs: () => coreServices.stackComposeArgs(repositoryPaths, isRegularComposeFile),
  };
}

const SOURCE_REVISION_PATTERN = /^[a-f0-9]{40}$/;
function collectAvailableReleases(input: {
  infraDir: string;
  imagePrefix: string;
  uid?: number;
  applied: coreServices.GenerationRelease | null;
  checked: { manifest: coreServices.ReleaseManifest; manifestDigest: string };
  relation: coreServices.ReleaseRelation | undefined;
}): string[] {
  const { infraDir, imagePrefix, uid, applied, checked, relation } = input;
  const candidateVersion = checked.manifest.product?.version;
  if (!applied) return candidateVersion ? [candidateVersion] : [];
  if (relation === "same" || relation === "older") return [];
  if (relation === "promoted") return candidateVersion ? [candidateVersion] : [];
  if (checked.manifest.sourceSequence === applied.manifest.sourceSequence) {
    return relation === "rebuild" && candidateVersion ? [candidateVersion] : [];
  }
  if (checked.manifest.sourceSequence < applied.manifest.sourceSequence) return [];
  const byVersion = new Map<string, coreServices.ReleaseManifest>();
  for (const entry of coreServices.cachedReleases(infraDir, imagePrefix, { uid })) {
    const version = entry.manifest.product?.version;
    if (!version) continue;
    if (
      entry.manifest.sourceSequence > applied.manifest.sourceSequence &&
      entry.manifest.sourceSequence <= checked.manifest.sourceSequence
    ) {
      byVersion.set(version, entry.manifest);
    }
  }
  if (candidateVersion) byVersion.set(candidateVersion, checked.manifest);
  const sorted = [...byVersion.entries()]
    .sort(([versionA, manifestA], [versionB, manifestB]) => {
      if (manifestA.sourceSequence !== manifestB.sourceSequence) {
        return manifestA.sourceSequence - manifestB.sourceSequence;
      }
      const timeDiff = Date.parse(manifestA.createdAt) - Date.parse(manifestB.createdAt);
      if (timeDiff !== 0) return timeDiff;
      return versionA.localeCompare(versionB);
    })
    .map(([version]) => version);
  return sorted.length > 64 ? sorted.slice(sorted.length - 64) : sorted;
}

export function releaseInspection(
  rootDir: string,
  runDocker: DockerCommandRunner,
  uid = process.geteuid?.(),
  injected = false,
) {
  const infraDir = infraDirectory(rootDir);
  const { repositoryPaths, stackArgs } = stackBindings(rootDir);
  /** The release last checked for the configured selector, which an update can apply. */
  const available = () => {
    const configured = coreServices.releaseSelection();
    if (configured.kind === "local") return undefined;
    const check = coreServices.checkedRelease(infraDir, configured.selector, { uid });
    if (!check) return undefined;
    try {
      const manifest = coreServices.readCachedReleaseManifest(
        infraDir,
        check.manifestDigest,
        configured.imagePrefix,
        { uid },
      );
      return {
        manifest,
        manifestDigest: check.manifestDigest,
        checkedSelector: check.selector,
        checkedAt: check.checkedAt,
      };
    } catch {
      return undefined;
    }
  };
  const inspectCurrentImagesBytes = async (
    applied: coreServices.GenerationRelease,
  ): Promise<number | undefined> => {
    if (!injected && !isRegularComposeFile(repositoryPaths.composePath)) {
      return undefined;
    }
    // Only the images the applied configuration runs: an unselected
    // service's image may have been pruned, and a missing image is not
    // running. Each is inspected alone, so one absent reference does not hide
    // the others.
    let selected: ReadonlySet<string>;
    try {
      const revisionId = coreServices.currentConfigurationGeneration(infraDir);
      if (!revisionId) return undefined;
      selected = new Set(coreServices.readAppliedComposeServiceIds(infraDir, revisionId));
    } catch {
      return undefined;
    }
    const references = Object.entries(coreServices.releaseServiceImages(applied.manifest))
      .filter(([serviceId]) => selected.has(serviceId))
      .map(([, reference]) => reference);
    let total = 0;
    let inspected = 0;
    for (const reference of new Set(references)) {
      let output: string;
      try {
        output = await runDocker(["image", "inspect", "--format", "{{.Size}}", reference], {
          signal: AbortSignal.timeout(5_000),
          emitLog: () => {},
        });
      } catch {
        continue;
      }
      const line = output.trim();
      if (!/^\d+$/.test(line)) return undefined;
      const size = Number(line);
      if (!Number.isSafeInteger(size)) return undefined;
      total += size;
      if (!Number.isSafeInteger(total)) return undefined;
      inspected += 1;
    }
    // Nothing inspected means Docker did not answer, not that nothing runs.
    return inspected > 0 ? total : undefined;
  };
  const readInspectFingerprint = async (): Promise<coreServices.DatabaseFingerprint | null> => {
    if (!injected && !isRegularComposeFile(repositoryPaths.composePath)) {
      return null;
    }
    try {
      return await coreServices.readDatabaseFingerprint(infraDir, {
        retryForMs: 0,
        run: injected
          ? async (args, runOptions) => ({
              stdout: await runDocker([...stackArgs(), ...args], {
                signal: runOptions.signal ?? AbortSignal.timeout(5_000),
                emitLog: () => {},
              }),
            })
          : undefined,
      });
    } catch {
      return null;
    }
  };
  const inspectRelease = async (): Promise<OpsResultFor<"release.inspect">> => {
    const configured = coreServices.releaseSelection();
    // The applied generation's pin is the current release.
    const applied = coreServices.readAppliedRelease(infraDir);
    const checked = available();
    const protocols = checked && coreServices.releaseExtensionProtocols(checked.manifest);
    const compatibility =
      protocols && checked
        ? { protocols, incompatible: releaseIncompatibilities(rootDir, checked.manifest) ?? [] }
        : null;
    const relation =
      applied && checked ? coreServices.releaseRelation(applied, checked) : undefined;
    const fingerprint = checked ? await readInspectFingerprint() : null;
    // The Updates page displays this refusal. The host checks eligibility
    // independently when the operator runs update apply.
    const refusal =
      applied && checked
        ? coreServices.releaseRefusal({
            current: applied,
            candidate: checked,
            fingerprint,
          })
        : null;
    const migratesDatabase =
      checked && fingerprint !== null
        ? fingerprint.newestMigrationAt === null ||
          fingerprint.newestMigrationAt < checked.manifest.databaseMigrationHead.when
        : undefined;
    const availableReleases =
      checked && configured.kind !== "local"
        ? collectAvailableReleases({
            infraDir,
            imagePrefix: configured.imagePrefix,
            uid,
            applied,
            checked,
            relation,
          })
        : [];
    const sourceRevision = (raw: unknown) =>
      typeof raw === "string" && SOURCE_REVISION_PATTERN.test(raw) ? raw : undefined;
    const availableSourceRevision = sourceRevision(checked?.manifest.producer.sourceRevision);
    const currentSourceRevision = sourceRevision(applied?.manifest.producer.sourceRevision);
    const currentImagesBytes = applied ? await inspectCurrentImagesBytes(applied) : undefined;
    return {
      configuredSelector: configured.kind === "local" ? "local" : configured.selector,
      ...(applied
        ? {
            currentReleaseId: applied.manifest.release,
            ...(applied.manifest.product
              ? { currentVersion: applied.manifest.product.version }
              : {}),
            currentSequence: applied.manifest.sourceSequence,
            ...(currentSourceRevision ? { currentSourceRevision } : {}),
            currentCreatedAt: applied.manifest.createdAt,
            ...(currentImagesBytes !== undefined ? { currentImagesBytes } : {}),
          }
        : {}),
      ...(checked
        ? {
            availableReleaseId: checked.manifest.release,
            ...(checked.manifest.product
              ? {
                  availableVersion: checked.manifest.product.version,
                  availableImpacts: coreServices.releaseImpacts(checked.manifest),
                }
              : {}),
            availableDigest: checked.manifestDigest,
            checkedSelector: checked.checkedSelector,
            checkedAt: checked.checkedAt,
            availableSequence: checked.manifest.sourceSequence,
            availableCreatedAt: checked.manifest.createdAt,
            ...(availableSourceRevision ? { availableSourceRevision } : {}),
            ...(availableReleases.length > 0 ? { availableReleases } : {}),
            ...(relation ? { relation } : {}),
            ...(refusal
              ? {
                  refusal: {
                    code: refusal.code,
                    message: refusal.message.slice(0, 512),
                  },
                }
              : {}),
            ...(migratesDatabase !== undefined ? { migratesDatabase } : {}),
            ...(compatibility
              ? {
                  availableExtensionProtocols: compatibility.protocols,
                  availableIncompatibleExtensions: compatibility.incompatible,
                }
              : {}),
          }
        : {}),
    };
  };
  const { inspectImageId, observePinnedImage } = createImageInspection(runDocker);
  return {
    inspect: inspectRelease,
    inspectSystem: async (
      context: DockerCommandContext,
    ): Promise<OpsResultFor<"system.inspect">> => {
      const release = await inspectRelease();
      const manifest = available()?.manifest;
      let dockerReachable = false;
      try {
        await runDocker(["info", "--format", "{{.ServerVersion}}"], context);
        dockerReachable = true;
      } catch {
        dockerReachable = false;
      }
      const composeArgs = stackArgs();
      // Path existence alone is not readiness: a directory, an unreadable file,
      // or an unparseable document would all report ready and then fail every
      // later maintenance action. Validate through the Compose boundary itself.
      let composeReady = isRegularComposeFile(repositoryPaths.composePath);
      if (composeReady && dockerReachable) {
        try {
          await runDocker([...composeArgs, "config", "-q"], context);
        } catch {
          composeReady = false;
        }
      } else if (composeReady) {
        composeReady = false;
      }
      const serviceImages = manifest ? coreServices.releaseServiceImages(manifest) : undefined;
      const services: OpsResultFor<"system.inspect">["services"] = [];
      for (const serviceId of coreServices.RELEASE_PINNED_SERVICE_IDS) {
        const pinnedImage = serviceImages?.[serviceId];
        let containerId: string | undefined;
        // A thrown or unparseable `ps -q` is an absent observation, not an
        // observed-absent container. Only an exact empty result proves the
        // service is not running.
        let observed = false;
        if (dockerReachable && composeReady) {
          try {
            const value = (
              await runDocker([...composeArgs, "ps", "-q", serviceId], context)
            ).trim();
            if (value === "") observed = true;
            else if (/^[a-f0-9]{12,64}$/.test(value)) {
              containerId = value;
              observed = true;
            }
          } catch {
            observed = false;
          }
        }
        const runningImageId = containerId
          ? await inspectImageId(
              ["container", "inspect", "--format", "{{.Image}}", containerId],
              context,
            )
          : undefined;
        const pin =
          pinnedImage && runningImageId
            ? await observePinnedImage(runningImageId, pinnedImage, context)
            : {};
        const localImageId =
          pin.localImageId ??
          (pinnedImage && !runningImageId
            ? await inspectImageId(
                ["image", "inspect", "--format", "{{.Id}}", pinnedImage],
                context,
              )
            : undefined);
        const state =
          !dockerReachable || !composeReady || !pinnedImage || !observed
            ? "unknown"
            : !containerId
              ? "not_running"
              : pin.matches === undefined
                ? "unknown"
                : pin.matches
                  ? "current"
                  : "update_available";
        services.push({
          serviceId,
          containerState: !observed ? "unknown" : containerId ? "running" : "stopped",
          ...(pinnedImage ? { pinnedImage } : {}),
          ...(runningImageId ? { runningImageId } : {}),
          ...(localImageId ? { localImageId } : {}),
          releaseMember: pinnedImage !== undefined,
          state,
        });
      }
      return {
        dockerReachable,
        composeReady,
        maintenanceReady: dockerReachable && composeReady,
        release,
        services,
      };
    },
  };
}

import type { EngineHold } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
/**
 * Whether `.env` differs from what the generation a revert returns to
 * recorded of it; nothing when that record cannot be read.
 */
export function revertEnvironmentChanged(
  infraDir: string,
  revisionId: string,
): {
  revertEnvironmentChanged?: boolean;
  revertVariableNames?: { added: string[]; removed: string[] };
} {
  try {
    const { changed, added, removed } = services.environmentDifference(infraDir, revisionId);
    // Keep the optional list well within the release.status response budget.
    // If the record contains anything but names, omit the entire list.
    const names = { added, removed };
    const showNames =
      changed &&
      Buffer.byteLength(JSON.stringify(names)) <= 32 * 1024 &&
      [...added, ...removed].every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
    return {
      revertEnvironmentChanged: changed,
      ...(showNames ? { revertVariableNames: names } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Whether `.env` differs from what the current generation recorded of it;
 * nothing when no generation is current or either side cannot be read.
 */
export function environmentChanged(infraDir: string): { environmentChanged?: boolean } {
  try {
    const revisionId = services.currentConfigurationGeneration(infraDir);
    if (revisionId === null) return {};
    return { environmentChanged: services.environmentDifference(infraDir, revisionId).changed };
  } catch {
    return {};
  }
}

/** The services the current generation holds at an earlier image; nothing when there are none or they cannot be read. */
export function currentEngineHolds(infraDir: string): { engineHolds?: EngineHold[] } {
  let engineHolds: EngineHold[];
  try {
    engineHolds = services.readEngineHolds(infraDir);
  } catch {
    return {};
  }
  return engineHolds.length ? { engineHolds } : {};
}
