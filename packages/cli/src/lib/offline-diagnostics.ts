/**
 * `openmapx system diagnostics --offline`: the support report built on the
 * host, without the API or the database, for an instance whose API does not
 * start. It reads only what the report keeps from Docker and the instance
 * directory, and builds the same filtered document as the API through
 * `buildDiagnosticsReport`.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  buildDiagnosticsReport,
  type DiagnosticsReport,
  type DiagnosticsService,
  REPORT_SERVICE_LOG_LINES,
  type Section,
  servicesNeedingLogs,
} from "@openmapx/core/diagnostics";
import type { DiagnosticCheck } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { instanceStorageRoots, measureStorage } from "@openmapx/core/storage";
import { execa } from "execa";
import { CheckFactsError, gatherCheckFacts } from "./check-facts";
import { collectChecks } from "./check-results";
import { dockerCompose } from "./docker";
import { cliProcessOptions } from "./execution-deadline";
import { loadRegistryWithSelection } from "./service-selection";

/**
 * The container fields the report keeps. `State.Health` is absent for a
 * container without a health check, so `index` reads it without failing the
 * inspect. Never the environment, command or labels.
 */
export const OFFLINE_INSPECT_TEMPLATE =
  '{{json .Id}} {{json .State.Status}} {{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}} {{json .RestartCount}} {{json .State.StartedAt}} {{json .Config.Image}}';
const INFO_TEMPLATE = "{{json .NCPU}} {{json .MemTotal}} {{json .ServerVersion}} {{json .Driver}}";
const DATABASE_UNAVAILABLE = { unavailable: "database not read offline" } as const;
const DOCKER_READ_TIMEOUT_MS = 30_000;
const DOCKER_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
const SERVICE_ID = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;

/** The Docker reads of the offline report, each returning Docker's own output. */
export interface OfflineDockerReads {
  /** `docker compose ps --all --format json` of the stack. */
  composePs(): Promise<string>;
  /**
   * `docker container inspect` with `OFFLINE_INSPECT_TEMPLATE`. Fails, as
   * Docker does, when any of `ids` does not exist.
   */
  inspect(ids: string[]): Promise<string>;
  /** `docker stats --no-stream`, one JSON object per running container of the host. */
  stats(): Promise<string>;
  /** CPUs, memory, server version and storage driver, as JSON values. */
  info(): Promise<string>;
  /** The last `tail` lines the container wrote, oldest first. */
  logs(containerId: string, tail: number): Promise<string[]>;
}

export type OfflineDockerRunner = (
  args: string[],
  options: { compose: boolean },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

async function runDocker(
  args: string[],
  options: { compose: boolean },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (options.compose) return dockerCompose(args);
  const result = await execa("docker", args, {
    ...cliProcessOptions(DOCKER_READ_TIMEOUT_MS),
    reject: false,
    maxBuffer: DOCKER_OUTPUT_MAX_BYTES,
    // `docker logs` writes the container's stderr to its own; one stream keeps their order.
    all: args[0] === "logs",
  });
  return {
    stdout: String((args[0] === "logs" ? result.all : result.stdout) ?? ""),
    stderr: String(result.stderr ?? ""),
    exitCode: result.exitCode ?? 1,
  };
}

function containerArgument(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value))
    throw new Error("Refused a container name Docker could read as an option");
  return value;
}

/** The reads through the Docker CLI; Compose calls carry the deployment's environment. */
export function createOfflineDockerReads(run: OfflineDockerRunner = runDocker): OfflineDockerReads {
  const read = async (args: string[], compose = false) => {
    const result = await run(args, { compose });
    if (result.exitCode !== 0)
      throw Object.assign(new Error(`docker ${args[0]} failed`), { stderr: result.stderr });
    return result.stdout;
  };
  return {
    composePs: () => read(["ps", "--all", "--format", "json"], true),
    inspect: async (ids) =>
      read([
        "container",
        "inspect",
        "--format",
        OFFLINE_INSPECT_TEMPLATE,
        ...ids.map(containerArgument),
      ]),
    stats: () => read(["stats", "--no-stream", "--format", "{{json .}}"]),
    info: () => read(["info", "--format", INFO_TEMPLATE]),
    logs: async (containerId, tail) => {
      const output = await read([
        "logs",
        "--tail",
        String(Math.max(1, Math.trunc(tail))),
        containerArgument(containerId),
      ]);
      const lines = output.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      return lines;
    },
  };
}

