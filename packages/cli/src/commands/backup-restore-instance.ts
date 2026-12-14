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
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import {
  closeControlInstallation,
  type LeaseSettlement,
  openControlInstallation,
  provisionControlDirectories,
  TargetBusyError,
} from "@openmapx/core/build-artifacts";
import {
  initializeManagedCatalogPins,
  preflightCatalogPinInitialization,
  readCatalogPinSet,
} from "@openmapx/core/catalog-pins";
import { canonicalJson, type ExecutionRef } from "@openmapx/core/ops";
import { atomicWrite, fsyncTrustedDirectory } from "@openmapx/core/release-files";
import { services as coreServices } from "@openmapx/core/server";
import { type Command, Option } from "commander";
import { execa } from "execa";
import {
  assertValidBackupName,
  type BackupManifest,
  backupIntegrityProblems,
  componentFileProblem,
  ctxFromRepo,
  dockerCompose,
  isValidBackupName,
  readBackupManifest,
  sha256File,
} from "../lib/backup-common";
import { runningMigrationHead } from "../lib/backup-release";
import {
  dropLeftoverPreviousDatabases,
  type RestoreBackupInput,
  restoreBackup,
} from "../lib/backup-restore";
import { CheckFactsError, gatherCheckFacts } from "../lib/check-facts";
import {
  type CheckFacts,
  checkExitCode,
  collectChecks,
  printCheckReport,
  printFactsBeforeListing,
} from "../lib/check-results";
import { dockerComposeStream } from "../lib/docker";
import {
  cliProcessOptions,
  LocalDeadlineExceededError,
  withLocalDeadline,
} from "../lib/execution-deadline";
import { applyGeneratedHardlinksBeforeStart } from "../lib/hardlinks";
import {
  HostAttemptStillRunning,
  ownContainerId,
  RESTORE_INSTANCE_LEASE_KIND,
  takeOverDeadHostAttempt,
} from "../lib/host-attempt-takeover";
import { currentHostLease, HostTargetsBusyError, withHostTargets } from "../lib/host-effect";
import { hostOnlyRefusal } from "../lib/host-only";
import { ensureComposeImages } from "../lib/image-acquisition";
import { loadInfraEnv } from "../lib/infra-env";
import { type reexecInImage, reexecInRelease } from "../lib/launcher-reexec";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { ensurePlatformPrivateDirectory } from "../lib/platform-secret-files";
import { releaseResolutionDocker } from "../lib/release";
import {
  liveRestoreRecord,
  PLATFORM_DATABASE,
  replayAndClose,
  waitForPostgres,
} from "../lib/restore-replay";
import { type RenderRepoOptions, renderComposeForRepo } from "./compose";
import { unsafeInstanceCharacter } from "./init";

type RecoveryKit = coreServices.RecoveryKit;
type RestoreInstanceState = coreServices.RestoreInstanceState;
type RestoreInstanceStep = coreServices.RestoreInstanceStep;
type RestoreInstanceStepRecord = coreServices.RestoreInstanceStepRecord;

/** Runs this command again in the release `selector` names; resolves to that run's exit code. */
export type RestoreInstanceReexecute = (
  selector: string,
  argv: readonly string[],
  options: { manifestDigest?: string; repository: string; migrationWhen?: number },
) => Promise<number>;

export interface RestoreInstanceInput {
  infraDir: string;
  name: string;
  resume: boolean;
  yes: boolean;
  localRelease: boolean;
  releaseRepository: string;
  /** Exits with {@link STOP_AFTER_SWAP_EXIT_CODE} once the platform database was swapped in; only with `yes`. */
  stopAfterSwap: boolean;
  ask: (question: string) => Promise<boolean>;
  reexecute: RestoreInstanceReexecute;
  /** The arguments a re-executed run is given; this process's own by default. */
  argv?: readonly string[];
}

/** The exit code of a run stopped right after the swap, as a kill there would leave it. */
export const STOP_AFTER_SWAP_EXIT_CODE = 75;

/** The host lease of steps 4 to 9, as `withHostTargets` takes it. */
export interface RestoreInstanceLease<T> {
  kind: string;
  targets: "all";
  budgetMs: number;
  settlementOf: (owner: ExecutionRef, result: T | undefined) => LeaseSettlement;
}

