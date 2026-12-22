/**
 * `openmapx backup restore-instance <name>`: rebuilds an instance on a fresh
 * host from one instance backup in the local store, in the backup's own
 * release. Every step is recorded in `infra/docker/state/restore-instance.json`,
 * whose open record keeps every other render and start away, and a run that
 * stops is continued with `--resume` from the step that did not finish.
 *
 * Steps 1 to 3 write files only: the progress file, the recovery kit and the
 * extension state. Nothing runs on the host before them. Steps 4 to 9 run
 * under one host lease on every service, taken once the extension records
 * exist: the first render, the database server, the extensions' roles, the
 * data, the second render and start, and the check.
 */
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import { type LeaseSettlement, TargetBusyError } from "@openmapx/core/build-artifacts";
import { canonicalJson, type ExecutionRef } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { type Command, Option } from "commander";
import { backupIntegrityProblems, componentFileProblem, sha256File } from "../lib/backup-common";
import { HostAttemptStillRunning, RESTORE_INSTANCE_LEASE_KIND } from "../lib/host-attempt-takeover";
import { HostTargetsBusyError } from "../lib/host-effect";
import { type reexecInImage, reexecInRelease } from "../lib/launcher-reexec";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { requireProviderBaseline } from "../lib/provider-baseline";
import { releaseResolutionDocker } from "../lib/release";
import {
  checkKit,
  FILE_STEPS,
  serviceOverrideFiles,
  verifyRestoredTransit,
} from "./backup-restore-instance-kit";
import { LEASED_STEPS, startDatabases } from "./backup-restore-instance-runtime";
import {
  assertCompatibleSchema,
  backupRelease,
  backupReleaseSelector,
  defaultDeps,
  kitBytes,
  kitComponent,
  pathExists,
  type RestoreInstanceDeps,
  type RestoreInstanceInput,
  type RestoreInstanceState,
  type RestoreRun,
  readKit,
  readStoredBackup,
  recordStep,
  type StoredBackup,
  saveState,
} from "./backup-restore-instance-types";

export { rewriteEnvAssignments } from "./backup-restore-instance-kit";
export { dependentClosure } from "./backup-restore-instance-runtime";
export {
  backupReleaseSelector,
  defaultDeps,
  type RestoreInstanceDeps,
  type RestoreInstanceInput,
  type RestoreInstanceLease,
  type RestoreInstanceReexecute,
  restoreExtensionRoleHelper,
  STOP_AFTER_SWAP_EXIT_CODE,
} from "./backup-restore-instance-types";

const LOCAL_RELEASE_REFUSAL =
  "This backup was made by a locally built release; pass --local-release to restore it with this CLI";
const NO_LAUNCHER_REFUSAL =
  "Run restore-instance through the openmapx launcher, which can switch to the backup's release";
const NO_CONTAINER_ID = "Cannot identify this launcher container; run openmapx control status";

/**
 * Re-executes in the backup's release unless this run already is that
 * release: returns the re-executed run's exit code, or null to go on here.
 */