/** One service of the stack as the registry and the selection say. */
export interface OfflineServiceEntry {
  id: string;
  enabled: boolean;
  builtIn: boolean;
}

export interface OfflineReportInput {
  infraDir: string;
  domain: string | null;
  docker: OfflineDockerReads;
  now: () => Date;
  /** The registry's services; by default read from the checkout with the applied selection. */
  services?: () => Promise<OfflineServiceEntry[]>;
  /** The checks of `openmapx check`, without deep probes; by default gathered on this host. */
  checks?: () => Promise<DiagnosticCheck[]>;
}

/** A failure carries only a controlled class, never a message that could name the host. */
function errorClass(error: unknown): string {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
}

/** `reason` is fixed text naming what failed; the error's class is its only detail. */
function unavailableReason(reason: string, error: unknown): string {
  return `${reason} (${errorClass(error)})`;
}

async function section<T>(reason: string, read: () => Promise<T>): Promise<Section<T>> {
  try {
    return await read();
  } catch (error) {
    return { unavailable: unavailableReason(reason, error) };
  }
}

function isAvailable<T>(value: Section<T>): value is T {
  return !(
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { unavailable?: unknown }).unavailable === "string"
  );
}

/** The JSON values of one line of a template that prints them separated by spaces. */
function jsonValues(line: string): unknown[] | null {
  const tokens = line.match(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|null|true|false/g);
  if (!tokens) return null;
  try {
    return JSON.parse(`[${tokens.join(",")}]`) as unknown[];
  } catch {
    return null;
  }
}

interface ComposeRow {
  service: string;
  state: string | null;
  health: string | null;
  exitCode: number | null;
}

/** The rows of `docker compose ps`, keeping only service, state, health and exit code. */
function composeRows(stdout: string): ComposeRow[] {
  const rows: ComposeRow[] = [];
  for (const entry of coreServices.parseComposePsJson(stdout)) {
    const { Service, State, Health, ExitCode } = entry;
    if (typeof Service !== "string" || !SERVICE_ID.test(Service)) continue;
    rows.push({
      service: Service,
      state: typeof State === "string" && State ? State.toLowerCase() : null,
      health: typeof Health === "string" && Health ? Health.toLowerCase() : null,
      exitCode: Number.isSafeInteger(ExitCode) ? (ExitCode as number) : null,
    });
  }
  return rows;
}

interface Inspected {
  id: string;
  state: string;
  health: string | null;
  restartCount: number | null;
  startedAt: string | null;
  image: string;
}

function startedAt(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const time = Date.parse(value);
  // A container that never started carries Go's zero time.
  return Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : null;
}

function parseInspectLine(line: string): Inspected | null {
  const values = jsonValues(line);
  if (values?.length !== 6) return null;
  const [id, state, health, restarts, started, image] = values;
  if (typeof id !== "string" || !CONTAINER_ID.test(id) || typeof state !== "string") return null;
  return {
    id,
    state: state.toLowerCase(),
    health: typeof health === "string" && health !== "none" ? health : null,
    restartCount:
      Number.isSafeInteger(restarts) && (restarts as number) >= 0 ? (restarts as number) : null,
    startedAt: startedAt(started),
    image: typeof image === "string" ? image : "",
  };
}

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

function size(text: string): number | null {
  const match = /^([\d.]+)\s*([a-z]+)$/i.exec(text.trim());
  if (!match?.[1] || !match[2]) return null;
  const unit = SIZE_UNITS[match[2].toLowerCase()];
  const value = Number(match[1]);
  return unit !== undefined && Number.isFinite(value) ? Math.round(value * unit) : null;
}

interface Statistics {
  cpuPercent: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
}

/**
 * The statistics of the stack's containers, by container name. Docker shows
 * the host's memory as the limit of a container without one; that reads as
 * no limit.
 */
