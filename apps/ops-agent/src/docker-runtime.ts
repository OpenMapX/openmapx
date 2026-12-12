import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  assertArtifactTargetLeaseForward,
  assertControlExecutionForward,
  assertDataTransitCandidateForExecution,
} from "@openmapx/core/build-artifacts";
import {
  OPS_KIND_POLICIES,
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
import {
  createFeedProxyValidationInvocation,
  parseFeedProxyValidationCompletion,
} from "./feed-proxy-validation";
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

import { openAnchoredDirectory } from "./anchored-directory";
import type { ForeignOpsJob, PersistedOpsJob } from "./journal";

const TRAFFIC_MAINTENANCE_FENCE = ".traffic-maintenance.json";
const TRAFFIC_GENERATIONS_MANIFEST = "traffic-generations.json";
// Valhalla's watchdog withdraws the manifest here at an uncoordinated start and
// restores it once the tiles it then serves still hash to its generation.
const TRAFFIC_GENERATIONS_UNVERIFIED = "traffic-generations.unverified.json";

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
   * Owner of the shared `/data` mount. Artifacts a container writes as root
   * are handed to this owner so the data-owning writer is not locked out.
   */
  dataMountOwner?: { uid: number; gid: number };
  /** Host-side data root shared with data-manager and Valhalla. */
  trafficDataRoot?: string;
  /** Descriptor anchor for writes under the data root; see anchored-directory.ts. */
  descriptorAnchorRoot?: string | null;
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

// The agent runs as the data-owning user, so its own identity is the default
// owner for artifacts produced inside a container on the shared mount.
const defaultDataMountOwner = {
  uid: process.getuid?.() ?? 1000,
  gid: process.getgid?.() ?? 1000,
};

const POSTGIS_CONTAINER = services.serviceContainerName(services.CORE_SERVICE_ID.postgis);
const POSTGIS_DATA_MOUNT = "/var/lib/postgresql";
const FEED_PROXY_CONTAINER = services.serviceContainerName("motis-feed-proxy");
/** The containers of the two MOTIS services, by service id. */
const MOTIS_CONTAINERS = {
  motis: services.serviceContainerName("motis"),
  "motis-staging": services.serviceContainerName("motis-staging"),
} as const;
// Valhalla's fixed identities. `/custom_files` is the shared OSM producer mount,
// so the artifacts these commands write are readable by data-manager directly —
// it never needs to stream a file back out through Docker.
const VALHALLA_CONTAINER = services.serviceContainerName("valhalla");
const VALHALLA_CONFIG_PATH = "/custom_files/valhalla.json";
const VALHALLA_TRAFFIC_TAR = "/custom_files/traffic.tar";
const VALHALLA_TILE_DIR = "/custom_files/valhalla_tiles";
// data-manager writes the per-tile CSVs here through the same shared mount.
const VALHALLA_PREDICTED_CSV_DIR = "/custom_files/predicted-csv";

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

const TRAFFIC_MAINTENANCE_FENCE_MAX_BYTES = 4096;
// A fence written later than its job's deadline after the job's submission is
// not that job's.
const TRAFFIC_MAINTENANCE_JOB_WINDOW_MS = OPS_KIND_POLICIES["valhalla.traffic.maintain"].timeoutMs;

export interface TrafficMaintenanceRecoveryOptions {
  /** Host-side data root shared with data-manager and Valhalla. */
  trafficDataRoot: string;
  /** The job journal as opened, which has already failed every interrupted job. */
  journalRecords: readonly Pick<
    PersistedOpsJob,
    "operation" | "operationFingerprint" | "state" | "errorClass" | "submittedAt"
  >[];
  /** Rows another release wrote, whose operation this release may not read.
   * One is matched by the operation fingerprint it recorded. */
  foreignRecords?: readonly Pick<ForeignOpsJob, "state" | "submittedAt" | "row">[];
  execFile?: ExecFile;
  descriptorAnchorRoot?: string | null;
}

export type TrafficMaintenanceRecovery =
  | { state: "none" }
  | { state: "released"; operationId: string; plan: string }
  | { state: "kept"; reason: string };

/**
 * Releases the durable maintenance fence a `valhalla.traffic.maintain` job
 * left behind when the agent itself was stopped mid-job (an update recreating
 * it, a crash, a reboot). Nothing else would: the fence keeps data-manager's
 * worker quiesced, and only that worker asks for the next maintenance.
 *
 * Only an interrupted job is released. A job that failed on its own keeps its
 * fence for an operator, since retrying a broken graph would only fail again.
 * The fence names its job by fingerprint; the latest maintenance job with that
 * fingerprint must have failed as `recovery_required`. Before releasing, the
 * job's tool container must be gone and Valhalla stopped. The generation
 * manifests are withdrawn, so the next inspection reports `not_ready` and the
 * worker requests a fresh, coordinated maintenance. The fence is kept beside
 * them as `.traffic-maintenance.interrupted-<id>.json`.
 */
export async function recoverInterruptedTrafficMaintenance(
  options: TrafficMaintenanceRecoveryOptions,
): Promise<TrafficMaintenanceRecovery> {
  const execFile: ExecFile =
    options.execFile ??
    ((file, args, execOptions) =>
      runContainedProcess(file, args, { ...execOptions, killGraceMs: KILL_GRACE_MS }));
  const run = (args: readonly string[], timeout: number) =>
    execFile("docker", args, {
      signal: AbortSignal.timeout(timeout),
      timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
    });

  if (!existsSync(join(options.trafficDataRoot, "valhalla", "osm-pbf"))) return { state: "none" };
  const shared = openAnchoredDirectory(options.trafficDataRoot, ["valhalla", "osm-pbf"], {
    ...(options.descriptorAnchorRoot !== undefined
      ? { descriptorAnchorRoot: options.descriptorAnchorRoot }
      : {}),
  });
  try {
    const raw = shared.readFile(TRAFFIC_MAINTENANCE_FENCE, TRAFFIC_MAINTENANCE_FENCE_MAX_BYTES);
    if (raw === null) return { state: "none" };
    let fence: { operationId?: unknown; plan?: unknown; startedAt?: unknown };
    try {
      fence = JSON.parse(raw) as { operationId?: unknown; plan?: unknown; startedAt?: unknown };
    } catch {
      return { state: "kept", reason: "the fence is not readable" };
    }
    const operationId = fence.operationId;
    if (typeof operationId !== "string" || !/^[0-9a-f]{64}$/.test(operationId)) {
      return { state: "kept", reason: "the fence names no maintenance job" };
    }
    const job = [
      ...options.journalRecords
        .filter(
          (record) =>
            record.operation.kind === "valhalla.traffic.maintain" &&
            record.operationFingerprint === operationId,
        )
        .map(({ state, errorClass, submittedAt }) => ({ state, errorClass, submittedAt })),
      // A job an earlier release recorded, for example when an update
      // replaced the agent mid-job, is matched by the fingerprint it stored.
      ...(options.foreignRecords ?? [])
        .filter((record) => record.row.operationFingerprint === operationId)
        .map(({ state, submittedAt, row }) => ({
          state,
          errorClass: row.errorClass,
          submittedAt,
        })),
    ].sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0];
    if (!job) return { state: "kept", reason: "the journal holds no job for the fence" };
    // Every rebuild shares one fingerprint, and only interrupted jobs outlive
    // the journal's retention: the fence must also have been written while
    // this job could run, or it belongs to a later job already pruned.
    const fenceStartedAt = typeof fence.startedAt === "string" ? Date.parse(fence.startedAt) : NaN;
    const submittedAt = Date.parse(job.submittedAt);
    if (
      !Number.isFinite(fenceStartedAt) ||
      fenceStartedAt < submittedAt ||
      fenceStartedAt > submittedAt + TRAFFIC_MAINTENANCE_JOB_WINDOW_MS
    ) {
      return { state: "kept", reason: "the journal holds no job for the fence" };
    }
    if (job.state !== "failed" || job.errorClass !== "recovery_required") {
      return {
        state: "kept",
        reason: `its job ${job.state === "failed" ? "failed on its own" : `is ${job.state}`}`,
      };
    }

    const maintenanceContainer = `openmapx-valhalla-maint-${operationId.slice(0, 16)}`;
    await run(["rm", "-f", maintenanceContainer], 30_000).catch(() => undefined);
    const remaining = await run(
      ["ps", "-a", "--filter", `name=^/${maintenanceContainer}$`, "--format", "{{.Names}}"],
      10_000,
    ).catch(() => null);
    if (remaining?.stdout.trim() !== "") {
      return { state: "kept", reason: "its maintenance container could not be removed" };
    }
    await run(["stop", "--time", "1", VALHALLA_CONTAINER], 30_000).catch(() => undefined);
    const serving = await run(
      ["inspect", "--format", "{{.State.Running}}", VALHALLA_CONTAINER],
      10_000,
    ).catch(() => null);
    if (serving?.stdout.trim() !== "false") {
      return { state: "kept", reason: "Valhalla could not be confirmed stopped" };
    }

    shared.replaceFile(
      `.traffic-maintenance.interrupted-${operationId.slice(0, 16)}.json`,
      raw,
      0o644,
    );
    shared.removeFile(TRAFFIC_GENERATIONS_MANIFEST);
    shared.removeFile(TRAFFIC_GENERATIONS_UNVERIFIED);
    shared.removeFile(TRAFFIC_MAINTENANCE_FENCE);
    return {
      state: "released",
      operationId,
      // Written where data-manager can write too: only a plan-shaped value is echoed.
      plan:
        typeof fence.plan === "string" && /^[a-z][a-z-]{0,63}$/.test(fence.plan)
          ? fence.plan
          : "unknown",
    };
  } finally {
    shared.close();
  }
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
  const motisState = async (serviceId: keyof typeof MOTIS_CONTAINERS, signal: AbortSignal) => {
    const name = MOTIS_CONTAINERS[serviceId];
    const result = await run(
      [
        "container",
        "ls",
        "-a",
        "--filter",
        `name=^/${name}$`,
        "--format",
        "{{.Names}}\t{{.State}}",
      ],
      signal,
      5_000,
    );
    const rows = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (rows.length === 0) return "absent" as const;
    if (rows.length !== 1) throw new Error("MOTIS stop confirmation returned multiple containers");
    const fields = rows[0]?.split("\t");
    if (fields?.length !== 2 || fields[0] !== name) {
      throw new Error("MOTIS stop confirmation returned an unexpected container");
    }
    if (fields[1] === "running") return "running" as const;
    if (["created", "exited", "dead"].includes(fields[1] ?? "")) return "stopped" as const;
    throw new Error("MOTIS container state cannot be confirmed stopped");
  };
  const stopMotis = async (
    serviceId: keyof typeof MOTIS_CONTAINERS,
    context: OpsExecutionContext,
  ): Promise<OpsResultFor<"motis.primary.stop">> => {
    const before = await motisState(serviceId, context.signal);
    if (before !== "running") return { changed: false, state: before };
    await changed(["stop", MOTIS_CONTAINERS[serviceId]], context);
    const after = await motisState(serviceId, context.signal);
    if (after === "running") throw new Error("MOTIS container remains running after stop");
    return { changed: true, state: after };
  };
  const ownedTarget = async (
    serviceId: string,
    context: OpsExecutionContext,
    action: "stop" | "logs",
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
          services: [{ serviceId, isBuiltIn: true, buildable: false }],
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
    operation: { expectedConfigurationRevisionId: string; serviceId?: string },
    context: OpsExecutionContext,
    // The Compose commands to run in order, given the generation's Compose
    // configuration, which is read once and only when asked for.
    commands: (configuration: () => Promise<unknown>) => Promise<string[][]> | string[][],
  ) => {
    // Nothing creates or starts containers while a restore-instance run is open.
    services.assertNoRestoreInProgress(options.stack.infraDir);
    // The executing agent cannot outlive replacing itself; the self-update
    // handoff replaces these services from a helper container instead.
    if (operation.serviceId && refusesServiceCreation(operation.serviceId))
      throw new Error("Service action denied");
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
                  failedServiceIds: operation.serviceId ? [operation.serviceId] : [],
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
            const targets = operation.serviceId
              ? [operation.serviceId]
              : services.readAppliedComposeServiceIds(
                  options.stack.infraDir,
                  operation.expectedConfigurationRevisionId,
                );
            if (
              services
                .composeCreationDependencyIds(await configuration(), targets)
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
              if (wait >= 0 && operation.serviceId)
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
  runtime["stack.start"] = async (operation, context) => {
    // A generation an earlier release rendered can still name services this
    // release retired; only their removal may touch them.
    const retired = (await options.retiredServiceIds?.()) ?? new Set<string>();
    const selected = () =>
      services
        .readAppliedComposeServiceIds(
          options.stack.infraDir,
          operation.expectedConfigurationRevisionId,
        )
        .filter((id) => !retired.has(id));
    // The coordinator, and the services the agent never replaces, keep their
    // containers here; their replacements use the dedicated guarded paths.
    const kept = (id: string) => id === "data-manager" || refusesServiceCreation(id);
    return preparedCreation(operation, context, () => {
      const ids = selected();
      if (ids.length === 0) throw Error("No enabled services to start");
      if (!ids.some(kept)) return [[...composePrefix(), "up", "-d", "--no-deps", ...ids]];
      // Start only the protected containers as-is. Starting an ordinary
      // stopped container here could run its old image before replacement.
      const ordinary = ids.filter((id) => !kept(id));
      return [
        [...composePrefix(), "up", "-d", "--no-recreate", "--no-deps", ...ids.filter(kept)],
        ...(ordinary.length ? [[...composePrefix(), "up", "-d", "--no-deps", ...ordinary]] : []),
      ];
    });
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
  runtime["service.stop"] = async (operation, context) => {
    const target = await ownedTarget(operation.serviceId, context, "stop");
    return changed(["stop", target.containerId], context, LIFECYCLE_TIMEOUT_MS);
  };
  runtime["service.restart"] = (operation, context) => {
    // A restart starts the container again, so it waits for an open restore-instance run too.
    services.assertNoRestoreInProgress(options.stack.infraDir);
    return changed(
      [...composePrefix(), "restart", operation.serviceId],
      context,
      LIFECYCLE_TIMEOUT_MS,
    );
  };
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
  async function assertTransitCandidateEffect(
    operation: Parameters<typeof assertDataTransitCandidateForExecution>[1],
    context: OpsExecutionContext,
  ) {
    context.signal.throwIfAborted();
    if (
      !context.controlAuthority ||
      !context.artifactLease ||
      typeof context.claim.capability.values.candidateDigest !== "string"
    )
      throw Error("Original owned transit resource claim required");
    await assertArtifactTargetLeaseForward(context.artifactLease);
    await assertDataTransitCandidateForExecution(
      context.controlAuthority,
      operation,
      context.claim.capability.values.candidateDigest,
    );
  }
  runtime["feedProxy.validateAndReload"] = async (operation, context) => {
    await assertTransitCandidateEffect(operation, context);
    // Validate before reloading: a reload against a bad configuration would
    // take the proxy down rather than reject the candidate.
    if (!context.commitFeedProxyValidationFailure || !context.markFeedProxyReloadAttempted)
      throw Error("Fixed validation producer is unavailable");
    const candidateDigest = context.claim.capability.values.candidateDigest;
    if (typeof candidateDigest !== "string") throw Error("Original candidate digest missing");
    const invocation = createFeedProxyValidationInvocation(),
      remaining = context.execution.deadlineAt - Date.now();
    if (remaining <= 0) throw new OpsExecutionFailure("timeout", {});
    // Unlike streaming mutation output, validation requires the complete bounded
    // nonce marker from the strict normal-zero contained-process adapter.
    const completed = await run(
      ["exec", FEED_PROXY_CONTAINER, ...invocation.args],
      context.signal,
      Math.min(30_000, remaining),
    );
    context.signal.throwIfAborted();
    const validation = parseFeedProxyValidationCompletion(
      completed.stdout,
      invocation.nonce,
      context.execution,
      candidateDigest,
    );
    if (validation.output) context.emitLog("stdout", validation.output);
    if (completed.stderr) context.emitLog("stderr", completed.stderr);
    if (validation.validationExitCode !== 0) {
      await context.commitFeedProxyValidationFailure({
        candidateDigest,
        validationExitCode: validation.validationExitCode,
        completionDigest: validation.completionDigest,
      });
      throw new OpsExecutionFailure("runtime", {});
    }
    await assertTransitCandidateEffect(operation, context);
    await context.markFeedProxyReloadAttempted();
    await assertTransitCandidateEffect(operation, context);
    await changed(["exec", FEED_PROXY_CONTAINER, "nginx", "-s", "reload"], context, 30_000);
    return { candidateId: operation.candidateId, reloaded: true as const };
  };
  // Valhalla traffic effects. The whole sequence lives here because each step
  // is host authority; data-manager names the operation and nothing else.
  const valhallaExec = async (args: readonly string[], signal: AbortSignal, timeout?: number) => {
    try {
      const result = await run(["exec", VALHALLA_CONTAINER, ...args], signal, timeout);
      return { exitCode: 0, stdout: result.stdout };
    } catch (error) {
      return { exitCode: 1, stdout: "", error };
    }
  };
  const valhallaMtimeSeconds = async (path: string, signal: AbortSignal) => {
    const result = await valhallaExec(["stat", "-c", "%Y", path], signal, 15_000);
    if (result.exitCode !== 0) return null;
    const seconds = Number(result.stdout.trim());
    return Number.isFinite(seconds) ? seconds : null;
  };

  runtime["valhalla.traffic.disable"] = async (_operation, context) => {
    await run(["stop", "--time", "1", VALHALLA_CONTAINER], context.signal, 10_000);
    const probe = await run(
      ["inspect", "--format", "{{.State.Running}}", VALHALLA_CONTAINER],
      context.signal,
      5_000,
    );
    if (probe.stdout.trim() !== "false") throw new Error("Valhalla serving could not be fenced");
    return { changed: true };
  };

  runtime["valhalla.traffic.inspect"] = async (_operation, context) => {
    if (options.trafficDataRoot) {
      const sharedDir = join(options.trafficDataRoot, "valhalla", "osm-pbf");
      // Maintenance, or the watchdog re-checking a withdrawn manifest, settles
      // the generation; a rebuild requested meanwhile would only stop serving.
      if (
        existsSync(join(sharedDir, TRAFFIC_MAINTENANCE_FENCE)) ||
        existsSync(join(sharedDir, TRAFFIC_GENERATIONS_UNVERIFIED))
      ) {
        return { state: "unknown" as const };
      }
      try {
        const value = JSON.parse(
          await readFile(join(sharedDir, TRAFFIC_GENERATIONS_MANIFEST), "utf8"),
        ) as Record<string, unknown>;
        const generation = value.graphGeneration;
        if (
          value.schemaVersion !== 1 ||
          typeof generation !== "string" ||
          !/^[0-9a-f]{64}$/.test(generation) ||
          value.extractGeneration !== generation ||
          value.waysToEdgesGeneration !== generation ||
          typeof value.completedAt !== "string" ||
          !Number.isFinite(Date.parse(value.completedAt))
        ) {
          return { state: "not_ready" as const };
        }
      } catch {
        return { state: "not_ready" as const };
      }
    }
    const [tileMtime, tarMtime] = await Promise.all([
      valhallaMtimeSeconds(VALHALLA_TILE_DIR, context.signal),
      valhallaMtimeSeconds(VALHALLA_TRAFFIC_TAR, context.signal),
    ]);
    // No extract at all, or tiles newer than the extract, means a rebuild is
    // owed. An unreadable tile dir with a present extract is inconclusive.
    if (tarMtime === null) return { state: "not_ready" as const };
    if (tileMtime === null) return { state: "unknown" as const };
    return { state: tileMtime > tarMtime ? ("not_ready" as const) : ("ready" as const) };
  };

  async function assertTrafficForward(context: OpsExecutionContext): Promise<void> {
    context.signal.throwIfAborted();
    if (context.controlAuthority) await assertControlExecutionForward(context.controlAuthority);
    if (context.ownedTargetLease) await assertArtifactTargetLeaseForward(context.ownedTargetLease);
  }
  runtime["valhalla.traffic.maintain"] = async (operation, context) => {
    await assertTrafficForward(context);
    const dataRoot = options.trafficDataRoot;
    if (!dataRoot) throw new Error("Valhalla traffic maintenance data root is not configured");
    const writerLockPath = join(dataRoot, "traffic", "live-state.json.lock");
    const operationId = context.claim.fingerprint;
    const startedAt = new Date().toISOString();
    if (operation.plan === "apply-predicted-and-rebuild" && !operation.preparedGeneration) {
      throw new Error("Predicted traffic maintenance requires a prepared generation");
    }

    // A host that runs no Valhalla has nothing to maintain. A read-only
    // look decides it before any effect, so this definite no-effect outcome
    // completes and releases the Valhalla target instead of leaving an
    // unknown stop behind.
    const present = await run(
      ["ps", "--all", "--quiet", "--no-trunc", "--filter", `name=^/${VALHALLA_CONTAINER}$`],
      context.signal,
      5_000,
    );
    if (!present.stdout.trim())
      return { changed: false as const, skipped: "valhalla_absent" as const };

    // Serving is fenced before asking the writer to quiesce. Even if the
    // authority process fails immediately afterwards, no request can observe
    // a graph or traffic extract while either is being replaced.
    await run(["stop", "--time", "1", VALHALLA_CONTAINER], context.signal, 10_000);
    const stopped = await run(
      ["inspect", "--format", "{{.State.Running}}", VALHALLA_CONTAINER],
      context.signal,
      5_000,
    );
    if (stopped.stdout.trim() !== "false") throw new Error("Valhalla serving could not be fenced");

    await assertTrafficForward(context);
    // data-manager can rewrite everything under the data root, so the agent
    // writes this directory only through descriptors opened without
    // following a symlink, never by a path it re-resolves.
    const shared = openAnchoredDirectory(dataRoot, ["valhalla", "osm-pbf"], {
      create: true,
      ...(options.descriptorAnchorRoot !== undefined
        ? { descriptorAnchorRoot: options.descriptorAnchorRoot }
        : {}),
    });
    try {
      shared.createFile(
        TRAFFIC_MAINTENANCE_FENCE,
        `${JSON.stringify({
          schemaVersion: 1,
          operationId,
          plan: operation.plan,
          ...(operation.preparedGeneration
            ? { preparedGeneration: operation.preparedGeneration }
            : {}),
          startedAt,
        })}\n`,
        0o644,
      );
    } catch (error) {
      shared.close();
      throw error;
    }

    try {
      const writerDeadline = Date.now() + 15_000;
      while (existsSync(writerLockPath)) {
        if (context.signal.aborted) throw new Error("Valhalla traffic maintenance aborted");
        if (Date.now() >= writerDeadline) {
          throw new Error("Traffic writer did not quiesce before maintenance");
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      const imageResult = await run(
        ["inspect", "--format", "{{.Image}}", VALHALLA_CONTAINER],
        context.signal,
        5_000,
      );
      const image = imageResult.stdout.trim();
      if (!/^sha256:[0-9a-f]{64}$/.test(image)) {
        throw new Error("Could not resolve immutable Valhalla image identity");
      }
      await services.ensureImages([{ image, credentials: "host" }], {
        infraDir: options.stack.infraDir,
        env: imagePullEnvironment(),
        signal: context.signal,
        run: imagePullRunner({
          execFile,
          signal: context.signal,
          timeoutMs: () => Math.min(30 * 60_000, context.execution.deadlineAt - Date.now()),
        }),
      });
      const maintenanceContainer = `openmapx-valhalla-maint-${operationId.slice(0, 16)}`;

      const owner = options.dataMountOwner ?? defaultDataMountOwner;
      const applyPredicted =
        operation.plan === "apply-predicted-and-rebuild"
          ? `valhalla_add_predicted_traffic -c ${VALHALLA_CONFIG_PATH} ${VALHALLA_PREDICTED_CSV_DIR}/${operation.preparedGeneration}\n`
          : "";
      const script = [
        "set -eu",
        applyPredicted.trim(),
        `valhalla_build_extract -c ${VALHALLA_CONFIG_PATH} -t -O`,
        `index_bytes=$(tar xOf ${VALHALLA_TRAFFIC_TAR} index.bin 2>/dev/null | wc -c)`,
        'test "$index_bytes" -gt 0',
        `valhalla_ways_to_edges -c ${VALHALLA_CONFIG_PATH}`,
        `generation=$(find ${VALHALLA_TILE_DIR} -type f ! -name way_edges.txt -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d ' ' -f1)`,
        'case "$generation" in (*[!0-9a-f]*|"") exit 41;; esac',
        `chown ${owner.uid}:${owner.gid} ${VALHALLA_TRAFFIC_TAR} ${VALHALLA_TILE_DIR}/way_edges.txt`,
        operation.preparedGeneration
          ? `rm -rf ${VALHALLA_PREDICTED_CSV_DIR}/${operation.preparedGeneration}`
          : "",
        'printf "OPENMAPX_GRAPH_GENERATION=%s\\n" "$generation"',
      ]
        .filter(Boolean)
        .join("\n");
      const maintained = await run(
        [
          "run",
          services.NO_PULL_FLAG,
          "--rm",
          "--name",
          maintenanceContainer,
          "--volumes-from",
          VALHALLA_CONTAINER,
          "--entrypoint",
          "sh",
          image,
          "-ceu",
          script,
        ],
        context.signal,
        30 * 60_000,
      );
      const generation = maintained.stdout.match(
        /(?:^|\n)OPENMAPX_GRAPH_GENERATION=([0-9a-f]{64})(?:\n|$)/,
      )?.[1];
      if (!generation) throw new Error("Valhalla maintenance returned no graph generation");

      const manifest = {
        schemaVersion: 1,
        graphGeneration: generation,
        extractGeneration: generation,
        waysToEdgesGeneration: generation,
        completedAt: new Date().toISOString(),
      };
      await assertTrafficForward(context);
      shared.replaceFile(TRAFFIC_GENERATIONS_MANIFEST, `${JSON.stringify(manifest)}\n`, 0o644);

      await assertTrafficForward(context);
      await run(["start", VALHALLA_CONTAINER], context.signal, 30_000);
      const healthDeadline = Date.now() + 60_000;
      while (true) {
        const health = await run(
          ["inspect", "--format", "{{.State.Health.Status}}", VALHALLA_CONTAINER],
          context.signal,
          5_000,
        );
        if (health.stdout.trim() === "healthy") break;
        if (Date.now() >= healthDeadline) throw new Error("Valhalla did not become healthy");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      await assertTrafficForward(context);
      shared.removeFile(TRAFFIC_MAINTENANCE_FENCE);
      return {
        changed: true,
        graphGeneration: generation,
        extractGeneration: generation,
        waysToEdgesGeneration: generation,
      };
    } catch (error) {
      // Starting may have succeeded before a failed health probe. Re-assert the
      // fence with a fresh signal, and kill the named offline tool container
      // before returning. Reusing an aborted request signal here would skip the
      // very compensation that makes a failed operation safe.
      const compensationSignal = AbortSignal.timeout(20_000);
      const maintenanceContainer = `openmapx-valhalla-maint-${operationId.slice(0, 16)}`;
      let maintenanceWorkerStopped = true;
      try {
        await run(["rm", "-f", maintenanceContainer], compensationSignal, 10_000);
      } catch {
        const remainingWorker = await run(
          ["ps", "-a", "--filter", `name=^/${maintenanceContainer}$`, "--format", "{{.Names}}"],
          compensationSignal,
          5_000,
        ).catch(() => null);
        maintenanceWorkerStopped = remainingWorker?.stdout.trim() === "";
      }
      await run(["stop", "--time", "1", VALHALLA_CONTAINER], compensationSignal, 10_000).catch(
        () => undefined,
      );
      const stoppedAgain = await run(
        ["inspect", "--format", "{{.State.Running}}", VALHALLA_CONTAINER],
        compensationSignal,
        5_000,
      ).catch(() => null);
      if (!maintenanceWorkerStopped || stoppedAgain?.stdout.trim() !== "false") {
        throw new AggregateError(
          [error],
          !maintenanceWorkerStopped
            ? "Valhalla maintenance failed and the maintenance worker could not be terminated"
            : "Valhalla maintenance failed and serving could not be re-fenced",
        );
      }
      throw error;
    } finally {
      shared.close();
    }
  };

  runtime["valhalla.traffic.refreshWaysToEdges"] = async (_operation, context) => {
    await assertTrafficForward(context);
    // Writes `<tile_dir>/way_edges.txt`, a hard-coded name with no output flag.
    // data-manager reads and filters it from the shared mount afterwards.
    // A whole-country graph takes minutes, far past the default command bound.
    const build = await valhallaExec(
      ["valhalla_ways_to_edges", "-c", VALHALLA_CONFIG_PATH],
      context.signal,
      30 * 60_000,
    );
    if (build.exitCode !== 0) throw new Error("valhalla_ways_to_edges failed");
    const owner = options.dataMountOwner ?? defaultDataMountOwner;
    await assertTrafficForward(context);
    await valhallaExec(
      ["chown", `${owner.uid}:${owner.gid}`, `${VALHALLA_TILE_DIR}/way_edges.txt`],
      context.signal,
    );
    return { changed: true };
  };

  runtime["motis.staging.restart"] = (_operation, context) =>
    changed(
      [...composePrefix(), "up", "-d", "--force-recreate", "--no-deps", "motis-staging"],
      context,
    );
  runtime["motis.staging.stop"] = (_operation, context) => stopMotis("motis-staging", context);
  runtime["motis.primary.restart"] = (_operation, context) =>
    changed([...composePrefix(), "up", "-d", "--force-recreate", "--no-deps", "motis"], context);
  runtime["motis.primary.promote"] = async (operation, context) => {
    await assertTransitCandidateEffect(operation, context);
    // Recreate rather than restart: Docker resolves a bind-mount symlink when
    // the container is created, so a plain restart can keep pointing at the old
    // A/B target. `--no-deps` stops Compose from cascading into the feed proxy
    // and recreating MOTIS a second time, which would race the caller's
    // post-swap health probe.
    await changed(
      [...composePrefix(), "up", "-d", "--force-recreate", "--no-deps", "motis"],
      context,
      10 * 60_000,
    );
    // The caller performed the data swap; the agent reports the run it activated.
    return { activeRunId: operation.preparedRunId };
  };
  runtime["motis.primary.stop"] = (_operation, context) => stopMotis("motis", context);
  return runtime;
}