async function switchToBackupRelease(
  input: RestoreInstanceInput,
  deps: RestoreInstanceDeps,
  backup: StoredBackup,
): Promise<number | null> {
  if (backup.manifest.scope === "instance") {
    const problem = await componentFileProblem(backup.directory, kitComponent(backup));
    if (problem) throw new Error(`Backup ${backup.name} does not match its manifest: ${problem}`);
    const env = parseEnv(
      kitBytes(await readKit(backup), coreServices.RECOVERY_KIT_PATHS.env).toString("utf8"),
    );
    const named = env[coreServices.RELEASE_REPOSITORY_ENV];
    if (named && named !== input.releaseRepository)
      throw new Error(
        "The recovery kit names a different release repository. Verify it independently and pass --release-repository <registry/namespace/release-manifest> to trust it.",
      );
  }
  requireProviderBaseline(backup.manifest.databaseMigration?.when);
  const release = backup.manifest.release;
  if (release === null) {
    if (process.env.OPENMAPX_LAUNCHER_VERSION !== undefined)
      throw new Error(
        `This local backup needs a compatible source checkout. Run pnpm openmapx backup restore-instance ${backup.name} --local-release${input.resume ? " --resume" : ""} there with the same restore options.`,
      );
    if (!input.localRelease) throw new Error(LOCAL_RELEASE_REFUSAL);
    return null;
  }
  const canonical = `sha256:${release.manifestDigest}`;
  if (process.env.OPENMAPX_LAUNCHER_RELEASE === canonical) {
    deps.print(`Running restore-instance in release ${release.release} (${canonical})`);
    return null;
  }
  if (process.env.OPENMAPX_LAUNCHER_VERSION === undefined) throw new Error(NO_LAUNCHER_REFUSAL);
  const selector = backupReleaseSelector(release);
  const argv = input.argv ?? process.argv.slice(2);
  const forwarded =
    input.releaseRepository !== coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY &&
    !argv.some((arg) => arg === "--release-repository" || arg.startsWith("--release-repository="))
      ? [...argv, "--release-repository", input.releaseRepository]
      : argv;
  return input.reexecute(selector, forwarded, {
    repository: input.releaseRepository,
    migrationWhen: backup.manifest.databaseMigration?.when,
    manifestDigest: canonical,
  });
}