/** What a run reaches outside its files, replaced in tests. */
export interface RestoreInstanceDeps {
  /** Runs steps 4 to 9 under one host lease on every registered service. */
  withHostTargets<T>(input: RestoreInstanceLease<T>, run: () => Promise<T>): Promise<T>;
  /** The lease the running effect holds. */
  currentHostLease(): { leaseId: string; owner: { operationKey: string } } | undefined;
  takeOverDeadHostAttempt: typeof takeOverDeadHostAttempt;
  resolveRelease(
    selector: string,
    repository: string,
  ): Promise<coreServices.ResolvedReleaseManifest>;
  /** The registered services, read when called. */
  registry(): Promise<Pick<coreServices.ServiceRegistry, "list">>;
  render(options: RenderRepoOptions): Promise<{ enabledServiceIds: string[] }>;
  applyHardlinksBeforeStart(): Promise<void>;
  verifyRenderedOverrides: typeof coreServices.checkRestoredOverrideGeneration;
  /** `docker compose <args>` on the stack; resolves to its exit code. */
  compose(args: readonly string[]): Promise<number>;
  /**
   * Makes the images of the applied generation's `serviceIds` present, and
   * with dependencies those of the services they depend on: each missing one
   * is pulled with its service's credentials, a community service's
   * anonymously. Throws, naming the image, when one cannot be.
   */
  ensureImages(
    serviceIds: readonly string[],
    options: { withDependencies: boolean },
  ): Promise<void>;
  /** The services the applied generation's Compose file holds. */
  renderedServices(): Promise<string[]>;
  /** Waits until the platform database answers. */
  waitForDatabase(): Promise<void>;
  provisionDatabaseRoles(
    extensionId: string,
  ): Promise<{ refused: ReadonlyArray<{ role: string; reason: string }> }>;
  /** Runs `run` holding the backup-store lock. */
  withBackupStoreLock<T>(run: () => Promise<T>): Promise<T>;
  dropPreviousDatabases(backup: string): Promise<string[]>;
  /** The live platform database's replay marker, and whether it recorded a restore of `backup`. */
  liveRestore(backup: string): Promise<{ marker: string | null; recorded: boolean }>;
  /** Replays the erasure journal into the restored platform database and clears its marker. */
  replay(input: { backup: string; createdAt: string; serviceId: string }): Promise<void>;
  restoreBackup(infraDir: string, input: RestoreBackupInput): Promise<unknown>;
  /** Runs this CLI with `args`; resolves to its exit code. */
  runCli(args: readonly string[]): Promise<number>;
  /** What `openmapx check` reads, with the in-network probes; throws when it cannot be read. */
  checkFacts(): Promise<CheckFacts>;
  exit(code: number): never;
  docker(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  ownContainerId(): Promise<string | null>;
  euid(): number | undefined;
  /** The group of the Docker socket; throws when it cannot be read. */
  dockerSocketGroup(): number;
  /** Fills this process's environment from `infra/docker/.env`. */
  loadEnv(): void;
  print(line: string): void;
  error(line: string): void;
}

const DOCKER_SOCKET = "/var/run/docker.sock";
const ENV_FILE = ".env";
const JOURNAL_FILE = "data/erasure/journal.jsonl";
const JOURNAL_QUESTION = "Is this the newest backup on any target? Erasures after it are lost.";
const LOCAL_RELEASE_REFUSAL =
  "This backup was made by a locally built release; pass --local-release to restore it with this CLI";
const NO_LAUNCHER_REFUSAL =
  "Run restore-instance through the openmapx launcher, which can switch to the backup's release";
const NO_CONTAINER_ID = "Cannot identify this launcher container; run openmapx control status";
const NO_SELECTOR = "This backup's release has no registry digest and no version to select it by";
/** The kit's three key files. */
function keyPaths(): string[] {
  const paths = coreServices.RECOVERY_KIT_PATHS;
  return [paths.secretsKey, paths.erasureJournalKey, paths.offlinePackagePrincipalKey];
}

/** The kit's optional files that are written where the kit names them, below `infra/docker`. */
function operatorFiles(): string[] {
  return coreServices.RECOVERY_KIT_OPTIONAL_PATHS.filter(
    (path) => path !== "service-selection.json",
  );
}

export function defaultDeps(rootDir: string): RestoreInstanceDeps {
  return {
    docker: async (args) => {
      const result = await execa("docker", [...args], {
        ...cliProcessOptions(60_000),
        reject: false,
      });
      return {
        exitCode: result.exitCode ?? 1,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
      };
    },
    ownContainerId: () => ownContainerId(),
    euid: () => process.geteuid?.(),
    dockerSocketGroup: () => statSync(DOCKER_SOCKET).gid,
    loadEnv: () => loadInfraEnv(rootDir),
    print: (line) => log.info(line),
    error: (line) => log.err(line),
    withHostTargets: (input, run) => withHostTargets(input, run),
    currentHostLease: () => currentHostLease(),
    takeOverDeadHostAttempt: (input) => takeOverDeadHostAttempt(input),
    resolveRelease: (selector, repository) =>
      coreServices.resolveReleaseManifest(selector, {
        repository,
        docker: releaseResolutionDocker(),
      }),
    registry: async () => {
      const registry = new coreServices.ServiceRegistry({ rootDir });
      await registry.load();
      return registry;
    },
    render: (options) => renderComposeForRepo({ rootDir, ...options }),
    applyHardlinksBeforeStart: () => applyGeneratedHardlinksBeforeStart(),
    verifyRenderedOverrides: coreServices.checkRestoredOverrideGeneration,
    compose: (args) => dockerComposeStream([...args]),
    ensureImages: async (serviceIds, options) => {
      await ensureComposeImages(serviceIds, { ...options, paths: repoPaths(rootDir) });
    },
    renderedServices: async () =>
      (await dockerCompose(ctxFromRepo(rootDir), ["config", "--services"]))
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    waitForDatabase: () =>
      waitForPostgres(
        ctxFromRepo(rootDir),
        coreServices.CORE_SERVICE_ID.postgis,
        coreServices.API_DATABASE_ROLE,
        PLATFORM_DATABASE,
      ),
    provisionDatabaseRoles: (extensionId) =>
      coreServices.provisionExtensionDatabaseRoles(
        join(rootDir, "infra", "docker"),
        extensionId,
        extensionRoleHelper(),
      ),
    withBackupStoreLock: (run) =>
      coreServices.withBackupStoreLock(join(rootDir, "infra", "docker"), run),
    dropPreviousDatabases: (backup) =>
      dropLeftoverPreviousDatabases(join(rootDir, "infra", "docker"), backup),
    liveRestore: (backup) =>
      liveRestoreRecord(
        ctxFromRepo(rootDir),
        coreServices.CORE_SERVICE_ID.postgis,
        PLATFORM_DATABASE,
        backup,
      ),
    replay: async ({ backup, createdAt, serviceId }) => {
      await replayAndClose(ctxFromRepo(rootDir), {
        infraDir: join(rootDir, "infra", "docker"),
        serviceId,
        database: PLATFORM_DATABASE,
        backup,
        createdAt,
        extensionDrift: [],
      });
    },
    restoreBackup: (infraDir, input) => restoreBackup(infraDir, input),
    runCli: async (args) => {
      const script = process.argv[1];
      if (!script) return 1;
      const result = await execa(process.execPath, [...process.execArgv, script, ...args], {
        ...cliProcessOptions(10 * 60_000),
        stdio: "inherit",
        reject: false,
      });
      return result.exitCode ?? 1;
    },
    checkFacts: () => gatherCheckFacts({ infraDir: join(rootDir, "infra", "docker"), probe: true }),
    exit: (code) => process.exit(code),
  };
}

/** The role helper in the PostGIS container, reached through `docker exec`. */
function extensionRoleHelper(): coreServices.ExtensionRoleHelper {
  const container = coreServices.serviceContainerName(coreServices.CORE_SERVICE_ID.postgis);
  return {
    run: async (args, options) => {
      const result = await execa(
        "docker",
        [
          "exec",
          ...(options?.stdin === undefined ? [] : ["-i"]),
          container,
          coreServices.EXTENSION_ROLES_HELPER,
          ...args,
        ],
        {
          ...cliProcessOptions(
            options?.timeoutMs ?? coreServices.EXTENSION_ROLE_PROVISION_TIMEOUT_MS,
          ),
          reject: false,
          maxBuffer: 64 * 1024,
          ...(options?.stdin === undefined ? {} : { input: options.stdin }),
        },
      );
      if (result.exitCode !== 0)
        throw new Error(
          `The database role helper failed (exit ${result.exitCode}): ${String(result.stderr ?? "").trim()}`,
        );
      return String(result.stdout ?? "");
    },
  };
}

/**
 * The selector that names a backup's release in the registry: its registry
 * digest, or, when none was recorded, its release id when that is a product
 * version.
 */
export function backupReleaseSelector(release: {
  release: string;
  ociDigest: string | null;
}): string {
  if (release.ociDigest !== null) return `sha256:${release.ociDigest}`;
  if (coreServices.PRODUCT_VERSION_PATTERN.test(release.release)) return release.release;
  throw new Error(NO_SELECTOR);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** Only the kit identifies the instance. Check candidates newest first, independently of other files. */
function journalCandidates(infraDir: string): Array<{ name: string; createdAt: string }> {
  const store = join(infraDir, "backups");
  let names: string[];
  try {
    names = readdirSync(store);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  const candidates: Array<{ name: string; createdAt: string }> = [];
  for (const name of names) {
    if (!isValidBackupName(name)) continue;
    const directory = join(store, name);
    let manifest: BackupManifest;
    try {
      if (!lstatSync(directory).isDirectory()) continue;
      manifest = readBackupManifest(join(directory, "manifest.json"));
    } catch (cause) {
      throw new Error(
        `Cannot read manifest.json for backup ${name}. Re-import it or move the directory out of the backup store after verifying journal coverage.`,
        { cause },
      );
    }
    if (manifest.name !== name) {
      throw new Error(
        `Backup directory ${name} does not match manifest.json. Restore the original directory name or re-import the backup before recovery.`,
      );
    }
    if (manifest.scope !== "instance") continue;
    candidates.push({ name, createdAt: manifest.createdAt });
  }
  return candidates.sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
  );
}

interface StoredBackup {
  name: string;
  directory: string;
  manifestPath: string;
  manifest: BackupManifest;
}

function readStoredBackup(infraDir: string, name: string): StoredBackup {
  assertValidBackupName(name);
  const directory = join(infraDir, "backups", name);
  const manifestPath = join(directory, "manifest.json");
  const manifest = readBackupManifest(manifestPath);
  if (manifest.name !== name)
    throw new Error(`The manifest of backup ${name} names another backup`);
  return { name, directory, manifestPath, manifest };
}

function kitComponent(backup: StoredBackup): coreServices.BackupRecoveryKitComponent {
  const component = backup.manifest.components.find(
    (candidate): candidate is coreServices.BackupRecoveryKitComponent =>
      candidate.kind === "recovery-kit",
  );
  if (!component) {
    throw new Error(
      `Backup ${backup.name} has no recovery kit; restore-instance needs an instance backup`,
    );
  }
  return component;
}

function readKit(backup: StoredBackup): Promise<RecoveryKit> {
  return coreServices.readRecoveryKit(join(backup.directory, kitComponent(backup).file));
}

/** The bytes of a kit entry the kit reader guarantees. */
function kitBytes(kit: RecoveryKit, path: string): Buffer {
  const entry = kit.entries.get(path);
  if (!entry) throw new Error(`The recovery kit has no ${path}`);
  return entry.bytes;
}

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

/** What the kit's checks read: the run's input, the backup and its kit. */
interface KitContext {
  input: RestoreInstanceInput;
  deps: RestoreInstanceDeps;
  infraDir: string;
  rootDir: string;
  backup: StoredBackup;
  kit: RecoveryKit;
}

/** What the kit's checks decided: the journal's kit and the instance directory `.env` names. */
interface KitChecks {
  journalKit: RecoveryKit;
  hostDir: string;
}

/** One restore-instance run in this process. */
interface RestoreRun extends KitContext {
  release: coreServices.ReleaseManifest | null;
  /** The launcher container this run is in; null outside the launcher. */
  launcherContainerId: string | null;
  state: RestoreInstanceState;
  /** Set when this process already checked the kit, before it created the progress file. */
  checked: KitChecks | null;
}

function saveState(run: RestoreRun): void {
  coreServices.writeRestoreInstanceState(run.infraDir, run.state);
}

function recordStep(run: RestoreRun, step: RestoreInstanceStep): void {
  run.state.steps[step] = { at: new Date().toISOString() };
  saveState(run);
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

/**
 * Sets each of `values` in an env file's text: its assignments are replaced,
 * or one is appended. The names in `quoted` are written in double quotes,
 * which the caller's values may not contain. Returns the text and the names
 * whose value changed.
 */
export function rewriteEnvAssignments(
  text: string,
  values: Readonly<Record<string, string>>,
  quoted: readonly string[] = [],
): { text: string; changed: string[] } {
  const current = parseEnv(text);
  let lines = text.split("\n");
  const changed: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (current[name] === value) continue;
    changed.push(name);
    const line = quoted.includes(name) ? `${name}="${value}"` : `${name}=${value}`;
    const assignment = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    if (lines.some((existing) => assignment.test(existing))) {
      lines = lines.map((existing) => (assignment.test(existing) ? line : existing));
    } else {
      if (lines.at(-1) === "") lines.pop();
      lines.push(line, "");
    }
  }
  return { text: lines.join("\n"), changed };
}

/**
 * The kit of the backup whose erasure journal this restore uses, when that is
 * not the restored backup: same key set, intact, and not newer coverage than
 * the restored backup's age.
 */
async function readJournalSourceKit(
  run: KitContext,
  sourceName: string,
): Promise<RecoveryKit | null> {
  const restored = run.backup;
  const source = readStoredBackup(run.infraDir, sourceName);
  const problem = await componentFileProblem(source.directory, kitComponent(source));
  if (problem) throw new Error(`Backup ${source.name} does not match its manifest: ${problem}`);
  const kit = await readKit(source);
  if (kit.instanceId !== run.kit.instanceId) return null;
  for (const key of ["secretsKey", "erasureJournalKey"] as const) {
    const path = coreServices.RECOVERY_KIT_PATHS[key];
    if (
      source.manifest.keys[key] !== restored.manifest.keys[key] ||
      !kitBytes(kit, path).equals(kitBytes(run.kit, path))
    ) {
      throw new Error(
        `The newest instance backup ${source.name}, whose erasure journal a restore uses, belongs to another key set than ${restored.name}`,
      );
    }
  }
  return kit;
}

/** The question about the journal: whether the newest backup in the store is the newest anywhere. */
async function chooseJournalKit(run: KitContext): Promise<RecoveryKit | null> {
  const { input, deps } = run;
  for (const source of journalCandidates(run.infraDir)) {
    if (source.name === run.backup.name) return run.kit;
    const kit = await readJournalSourceKit(run, source.name);
    if (!kit) continue;
    deps.print(
      `The newest instance backup in the store is ${source.name}, created ${source.createdAt}; this restore uses its erasure journal.`,
    );
    if (input.yes) deps.print(`${JOURNAL_QUESTION} Yes (--yes)`);
    else if (!(await input.ask(JOURNAL_QUESTION))) {
      deps.error(
        input.resume
          ? "The erasure journal's backup was not confirmed; no kit file was written. Import the newest backup from your targets and run restore-instance --resume again, or pass --resume --yes."
          : "The erasure journal's backup was not confirmed; nothing was written. Import the newest backup from your targets and run restore-instance again, or pass --yes.",
      );
      return null;
    }
    if (Date.parse(run.backup.manifest.createdAt) < Date.parse(kit.journal.coverageStartedAt)) {
      throw new Error(
        `Backup ${run.backup.name} predates the erasure journal coverage of ${source.name} and cannot be restored safely`,
      );
    }
    return kit;
  }
  throw new Error("Cannot establish the newest erasure journal in the backup store");
}

/** Validate the saved platform settings and read the backup age from the kit's `.env`. */
function kitRetentionDays(kit: RecoveryKit, env: Record<string, string | undefined>): number {
  const saved = coreServices.platformConfigurationSchema.safeParse(kit.platform);
  if (!saved.success) {
    throw new Error(
      `The recovery kit's platform.json is not valid in this release (${saved.error.issues[0]?.path.join(".") || "record"})`,
    );
  }
  try {
    coreServices.resolvePlatformConfiguration({ saved: saved.data, env });
    return coreServices.hostBackupRetentionDays(env);
  } catch {
    throw new Error("The recovery kit's platform settings are not valid in this release");
  }
}

/**
 * The checks a backup's kit fails for good, before anything of it is
 * written: the journal's backup (asked), its key set and coverage, the
 * kit's service files, platform settings and retention, and the instance directory `.env`
 * will name. Null when the journal's backup was not confirmed.
 */
async function checkKit(context: KitContext): Promise<KitChecks | null> {
  const { manifest, name } = context.backup;
  const hostDir =
    process.env.OPENMAPX_LAUNCHER_VERSION === undefined
      ? realpathSync(context.rootDir)
      : context.rootDir;
  const unsafe = unsafeInstanceCharacter(hostDir);
  if (unsafe !== null) {
    throw new Error(
      `The instance directory ${JSON.stringify(hostDir)} contains ${unsafe}, which infra/docker/.env cannot hold`,
    );
  }
  // The renders read it; refused here, as they would refuse it.
  const configuration = context.kit.entries.get(coreServices.RECOVERY_KIT_CONFIGURATION_PATH);
  if (configuration) coreServices.parseRecoveryKitConfiguration(configuration.bytes);
  if (context.kit.serviceOverrides.length) await checkedOverrideRelease(context);
  const journalKit = await chooseJournalKit(context);
  if (journalKit === null) return null;
  const kitEnv = kitBytes(context.kit, coreServices.RECOVERY_KIT_PATHS.env).toString("utf8");
  const retentionDays = kitRetentionDays(context.kit, parseEnv(kitEnv));
  const expiry = coreServices.backupRetentionExpiry(
    manifest.createdAt,
    retentionDays,
    manifest.expiresAt,
  );
  if (Date.parse(expiry) < Date.now()) {
    throw new Error(
      `Backup ${name} exceeds the ${retentionDays}-day retention of its recovery kit and cannot be restored`,
    );
  }
  return { journalKit, hostDir };
}

/**
 * Removes the temporary copies an interrupted write of `path` left beside
 * it, which may hold a key or the whole `.env`: this command's
 * `.<name>.<16 hex>.tmp` and `atomicWrite`'s `<name>.tmp-<pid>-<uuid>`.
 */
function removeTemporaryCopies(path: string): void {
  const directory = dirname(path);
  const name = basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leftover = new RegExp(
    `^(?:\\.${name}\\.[0-9a-f]{16}\\.tmp|${name}\\.tmp-\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`,
  );
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  let removed = false;
  for (const entry of entries) {
    if (!leftover.test(entry)) continue;
    const candidate = join(directory, entry);
    if (!lstatSync(candidate).isFile()) continue;
    unlinkSync(candidate);
    removed = true;
  }
  if (removed) fsyncTrustedDirectory(directory);
}

interface KitFile {
  /** Relative to `infra/docker`. */
  path: string;
  bytes: Buffer;
  mode: number;
}

/** Writes `bytes` with `mode`, replacing what is there by a rename; the file and directory synced. */
function writeFileReplacing(path: string, bytes: Buffer, mode: number): void {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    fchmodSync(fd, mode);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temporary, path);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    try {
      unlinkSync(temporary);
    } catch {
      // Not created, or already renamed.
    }
    throw error;
  }
  fsyncTrustedDirectory(directory);
}

