import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  assertArtifactTargetLeaseForward,
  assertControlExecutionForward,
} from "@openmapx/core/build-artifacts";
import {
  OPS_MAX_EVENT_MESSAGE_BYTES,
  OPS_MAX_FOLLOW_LOG_EVENTS,
  type OpsResultFor,
  type ProcessDiagnostics,
} from "@openmapx/core/ops";
import {
  assertPosixProcessGroupsSupported,
  monitorPosixProcessGroup,
  services,
} from "@openmapx/core/server";
import { composeImageNeeds } from "./compose-images";
import { rememberExtensionMounts } from "./extension-resources-runtime";
import type { OwnedServiceResolver, OwnedServiceSnapshot } from "./owned-services";
import { createBoundedProcessOutput, safeProcessDiagnostic } from "./process-output";
import {
  createUnavailableRuntime,
  type OpsExecutionContext,
  OpsExecutionFailure,
  type OpsRuntime,
} from "./runtime";
import { decideServiceAction, refusesServiceCreation } from "./service-action-policy";

const containedProcessFailures = new WeakSet<object>();
/** Only actual contained-process adapters mint this observation; it is not request authority. */
function isContainedProcessFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && containedProcessFailures.has(error);
}
const reportedProcessFailures = new WeakSet<object>();
/** A Docker client cut off from the daemon cannot say how far its command got. */
const LOST_DAEMON =
  /Cannot connect to the Docker daemon|error during connect|connection reset by peer/i;
/**
 * A command that ran to its own end and reported a failure with an exit code:
 * not killed, timed out or cancelled, nothing left running, and the Docker
 * daemon still answered it. Its outcome is known even though it failed.
 */
export function isReportedProcessFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && reportedProcessFailures.has(error);
}

const DEFAULT_TIMEOUT_MS = 120_000;
const LIFECYCLE_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 2_000;

function truncateUtf8(value: string, maxBytes = OPS_MAX_EVENT_MESSAGE_BYTES): string {
  let bytes = 0;
  let bounded = "";
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    bounded += character;
    bytes += size;
  }
  return bounded;
}

