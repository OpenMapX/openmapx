/** Downloads a checked release's images before an update begins any maintenance.
 * Registry access and credentials stay with the operations agent. A registry
 * outage therefore fails the update while every service still runs the old
 * release; once maintenance has started, nothing is downloaded. */
import {
  type ConfigurationReleaseSnapshot,
  negotiateHelperInterface,
  parseHelperInterfaceVersions,
} from "@openmapx/core/build-artifacts";
import {
  type ConfigurationReleaseDownloads,
  OPS_KIND_POLICIES,
  RELEASE_HELPER_IMAGE_LABEL,
  type ReleasePlanRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { imageNeedForReference } from "./compose-images";
import { inspectConfigurationReleaseImages } from "./configuration-release-images";
import { preflightConfigurationRelease } from "./configuration-release-preflight";
import { type DockerRuntimeOptions, imagePullEnvironment, imagePullRunner } from "./docker-runtime";
import type { OwnedServiceResolver } from "./owned-services";
import { planCandidateRelease } from "./release-helper-plan";
import type { DockerCommandRunner } from "./release-images";
import type { OpsRuntime } from "./runtime";

type ExecFile = NonNullable<DockerRuntimeOptions["execFile"]>;

/** Makes every pinned image present locally and returns the observed Docker IDs.
 * An image already present with its pinned digest and platform is not pulled
 * again. After a pull, a missing or different image is a failure. */
export async function pullConfigurationReleaseImages(input: {
  infraDir?: string;
  downloads: ConfigurationReleaseDownloads;
  execFile: ExecFile;
  signal: AbortSignal;
  emitLog?(stream: "stdout" | "stderr", message: string): void;
}) {
  const images: {
    image: ConfigurationReleaseDownloads["images"][number]["image"];
    imageId: string;
  }[] = [];
  for (const entry of input.downloads.images) {
    input.signal.throwIfAborted();
    const inspect = () =>
      inspectConfigurationReleaseImages({
        downloads: input.downloads,
        image: entry.image,
        execFile: input.execFile,
        signal: input.signal,
      });
    let observed = await inspect().then(
      ([value]) => value,
      () => undefined,
    );
    input.signal.throwIfAborted();
    if (!observed) {
      input.emitLog?.("stdout", `Pulling the ${entry.image} image`);
      await services.pullImage(entry.reference, "host", {
        infraDir: input.infraDir ?? "",
        env: imagePullEnvironment(),
        platform: input.downloads.platform,
        signal: input.signal,
        run: imagePullRunner({
          execFile: input.execFile,
          signal: input.signal,
          timeoutMs: () => OPS_KIND_POLICIES["release.images.pull"].timeoutMs,
        }),
      });
      observed = (await inspect())[0];
      if (!observed) throw Error("Pulled release image is unavailable");
    }
    images.push({ image: entry.image, imageId: observed.imageId });
  }
  return { images };
}

/** A Docker runner over `execFile` that reports the command's standard error through `emitLog`. */
function dockerRunner(execFile: ExecFile): DockerCommandRunner {
  return async (args, context) => {
    // Each command's own signal bounds it; this only caps a runaway process.
    const result = await execFile("docker", args, {
      signal: context.signal,
      timeout: OPS_KIND_POLICIES["release.images.pull"].timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    if (result.stderr) context.emitLog("stderr", result.stderr);
    return result.stdout;
  };
}

/**
 * Plans an update to a release whose five images are on the host: refuses a
 * candidate whose helper speaks no interface version this agent can launch,
 * runs the candidate's helper in plan mode, and pulls each image the plan
 * names that the host lacks.
 */
export async function planPulledRelease(input: {
  infraDir: string;
  rootDir: string;
  release: ConfigurationReleaseSnapshot;
  images: readonly { image: string; imageId: string }[];
  execFile: ExecFile;
  ownedServices: OwnedServiceResolver;
  signal: AbortSignal;
  emitLog?(stream: "stdout" | "stderr", message: string): void;
  timeoutMs?: number;
  loadServices?(): Promise<readonly services.LoadedService[]>;
}): Promise<ReleasePlanRecord> {
  const { release, execFile, signal } = input;
  const helperImageId = input.images.find((entry) => entry.image === "ops-agent")?.imageId;
  if (!helperImageId) throw Error("The candidate's operations-agent image was not pulled");
  const label = (
    await execFile(
      "docker",
      [
        "image",
        "inspect",
        "--format",
        `{{index .Config.Labels "${RELEASE_HELPER_IMAGE_LABEL}"}}`,
        helperImageId,
      ],
      { signal, timeout: 15_000, maxBuffer: 64 * 1024 },
    )
  ).stdout.trim();
  const version = negotiateHelperInterface(parseHelperInterfaceVersions(label));
  if (version === null) {
    const candidate = services.parseReleaseManifest(release.canonicalManifest, release.imagePrefix);
    const applied = services.readAppliedRelease(input.infraDir);
    throw new services.ReleaseRefusedError(
      applied
        ? services.helperInterfaceRefusal(applied.manifest, candidate)
        : {
            code: "helper_interface",
            message: `${services.releaseLabel(candidate)} cannot be applied by the running release's updater.`,
          },
    );
  }
  let ociDigest: string | null = null;
  try {
    ociDigest = services.readCachedReleaseOciDigest(input.infraDir, release.manifestDigest);
  } catch {
    ociDigest = null;
  }
  input.emitLog?.("stdout", "Planning the update with the candidate's release helper");
  const plan = await planCandidateRelease({
    infraDir: input.infraDir,
    rootDir: input.rootDir,
    helperImageId,
    version,
    to: {
      releaseId: release.releaseId,
      manifestDigest: `sha256:${release.manifestDigest}`,
      ociDigest,
      imagePrefix: release.imagePrefix,
      manifest: release.canonicalManifest,
      helperImageId,
    },
    runDocker: dockerRunner(execFile),
    ownedServices: input.ownedServices,
    signal,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  });
  input.emitLog?.(
    "stdout",
    `The update will recreate: ${plan.recreate.length > 0 ? plan.recreate.join(", ") : "nothing"}`,
  );
  for (const reference of plan.images) {
    signal.throwIfAborted();
    const present = () =>
      execFile("docker", ["image", "inspect", "--format", "{{.Id}}", reference], {
        signal,
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      }).then(
        ({ stdout }) => /^sha256:[a-f0-9]{64}$/.test(stdout.trim()),
        () => false,
      );
    if (await present()) continue;
    input.emitLog?.("stdout", `Pulling ${reference}`);
    const need = imageNeedForReference(reference, (await input.loadServices?.()) ?? []);
    await services.pullImage(reference, need.credentials, {
      extensionId: need.extensionId,
      infraDir: input.infraDir,
      env: imagePullEnvironment(),
      platform: release.downloads.platform,
      signal,
      run: imagePullRunner({
        execFile,
        signal,
        timeoutMs: () => OPS_KIND_POLICIES["release.images.pull"].timeoutMs,
      }),
    });
    if (!(await present())) throw Error("A pulled image the plan names is unavailable");
  }
  return plan;
}

export function installConfigurationReleaseImagesRuntime(
  runtime: OpsRuntime,
  options: {
    infraDir: string;
    rootDir: string;
    execFile: ExecFile;
    ownedServices: OwnedServiceResolver;
    loadServices?(): Promise<readonly services.LoadedService[]>;
  },
): void {
  runtime["release.images.pull"] = async (operation, context) => {
    // The preflight refuses an inapplicable release before anything is inspected or pulled.
    const release = await preflightConfigurationRelease({
      infraDir: options.infraDir,
      selection: { releaseId: operation.releaseId, manifestDigest: operation.manifestDigest },
      execFile: options.execFile,
      signal: context.signal,
    });
    const { images } = await pullConfigurationReleaseImages({
      infraDir: options.infraDir,
      downloads: release.downloads,
      execFile: options.execFile,
      signal: context.signal,
      emitLog: context.emitLog,
    });
    const plan = await planPulledRelease({
      loadServices: options.loadServices,
      infraDir: options.infraDir,
      rootDir: options.rootDir,
      release,
      images,
      execFile: options.execFile,
      ownedServices: options.ownedServices,
      signal: context.signal,
      emitLog: context.emitLog,
    });
    return { images, plan: { images: plan.images, recreate: plan.recreate } };
  };
}