/** Refuses a kit file whose parent below `infra/docker` exists as something other than a directory. */
function assertDirectoriesOrMissing(infraDir: string, path: string): void {
  const parts = path.split("/").slice(0, -1);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const directory = parts.slice(0, depth).join("/");
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(join(infraDir, directory));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    if (!stats.isDirectory()) throw new Error(`infra/docker/${directory} is not a directory`);
    if (
      (path.startsWith(OVERRIDES_PREFIX) || path.startsWith("state/ops-agent/")) &&
      (stats.uid !== process.geteuid?.() || (stats.mode & 0o022) !== 0)
    )
      throw new Error("Unsafe service overrides directory");
    if (
      path === coreServices.FEED_OVERLAY_PATH &&
      (stats.uid !== process.geteuid?.() ||
        (stats.mode & 0o022) !== 0 ||
        (directory === dirname(path) && stats.gid !== process.getegid?.()))
    ) {
      throw new Error(
        `Cannot restore the transit feed overlay. Check ownership and write permissions on infra/docker/${directory}.`,
      );
    }
  }
}

/** Creates the private directories a kit file goes into; the erasure directory is always 0700. */
function prepareDirectory(infraDir: string, path: string): void {
  const directory = dirname(join(infraDir, path));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stats = lstatSync(directory);
  if (!stats.isDirectory())
    throw new Error(`infra/docker/${relative(infraDir, directory)} is not a directory`);
  if (path === JOURNAL_FILE) chmodSync(directory, 0o700);
  if (path === coreServices.FEED_OVERLAY_PATH) ensurePlatformPrivateDirectory(directory);
}