type ExecFile = (
  file: string,
  args: readonly string[],
  options: { signal: AbortSignal; timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

interface FollowLogsOptions {
  signal: AbortSignal;
  timeout: number;
  maxBuffer: number;
  onLine(stream: "stdout" | "stderr", message: string): void;
}

type FollowLogs = (
  file: string,
  args: readonly string[],
  options: FollowLogsOptions,
) => Promise<OpsResultFor<"service.logs.follow">>;

export interface DockerRuntimeOptions {
  stack: services.StackPaths;
  fileExists: (path: string) => boolean;
  execFile?: ExecFile;
  ownedServices?: OwnedServiceResolver;
  loadServices?(): Promise<readonly services.LoadedService[]>;
  followLogs?: FollowLogs;
  /**
   * Services of recorded community repositories this release cannot run. No
   * generation this release renders names them, so their containers are
   * removed by id rather than through Compose.
   */
  retiredServiceIds?: () => Promise<ReadonlySet<string>>;
}

export interface ContainedProcessOptions {
  signal: AbortSignal;
  timeout: number;
  maxBuffer: number;
  killGraceMs?: number;
  /** The child's environment; the agent's own when omitted. */
  env?: NodeJS.ProcessEnv;
  /**
   * Written to the child's stdin, which is then closed. A secret travels this
   * way so that it never appears in an argument list; without it the child
   * gets no stdin.
   */
  stdin?: string;
}

export interface StreamingProcessOptions {
  signal: AbortSignal;
  timeout: number;
  killGraceMs?: number;
  onLine(stream: "stdout" | "stderr", message: string): void;
  redact: (message: string) => string;
  /** Only the fixed CLI adapter supplies a private managed context. */
  env?: NodeJS.ProcessEnv;
  /**
   * Keeps stdout as the child wrote it, neither redacted nor emitted as log
   * lines, and returns it. A child writing more than `maxBytes` is stopped and
   * the process fails with `runtime`.
   */
  captureStdout?: { maxBytes: number };
}

/** Adapts contained Docker processes without losing cancellation or timeout classification. */
export function imagePullRunner(input: {
  execFile?: DockerRuntimeOptions["execFile"];
  signal: AbortSignal;
  timeoutMs(): number;
  emitLog?(stream: "stdout" | "stderr", message: string): void;
}): services.PullRunner {
  return async (args, options) => {
    const signal = options.signal ?? input.signal;
    signal.throwIfAborted();
    const timeout = Math.min(input.timeoutMs(), options.timeoutMs ?? Number.POSITIVE_INFINITY);
    if (timeout <= 0) throw new OpsExecutionFailure("timeout", {});
    try {
      if (!input.execFile && input.emitLog && args[1] === "pull") {
        await runContainedStreamingProcess("docker", args, {
          signal,
          timeout,
          env: options.env,
          onLine: input.emitLog,
          redact: safeProcessDiagnostic,
        });
        return { exitCode: 0, stderr: "" };
      }
      const result = await (input.execFile ?? runContainedProcess)("docker", args, {
        signal,
        timeout,
        env: options.env,
        maxBuffer: 1024 * 1024,
      });
      return { exitCode: 0, stderr: result.stderr };
    } catch (error) {
      if (signal.aborted) {
        const stderr = (error as { stderr?: unknown })?.stderr;
        const output = createBoundedProcessOutput({
          onLine: () => {},
          redact: safeProcessDiagnostic,
        });
        if (typeof stderr === "string") output.write("stderr", Buffer.from(stderr));
        throw new OpsExecutionFailure("runtime", {
          diagnostics: output.end(),
        });
      }
      if (error instanceof OpsExecutionFailure) {
        if (error.errorClass !== "runtime") throw error;
        return {
          exitCode: 1,
          stderr: (error.failureResult.diagnostics?.tail ?? [])
            .filter((line) => line.stream === "stderr")
            .map((line) => line.message)
            .join("\n"),
        };
      }
      const failure = error as { killed?: unknown; code?: unknown; stderr?: unknown };
      if (failure?.killed === true || failure?.code === "ETIMEDOUT")
        throw new OpsExecutionFailure("timeout", { diagnostics: { tail: [], truncated: false } });
      return {
        exitCode: 1,
        stderr:
          typeof failure?.stderr === "string"
            ? failure.stderr
            : Buffer.isBuffer(failure?.stderr)
              ? failure.stderr.toString("utf8")
              : "",
      };
    }
  };
}

export function imagePullEnvironment(): NodeJS.ProcessEnv {
  return childEnvironment();
}

function childEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "OPENMAPX_CONTROL_EXECUTION",
    "OPENMAPX_CONTROL_CHILD",
    "OPENMAPX_BACKUP_STORE_LOCK_HELD",
  ])
    delete env[key];
  return env;
}

export async function runContainedStreamingProcess(
  file: string,
  args: readonly string[],
  options: StreamingProcessOptions,
): Promise<ProcessDiagnostics & { stdout?: string }> {
  assertPosixProcessGroupsSupported();
  if (options.signal.aborted || options.timeout <= 0)
    throw new OpsExecutionFailure("timeout", { diagnostics: { tail: [], truncated: false } });
  const capture = options.captureStdout;
  if (
    !Number.isSafeInteger(options.timeout) ||
    (options.killGraceMs !== undefined &&
      (!Number.isSafeInteger(options.killGraceMs) || options.killGraceMs < 1)) ||
    (capture !== undefined && (!Number.isSafeInteger(capture.maxBytes) || capture.maxBytes < 1))
  )
    throw new OpsExecutionFailure("runtime", { diagnostics: { tail: [], truncated: false } });
  const output = createBoundedProcessOutput(options);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(file, [...args], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? childEnvironment(),
    });
  } catch {
    throw new OpsExecutionFailure("runtime", { diagnostics: output.end() });
  }
  const group = monitorPosixProcessGroup(child, {
    killGraceMs: options.killGraceMs ?? KILL_GRACE_MS,
  });
  let timedOut = false;
  const abort = () => group.terminate();
  const timer = setTimeout(() => {
    timedOut = true;
    group.terminate();
  }, options.timeout);
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  const captured: Buffer[] = [];
  let capturedBytes = 0;
  let overflowed = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (!capture) {
      output.write("stdout", chunk);
      return;
    }
    if (overflowed) return;
    capturedBytes += chunk.byteLength;
    if (capturedBytes > capture.maxBytes) {
      overflowed = true;
      captured.length = 0;
      group.terminate();
      return;
    }
    captured.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => output.write("stderr", chunk));
  try {
    const exit = await group.closed;
    const diagnostics = output.end();
    if (
      timedOut ||
      overflowed ||
      options.signal.aborted ||
      exit.spawnFailed ||
      exit.residualDescendants ||
      exit.containmentFailed ||
      exit.code !== 0 ||
      exit.signal !== null
    ) {
      const error = new OpsExecutionFailure(timedOut ? "timeout" : "runtime", { diagnostics });
      if (!exit.residualDescendants && !exit.containmentFailed) {
        containedProcessFailures.add(error);
        if (
          !timedOut &&
          !options.signal.aborted &&
          !exit.spawnFailed &&
          exit.signal === null &&
          !diagnostics.tail.some((line) => LOST_DAEMON.test(line.message))
        )
          reportedProcessFailures.add(error);
      }
      throw error;
    }
    return capture
      ? { ...diagnostics, stdout: Buffer.concat(captured).toString("utf8") }
      : diagnostics;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
  }
}