/** Refuses a host whose compose project already has containers or volumes. */
async function assertNoComposeObjects(deps: RestoreInstanceDeps): Promise<void> {
  const filter = `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`;
  for (const args of [
    ["container", "ls", "--all", "--quiet", "--filter", filter],
    ["volume", "ls", "--quiet", "--filter", filter],
  ]) {
    const result = await deps.docker(args);
    if (result.exitCode !== 0) {
      throw new Error(
        `docker ${args.slice(0, 2).join(" ")} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
    if (result.stdout.trim() !== "") {
      throw new Error(
        `The compose project ${coreServices.STACK_PROJECT} already has containers or volumes on this host; restore-instance needs a fresh host`,
      );
    }
  }
}

/**
 * Step 1: the preconditions, then the progress file, created only when none
 * exists. A first run also checks the kit and asks about the journal before
 * it creates the file, so a backup refused for good leaves the host unfenced.
 * A resume checks the same backup instead, and neither the host's emptiness
 * nor its keys; it returns a run that already completed as well. Returns
 * "stopped" when the journal's backup was not confirmed.
 */
async function startOrResume(
  input: RestoreInstanceInput,
  deps: RestoreInstanceDeps,
  infraDir: string,
  backup: StoredBackup,
  launcherContainerId: string | null,
): Promise<RestoreRun | "stopped"> {
  const rootDir = resolve(infraDir, "..", "..");
  const owner = coreServices.checkoutOwner(infraDir);
  const euid = deps.euid();
  if (euid === undefined || euid === 0 || euid !== owner.uid) {
    throw new Error(`Run restore-instance as the owner of ${rootDir} (uid ${owner.uid})`);
  }
  const { manifest, name } = backup;
  if (manifest.scope !== "instance") {
    throw new Error(
      `Backup ${name} is a ${manifest.scope} backup; restore-instance needs an instance backup`,
    );
  }
  const refusal = coreServices.fullRestoreRefusal(manifest);
  if (refusal) throw new Error(refusal);
  // The manifest's own ceiling; the kit's retention applies once its settings are read.
  const expiry = coreServices.backupRetentionExpiry(manifest.createdAt, 36500, manifest.expiresAt);
  if (Date.parse(expiry) < Date.now()) {
    throw new Error(`Backup ${name} expired on ${expiry} and cannot be restored`);
  }
  const problems = await backupIntegrityProblems(backup.directory, manifest);
  if (problems.length > 0) {
    throw new Error(`Backup ${name} does not match its manifest: ${problems.join("; ")}`);
  }
  const kit = await readKit(backup);
  const manifestSha256 = await sha256File(backup.manifestPath);
  const cliRelease = process.env.OPENMAPX_LAUNCHER_RELEASE || null;

  if (input.resume) {
    const state = coreServices.readRestoreInstanceState(infraDir);
    if (state === null) {
      throw new Error("No restore-instance run is open on this host; start one without --resume");
    }
    if (state.backup !== name) {
      throw new Error(`The open restore-instance run restores backup ${state.backup}, not ${name}`);
    }
    if (state.manifestSha256 !== manifestSha256) {
      throw new Error(
        `The manifest of backup ${name} changed since the open run started; reset and start again`,
      );
    }
    if (state.cliRelease !== cliRelease) {
      throw new Error(
        `The open restore-instance run started in release ${state.cliRelease ?? "of this checkout"}, and only that release resumes it`,
      );
    }
    // A completed run is returned too: a kill after its last save can leave its lease held.
    return {
      input,
      deps,
      infraDir,
      rootDir,
      backup,
      kit,
      launcherContainerId,
      state,
      checked: null,
      release: await backupRelease(input, deps, backup, rootDir),
    };
  }

  const open = coreServices.readRestoreInstanceState(infraDir);
  if (open !== null) {
    throw new Error(
      open.completedAt === null
        ? `A restore-instance run of backup ${open.backup} is already open on this host; pass --resume to continue it`
        : `This host was already restored from backup ${open.backup}; restore-instance needs a fresh host`,
    );
  }
  await assertNoComposeObjects(deps);
  if (pathExists(join(infraDir, "secrets", "secrets-key"))) {
    throw new Error(
      "infra/docker/secrets/secrets-key exists; restore-instance needs a fresh host, where nothing was rendered",
    );
  }
  const checked = await checkKit({ input, deps, infraDir, rootDir, backup, kit });
  if (checked === null) return "stopped";
  const release = await backupRelease(input, deps, backup, rootDir);
  const now = new Date().toISOString();
  const state: RestoreInstanceState = {
    version: 1,
    runId: randomUUID(),
    backup: name,
    manifestSha256,
    cliRelease,
    startedAt: now,
    steps: { "1": { at: now } },
    wrote: [],
    lease: null,
    completedAt: null,
  };
  coreServices.writeRestoreInstanceState(infraDir, state, { exclusive: true });
  return {
    input,
    deps,
    infraDir,
    rootDir,
    backup,
    kit,
    launcherContainerId,
    state,
    checked,
    release,
  };
}

/** The known settlement of a restore-instance lease: the progress file, not the lease, fences the restore. */
function restoreLeaseSettlement(
  runId: string,
  owner: ExecutionRef,
  outcome: "committed" | "contained" | "taken-over",
): LeaseSettlement {
  return {
    identity: owner,
    outcome: outcome === "contained" ? "contained" : "committed",
    publication: "committed",
    terminalReceiptDigest: createHash("sha256")
      .update(canonicalJson({ kind: RESTORE_INSTANCE_LEASE_KIND, runId, outcome }))
      .digest("hex"),
  };
}

/**
 * Settles and releases the lease of an interrupted run whose launcher
 * container is gone. Returns false, after saying why, while that run may
 * still run.
 */
async function takeOverInterruptedRun(
  run: RestoreRun,
  lease: { leaseId: string | null; launcherContainerId: string | null } | null = run.state.lease,
): Promise<boolean> {
  const { runId } = run.state;
  if (lease?.leaseId == null) return true;
  try {
    const result = await run.deps.takeOverDeadHostAttempt({
      infraDir: run.infraDir,
      leaseId: lease.leaseId,
      launcherContainerId: lease.launcherContainerId,
      settlement: (owner) => restoreLeaseSettlement(runId, owner, "taken-over"),
    });
    if (result.tookOver) {
      run.deps.print(`Took over the lease of the interrupted run ${result.operationKey}`);
    }
    return true;
  } catch (error) {
    if (!(error instanceof HostAttemptStillRunning)) throw error;
    run.deps.error(
      error.containerId === null
        ? `The interrupted restore-instance run ${error.operationKey} was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run openmapx control resolve --op ${error.operationKey} --as failed, then run restore-instance --resume again.`
        : `Another restore-instance run is still active (${error.containerId})`,
    );
    return false;
  }
}

/**
 * Steps 4 to 9 under one host lease, recorded in the progress file before
 * the first effect. The run's launcher container is recorded before the
 * admission, so a resume can take over a lease admitted and never recorded:
 * `pendingContainer` is that container of the interrupted run (undefined when
 * it recorded none). Returns false, after saying why, when the lease cannot
 * be taken.
 */
async function runLeasedSteps(
  run: RestoreRun,
  pendingContainer: string | null | undefined,
): Promise<boolean> {
  const { deps } = run;
  run.state.lease = {
    leaseId: null,
    operationKey: null,
    launcherContainerId: run.launcherContainerId,
  };
  saveState(run);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await leasedSteps(run);
      return true;
    } catch (error) {
      if (!(error instanceof HostTargetsBusyError)) throw error;
      const holder = error.holder;
      if (holder?.ownerKind !== RESTORE_INSTANCE_LEASE_KIND) throw error;
      if (run.input.resume && pendingContainer !== undefined && attempt === 1) {
        // The interrupted run's own lease, admitted before its kill and never recorded.
        const lease = { leaseId: holder.leaseId, launcherContainerId: pendingContainer };
        if (!(await takeOverInterruptedRun(run, lease))) return false;
        continue;
      }
      deps.error(
        `${error.message}. When no other restore-instance run is active on this host, run openmapx control resolve --op ${holder.owner.operationKey} --as failed, then run restore-instance --resume again.`,
      );
      return false;
    }
  }
}

/** One attempt at the lease and, under it, the steps still to run. */
async function leasedSteps(run: RestoreRun): Promise<void> {
  const { deps } = run;
  await deps.withHostTargets(
    {
      kind: RESTORE_INSTANCE_LEASE_KIND,
      targets: "all",
      budgetMs: 24 * 3600_000,
      settlementOf: (owner, result) =>
        restoreLeaseSettlement(
          run.state.runId,
          owner,
          result === undefined ? "contained" : "committed",
        ),
    },
    async () => {
      const held = deps.currentHostLease();
      if (!held) throw new Error("restore-instance holds no host lease");
      run.state.lease = {
        leaseId: held.leaseId,
        operationKey: held.owner.operationKey,
        launcherContainerId: run.launcherContainerId,
      };
      saveState(run);
      if (!run.state.steps["8"]) {
        verifyRestoredTransit(run);
        await serviceOverrideFiles(run, true);
      }
      // A resume after a reboot or a stop: the database servers must answer before step 6 or 7.
      const pending = LEASED_STEPS.find((step) => !run.state.steps[step.step]);
      if (run.state.steps["5"] && (pending?.step === "6" || pending?.step === "7")) {
        await startDatabases(run);
      }
      for (const step of LEASED_STEPS) {
        if (run.state.steps[step.step]) continue;
        deps.print(`Step ${step.step}: ${step.title}`);
        const recorded = await step.run(run);
        if (step.step === "9") {
          const now = new Date().toISOString();
          run.state.steps["9"] = { at: now, ...(recorded ?? {}) };
          run.state.completedAt = now;
          saveState(run);
        } else {
          recordStep(run, step.step);
        }
      }
      // A result, unlike a throw, settles the lease as committed.
      return true;
    },
  );
  deps.print(`Restored this instance from backup ${run.backup.name}`);
}

/** Rebuilds the instance from backup `name`; resolves to the command's exit code. */
export async function restoreInstance(
  input: RestoreInstanceInput,
  overrides: Partial<RestoreInstanceDeps> = {},
): Promise<number> {
  const infraDir = resolve(input.infraDir);
  const deps = { ...defaultDeps(resolve(infraDir, "..", "..")), ...overrides };
  try {
    if (input.stopAfterSwap && !input.yes) {
      throw new Error("--stop-after-swap is accepted only with --yes");
    }
    const backup = readStoredBackup(infraDir, input.name);
    const problem = coreServices.finishedInstanceProblem(backup.manifest);
    if (problem) throw new Error(problem);
    const switched = await switchToBackupRelease(input, deps, backup);
    if (switched !== null) return switched;
    let launcherContainerId: string | null = null;
    if (process.env.OPENMAPX_LAUNCHER_VERSION !== undefined) {
      launcherContainerId = await deps.ownContainerId();
      if (launcherContainerId === null) throw new Error(NO_CONTAINER_ID);
    }
    // A resumed run reads the settings an earlier run wrote.
    if (input.resume) deps.loadEnv();
    const run = await startOrResume(input, deps, infraDir, backup, launcherContainerId);
    if (run === "stopped") return 1;
    // A lease admitted and not yet recorded by the interrupted run, taken over when busy.
    const pending = run.state.lease?.leaseId === null ? run.state.lease : null;
    // An interrupted run's lease is settled before this run writes anything.
    if (input.resume && !(await takeOverInterruptedRun(run))) return 1;
    if (run.state.completedAt !== null) {
      deps.print(
        `The restore-instance run of backup ${backup.name} completed at ${run.state.completedAt}`,
      );
      return 0;
    }
    for (const step of FILE_STEPS) {
      if (run.state.steps[step.step]) continue;
      deps.print(`Step ${step.step}: ${step.title}`);
      if (!(await step.run(run))) return 1;
      recordStep(run, step.step);
    }
    // The lease is taken once the extension records exist, so it covers their services.
    return (await runLeasedSteps(run, pending?.launcherContainerId)) ? 0 : 1;
  } catch (error) {
    if (
      (error instanceof TargetBusyError || error instanceof HostTargetsBusyError) &&
      error.holder?.ownerKind === "catalog-pins.initialize" &&
      error.holder.owner.executor === "host-cli"
    ) {
      deps.error(
        `${error.message}. Check openmapx control status. Only after confirming the catalogue operation has stopped, run openmapx control resolve --op ${error.holder.owner.operationKey} --as failed, then run restore-instance --resume again.`,
      );
      return 1;
    }
    deps.error((error as Error).message);
    return 1;
  }
}

async function askOnTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    log.err(`${question} Nobody can answer on this terminal; pass --yes to answer yes.`);
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    prompt.close();
  }
}

export function reexecuteInBackupRelease(
  selector: string,
  argv: readonly string[],
  options: { manifestDigest?: string; repository: string; migrationWhen?: number },
  injected: {
    docker?: coreServices.ReleaseResolutionDocker;
    pull?: (reference: string) => Promise<void>;
    run?: typeof reexecInImage;
  } = {},
): Promise<number> {
  return reexecInRelease(selector, argv, {
    ...options,
    resolve: async (named) => {
      const resolved = await coreServices.resolveReleaseManifest(named, {
        repository: options.repository,
        docker: injected.docker ?? releaseResolutionDocker(),
      });
      assertCompatibleSchema(options.migrationWhen, resolved.manifest.databaseMigrationHead);
      return resolved;
    },
    ...(injected.pull ? { pull: injected.pull } : {}),
    ...(injected.run ? { run: injected.run } : {}),
  });
}

export function registerRestoreInstanceCommand(backup: Command): void {
  backup
    .command("restore-instance <name>")
    .description(
      "Rebuild this instance on a fresh host from an instance backup in the local store, in the backup's release",
    )
    .option(
      "--release-repository <repository>",
      "Trusted registry/namespace/release-manifest for recovery",
      coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY,
    )
    .option("--resume", "Continue the open run from the step that did not finish")
    .option("--yes", "Answer yes when asked whether the newest backup here is the newest anywhere")
    .option("--local-release", "Restore a backup a locally built release made, with this CLI")
    .addOption(
      new Option(
        "--stop-after-swap",
        "Exit right after the platform database was swapped in, as a kill there would (with --yes)",
      ).hideHelp(),
    )
    .action(
      async (
        name: string,
        options: {
          releaseRepository: string;
          resume?: boolean;
          yes?: boolean;
          localRelease?: boolean;
          stopAfterSwap?: boolean;
        },
      ) => {
        const code = await restoreInstance({
          infraDir: repoPaths().infraDir,
          name,
          releaseRepository: options.releaseRepository,
          resume: Boolean(options.resume),
          yes: Boolean(options.yes),
          localRelease: Boolean(options.localRelease),
          stopAfterSwap: Boolean(options.stopAfterSwap),
          ask: askOnTerminal,
          reexecute: reexecuteInBackupRelease,
        });
        if (code !== 0) process.exit(code);
      },
    );
}