const CATALOG_SEEDS = ["transitous.lock.json", "gbfs-catalog.lock.json"];
const CATALOG_POINTER = "catalog-pins/current.json";

function recordKitPath(run: RestoreRun, path: string): void {
  if (!run.state.wrote.includes(path)) {
    run.state.wrote.push(path);
    saveState(run);
  }
}

function restoredSelection(rootDir: string) {
  try {
    return readCatalogPinSet(rootDir);
  } catch {
    throw new Error("The selected transit catalogues changed during recovery");
  }
}

const OVERRIDES_PREFIX = "overrides/services/";

/** Check the launcher's release before fencing a fresh host and again on resume. */
async function checkedOverrideRelease({ deps, kit }: KitContext) {
  const registry = await deps.registry();
  const release = coreServices.releaseServiceFiles(registry.list());
  coreServices.checkOverrideRelease(kit.serviceOverrides, release);
  return release;
}

/**
 * The launcher has switched to the recorded release. Only that release's
 * built-in files and Traefik's supported dynamic files may be restored.
 * Check the destination even for an empty kit: an extra rule could grant access.
 */
async function serviceOverrideFiles(run: RestoreRun, complete: boolean): Promise<KitFile[]> {
  const { infraDir, kit, state } = run;
  const entries = kit.serviceOverrides;
  const serviceRoot = join(infraDir, "overrides/services");
  if (!entries.length && !pathExists(join(infraDir, "overrides"))) return [];
  try {
    assertDirectoriesOrMissing(infraDir, `${OVERRIDES_PREFIX}check`);
    if (!entries.length) {
      if (pathExists(serviceRoot)) throw new Error("Unexpected overrides");
      return [];
    }
    const release = await checkedOverrideRelease(run);
    const files = entries.map(({ key, bytes }) => ({
      path: OVERRIDES_PREFIX + key,
      bytes,
      mode: 0o600,
    }));
    for (const file of files) assertDirectoriesOrMissing(infraDir, file.path);
    if (!complete) {
      for (const file of files) {
        if (state.wrote.includes(file.path)) removeTemporaryCopies(join(infraDir, file.path));
      }
    }
    const current = coreServices.readServiceOverrides(
      infraDir,
      release,
      undefined,
      coreServices.RECOVERY_OVERRIDE_LIMITS,
    );
    if (current.ignored.length || (complete && current.active.length !== entries.length))
      throw new Error("Unexpected overrides");
    for (const file of current.active) {
      const key = `${file.serviceId}/${file.path}`;
      const path = OVERRIDES_PREFIX + key;
      if (
        !state.wrote.includes(path) ||
        !entries.find((entry) => entry.key === key)?.bytes.equals(file.bytes) ||
        (lstatSync(join(infraDir, path)).mode & 0o777) !== 0o600
      )
        throw new Error("Conflicting override");
    }
    // Preserve the review baseline, never the source agent's state directory.
    return [...files, coreServices.recoveredOverrideHistory(entries)];
  } catch {
    throw new Error(
      "Cannot restore service overrides. Check the recorded release, directory permissions and any files already present. Keep the site private until you verify its access rules.",
    );
  }
}

