import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { LeaseSettlement } from "@openmapx/core/build-artifacts";
import type { ExecutionRef } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import {
  assertValidBackupName,
  type BackupManifest,
  ctxFromRepo,
  dockerCompose,
  readBackupManifest,
} from "../lib/backup-common";
import { runningMigrationHead } from "../lib/backup-release";
import {
  dropLeftoverPreviousDatabases,
  type RestoreBackupInput,
  restoreBackup,
} from "../lib/backup-restore";
import { gatherCheckFacts } from "../lib/check-facts";
import type { CheckFacts } from "../lib/check-results";
import { dockerComposeStream } from "../lib/docker";
import { cliProcessOptions } from "../lib/execution-deadline";
import { extensionRoleHelper } from "../lib/extension-role-helper";
import { applyGeneratedHardlinksBeforeStart } from "../lib/hardlinks";
import { ownContainerId, takeOverDeadHostAttempt } from "../lib/host-attempt-takeover";
import { currentHostLease, withHostTargets } from "../lib/host-effect";
import { ensureComposeImages } from "../lib/image-acquisition";
import { loadInfraEnv } from "../lib/infra-env";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { requireProviderBaseline } from "../lib/provider-baseline";
import { releaseResolutionDocker } from "../lib/release";
import {
  liveRestoreRecord,
  PLATFORM_DATABASE,
  replayAndClose,
  waitForPostgres,
} from "../lib/restore-replay";
import { type RenderRepoOptions, renderComposeForRepo } from "./compose";

export type RecoveryKit = coreServices.RecoveryKit;
export type RestoreInstanceState = coreServices.RestoreInstanceState;
export type RestoreInstanceStep = coreServices.RestoreInstanceStep;
export type RestoreInstanceStepRecord = coreServices.RestoreInstanceStepRecord;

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
  reconcileExtensions(infraDir: string): Promise<void>;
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
  /** Fills this process's environment from `infra/docker/.env`. */
  loadEnv(): void;
  print(line: string): void;
  error(line: string): void;
}

export interface StoredBackup {
  name: string;
  directory: string;
  manifestPath: string;
  manifest: BackupManifest;
}

/** What the kit's checks read: the run's input, the backup and its kit. */
export interface KitContext {
  input: RestoreInstanceInput;
  deps: RestoreInstanceDeps;
  infraDir: string;
  rootDir: string;
  backup: StoredBackup;
  kit: RecoveryKit;
}

/** What the kit's checks decided: the journal's kit and the instance directory `.env` names. */
export interface KitChecks {
  journalKit: RecoveryKit;
  hostDir: string;
}

/** One restore-instance run in this process. */
export interface RestoreRun extends KitContext {
  release: coreServices.ReleaseManifest | null;
  /** The launcher container this run is in; null outside the launcher. */
  launcherContainerId: string | null;
  state: RestoreInstanceState;
  /** Set when this process already checked the kit, before it created the progress file. */
  checked: KitChecks | null;
}

const NO_SELECTOR = "This backup's release has no registry digest and no version to select it by";

export function restoreExtensionRoleHelper(): coreServices.ExtensionRoleHelper {
  return extensionRoleHelper(async (args, options) => {
    const result = await execa("docker", args, {
      ...cliProcessOptions(options.timeout),
      reject: false,
      maxBuffer: options.maxBuffer,
      ...(options.stdin === undefined ? {} : { input: options.stdin }),
    });
    if (result.exitCode !== 0)
      throw new Error(
        `The database role helper failed (exit ${result.exitCode}): ${String(result.stderr ?? "").trim()}`,
      );
    return String(result.stdout ?? "");
  });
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
    reconcileExtensions: async (infraDir) => {
      const { reconcileRestoredExtensions } = await import("../lib/extension-host");
      await reconcileRestoredExtensions(infraDir);
    },
    provisionDatabaseRoles: (extensionId) =>
      coreServices.provisionExtensionDatabaseRoles(
        join(rootDir, "infra", "docker"),
        extensionId,
        restoreExtensionRoleHelper(),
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

export function assertCompatibleSchema(
  when: number | undefined,
  head: coreServices.ReleaseDatabaseMigrationHead,
): void {
  requireProviderBaseline(when, head.when);
  if (when !== undefined && when > head.when)
    throw new Error(
      `The backup database migration ${when} is newer than the selected release's ${head.tag} (${head.when}). On the source host apply a compatible release and take a new backup, or restore the database manually with a compatible release.`,
    );
}

export async function backupRelease(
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

export function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

export function readStoredBackup(infraDir: string, name: string): StoredBackup {
  assertValidBackupName(name);
  const directory = join(infraDir, "backups", name);
  const manifestPath = join(directory, "manifest.json");
  const manifest = readBackupManifest(manifestPath);
  if (manifest.name !== name)
    throw new Error(`The manifest of backup ${name} names another backup`);
  return { name, directory, manifestPath, manifest };
}

export function kitComponent(backup: StoredBackup): coreServices.BackupRecoveryKitComponent {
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

export function readKit(backup: StoredBackup): Promise<RecoveryKit> {
  return coreServices.readRecoveryKit(join(backup.directory, kitComponent(backup).file));
}

/** The bytes of a kit entry the kit reader guarantees. */
export function kitBytes(kit: RecoveryKit, path: string): Buffer {
  const entry = kit.entries.get(path);
  if (!entry) throw new Error(`The recovery kit has no ${path}`);
  return entry.bytes;
}

export function saveState(run: RestoreRun): void {
  coreServices.writeRestoreInstanceState(run.infraDir, run.state);
}

export function recordStep(run: RestoreRun, step: RestoreInstanceStep): void {
  run.state.steps[step] = { at: new Date().toISOString() };
  saveState(run);
}