const POSTGIS_CONTAINER = services.serviceContainerName(services.CORE_SERVICE_ID.postgis);
const POSTGIS_DATA_MOUNT = "/var/lib/postgresql";
/**
 * Available bytes from `df -Pk`. The agent parses this itself so the caller
 * never supplies a path or reads raw process output.
 */
function parsePosixDfAvailableBytes(output: string): number {
  const lines = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const fields = lines.at(-1)?.split(/\s+/) ?? [];
  const availableBlocks = Number(fields[3]);
  if (!Number.isSafeInteger(availableBlocks) || availableBlocks < 0) {
    throw new Error("Could not parse available filesystem blocks from df -Pk");
  }
  const availableBytes = availableBlocks * 1024;
  if (!Number.isSafeInteger(availableBytes)) {
    throw new Error("Filesystem capacity exceeds JavaScript's safe integer range");
  }
  return availableBytes;
}

export function runContainedProcess(
  file: string,
  args: readonly string[],
  options: ContainedProcessOptions,
): Promise<{ stdout: string; stderr: string }> {
  return containedProcess(file, args, options, false).then(({ stdout, stderr }) => ({
    stdout,
    stderr,
  }));
}

/**
 * Like `runContainedProcess`, but a child that exits normally with a non-zero
 * status resolves with that status and its bounded output, so a caller can
 * read why it failed. A timeout, abort, signal, output overflow or containment
 * failure still rejects.
 */
export function runContainedProcessWithExit(
  file: string,
  args: readonly string[],
  options: ContainedProcessOptions,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return containedProcess(file, args, options, true);
}

