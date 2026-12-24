import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { processExitCode } from "./docker";
import { cliProcessOptions } from "./execution-deadline";
import { repoPaths } from "./paths";
import { requireProviderBaseline } from "./provider-baseline";

const { RELEASE_SELECTOR_ENV, RELEASE_PINNED_SERVICE_IDS } = coreServices;

export type ReleaseManifest = coreServices.ReleaseManifest;

export type ReleaseDockerRunner = (
  args: string[],
) => Promise<{ stdout: string; exitCode: number; stderr: string }>;

async function defaultDocker(args: string[]) {
  // A timed-out manifest copy still needs to remove its temporary container.
  const options =
    args[0] === "rm" && args[1] === "-f"
      ? { timeout: 5000, forceKillAfterDelay: 2000 }
      : cliProcessOptions();
  const result = await execa("docker", args, { ...options, reject: false });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: processExitCode(result),
  };
}

function expectOk(result: { exitCode: number; stderr: string }, what: string): void {
  if (result.exitCode !== 0) {
    throw new Error(`${what} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
  }
}

const coordinatorGuidance =
  "Data Manager already uses the selected release. Run `openmapx update check` on the host and review the apply command it prints. " +
  "For recovery, reselect the exact immutable pin used by the existing Data Manager.";

/** A failed Docker read is never proof that an existing coordinator is absent. */
async function inspectCoordinator(docker: ReleaseDockerRunner) {
  const listing = await docker([
    "container",
    "ls",
    "--all",
    "--no-trunc",
    "--filter",
    `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`,
    "--filter",
    "label=com.docker.compose.service=data-manager",
    "--format",
    "{{.ID}}",
  ]);
  expectOk(listing, "Docker coordinator observation");
  if (listing.stdout.length > 1024) throw Error("Coordinator observation exceeds its bound");
  const ids = listing.stdout.trim() ? listing.stdout.trim().split(/\r?\n/) : [];
  if (!ids.length) return null;
  const id = ids[0];
  if (ids.length !== 1 || !id || !/^[a-f0-9]{64}$/.test(id))
    throw Error("Coordinator identity is ambiguous or unavailable");
  const result = await docker([
    "container",
    "inspect",
    "--format",
    '{"Id":{{json .Id}},"Image":{{json .Image}},"ConfigImage":{{json .Config.Image}}}',
    id,
  ]);
  expectOk(result, "Docker coordinator identity");
  if (result.stdout.length > 4096) throw Error("Coordinator observation exceeds its bound");
  const row = JSON.parse(result.stdout) as Record<string, unknown> | null;
  if (
    !row ||
    row.Id !== id ||
    typeof row.Image !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(row.Image) ||
    typeof row.ConfigImage !== "string" ||
    row.ConfigImage.length > 512 ||
    /[\0\r\n]/.test(row.ConfigImage)
  )
    throw Error("Coordinator identity is unavailable");
  return { imageId: row.Image, reference: row.ConfigImage };
}

export async function assertCoordinatorSelection(
  manifest: ReleaseManifest,
  docker: ReleaseDockerRunner,
) {
  const current = await inspectCoordinator(docker);
  if (!current) return;
  const reference = manifest.images["data-manager"];
  if (current.reference !== reference) throw Error(coordinatorGuidance);
  const image = await docker(["image", "inspect", "--format", "{{.Id}}", reference]);
  expectOk(image, "Docker coordinator image");
  if (image.stdout.trim() !== current.imageId)
    throw Error("Coordinator image identity is unavailable; selection was not changed");
}

/** `docker` as release resolution calls it: a failed command rejects, carrying its stderr. */
export function releaseResolutionDocker(
  docker: ReleaseDockerRunner = defaultDocker,
): coreServices.ReleaseResolutionDocker {
  return async (args) => {
    const result = await docker([...args]);
    if (result.exitCode !== 0)
      throw Object.assign(
        new Error(
          `docker ${args.slice(0, 2).join(" ")} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
        ),
        { stderr: result.stderr },
      );
    return result;
  };
}