/** Refuse foreign inputs before writing any file. The checkout defaults never become restore targets. */
function transitFiles(run: RestoreRun): KitFile[] {
  const { infraDir, state, kit, rootDir } = run;
  const overlay = kit.entries.get(coreServices.FEED_OVERLAY_PATH);
  const pair = kit.catalogPins;
  const files: KitFile[] = [];
  assertDirectoriesOrMissing(infraDir, coreServices.FEED_OVERLAY_PATH);
  if (overlay)
    files.push({ path: coreServices.FEED_OVERLAY_PATH, bytes: overlay.bytes, mode: 0o600 });
  else if (pathExists(join(infraDir, coreServices.FEED_OVERLAY_PATH)))
    throw new Error("A local transit feed overlay is already present. Restore on a fresh host.");

  assertDirectoriesOrMissing(infraDir, CATALOG_POINTER);
  const store = join(infraDir, "catalog-pins");
  if (pathExists(store) && readdirSync(store).length) {
    if (!pair || !state.wrote.includes(CATALOG_POINTER))
      throw new Error("The transit catalogue store is not empty. Restore on a fresh host.");
    const current = restoredSelection(rootDir);
    if (current && current.generationId !== pair.generationId)
      throw new Error("The selected transit catalogues differ from this backup");
  }
  checkCheckoutDefaults(run);
  return files;
}

function checkCheckoutDefaults(run: RestoreRun): void {
  const { infraDir, rootDir, kit } = run;
  if (CATALOG_SEEDS.some((path) => pathExists(join(infraDir, path)))) {
    // A checkout's tracked defaults can predate the selected pair. Only a
    // complete, valid pair may remain, and only under a restored selection.
    if (!run.release && kit.catalogPins) {
      try {
        if (preflightCatalogPinInitialization(rootDir)) return;
      } catch {
        throw new Error("The checkout's transit catalogue lock files are incomplete or invalid");
      }
    }
    throw new Error(
      "The host already has transit catalogue lock files. Restore with an empty catalogue store and no bootstrap files.",
    );
  }
}

/** The bootstrap takes its own MOTIS lease, before the all-services restore lease. */
async function initializeRestoredCatalogues(run: RestoreRun): Promise<void> {
  const { infraDir, rootDir, kit } = run;
  if (!kit.catalogPins) return;
  recordKitPath(run, CATALOG_POINTER);
  ensurePlatformPrivateDirectory(join(infraDir, "catalog-pins"));
  provisionControlDirectories(infraDir);
  const installation = openControlInstallation({
    infraDir,
    role: "host-cli",
    serviceIds: ["motis"],
  });
  try {
    const restored = await initializeManagedCatalogPins({
      rootDir,
      installation,
      restored: kit.catalogPins,
    });
    if (restored?.generationId !== kit.catalogPins.generationId)
      throw new Error("The selected transit catalogues differ from this backup");
  } finally {
    closeControlInstallation(installation);
  }
}