function containedProcess(
  file: string,
  args: readonly string[],
  options: ContainedProcessOptions,
  acceptExitCode: boolean,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  assertPosixProcessGroupsSupported();
  if (options.signal.aborted || options.timeout <= 0)
    return Promise.reject(new Error("Contained process failed"));
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      detached: true,
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: options.env ?? childEnvironment(),
    });
    const group = monitorPosixProcessGroup(child, {
      killGraceMs: options.killGraceMs ?? KILL_GRACE_MS,
    });
    if (options.stdin !== undefined && child.stdin) {
      // A child that exits without reading closes the pipe; its exit status
      // decides the result, so a write error must not escape as unhandled.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin);
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failed = false;

    const terminate = () => {
      if (failed) return;
      failed = true;
      group.terminate();
    };
    const onData = (target: Buffer[]) => (chunk: Buffer | string) => {
      const value = Buffer.from(chunk);
      bytes += value.byteLength;
      if (bytes > options.maxBuffer) {
        terminate();
        return;
      }
      target.push(value);
    };
    const onAbort = () => terminate();
    const timeout = setTimeout(terminate, options.timeout);
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) terminate();
    child.stdout?.on("data", onData(stdout));
    child.stderr?.on("data", onData(stderr));
    child.once("error", () => {
      failed = true;
    });
    void group.closed.then((exit) => {
      clearTimeout(timeout);
      options.signal.removeEventListener("abort", onAbort);
      if (
        failed ||
        exit.spawnFailed ||
        exit.residualDescendants ||
        exit.containmentFailed ||
        exit.signal !== null ||
        typeof exit.code !== "number" ||
        (exit.code !== 0 && !acceptExitCode)
      ) {
        const error = new Error("Contained process failed");
        if (!exit.residualDescendants && !exit.containmentFailed)
          containedProcessFailures.add(error);
        reject(error);
        return;
      }
      resolve({
        exitCode: exit.code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

export function runContainedLogProcess(
  file: string,
  args: readonly string[],
  options: FollowLogsOptions,
): Promise<OpsResultFor<"service.logs.follow">> {
  assertPosixProcessGroupsSupported();
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnvironment(),
    });
    const group = monitorPosixProcessGroup(child, { killGraceMs: KILL_GRACE_MS });
    let bytes = 0;
    let lines = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let callbackFailed = false;
    let spawnFailed = false;
    let selfLimitTerminated = false;
    let terminating = false;
    const pending = { stdout: "", stderr: "" };
    const decoders = {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
    };

    const terminate = () => {
      if (terminating) return;
      terminating = true;
      group.terminate();
    };
    const emit = (stream: "stdout" | "stderr", message: string) => {
      if (lines >= OPS_MAX_FOLLOW_LOG_EVENTS) {
        truncated = true;
        selfLimitTerminated = true;
        terminate();
        return;
      }
      const bounded = truncateUtf8(message);
      if (bounded !== message) truncated = true;
      try {
        options.onLine(stream, bounded);
      } catch {
        callbackFailed = true;
        terminate();
        return;
      }
      lines += 1;
    };
    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer | string) => {
      const value = Buffer.from(chunk);
      bytes += value.byteLength;
      if (bytes > options.maxBuffer) {
        truncated = true;
        selfLimitTerminated = true;
        terminate();
        return;
      }
      pending[stream] += decoders[stream].write(value);
      let consumed = 0;
      while (!selfLimitTerminated && !callbackFailed) {
        const end = pending[stream].indexOf("\n", consumed);
        if (end < 0) break;
        const lineEnd = end > consumed && pending[stream][end - 1] === "\r" ? end - 1 : end;
        emit(stream, pending[stream].slice(consumed, lineEnd));
        consumed = end + 1;
      }
      pending[stream] = selfLimitTerminated ? "" : pending[stream].slice(consumed);
      if (Buffer.byteLength(pending[stream], "utf8") > OPS_MAX_EVENT_MESSAGE_BYTES) {
        emit(stream, pending[stream]);
        pending[stream] = "";
      }
    };
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeout);
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) onAbort();
    child.stdout.on("data", onData("stdout"));
    child.stderr.on("data", onData("stderr"));
    child.once("error", () => {
      spawnFailed = true;
      terminating = true;
    });
    void group.closed.then((exit) => {
      clearTimeout(timeout);
      options.signal.removeEventListener("abort", onAbort);
      if (!selfLimitTerminated) {
        for (const stream of ["stdout", "stderr"] as const) {
          pending[stream] += decoders[stream].end();
          if (pending[stream]) emit(stream, pending[stream]);
        }
      }
      const failedWithoutContainedTermination =
        (exit.code !== 0 || exit.signal !== null) && !timedOut && !selfLimitTerminated;
      if (
        aborted ||
        callbackFailed ||
        spawnFailed ||
        exit.spawnFailed ||
        exit.residualDescendants ||
        exit.containmentFailed ||
        failedWithoutContainedTermination
      ) {
        reject(new Error("Contained log process failed"));
        return;
      }
      resolve({ lines, truncated });
    });
  });
}

function parseStackStatus(stdout: string): OpsResultFor<"stack.status"> {
  let entries: services.ComposePsEntry[];
  try {
    entries = services.parseComposePsJson(stdout);
  } catch {
    throw new Error("Contained process failed");
  }
  return {
    services: entries.slice(0, 256).map((item) => {
      const rawState = String(item.State ?? "unknown").toLowerCase();
      const state = ["running", "stopped", "created", "restarting", "paused"].includes(rawState)
        ? (rawState as "running" | "stopped" | "created" | "restarting" | "paused")
        : "unknown";
      const rawHealth = item.Health;
      const health =
        rawHealth === ""
          ? "none"
          : rawHealth === "healthy" ||
              rawHealth === "unhealthy" ||
              rawHealth === "starting" ||
              rawHealth === "none" ||
              rawHealth === "unknown"
            ? rawHealth
            : "unknown";
      return { serviceId: String(item.Service ?? item.Name ?? "unknown"), state, health };
    }),
  };
}