/** The release the configured selection resolves to now: only the small manifest image is pulled. */
async function resolveConfiguredCandidate(
  docker: ReleaseDockerRunner,
  selection = coreServices.releaseSelection(),
): Promise<{ manifest: ReleaseManifest; ociDigest: string }> {
  if (selection.kind === "local") {
    throw new Error(`release resolution is disabled (${RELEASE_SELECTOR_ENV}=local)`);
  }
  const { manifest, ociDigest } = await coreServices.resolveReleaseManifest(selection.selector, {
    repository: selection.manifestRepository,
    docker: releaseResolutionDocker(docker),
  });
  return { manifest, ociDigest };
}

/** Check a candidate and cache its manifest; the pins and running services stay as they are. */
export async function checkRelease(opts: { docker?: ReleaseDockerRunner; infraDir?: string } = {}) {
  const infraDir = opts.infraDir ?? repoPaths().infraDir;
  const selection = coreServices.releaseSelection();
  if (selection.kind === "local") throw new coreServices.ReleaseChannelDisabledError();
  const candidate = await resolveConfiguredCandidate(opts.docker ?? defaultDocker, selection);
  const appliedDigest = coreServices.readAppliedRelease(infraDir)?.manifestDigest;
  const cached = coreServices.cacheReleaseManifest(infraDir, candidate.manifest, {
    ociDigest: candidate.ociDigest,
    retain: appliedDigest ? [appliedDigest] : [],
  });
  coreServices.recordReleaseCheck(infraDir, {
    selector: selection.selector,
    manifestDigest: cached.manifestDigest,
    ociDigest: candidate.ociDigest,
    checkedAt: new Date().toISOString(),
  });
  return { ...candidate, ...cached, configuredSelector: selection.selector };
}

export function touchesReleasePinnedServices(serviceIds: readonly string[]): boolean {
  return serviceIds.some((id) => (RELEASE_PINNED_SERVICE_IDS as readonly string[]).includes(id));
}

/** Clearing a pin does not turn an installed database into a clean bootstrap. */
function assertRecoverySelection(infraDir: string, manifest: ReleaseManifest): void {
  const required = coreServices.readRecoveryRelease(infraDir);
  if (required && required.manifestDigest !== coreServices.releaseManifestDigest(manifest))
    throw Error(
      `Restore the retained release ${required.release} first (manifest ${required.manifestDigest}). Use openmapx update apply or openmapx control rollback to change releases.`,
    );
}

/**
 * The release a start renders: the applied generation's pins, else, at
 * bootstrap, the release the configured selection resolves to now. Null under
 * `OPENMAPX_RELEASE=local`. Throws when release images would start without
 * pins.
 */
export async function releaseForStart(
  opts: { docker?: ReleaseDockerRunner; infraDir?: string } = {},
): Promise<{ manifest: ReleaseManifest | null; resolved: boolean }> {
  const infraDir = opts.infraDir ?? repoPaths().infraDir;
  const applied = coreServices.readAppliedRelease(infraDir);
  if (applied) {
    requireProviderBaseline(applied.manifest.databaseMigrationHead.when);
    return { manifest: applied.manifest, resolved: false };
  }
  const selection = coreServices.releaseSelection();
  if (selection.kind === "local") return { manifest: null, resolved: false };
  let candidate: { manifest: ReleaseManifest; ociDigest: string };
  try {
    candidate = await resolveConfiguredCandidate(opts.docker ?? defaultDocker, selection);
  } catch (error) {
    throw new Error(unpinnedReleaseWarning((error as Error).message));
  }
  requireProviderBaseline(candidate.manifest.databaseMigrationHead.when);
  assertRecoverySelection(infraDir, candidate.manifest);
  await assertCoordinatorSelection(candidate.manifest, opts.docker ?? defaultDocker);
  coreServices.cacheReleaseManifest(infraDir, candidate.manifest, {
    ociDigest: candidate.ociDigest,
    retain: [],
  });
  return { manifest: candidate.manifest, resolved: true };
}