/** An interruption may leave the restored inputs unattended before first start. */
function verifyRestoredTransit(run: RestoreRun): void {
  const { kit, rootDir, infraDir } = run;
  const overlay = kit.entries.get(coreServices.FEED_OVERLAY_PATH);
  try {
    const local = coreServices.readRecoveryFeedOverlay(infraDir);
    if (overlay ? !local?.equals(overlay.bytes) : local !== null) throw new Error();
  } catch {
    throw new Error("The local transit feed overlay changed during recovery");
  }
  checkCheckoutDefaults(run);
  if (kit.catalogPins) {
    if (restoredSelection(rootDir)?.generationId !== kit.catalogPins.generationId)
      throw new Error("The selected transit catalogues changed during recovery");
  } else if (pathExists(join(infraDir, CATALOG_POINTER))) {
    throw new Error("Unexpected transit catalogues appeared during recovery");
  }
}

/**
 * Step 2: the recovery kit. Chooses the journal, refuses before writing
 * anything when a kit file exists that this run did not write, then writes
 * each file after listing it in the progress file. `.env` is the kit's with
 * this host's user, Docker group and instance directory.
 */
async function writeRecoveryKitFiles(run: RestoreRun): Promise<boolean> {
  const { infraDir, kit, deps, state } = run;
  // A first run checked the kit before it fenced the host; a resume checks it here.
  const checked = run.checked ?? (await checkKit(run));
  if (checked === null) return false;
  const { journalKit, hostDir } = checked;

  const paths = coreServices.RECOVERY_KIT_PATHS;
  const kitEnv = kitBytes(kit, paths.env).toString("utf8");
  const owner = coreServices.checkoutOwner(infraDir);
  let dockerGid: number;
  try {
    dockerGid = deps.dockerSocketGroup();
  } catch (error) {
    throw new Error(
      `The group of the Docker socket ${DOCKER_SOCKET} cannot be read (${(error as Error).message}), so DOCKER_GID cannot be set`,
    );
  }
  const env = rewriteEnvAssignments(
    kitEnv,
    {
      UID: String(owner.uid),
      GID: String(owner.gid),
      DOCKER_GID: String(dockerGid),
      OPENMAPX_HOST_DIR: hostDir,
    },
    ["OPENMAPX_HOST_DIR"],
  );

  const selection = kit.entries.get("service-selection.json");
  const configuration = kit.entries.get(coreServices.RECOVERY_KIT_CONFIGURATION_PATH);
  const files: KitFile[] = [
    { path: ENV_FILE, bytes: Buffer.from(env.text), mode: 0o600 },
    {
      path: coreServices.RESTORE_INSTANCE_PLATFORM_FILE,
      bytes: kitBytes(kit, paths.platform),
      mode: 0o600,
    },
    { path: coreServices.INSTANCE_ID_FILE, bytes: kitBytes(kit, paths.instanceId), mode: 0o644 },
    ...(configuration
      ? [
          {
            path: coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE,
            bytes: configuration.bytes,
            mode: 0o600,
          },
        ]
      : []),
    ...(selection
      ? [
          {
            path: relative(infraDir, coreServices.serviceSelectionPath(infraDir)),
            bytes: selection.bytes,
            mode: 0o600,
          },
        ]
      : []),
    ...keyPaths().map((path) => ({ path, bytes: kitBytes(kit, path), mode: 0o444 })),
    { path: JOURNAL_FILE, bytes: kitBytes(journalKit, paths.journal), mode: 0o600 },
    ...transitFiles(run),
    ...(await serviceOverrideFiles(run, false)),
    ...operatorFiles().flatMap((path) => {
      const entry = kit.entries.get(path);
      return entry ? [{ path, bytes: entry.bytes, mode: (entry.mode & 0o600) | 0o400 }] : [];
    }),
  ];
  for (const file of files) {
    assertDirectoriesOrMissing(infraDir, file.path);
    if (!state.wrote.includes(file.path) && pathExists(join(infraDir, file.path))) {
      throw new Error(
        `infra/docker/${file.path} exists, and this restore-instance run did not write it; reset and start again`,
      );
    }
  }
  for (const file of files) removeTemporaryCopies(join(infraDir, file.path));

  for (const file of files) {
    recordKitPath(run, file.path);
    prepareDirectory(infraDir, file.path);
    const target = join(infraDir, file.path);
    if (file.path === coreServices.RESTORE_INSTANCE_PLATFORM_FILE) {
      atomicWrite(target, file.bytes.toString("utf8"), 0o600);
    } else {
      writeFileReplacing(target, file.bytes, file.mode);
    }
  }
  await initializeRestoredCatalogues(run);
  for (const key of env.changed) deps.print(`Rewrote ${key} in infra/docker/.env for this host`);
  // Later steps, and the release resolution, read the kit's settings.
  deps.loadEnv();
  return true;
}

/** Step 3: the extension records and the files they vouch for. */
async function restoreExtensions(run: RestoreRun): Promise<boolean> {
  const { name, directory, manifest } = run.backup;
  const component = manifest.components.find(
    (candidate): candidate is coreServices.BackupExtensionStateComponent =>
      candidate.kind === "extension-state",
  );
  if (!component) throw new Error(`Backup ${name} has no extension state`);
  const { extensions } = await coreServices.restoreExtensionState(
    run.infraDir,
    join(directory, component.file),
    { allowExisting: "verify", expected: component.extensions },
  );
  run.deps.print(
    extensions.length === 0
      ? "The backup has no extensions"
      : `Restored the extension state of ${extensions.map((extension) => extension.id).join(", ")}`,
  );
  return true;
}

/** The steps that write files only, in order. Each returns false when it stopped on purpose. */
const FILE_STEPS: ReadonlyArray<{
  step: RestoreInstanceStep;
  title: string;
  run: (run: RestoreRun) => Promise<boolean>;
}> = [
  { step: "2", title: "recovery kit", run: writeRecoveryKitFiles },
  { step: "3", title: "extension state", run: restoreExtensions },
];

/**
 * The ids, and every registered service whose dependencies reach one of
 * them, directly or through another: a generation without the ids cannot
 * hold any of these.
 */
