import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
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
import type { OwnedServiceResolver, OwnedServiceSnapshot } from "./owned-services";
import { createBoundedProcessOutput, safeProcessDiagnostic } from "./process-output";
import {
  createUnavailableRuntime,
  type OpsExecutionContext,
  OpsExecutionFailure,
  type OpsRuntime,
} from "./runtime";
import { decideServiceAction } from "./service-action-policy";

const DEFAULT_TIMEOUT_MS = 120_000;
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