function parseStats(stdout: string, names: ReadonlySet<string>, hostMemory: number | null) {
  const statistics = new Map<string, Statistics>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const name = typeof row.Name === "string" ? row.Name.replace(/^\//, "") : "";
    if (!names.has(name)) continue;
    const cpu =
      typeof row.CPUPerc === "string"
        ? Number.parseFloat(row.CPUPerc.replace("%", ""))
        : Number.NaN;
    const [used = "", limit = ""] = typeof row.MemUsage === "string" ? row.MemUsage.split("/") : [];
    let memoryLimitBytes = size(limit);
    if (
      memoryLimitBytes !== null &&
      hostMemory !== null &&
      hostMemory > 0 &&
      Math.abs(memoryLimitBytes - hostMemory) / hostMemory < 0.01
    )
      memoryLimitBytes = null;
    statistics.set(name, {
      cpuPercent: Number.isFinite(cpu) ? cpu : null,
      memoryBytes: size(used),
      memoryLimitBytes,
    });
  }
  return statistics;
}

async function defaultServices(infraDir: string): Promise<OfflineServiceEntry[]> {
  const { registry } = await loadRegistryWithSelection({ rootDir: resolve(infraDir, "..", "..") });
  return registry.list().map((service) => ({
    id: service.manifest.id,
    enabled: service.enabled,
    builtIn: service.isBuiltIn,
  }));
}

/** The checks of `openmapx check`; deep probes start containers, so none run here. */
async function defaultChecks(infraDir: string): Promise<DiagnosticCheck[]> {
  try {
    return collectChecks(await gatherCheckFacts({ infraDir, probe: false }));
  } catch (error) {
    if (error instanceof CheckFactsError) throw new Error("containers not listed");
    throw error;
  }
}

/**
 * Builds the report on the host. The database sections are unavailable and
 * the API log is empty; the instance section needs the API's flags and is
 * unavailable too.
 */