export function dependentClosure(
  registry: Pick<coreServices.ServiceRegistry, "list">,
  serviceIds: readonly string[],
): string[] {
  const services = registry.list();
  const closure = new Set(serviceIds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const { manifest } of services) {
      if (closure.has(manifest.id)) continue;
      const needs = [
        ...(manifest.container.dependsOn ?? []).map((dependency) => dependency.service),
        ...(manifest.selectionDependencies ?? []),
      ];
      if (needs.some((id) => closure.has(id))) {
        closure.add(manifest.id);
        grew = true;
      }
    }
  }
  return [...closure].sort();
}

/** The extension services that request database roles, with their extensions. */
function databaseRoleServices(
  registry: Pick<coreServices.ServiceRegistry, "list">,
): Array<{ serviceId: string; extensionId: string }> {
  return registry
    .list()
    .flatMap((service) =>
      service.extension && (service.manifest.requests?.database?.roles ?? []).length > 0
        ? [{ serviceId: service.manifest.id, extensionId: service.extension.id }]
        : [],
    );
}

function assertCompatibleSchema(
  when: number | undefined,
  head: coreServices.ReleaseDatabaseMigrationHead,
): void {
  if (when !== undefined && when > head.when)
    throw new Error(
      `The backup database migration ${when} is newer than the selected release's ${head.tag} (${head.when}). On the source host apply a compatible release and take a new backup, or restore the database manually with a compatible release.`,
    );
}

async function backupRelease(
  input: RestoreInstanceInput,
  deps: RestoreInstanceDeps,
  backup: StoredBackup,
  rootDir: string,
): Promise<coreServices.ReleaseManifest | null> {
  const recorded = backup.manifest.release;
  const when = backup.manifest.databaseMigration?.when;
  if (recorded === null) {
    assertCompatibleSchema(when, runningMigrationHead(null, rootDir));
    return null;
  }
  const selector = backupReleaseSelector(recorded);
  const resolved = await deps.resolveRelease(selector, input.releaseRepository);
  const expected = `sha256:${recorded.manifestDigest}`;
  if (resolved.manifestDigest !== expected) {
    throw new Error(
      `The release ${selector} resolves to the canonical digest ${resolved.manifestDigest}, not the backup's ${expected}`,
    );
  }
  assertCompatibleSchema(when, resolved.manifest.databaseMigrationHead);
  return resolved.manifest;
}

/** The kit's platform settings, which step 2 wrote for the first render. */
function restoredPlatform(infraDir: string): coreServices.PlatformConfiguration {
  const path = join(infraDir, coreServices.RESTORE_INSTANCE_PLATFORM_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`infra/docker/${coreServices.RESTORE_INSTANCE_PLATFORM_FILE} cannot be read`);
  }
  const parsed = coreServices.platformConfigurationSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `infra/docker/${coreServices.RESTORE_INSTANCE_PLATFORM_FILE} is not valid in this release`,
    );
  }
  return parsed.data;
}

/**
 * The kit's service settings and secrets, which step 2 wrote for both
 * renders, as render options; none when the kit had none, or once the second
 * render's generation holds them.
 */
function restoredConfiguration(
  infraDir: string,
): { configuration: coreServices.RecoveryKitConfiguration } | Record<string, never> {
  const path = join(infraDir, coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return {};
    throw new Error(
      `infra/docker/${coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE} cannot be read`,
    );
  }
  return { configuration: coreServices.parseRecoveryKitConfiguration(bytes) };
}

/** Removes the kit's settings and secrets once a generation holds them; a resume renders from it. */
function removeRestoredConfiguration(infraDir: string): void {
  const path = join(infraDir, coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE);
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  fsyncTrustedDirectory(dirname(path));
}

/** Step 4: the first render, without the extension services whose roles do not exist yet. */
async function firstRender(run: RestoreRun): Promise<void> {
  const { release } = run;
  const registry = await run.deps.registry();
  const excluded = dependentClosure(
    registry,
    databaseRoleServices(registry).map((entry) => entry.serviceId),
  );
  if (excluded.length > 0) {
    run.deps.print(`Leaving out until their roles exist: ${excluded.join(", ")}`);
  }
  await run.deps.render({
    platform: restoredPlatform(run.infraDir),
    ...restoredConfiguration(run.infraDir),
    release,
    ...(excluded.length > 0 ? { excludeServiceIds: excluded } : {}),
    restoreInstanceRunId: run.state.runId,
    pullMissingImages: true,
  });
}

async function composeOrThrow(run: RestoreRun, args: readonly string[]): Promise<void> {
  const code = await run.deps.compose(args);
  if (code !== 0) throw new Error(`docker compose ${args.join(" ")} failed (exit ${code})`);
}

/** How long step 5 waits for the database services to report healthy. */
const DATABASE_HEALTH_WAIT_SECONDS = 600;

/**
 * Step 5: the database servers. The platform's server and every other
 * service with a database in the backup that the generation renders are
 * created and started, and Compose waits until their health checks pass:
 * PostGIS reports healthy only once its image created the platform roles from
 * the rendered files, which `pg_isready` alone would not show.
 */
async function startDatabases(run: RestoreRun): Promise<void> {
  const rendered = new Set(await run.deps.renderedServices());
  const platform =
    platformDatabaseService(run.backup.manifest) ?? coreServices.CORE_SERVICE_ID.postgis;
  const databases = run.backup.manifest.components.flatMap((component) =>
    component.kind === "database" && component.service !== platform ? [component.service] : [],
  );
  const services = [platform, ...new Set(databases)].filter(
    (id, index) => index === 0 || rendered.has(id),
  );
  await run.deps.ensureImages(services, { withDependencies: false });
  await composeOrThrow(run, [
    "up",
    "-d",
    "--wait",
    "--wait-timeout",
    String(DATABASE_HEALTH_WAIT_SECONDS),
    "--no-deps",
    ...services,
  ]);
  // A backstop: the platform database answers.
  await run.deps.waitForDatabase();
}

/** Step 6: the restored extensions' database roles, with new passwords. */
async function provisionRoles(run: RestoreRun): Promise<void> {
  const extensions = [
    ...new Set(databaseRoleServices(await run.deps.registry()).map((entry) => entry.extensionId)),
  ].sort();
  for (const extensionId of extensions) {
    const { refused } = await run.deps.provisionDatabaseRoles(extensionId);
    const [first] = refused;
    if (first) {
      throw new Error(
        `The database role ${first.role} of extension ${extensionId} was refused (${first.reason})`,
      );
    }
    run.deps.print(`Provisioned the database roles of ${extensionId}`);
  }
}