export function createDockerRuntime(options: DockerRuntimeOptions): OpsRuntime {
  const execFile: ExecFile =
    options.execFile ??
    ((file, args, execOptions) =>
      runContainedProcess(file, args, { ...execOptions, killGraceMs: KILL_GRACE_MS }));
  const composePrefix = (): string[] =>
    services.stackComposeArgs(options.stack, options.fileExists);
  const run = (args: readonly string[], signal: AbortSignal, timeout = DEFAULT_TIMEOUT_MS) =>
    execFile("docker", args, {
      signal,
      timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
      ...(args[0] === "compose" ? { env: services.composeEnvironment() } : {}),
    });
  const ensureComposeCommands = async (
    commands: readonly (readonly string[])[],
    context: OpsExecutionContext,
    timeout: number,
  ) => {
    if (!options.loadServices) throw new Error("Registered image sources are unavailable");
    const loaded = await options.loadServices();
    try {
      await services.ensureImages(
        commands.flatMap((args) => composeImageNeeds(args, loaded)),
        {
          infraDir: options.stack.infraDir,
          env: imagePullEnvironment(),
          signal: context.signal,
          run: imagePullRunner({
            execFile: options.execFile,
            signal: context.signal,
            timeoutMs: () => Math.min(timeout, context.execution.deadlineAt - Date.now()),
            emitLog: context.emitLog,
          }),
        },
      );
    } catch (error) {
      if (!(error instanceof services.ImagePullError)) throw error;
      throw new OpsExecutionFailure("runtime", {
        diagnostics: { tail: [{ stream: "stderr", message: error.message }], truncated: false },
      });
    }
  };
  const changed = async (
    args: readonly string[],
    context: OpsExecutionContext,
    timeout = DEFAULT_TIMEOUT_MS,
    imagesEnsured = false,
  ) => {
    if (!imagesEnsured && args[0] === "compose" && args.includes("up"))
      await ensureComposeCommands([args], context, timeout);
    const remaining = context.execution.deadlineAt - Date.now();
    if (remaining <= 0 || context.signal.aborted) throw new OpsExecutionFailure("timeout", {});
    if (options.execFile) await run(args, context.signal, Math.min(timeout, remaining));
    else
      await runContainedStreamingProcess("docker", args, {
        signal: context.signal,
        timeout: Math.min(timeout, remaining),
        onLine: context.emitLog,
        redact: safeProcessDiagnostic,
        ...(args[0] === "compose" ? { env: services.composeEnvironment() } : {}),
      });
    return { changed: true } as const;
  };
  const ownedTarget = async (
    serviceId: string,
    context: OpsExecutionContext,
    action: "logs",
  ): Promise<OwnedServiceSnapshot> => {
    const encoded = context.claim.capability.values.ownedService;
    if (!options.ownedServices || typeof encoded !== "string")
      throw new Error("Owned service claim required");
    const claimed = JSON.parse(encoded) as OwnedServiceSnapshot;
    const current = (await options.ownedServices.inspectOwnedServices(context.signal)).find(
      (s) => s.serviceId === serviceId,
    );
    if (
      !current ||
      claimed.serviceId !== serviceId ||
      claimed.containerId !== current.containerId ||
      JSON.stringify(claimed.provenance) !== JSON.stringify(current.provenance)
    )
      throw new Error("Owned service claim changed");
    if (
      !decideServiceAction(
        {
          revisionId: "owned",
          services: [{ serviceId, isBuiltIn: true }],
          enabledServiceIds: new Set(),
        },
        current,
        action,
      ).available
    )
      throw new Error("Service action denied");
    context.signal.throwIfAborted();
    return current;
  };
  const runtime = createUnavailableRuntime();
  const followLogs: FollowLogs = options.followLogs ?? runContainedLogProcess;

  runtime["docker.status"] = async (_operation, context) => {
    const result = await run(["info", "--format", "{{.ServerVersion}}"], context.signal, 5_000);
    return { reachable: true, version: result.stdout.trim() };
  };
  runtime["stack.status"] = async (_operation, context) => {
    const result = await run([...composePrefix(), "ps", "--format", "json"], context.signal);
    return parseStackStatus(result.stdout);
  };
  const preparedCreation = async (
    operation: { expectedConfigurationRevisionId: string; serviceId: string },
    context: OpsExecutionContext,
    // The Compose commands to run in order, given the generation's Compose
    // configuration, which is read once and only when asked for.
    commands: (configuration: () => Promise<unknown>) => Promise<string[][]> | string[][],
  ) => {
    // Nothing creates or starts containers while a restore-instance run is open.
    services.assertNoRestoreInProgress(options.stack.infraDir);
    // The executing agent cannot outlive replacing itself; the self-update
    // handoff replaces these services from a helper container instead.
    if (refusesServiceCreation(operation.serviceId)) throw new Error("Service action denied");
    if (context.artifactLease) await assertArtifactTargetLeaseForward(context.artifactLease);
    if (context.controlAuthority) await assertControlExecutionForward(context.controlAuthority);
    try {
      return await services.withConfigurationGenerationWriter(
        options.stack.infraDir,
        async () => {
          const currentRevisionId = services.currentConfigurationGeneration(options.stack.infraDir);
          if (operation.expectedConfigurationRevisionId !== currentRevisionId)
            throw new OpsExecutionFailure("conflict", {
              serviceLifecycle: {
                expectedRevisionId: operation.expectedConfigurationRevisionId,
                seedRevisionId: operation.expectedConfigurationRevisionId,
                finalRevisionId: null,
                phase: "failed",
                commit: "seed_committed",
                followUp: "not_started",
                failure: {
                  reason: "revision_conflict",
                  failedServiceIds: [operation.serviceId],
                },
              },
            });
          let read: Promise<unknown> | undefined;
          const configuration = () =>
            (read ??= run(
              [...composePrefix(), "config", "--format", "json"],
              context.signal,
              15000,
            ).then((result) => JSON.parse(result.stdout) as unknown));
          const list = await commands(configuration);
          if (list.length === 0) throw Error("No Compose command to run");
          // Direct DM Start is fixed --no-recreate; guarded DM recreation is
          // checked by the actual frozen-step verifier before this adapter.
          // All implicit coordinator creation stays outside this generic path.
          if (
            operation.serviceId !== "data-manager" &&
            list.some((command) => !command.includes("--no-deps"))
          ) {
            if (
              services
                .composeCreationDependencyIds(await configuration(), [operation.serviceId])
                .includes("data-manager")
            )
              throw Error("Coordinator maintenance required before service creation");
          }
          await ensureComposeCommands(list, context, LIFECYCLE_TIMEOUT_MS);
          if (context.artifactLease) await assertArtifactTargetLeaseForward(context.artifactLease);
          if (context.controlAuthority)
            await assertControlExecutionForward(context.controlAuthority);
          for (const [index, command] of list.entries()) {
            if (index > 0) {
              if (context.artifactLease)
                await assertArtifactTargetLeaseForward(context.artifactLease);
              if (context.controlAuthority)
                await assertControlExecutionForward(context.controlAuthority);
            }
            try {
              await changed(command, context, LIFECYCLE_TIMEOUT_MS, true);
            } catch (error) {
              const wait = command.indexOf("--wait-timeout");
              if (wait >= 0)
                context.emitLog(
                  "stderr",
                  `The dependencies ${command.slice(command.indexOf("--no-recreate") + 1).join(", ")} did not start or become healthy within ${command[wait + 1]} seconds; ${operation.serviceId} was not replaced`,
                );
              throw error;
            }
          }
          return { changed: true } as const;
        },
        context.signal,
      );
    } catch (error) {
      if (
        error instanceof services.ConfigurationGenerationError &&
        error.cause instanceof OpsExecutionFailure
      )
        throw error.cause;
      if (
        error instanceof services.ConfigurationGenerationError &&
        error.result.outcome === "not_committed" &&
        !error.result.cleanupFailed &&
        isContainedProcessFailure(error.cause)
      )
        throw error.cause;
      throw error;
    }
  };
  // One service's start or recreate replaces no other service and never runs
  // the target's old container. Compose would otherwise also replace each
  // dependency whose configuration diverged, and stopping one that is this
  // agent kills the command halfway. So only the target's dependencies are
  // started first, as they are, and the target alone is then created or
  // replaced. The dependencies keep the conditions the target declares: the
  // ones it needs healthy are waited for, within a bound that ends before the
  // deadline with a reported failure; the ones it needs started are not, so a
  // one-shot dependency that already exited is enough, as it is for Compose.
  const startDependencies = async (
    serviceId: string,
    configuration: () => Promise<unknown>,
    context: OpsExecutionContext,
  ) => {
    const { healthy, started } = services.composeDependencyConditions(await configuration(), [
      serviceId,
    ]);
    const seconds = services.composeDependencyWaitSeconds(
      Math.min(LIFECYCLE_TIMEOUT_MS, context.execution.deadlineAt - Date.now()),
    );
    return [
      ...(healthy.length
        ? [
            [
              ...composePrefix(),
              "up",
              "-d",
              "--wait",
              "--wait-timeout",
              String(seconds),
              "--no-recreate",
              ...healthy,
            ],
          ]
        : []),
      ...(started.length ? [[...composePrefix(), "up", "-d", "--no-recreate", ...started]] : []),
    ];
  };
  runtime["service.start"] = (operation, context) =>
    preparedCreation(operation, context, async (configuration) => [
      ...(await startDependencies(operation.serviceId, configuration, context)),
      // A direct Data Manager start never replaces the existing coordinator.
      [
        ...composePrefix(),
        "up",
        "-d",
        ...(operation.serviceId === "data-manager" ? ["--no-recreate"] : []),
        "--no-deps",
        operation.serviceId,
      ],
    ]);
  runtime["service.recreate"] = (operation, context) =>
    preparedCreation(operation, context, async (configuration) => [
      ...(await startDependencies(operation.serviceId, configuration, context)),
      [...composePrefix(), "up", "-d", "--force-recreate", "--no-deps", operation.serviceId],
    ]);
  runtime["service.recreateIsolated"] = (operation, context) =>
    preparedCreation(operation, context, () => [
      [...composePrefix(), "up", "-d", "--force-recreate", "--no-deps", operation.serviceId],
    ]);
  runtime["service.remove"] = async (operation, context) => {
    const owner = context.serviceRemoval?.owner;
    const applied =
      context.serviceRemoval?.applied ??
      !(await options.retiredServiceIds?.())?.has(operation.serviceId);
    const composeRemove = () =>
      changed(
        [...composePrefix(), "rm", "-sf", operation.serviceId],
        context,
        LIFECYCLE_TIMEOUT_MS,
      );
    if (applied && !owner) return composeRemove();
    // Only the container admission saw is removed; one that appeared or was
    // replaced since is refused, and its removal is asked for again.
    const encoded = context.claim.capability.values.ownedService;
    const claimed =
      typeof encoded === "string" ? (JSON.parse(encoded) as OwnedServiceSnapshot) : null;
    if (!options.ownedServices) throw new Error("Owned service claim required");
    const inventory = options.ownedServices.inspectInventory
      ? await options.ownedServices.inspectInventory(context.signal)
      : {
          services: await options.ownedServices.inspectOwnedServices(context.signal),
          unverifiedServiceIds: [] as string[],
        };
    const current = inventory.services.find((s) => s.serviceId === operation.serviceId);
    // Compose can still remove a service in its project. Orphans need a verified id.
    if (!current && inventory.unverifiedServiceIds.includes(operation.serviceId)) {
      if (applied && !claimed) return composeRemove();
      const name = services.serviceContainerName(operation.serviceId);
      throw new OpsExecutionFailure("runtime", {
        diagnostics: {
          tail: [
            {
              stream: "stderr",
              message: `The container "${name}" of the ${owner ? "community" : "retired"} service "${operation.serviceId}" cannot be verified as one this installation created. Remove it on the host (docker rm -f ${name}), then retry.`,
            },
          ],
          truncated: false,
        },
      });
    }
    if (!claimed && !current) return { changed: false };
    if (
      !claimed ||
      !current ||
      claimed.serviceId !== operation.serviceId ||
      claimed.containerId !== current.containerId ||
      JSON.stringify(claimed.provenance) !== JSON.stringify(current.provenance)
    )
      throw new Error("Owned service claim changed");
    context.signal.throwIfAborted();
    const retainedVolumes = owner
      ? await rememberExtensionMounts(options.stack.infraDir, owner, current.containerId, (args) =>
          run(args, context.signal),
        )
      : [];
    if (!applied) {
      // Compose persisted stop_grace_period on the container, even if its manifest is gone.
      const timeout = await run(
        [
          "container",
          "inspect",
          "--format",
          '{{json (index .Config "StopTimeout")}}',
          current.containerId,
        ],
        context.signal,
      );
      const seconds = JSON.parse(timeout.stdout) ?? 10;
      if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error("Invalid stop timeout");
      await changed(
        ["container", "stop", "--time", String(seconds), current.containerId],
        context,
        LIFECYCLE_TIMEOUT_MS,
      );
    }
    const result = applied
      ? await composeRemove()
      : await changed(["rm", "-f", current.containerId], context, LIFECYCLE_TIMEOUT_MS);
    return retainedVolumes.length ? { ...result, retainedVolumes } : result;
  };
  runtime["service.logs"] = async (operation, context) => {
    const target = await ownedTarget(operation.serviceId, context, "logs");
    const result = await run(
      ["logs", `--tail=${operation.tail}`, target.containerId],
      context.signal,
    );
    // Use the existing incremental credential framing before exposing a snapshot.
    // A fixed ring keeps the latest requested messages without an unbounded list.
    const retained: string[] = [];
    let cursor = 0,
      count = 0;
    const output = createBoundedProcessOutput({
      redact: safeProcessDiagnostic,
      onLine: (_stream, message) => {
        if (retained.length < operation.tail) retained.push(message);
        else {
          retained[cursor] = message;
          cursor = (cursor + 1) % operation.tail;
        }
        count++;
      },
    });
    output.write("stdout", Buffer.from(result.stdout));
    output.write("stderr", Buffer.from(result.stderr));
    const diagnostics = output.end();
    const ordered =
      count <= operation.tail
        ? retained
        : [...retained.slice(cursor), ...retained.slice(0, cursor)];
    // JSON escaping can expand otherwise bounded lines; bound the actual wire bytes.
    let bytes = 32,
      first = ordered.length;
    for (let index = ordered.length - 1; index >= 0; index--) {
      const size = Buffer.byteLength(JSON.stringify(ordered[index]), "utf8") + 1;
      if (bytes + size > MAX_OUTPUT_BYTES) break;
      bytes += size;
      first = index;
    }
    return {
      lines: ordered.slice(first),
      truncated: diagnostics.truncated || count > operation.tail || first > 0,
    };
  };
  runtime["service.logs.follow"] = async (operation, context) => {
    const target = await ownedTarget(operation.serviceId, context, "logs");
    return followLogs(
      "docker",
      ["logs", "--follow", `--tail=${operation.tail}`, target.containerId],
      {
        signal: context.signal,
        timeout: operation.maxDurationSeconds * 1_000,
        maxBuffer: MAX_OUTPUT_BYTES,
        onLine: context.emitLog,
      },
    );
  };
  runtime["dawarich.provisioning.inspect"] = async (_operation, context) => {
    const statusResult = await run([...composePrefix(), "ps", "--format", "json"], context.signal);
    const status = parseStackStatus(statusResult.stdout);
    const serviceIds = [
      "dawarich-app",
      "dawarich-sidekiq",
      "dawarich-postgis",
      "dawarich-redis",
    ] as const;
    const services = serviceIds.map((serviceId) => ({
      serviceId,
      state: status.services.find((service) => service.serviceId === serviceId)?.state ?? "stopped",
    })) as OpsResultFor<"dawarich.provisioning.inspect">["services"];
    const generation = async (serviceId: "dawarich-app" | "dawarich-sidekiq") => {
      if (services.find((service) => service.serviceId === serviceId)?.state !== "running") {
        return null;
      }
      try {
        const result = await run(
          [
            ...composePrefix(),
            "exec",
            "-T",
            serviceId,
            "printenv",
            "OPENMAPX_PROVISIONING_GENERATION",
          ],
          context.signal,
          15_000,
        );
        const value = result.stdout.trim();
        return /^[0-9a-f]{32}$/.test(value) ? value : null;
      } catch {
        return null;
      }
    };
    return {
      services,
      appliedGenerations: {
        app: await generation("dawarich-app"),
        worker: await generation("dawarich-sidekiq"),
      },
    };
  };
  // Agent-owned fixed targets. The caller names an operation, never a
  // container, path, or argv.
  runtime["postgis.capacity.inspect"] = async (_operation, context) => {
    const result = await run(
      ["exec", POSTGIS_CONTAINER, "df", "-Pk", POSTGIS_DATA_MOUNT],
      context.signal,
      15_000,
    );
    return { availableBytes: parsePosixDfAvailableBytes(result.stdout) };
  };
  return runtime;
}
