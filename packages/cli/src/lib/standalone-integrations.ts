import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isComponentId } from "@openmapx/core/component-id";
import { services as coreServices, gitShallowClone } from "@openmapx/core/server";
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { appendControlAudit } from "./control-audit";
import { extensionStores } from "./extension-host";
import { withHostTargets } from "./host-effect";
import { withInstalledCommandSignals } from "./installed-command-container";
import { log } from "./output";
import { launcherReach, repoPaths, resolveInvocationPath } from "./paths";
import { sha256File } from "./sha256-file";

type Change = { source: coreServices.IntegrationSource } | { integrationId: string };

async function apply(input: Change, signal: AbortSignal) {
  const { infraDir } = repoPaths();
  if (coreServices.openReleaseUpdate(infraDir))
    throw Error("An update is open. Run openmapx update status.");
  coreServices.assertNoRestoreInProgress(infraDir);
  const owners = coreServices.stableExtensionRecords(infraDir);
  const { integrations } = extensionStores();
  // No extension decision is pending. Recover an interrupted standalone replacement.
  await integrations.recover();
  const checked =
    "source" in input ? await integrations.inspect({ source: input.source }, signal) : null;
  if (checked && !checked.valid) throw Error(checked.problems.join("; "));
  const integrationId = "integrationId" in input ? input.integrationId : checked?.integrationId;
  if (!integrationId || !isComponentId(integrationId)) throw Error("Expected an integration ID.");
  if (
    owners.some(
      (owner) =>
        Object.hasOwn(owner.integrations, integrationId) ||
        owner.retainedClaims?.some((c) => c.kind === "integration" && c.name === integrationId),
    )
  )
    throw Error("The integration belongs to an extension.");
  const change =
    "source" in input
      ? { action: "integration.install", sha256: input.source.sha256, integrationId }
      : { action: "integration.remove", integrationId };
  appendControlAudit(infraDir, { ...change, phase: "requested" });
  let phase = "unconfirmed";
  try {
    if ("source" in input) {
      await integrations.publish({ integrationId, source: input.source }, signal);
      log.ok(`Installed ${integrationId}`);
    } else {
      const result = await integrations.remove({ integrationId }, signal);
      if (!result.removed) {
        phase = "unchanged";
        log.info(`${integrationId} was not installed.`);
        return;
      }
      log.ok(`Removed ${integrationId}`);
    }
    phase = "committed";
    log.info("Restart the API with openmapx services restart api.");
  } finally {
    appendControlAudit(infraDir, { ...change, phase });
  }
}

function underLease(run: (signal: AbortSignal) => Promise<void>) {
  const { infraDir } = repoPaths();
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  return withInstalledCommandSignals(AbortSignal.timeout(180_000), (signal) =>
    coreServices.withBackupStoreLock(
      infraDir,
      () =>
        withHostTargets(
          { kind: "integration.change", targets: [coreServices.CORE_SERVICE_ID.api] },
          () => run(signal),
        ),
      signal,
    ),
  );
}

export function removeStandaloneIntegration(integrationId: string) {
  return underLease((signal) => apply({ integrationId }, signal));
}
export interface HostInstallOptions {
  source: string;
  artifact?: boolean;
  sha256?: string;
  ref?: string;
}

/** Anything that looks like an address, so that a wrong one is refused as an address and never as a missing file. */
const REMOTE_SOURCE = /^(github:|git@|[a-z][a-z\d+.-]*:\/\/)/i;

/** The local source at `path`. A mistyped address with a password ends here too, so no message repeats a path that does not exist. */
function localSource(path: string): string {
  let source: string;
  try {
    source = resolveInvocationPath(path);
  } catch {
    throw new Error(`The launcher cannot reach this source. ${launcherReach()}.`);
  }
  if (!existsSync(source))
    throw new Error(
      "There is no file or directory at this path. An address must start with https://.",
    );
  return source;
}

export function installStandaloneIntegration(options: HostInstallOptions) {
  return underLease(async (signal) => {
    if (
      (options.artifact || options.sha256 !== undefined) &&
      !/^[a-f0-9]{64}$/i.test(options.sha256 ?? "")
    )
      throw new Error("Check the archive and supply its SHA-256 with --sha256.");
    const remote = REMOTE_SOURCE.test(options.source);
    if (remote && options.artifact && options.sha256) {
      if (!coreServices.extensionLocatorSchema.safeParse(options.source).success)
        throw new Error(
          "The archive's address must start with https:// and hold no credentials, query string or fragment.",
        );
      return apply(
        {
          source: {
            kind: "artifact",
            url: coreServices.canonicalExtensionLocator(options.source),
            sha256: options.sha256.toLowerCase(),
          },
        },
        signal,
      );
    }
    const work = mkdtempSync(join(tmpdir(), "openmapx-integration-upload-"));
    try {
      let archive: string;
      if (options.artifact) {
        archive = localSource(options.source);
        if (!statSync(archive).isFile()) throw new Error(`${archive} is not a file`);
      } else {
        const directory = remote
          ? await gitShallowClone({
              url: options.source.startsWith("github:")
                ? `https://github.com/${options.source.slice("github:".length)}.git`
                : options.source,
              ref: options.ref,
              targetDir: join(work, "clone"),
            })
          : localSource(options.source);
        archive = join(work, "integration.tar.gz");
        await packageIntegration({
          rootDir: repoPaths().root,
          source: directory,
          outFile: archive,
        });
      }
      const sha256 = await sha256File(archive);
      if (options.sha256 && options.sha256.toLowerCase() !== sha256) {
        throw new Error(`Artifact sha256 mismatch: expected ${options.sha256}, got ${sha256}`);
      }
      const uploads = coreServices.integrationUploadsDirectory(repoPaths().infraDir);
      mkdirSync(uploads, { recursive: true, mode: 0o700 });
      const upload = join(uploads, `${sha256}.tar.gz`);
      rmSync(upload, { force: true });
      copyFileSync(archive, upload, constants.COPYFILE_EXCL);
      try {
        await apply({ source: { kind: "upload", sha256 } }, signal);
      } finally {
        rmSync(upload, { force: true });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}