/** The services of the backup with a database or volume to restore, in its order. */
function dataServices(manifest: BackupManifest): string[] {
  const ids = new Set(
    manifest.components.flatMap((component) =>
      component.kind === "database" || component.kind === "volume" ? [component.service] : [],
    ),
  );
  return manifest.services.map((service) => service.id).filter((id) => ids.has(id));
}

/** The service holding the platform database in the backup. */
function platformDatabaseService(manifest: BackupManifest): string | null {
  for (const component of manifest.components) {
    if (component.kind === "database" && component.postgresDb === PLATFORM_DATABASE) {
      return component.service;
    }
  }
  return null;
}

/**
 * Step 7: the data, under the backup-store lock. A resume finds out from the
 * live platform database how far an earlier attempt got: a marker of this
 * backup means the swap happened, so the other services' data is restored
 * again and only the replay remains; a recorded restore and no marker means
 * the step finished.
 */
async function restoreData(run: RestoreRun): Promise<void> {
  const { deps, infraDir, input, backup } = run;
  const { manifest, name } = backup;
  const services = dataServices(manifest);
  const platformService = platformDatabaseService(manifest);
  const onSwapped = (database: string) => {
    if (input.stopAfterSwap && database === PLATFORM_DATABASE) deps.exit(STOP_AFTER_SWAP_EXIT_CODE);
  };
  const restore = (serviceIds: string[]) =>
    deps.restoreBackup(infraDir, {
      backupId: name,
      serviceIds,
      stopRunning: true,
      leaveStopped: false,
      onSwapped,
    });
  await deps.withBackupStoreLock(async () => {
    if (input.resume) {
      const live = await deps.liveRestore(name);
      if (live.marker !== null && live.marker !== name) {
        throw new Error(
          `The live platform database waits for the replay of backup ${live.marker}, not ${name}; reset and start again`,
        );
      }
      if (live.marker === name) {
        deps.print(
          "The data was swapped in before the interruption; restoring the rest, then replaying",
        );
        await deps.dropPreviousDatabases(name);
        const others = services.filter((id) => id !== platformService);
        if (others.length > 0) await restore(others);
        await deps.replay({
          backup: name,
          createdAt: manifest.createdAt,
          serviceId: platformService ?? coreServices.CORE_SERVICE_ID.postgis,
        });
        return;
      }
      if (live.recorded) {
        deps.print(`The live platform database already recorded the restore of ${name}`);
        return;
      }
    }
    await deps.dropPreviousDatabases(name);
    if (services.length > 0) await restore(services);
  });
}

/**
 * Step 8: the second render with the full selection, then the start. The
 * first render left out the extension services, and their settings with
 * them, so this one reads the kit's again; its generation then holds them.
 */
async function renderAndStart(run: RestoreRun): Promise<void> {
  await serviceOverrideFiles(run, true);
  const { release } = run;
  const { enabledServiceIds } = await run.deps.render({
    ...restoredConfiguration(run.infraDir),
    release,
    restoreInstanceRunId: run.state.runId,
    pullMissingImages: true,
  });
  removeRestoredConfiguration(run.infraDir);
  if (enabledServiceIds.length === 0) return;
  await run.deps.ensureImages(enabledServiceIds, { withDependencies: true });
  await run.deps.applyHardlinksBeforeStart();
  await serviceOverrideFiles(run, true);
  run.deps.verifyRenderedOverrides(
    run.infraDir,
    coreServices.currentConfigurationGeneration(run.infraDir),
  );
  await composeOrThrow(run, ["up", "-d", ...enabledServiceIds]);
}

/** What step 9 records beside `at`. */
type CheckRecord = Required<Pick<RestoreInstanceStepRecord, "failedChecks">> &
  Pick<RestoreInstanceStepRecord, "problem">;

/**
 * Step 9: the checks of `openmapx check`, run in this process, which report
 * and never refuse. Records the ids of the failed checks, and a one-line
 * problem when the checks could not be read.
 */
async function checkInstance(run: RestoreRun): Promise<CheckRecord> {
  const { deps } = run;
  let recorded: CheckRecord;
  try {
    const facts = await withLocalDeadline(10 * 60_000, () => deps.checkFacts());
    const checks = collectChecks(facts);
    printCheckReport(facts, checks, { probe: true });
    recorded = { failedChecks: checks.filter((c) => c.status === "fail").map((c) => c.id) };
    if (checkExitCode(checks) !== 0)
      deps.error(`The checks found failures: ${recorded.failedChecks.join(", ")}`);
  } catch (error) {
    if (error instanceof CheckFactsError) printFactsBeforeListing(error.before);
    const problem = oneLineProblem(
      error instanceof LocalDeadlineExceededError
        ? "The checks did not finish within 10 minutes"
        : error instanceof Error
          ? error.message
          : String(error),
    );
    deps.error(`The checks could not run: ${problem}`);
    recorded = { failedChecks: [], problem };
  }
  deps.print(
    "A backup holds no engine datasets: rebuild those `openmapx data status` lists as missing.",
  );
  const status = await deps.runCli(["data", "status"]);
  if (status !== 0) deps.error(`openmapx data status failed (exit ${status})`);
  return recorded;
}

/** An error's first line, bounded as the progress file records it. */
function oneLineProblem(message: string): string {
  const line =
    message
      .split("\n")
      .find((entry) => entry.trim() !== "")
      ?.trim() ?? "";
  const problem = line === "" ? "unknown error" : line;
  const max = coreServices.RESTORE_INSTANCE_PROBLEM_MAX_LENGTH;
  return problem.length <= max ? problem : `${problem.slice(0, max - 1)}…`;
}

/** The steps under the host lease, in order; step 9 returns what its record holds beside `at`. */
const LEASED_STEPS: ReadonlyArray<{
  step: RestoreInstanceStep;
  title: string;
  run: (run: RestoreRun) => Promise<void | CheckRecord>;
}> = [
  { step: "4", title: "first render", run: firstRender },
  { step: "5", title: "database servers", run: startDatabases },
  { step: "6", title: "extension roles", run: provisionRoles },
  { step: "7", title: "data", run: restoreData },
  { step: "8", title: "second render and start", run: renderAndStart },
  { step: "9", title: "check", run: checkInstance },
];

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
        const refusal = hostOnlyRefusal("backup restore-instance");
        if (refusal) {
          log.err(refusal);
          process.exit(1);
        }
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