export async function collectOfflineReport(input: OfflineReportInput): Promise<DiagnosticsReport> {
  const { infraDir, docker } = input;
  const omitted: string[] = [];

  const rows = await section("docker compose ps failed", async () =>
    composeRows(await docker.composePs()),
  );
  const listed = isAvailable(rows) ? rows : [];
  const inspected = new Map<string, Inspected>();
  if (listed.length > 0) {
    try {
      const names = listed.map((row) => coreServices.serviceContainerName(row.service));
      const result = await coreServices.inspectListedContainers(names, (ids) =>
        docker.inspect([...ids]),
      );
      const lines = result.output.split(/\r?\n/).filter((line) => line.trim() !== "");
      result.ids.forEach((name, index) => {
        const parsed = parseInspectLine(lines[index] ?? "");
        if (parsed) inspected.set(name, parsed);
      });
    } catch (error) {
      omitted.push(`services: ${unavailableReason("docker inspect failed", error)}`);
    }
  }

  const info = await section("docker info failed", async () => {
    const values = jsonValues((await docker.info()).trim());
    const [cpus, memory, version, driver] = values ?? [];
    if (typeof cpus !== "number" || typeof memory !== "number" || typeof version !== "string")
      throw new TypeError("Unreadable Docker information");
    return {
      host: { cpus, memoryBytes: memory, dockerVersion: version },
      driver: typeof driver === "string" ? driver : null,
    };
  });
  const host = isAvailable(info) ? info.host : info;

  let statistics = new Map<string, Statistics>();
  if (inspected.size > 0) {
    try {
      statistics = parseStats(
        await docker.stats(),
        new Set(inspected.keys()),
        isAvailable(info) ? info.host.memoryBytes : null,
      );
    } catch (error) {
      omitted.push(`services: ${unavailableReason("docker stats failed", error)}`);
    }
  }

  const storage = await section("storage not measured", () =>
    measureStorage(instanceStorageRoots(infraDir, isAvailable(info) ? info.driver : null)),
  );
  const checks = await section(
    "checks not gathered",
    input.checks ?? (() => defaultChecks(infraDir)),
  );
  const registered = await section(
    "service registry not read",
    input.services ?? (() => defaultServices(infraDir)),
  );

  let services: Section<DiagnosticsService[]>;
  if (!isAvailable(rows)) services = rows;
  else if (!isAvailable(registered)) services = registered;
  else
    services = registered.map((service) => {
      const name = coreServices.serviceContainerName(service.id);
      const row = listed.find((entry) => entry.service === service.id);
      const container = inspected.get(name);
      const state = container?.state ?? row?.state ?? "stopped";
      const exitCode = row?.exitCode ?? null;
      const stats = statistics.get(name);
      return {
        id: service.id,
        enabled: service.enabled,
        builtIn: service.builtIn,
        state: state === "exited" && exitCode !== null ? `exited (${exitCode})` : state,
        health: container ? container.health : (row?.health ?? null),
        restartCount: container?.restartCount ?? null,
        startedAt: container?.startedAt ?? null,
        drift: null,
        cpuPercent: stats?.cpuPercent ?? null,
        memoryBytes: stats?.memoryBytes ?? null,
        memoryLimitBytes: stats?.memoryLimitBytes ?? null,
      };
    });

  const serviceLogs: Record<string, string[]> = {};
  for (const id of servicesNeedingLogs(services, checks, [])) {
    if (!SERVICE_ID.test(id)) continue;
    const name = coreServices.serviceContainerName(id);
    try {
      serviceLogs[id] = await docker.logs(
        inspected.get(name)?.id ?? name,
        REPORT_SERVICE_LOG_LINES,
      );
    } catch (error) {
      omitted.push(`logs.services.${id}: ${unavailableReason("docker logs failed", error)}`);
    }
  }

  const update = await section("update state not read", async () => ({
    lastCheck: null,
    lastUpdate: coreServices.readLastReleaseUpdate(infraDir),
  }));

  return buildDiagnosticsReport({
    collectedBy: "host-cli",
    generatedAt: input.now().toISOString(),
    context: { domain: input.domain ?? undefined, instanceDir: resolve(infraDir, "..", "..") },
    instance: { unavailable: "needs the API" },
    host,
    services,
    checks,
    storage,
    attention: DATABASE_UNAVAILABLE,
    jobs: DATABASE_UNAVAILABLE,
    extensions: DATABASE_UNAVAILABLE,
    update,
    backups: DATABASE_UNAVAILABLE,
    serviceLogs,
    apiLogs: [],
    omitted,
  });
}

/**
 * Writes the report readable by this user only. Refuses a path that exists,
 * a link included, instead of overwriting it.
 */
export function writeReportFile(path: string, report: DiagnosticsReport): void {
  writePrivateFile(path, Buffer.from(`${JSON.stringify(report, null, 2)}\n`, "utf8"));
}

/**
 * Writes `bytes` to a new file readable by this user only. Refuses a path
 * that exists, a link included; a write that fails removes the partial file.
 */
export function writePrivateFile(
  path: string,
  bytes: Uint8Array,
  write: (fd: number, buffer: Uint8Array, offset: number) => number = (fd, buffer, offset) =>
    writeSync(fd, buffer, offset),
): void {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(`${path} already exists; choose another --out`);
    throw error;
  }
  try {
    fchmodSync(fd, 0o600);
    let written = 0;
    while (written < bytes.length) written += write(fd, bytes, written);
  } catch (error) {
    closeSync(fd);
    unlinkSync(path);
    throw error;
  }
  closeSync(fd);
}

/**
 * The domain the report redacts: `DOMAIN` of the deployment's `.env`, which
 * Compose gives the containers, whatever the shell sets. The file is read
 * even when its owner or mode make stack commands refuse it, because the
 * value only names what to remove. Without a `.env`, the shell's `DOMAIN`.
 * Throws when the file exists but cannot be read, so no report is written
 * that could keep the domain.
 */
export function redactionDomain(infraDir: string, env: NodeJS.ProcessEnv = process.env) {
  const path = join(infraDir, ".env");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return env.DOMAIN?.trim() || null;
    throw new Error(
      "infra/docker/.env cannot be read, so the report could keep the instance's domain; nothing was written",
    );
  }
  return parseEnv(text).DOMAIN?.trim() || env.DOMAIN?.trim() || null;
}
