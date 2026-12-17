import {
  assertBackupId,
  backupMetadata,
  backupRoot,
  inspectBackupInventory,
} from "@openmapx/core/build-artifacts";
import { releaseInspection } from "../../../packages/cli/src/lib/release-inspection";

export {
  inspectBackupAuthority,
  loadConfiguredResourceAuthority,
  readBackupLabels,
} from "@openmapx/core/build-artifacts";

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  closeControlInstallation,
  openFixedChildInstallation,
  readFixedCliSpawnIntent,
} from "@openmapx/core/build-artifacts";
import {
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  diagnosticCheckDocumentSchema,
  type ExecutionRef,
  executionRefSchema,
  type OpsOperationKind,
  type OpsResultFor,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import type { BackupClaims } from "./backup-claims";
import type { BackupStreams } from "./backup-streams/store";
import {
  runContainedProcess,
  runContainedProcessWithExit,
  runContainedStreamingProcess,
} from "./docker-runtime";
import { safeProcessDiagnostic } from "./process-output";

import {
  type OpsExecutionContext,
  OpsExecutionFailure,
  OpsNotWiredError,
  type OpsRuntime,
} from "./runtime";

const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
const MAX_CLI_DURATION_MS = 30 * 60_000;
// data-manager on the stack's private network. The CLI's default, its
// published loopback port, is the host's; inside this container it reaches
// nothing.
const FIXED_CLI_DATA_MANAGER_URL = "http://openmapx-data-manager:4000";

interface FixedCliOptions {
  operationKind?: OpsOperationKind;
  execution?: ExecutionRef;
  /** The child the agent issued for this command; without a lease it runs under its parent's deadline. */
  child?: { leaseId: string | null; childKey: string };
  /**
   * The caller runs this command inside its own hold of the backup-store
   * lock, so the CLI must not take it again. Only those callers set it.
   */
  storeLockHeld?: true;
  /** How long a cancelled command may take to clean up before it is killed; two seconds by default. */
  killGraceMs?: number;
  /**
   * Returns the command's stdout as it wrote it instead of emitting it as log
   * lines; for a command that prints a document there.
   */
  captureStdout?: boolean;
  signal: AbortSignal;
  emitLog(stream: "stdout" | "stderr", message: string): void;
}

export type FixedCliRunner = (
  args: readonly string[],
  options: FixedCliOptions,
) => Promise<{ stdout?: string } | void>;

/** The most stdout a fixed CLI command may print when it is captured. */
const FIXED_CLI_CAPTURE_MAX_BYTES = 2 * 1024 * 1024;

export interface AdministrativeRuntimeOptions {
  rootDir: string;
  /** Without it `backup.export.open` is not wired. */
  backupStreams?: BackupStreams;
  runFixedCli?: FixedCliRunner;
  releaseEffects?: AdministrativeReleaseEffects;
}

export interface AdministrativeReleaseEffects {
  initialize?(): Promise<void>;
  resolve(context: FixedCliOptions): Promise<string>;
  inspect(): Promise<OpsResultFor<"release.inspect">>;
  inspectSystem(context: FixedCliOptions): Promise<OpsResultFor<"system.inspect">>;
}

export interface AdministrativeReleaseRuntimeOptions {
  runDocker?: (args: readonly string[], context: FixedCliOptions) => Promise<string>;
  /** The uid the release state must belong to; the effective uid unless a test injects one. */
  uid?: number;
}

function emitLines(
  emitLog: OpsExecutionContext["emitLog"],
  stream: "stdout" | "stderr",
  contents: string,
): void {
  for (const line of contents.split(/\r?\n/).filter(Boolean)) {
    emitLog(stream, safeProcessDiagnostic(line));
  }
}

function infraDirectory(rootDir: string): string {
  return join(rootDir, "infra", "docker");
}

function stateOwner(uid?: number): number | undefined {
  return uid ?? process.geteuid?.();
}

function withBackupStoreLock<T>(
  rootDir: string,
  run: () => Promise<T>,
  waitMs?: number,
): Promise<T> {
  mkdirSync(backupRoot(rootDir), { recursive: true, mode: 0o700 });
  return coreServices.withBackupStoreLock(infraDirectory(rootDir), run, undefined, waitMs);
}

/**
 * The scheduled ceiling prune: `backup prune` under the store lock with the
 * applied retention. `"busy"` when another backup operation holds the store,
 * and nothing is recorded; a later run tries again. Any other failure is
 * recorded as a failed prune unless the CLI recorded this run itself. Read
 * claims on the backups the prune deletes are cancelled before it starts.
 */
export async function runScheduledBackupRetention(
  rootDir: string,
  runFixedCli: FixedCliRunner,
  options: {
    /** How long to wait for the store lock; a minute unless a test shortens it. */
    lockWaitMs?: number;
    claims?: Pick<BackupClaims, "cancel">;
  } = {},
): Promise<"done" | "busy"> {
  const { lockWaitMs, claims } = options;
  const infraDir = infraDirectory(rootDir);
  const startedAt = Date.now();
  try {
    const retentionDays = coreServices.hostBackupRetentionDays();
    await withBackupStoreLock(
      rootDir,
      async () => {
        if (coreServices.hostBackupRetentionDays() !== retentionDays)
          throw Error("Backup retention changed before the scheduled prune");
        if (claims) {
          let deleted: string[] = [];
          try {
            deleted = coreServices
              .backupPruneInventory(infraDir, retentionDays)
              .candidates.map((candidate) => candidate.backupId);
          } catch {
            // The prune reads the same store and reports what it could not read.
          }
          claims.cancel(deleted, "deletion");
        }
        await runFixedCli(["backup", "prune", "--retention-days", String(retentionDays)], {
          storeLockHeld: true,
          signal: new AbortController().signal,
          emitLog: () => {},
        });
      },
      lockWaitMs,
    );
    return "done";
  } catch (error) {
    if (error instanceof coreServices.LockBusyError) return "busy";
    try {
      const recorded = coreServices.readBackupChecks(infraDir).lastPrune;
      if (!recorded || Date.parse(recorded.at) < startedAt)
        await coreServices.updateBackupChecks(infraDir, (record) => {
          record.lastPrune = { at: new Date().toISOString(), ok: false };
        });
    } catch {
      // The record is read back by every listing; one that cannot be written
      // leaves the previous outcome in place until the next run.
    }
    return "done";
  }
}

const MAX_FAILED_PULL_STDERR_CHARS = 8 * 1024;

/** A failed `docker pull`, carrying the tail of its stderr so the caller can tell why. */
class DockerPullFailure extends Error {
  constructor(readonly stderr: string) {
    super("Contained process failed");
    this.name = "DockerPullFailure";
  }
}

export function createDefaultReleaseEffects(
  rootDir: string,
  runtimeOptions: AdministrativeReleaseRuntimeOptions = {},
): AdministrativeReleaseEffects {
  const infraDir = infraDirectory(rootDir);
  const uid = stateOwner(runtimeOptions.uid);
  const runDocker =
    runtimeOptions.runDocker ??
    (async (args: readonly string[], context: FixedCliOptions) => {
      const processOptions = {
        signal: context.signal,
        timeout: remainingCliTime(context),
        maxBuffer: MAX_CLI_OUTPUT_BYTES,
        ...(args[0] === "compose" ? { env: coreServices.composeEnvironment() } : {}),
      };
      if (args[0] === "image" && args[1] === "pull") {
        // A failed pull's stderr says whether the tag exists at all, which
        // decides what the operator is told.
        const result = await runContainedProcessWithExit("docker", args, processOptions);
        emitLines(context.emitLog, "stdout", result.stdout);
        emitLines(context.emitLog, "stderr", result.stderr);
        if (result.exitCode !== 0)
          throw new DockerPullFailure(result.stderr.slice(-MAX_FAILED_PULL_STDERR_CHARS));
        return `${result.stdout}\n${result.stderr}`;
      }
      const result = await runContainedProcess("docker", args, processOptions);
      emitLines(context.emitLog, "stdout", result.stdout);
      emitLines(context.emitLog, "stderr", result.stderr);
      return result.stdout;
    });
  const { inspect, inspectSystem } = releaseInspection(
    rootDir,
    runDocker,
    uid,
    !!runtimeOptions.runDocker,
  );
  return {
    initialize: async () => {
      await inspect();
    },
    resolve: async (context) => {
      const selection = coreServices.releaseSelection();
      if (selection.kind === "local") throw new coreServices.ReleaseChannelDisabledError();
      let resolved: coreServices.ResolvedReleaseManifest;
      try {
        resolved = await coreServices.resolveReleaseManifest(selection.selector, {
          repository: selection.manifestRepository,
          signal: context.signal,
          docker: async (args) => ({ stdout: await runDocker(args, context) }),
        });
      } catch (error) {
        if (error instanceof coreServices.StableReleaseUnpublishedError)
          context.emitLog("stderr", coreServices.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
        throw error;
      }
      const { manifest, ociDigest } = resolved;
      const appliedDigest = coreServices.readAppliedRelease(infraDir)?.manifestDigest;
      const cached = coreServices.cacheReleaseManifest(infraDir, manifest, {
        uid,
        ociDigest,
        retain: appliedDigest ? [appliedDigest] : [],
      });
      coreServices.recordReleaseCheck(
        infraDir,
        {
          selector: selection.selector,
          manifestDigest: cached.manifestDigest,
          ociDigest,
          checkedAt: new Date().toISOString(),
        },
        { uid },
      );
      return manifest.release;
    },
    inspect,
    inspectSystem,
  };
}

/**
 * The fixed CLI's environment: the agent's own, with data-manager at its
 * address on the private network. The CLI's data commands and its hardlink
 * step go there; the hardlink step refuses rather than linking itself. The
 * backup-store lock flag is never inherited; the runner sets it per call.
 */
function fixedCliEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const fixed: NodeJS.ProcessEnv = { ...env, DATA_MANAGER_URL: FIXED_CLI_DATA_MANAGER_URL };
  delete fixed.OPENMAPX_BACKUP_STORE_LOCK_HELD;
  return fixed;
}

/**
 * The fixed CLI the agent runs. In the image both are runtime bundles and
 * `cli.mjs` sits next to the agent's entry; in development the agent runs from
 * `src/` and the CLI runs from source under tsx.
 */
function remainingCliTime(options: FixedCliOptions): number {
  if (options.signal.aborted) throw new OpsExecutionFailure("runtime", {});
  if (!options.execution) {
    if (options.operationKind) throw new Error("Managed execution context is required");
    return MAX_CLI_DURATION_MS;
  }
  const execution = executionRefSchema.parse(options.execution);
  const remaining = execution.deadlineAt - Date.now();
  if (remaining <= 0) throw new OpsExecutionFailure("timeout", {});
  return remaining;
}

export function createDefaultFixedCli(
  _rootDir: string,
  entry: string = process.argv[1] ?? "",
): FixedCliRunner {
  const entryDirectory = dirname(entry);
  const bundled = join(entryDirectory, "cli.mjs");
  const runtimeRoot = join(entryDirectory, "..", "..", "..");
  const [executable, ...prefix] = existsSync(bundled)
    ? [process.execPath, bundled]
    : [
        join(runtimeRoot, "packages", "cli", "node_modules", ".bin", "tsx"),
        "--tsconfig",
        join(runtimeRoot, "packages", "cli", "tsconfig.json"),
        join(runtimeRoot, "packages", "cli", "src", "index.ts"),
      ];
  return async (args, options) => {
    const timeout = remainingCliTime(options);
    const env = fixedCliEnvironment();
    const platform = coreServices.readAppliedPlatformConfiguration(join(_rootDir, "infra/docker"));
    if (platform?.defaultRegion?.source === "database")
      env.OPENMAPX_REGION =
        coreServices.resolvePlatformConfiguration({ saved: platform, env }).values.defaultRegion ??
        undefined;
    for (const key of ["OPENMAPX_CONTROL_EXECUTION", "OPENMAPX_CONTROL_CHILD"]) delete env[key];
    if (options.execution) {
      const encoded = JSON.stringify(executionRefSchema.parse(options.execution));
      if (Buffer.byteLength(encoded) > 2048) throw new Error("Execution context exceeds budget");
      env.OPENMAPX_CONTROL_EXECUTION = encoded;
      if (options.child) {
        const installation = openFixedChildInstallation({
          infraDir: join(_rootDir, "infra/docker"),
          child: options.child,
        });
        try {
          readFixedCliSpawnIntent(installation, options.execution, args);
        } finally {
          closeControlInstallation(installation);
        }
        env.OPENMAPX_CONTROL_CHILD = JSON.stringify({
          leaseId: options.child.leaseId,
          childKey: options.child.childKey,
        });
      }
    } else if (options.child) throw new Error("Execution context is required");
    if (options.storeLockHeld) env.OPENMAPX_BACKUP_STORE_LOCK_HELD = "1";
    const result = await runContainedStreamingProcess(executable as string, [...prefix, ...args], {
      env,
      signal: options.signal,
      timeout,
      ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
      ...(options.captureStdout
        ? { captureStdout: { maxBytes: FIXED_CLI_CAPTURE_MAX_BYTES } }
        : {}),
      onLine: options.emitLog,
      redact: safeProcessDiagnostic,
    });
    return options.captureStdout ? { stdout: result.stdout ?? "" } : undefined;
  };
}

/**
 * The result of `system.diagnostics` from what `openmapx check --json`
 * printed: the last non-empty line is the document. Each message is redacted
 * again, since the CLI does not scrub what it prints.
 */
function diagnosticChecks(stdout: string): OpsResultFor<"system.diagnostics"> {
  const line = stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .at(-1);
  let document: { checks: OpsResultFor<"system.diagnostics">["checks"] };
  try {
    document = diagnosticCheckDocumentSchema.parse(JSON.parse(line ?? ""));
  } catch {
    throw new OpsExecutionFailure("runtime", {});
  }
  const checks = document.checks.map((check) => {
    // A redaction marker can be longer than what it replaces.
    const message = safeProcessDiagnostic(check.message);
    return {
      ...check,
      message:
        message.length <= DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH
          ? message
          : `${message.slice(0, DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH - 1)}…`,
    };
  });
  return { ok: checks.every((check) => check.status !== "fail"), checks };
}

export function createAdministrativeRuntime(
  runtime: OpsRuntime,
  options: AdministrativeRuntimeOptions,
): OpsRuntime {
  const runFixedCli = options.runFixedCli ?? createDefaultFixedCli(options.rootDir);
  const releaseEffects = options.releaseEffects ?? createDefaultReleaseEffects(options.rootDir);
  runtime["backup.list"] = async (operation) =>
    inspectBackupInventory(
      options.rootDir,
      operation,
      await backupMetadata(infraDirectory(options.rootDir)),
    );
  runtime["backup.export.open"] = async (operation) => {
    const streams = options.backupStreams;
    if (!streams) throw new OpsNotWiredError();
    assertBackupId(operation.backupId);
    return streams.open(options.rootDir, operation.backupId);
  };
  runtime["system.diagnostics"] = async (_operation, context) => {
    const printed = await runFixedCli(["check", "--json"], {
      ...context,
      operationKind: context.claim.operation.kind,
      captureStdout: true,
    });
    return diagnosticChecks(printed?.stdout ?? "");
  };
  runtime["system.inspect"] = async (_operation, context) => releaseEffects.inspectSystem(context);
  runtime["release.resolve"] = async (_operation, context) => {
    return { releaseId: await releaseEffects.resolve(context) };
  };
  runtime["release.inspect"] = async () => releaseEffects.inspect();
  return runtime;
}