export function unpinnedReleaseWarning(reason: string): string {
  return (
    `The applied configuration pins no release and the release manifest could not be resolved (${reason}). ` +
    "Refusing to start release images without pins. " +
    "Select a release with `openmapx compose release` once the registry is reachable, or set " +
    `${RELEASE_SELECTOR_ENV}=local to run local images deliberately.`
  );
}

/** What the applied generation pins, read locally without the registry. */
export function releaseStatusLines(infraDir = repoPaths().infraDir): string[] {
  const applied = coreServices.readAppliedRelease(infraDir);
  const selection = coreServices.releaseSelection();
  const disabled = selection.kind === "local";
  if (!applied)
    return [
      disabled
        ? "Release pinning disabled; the applied configuration pins no release."
        : "The applied configuration pins no release. Run `openmapx compose release`.",
    ];
  return [
    `Configured selection: ${disabled ? "local" : selection.selector}; the pins stay until a release is selected or cleared.`,
    ...(disabled ? ["Release resolution disabled; the applied pins still apply."] : []),
    `Pinned release: ${applied.manifest.release} (manifest ${applied.manifestDigest})`,
    ...coreServices.RELEASE_IMAGE_NAMES.map((name) => `${name}: ${applied.manifest.images[name]}`),
    "These are the applied configuration's pins; running containers have not been inspected.",
  ];
}

/** Validates and caches a bootstrap or recovery selection without changing applied pins. */
export async function selectRelease(
  opts: {
    resolve?: () => Promise<ReleaseManifest>;
    report?: (line: string) => void;
    docker?: ReleaseDockerRunner;
    infraDir?: string;
  } = {},
): Promise<ReleaseManifest> {
  const infraDir = opts.infraDir ?? repoPaths().infraDir;
  const applied = coreServices.readAppliedRelease(infraDir);
  const previous = applied?.manifest;
  const { manifest, ociDigest } = opts.resolve
    ? { manifest: await opts.resolve(), ociDigest: null }
    : await resolveConfiguredCandidate(opts.docker ?? defaultDocker);
  if (applied && coreServices.releaseManifestDigest(manifest) !== applied.manifestDigest)
    throw Error(
      "The applied configuration pins a different release manifest. Use openmapx update apply or openmapx control rollback.",
    );
  requireProviderBaseline(manifest.databaseMigrationHead.when);
  if (!applied) assertRecoverySelection(infraDir, manifest);
  await assertCoordinatorSelection(manifest, opts.docker ?? defaultDocker);
  coreServices.cacheReleaseManifest(infraDir, manifest, {
    ociDigest,
    retain: applied ? [applied.manifestDigest] : [],
  });
  const report = opts.report ?? (() => undefined);
  report(`Previous release: ${previous?.release ?? "none"}`);
  report(`Candidate release: ${manifest.release}`);
  for (const name of coreServices.RELEASE_IMAGE_NAMES) {
    const before = previous?.images[name].split("@")[1];
    const after = manifest.images[name].split("@")[1];
    report(
      `${name}: ${before ? (before === after ? "reused" : "changed") : "no previous pin"} (${before ?? "none"} → ${after})`,
    );
  }
  return manifest;
}

/** Refuses to clear pins whose data-manager image the running coordinator uses. */
export async function assertReleaseClearable(
  opts: { docker?: ReleaseDockerRunner; infraDir?: string } = {},
): Promise<string | null> {
  if (process.env.OPENMAPX_LAUNCHER_VERSION !== undefined)
    throw Error(
      "The launcher requires a pinned release. To use local images, run pnpm openmapx compose release --clear from a source checkout.",
    );
  const applied = coreServices.readAppliedRelease(opts.infraDir ?? repoPaths().infraDir);
  if (!applied) return null;
  const current = await inspectCoordinator(opts.docker ?? defaultDocker);
  if (current?.reference === applied.manifest.images["data-manager"])
    throw Error(coordinatorGuidance);
  return applied.manifest.release;
}
