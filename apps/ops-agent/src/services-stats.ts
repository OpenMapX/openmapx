import type { OpsResultFor } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import type { DockerRuntimeOptions } from "./docker-runtime";
import type { OwnedServiceResolver } from "./owned-services";
import type { OpsRuntime } from "./runtime";

export type ServicesStatsEntry = OpsResultFor<"services.stats">["services"][number];
export type ServicesStatsHost = OpsResultFor<"services.stats">["host"];

/**
 * The `docker info` fields the statistics carry. `NCPU`, `MemTotal` and
 * `ServerVersion` are always present in Docker's info, so the template reads
 * them directly.
 */
export const SERVICES_STATS_DOCKER_INFO_TEMPLATE =
  '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}},"dockerVersion":{{json .ServerVersion}}}';
const INFO_TIMEOUT_MS = 5_000;
const INFO_MAX_BUFFER = 4096;
// `--no-stream` samples for about two seconds before it answers.
const STATS_TIMEOUT_MS = 15_000;
// One line of about 250 bytes per running container of the host.
const STATS_MAX_BUFFER = 1024 * 1024;
const MAX_SERVICES = 256;
const SHORT_ID = /^[a-f0-9]{12}$/;

// Docker formats sizes with go-units: binary units for memory, decimal ones
// for network and block I/O. Both are read.
const SIZE_UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  pb: 1e15,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
  pib: 1024 ** 5,
};

function size(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(text.trim());
  if (!match?.[1] || !match[2]) return null;
  const unit = SIZE_UNITS[match[2].toLowerCase()];
  const value = Math.round(Number(match[1]) * (unit ?? Number.NaN));
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function percent(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)%$/.exec(text.trim());
  const value = match?.[1] ? Number(match[1]) : Number.NaN;
  return Number.isFinite(value) ? value : null;
}

/**
 * Docker prints a size with four significant digits, so an unlimited
 * container's limit, which Docker reports as the host's memory, reads within
 * that rounding of `docker info`'s total.
 */
function unlimited(limit: number, hostMemoryBytes: number): boolean {
  return hostMemoryBytes > 0 && limit >= hostMemoryBytes * (1 - 1e-3);
}

interface StatsLine {
  id: string;
  name: string;
  entry: Omit<ServicesStatsEntry, "serviceId"> | null;
}

function readLine(line: string, hostMemoryBytes: number): StatsLine | null {
  let row: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    row = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof row.ID !== "string" || !SHORT_ID.test(row.ID) || typeof row.Name !== "string")
    return null;
  const cpuPercent = percent(row.CPUPerc);
  const [used = "", limit = "", ...rest] =
    typeof row.MemUsage === "string" ? row.MemUsage.split("/") : [];
  const memoryBytes = size(used);
  const limitBytes = size(limit);
  // A container that is starting or stopping reads `--`, and one whose cgroup
  // Docker cannot read yet reads `0B / 0B`: neither is a reading.
  const entry =
    cpuPercent === null ||
    memoryBytes === null ||
    limitBytes === null ||
    limitBytes === 0 ||
    rest.length > 0
      ? null
      : {
          cpuPercent,
          memoryBytes,
          memoryLimitBytes: unlimited(limitBytes, hostMemoryBytes) ? null : limitBytes,
        };
  return { id: row.ID, name: row.Name.replace(/^\//, ""), entry };
}

/**
 * The services' entries of `docker stats --no-stream --format '{{json .}}'`,
 * which lists every running container of the host. A service with a known
 * container takes only the line whose 12-character ID starts that container's
 * id, never a line that merely holds its name, which may belong to a container
 * the agent does not own. Only a service without a known container is matched
 * by its container name. A service without a line or whose line has no
 * reading yet has no entry.
 */
export function parseDockerStatsLines(
  stdout: string,
  services: ReadonlyArray<{ serviceId: string; containerId?: string }>,
  hostMemoryBytes: number,
): ServicesStatsEntry[] {
  const lines = stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => readLine(line, hostMemoryBytes))
    .filter((line): line is StatsLine => line !== null);
  const claimed = new Set(
    lines.filter((line) => services.some((service) => service.containerId?.startsWith(line.id))),
  );
  const entries: ServicesStatsEntry[] = [];
  for (const service of services) {
    const name = coreServices.serviceContainerName(service.serviceId);
    const line = service.containerId
      ? lines.find((candidate) => service.containerId?.startsWith(candidate.id))
      : lines.find((candidate) => !claimed.has(candidate) && candidate.name === name);
    if (line?.entry) entries.push({ serviceId: service.serviceId, ...line.entry });
    if (entries.length >= MAX_SERVICES) break;
  }
  return entries;
}

/** The host facts of `docker info` read with `SERVICES_STATS_DOCKER_INFO_TEMPLATE`. */
export function parseDockerInfo(stdout: string): ServicesStatsHost {
  const parsed: unknown = JSON.parse(stdout.trim());
  if (!parsed || typeof parsed !== "object") throw new Error("Docker info unreadable");
  const { cpus, memoryBytes, dockerVersion } = parsed as Record<string, unknown>;
  if (
    !Number.isSafeInteger(cpus) ||
    (cpus as number) < 1 ||
    !Number.isSafeInteger(memoryBytes) ||
    (memoryBytes as number) < 0 ||
    typeof dockerVersion !== "string"
  )
    throw new Error("Docker info unreadable");
  return {
    cpus: cpus as number,
    memoryBytes: memoryBytes as number,
    dockerVersion: dockerVersion.slice(0, 64),
  };
}

/**
 * `services.stats`: one sample of the owned services' running containers and
 * the host's processors, memory and Docker version. `docker stats` names no
 * container, so a container that stops between the inventory and the sample
 * cannot fail the read.
 */
export function installServicesStatsRuntime(
  runtime: OpsRuntime,
  options: {
    execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
    ownedServices: OwnedServiceResolver;
  },
): void {
  runtime["services.stats"] = async (_operation, context) => {
    context.signal.throwIfAborted();
    const docker = async (args: string[], timeout: number, maxBuffer: number) => {
      const { stdout } = await options.execFile("docker", args, {
        signal: context.signal,
        timeout,
        maxBuffer,
      });
      context.signal.throwIfAborted();
      return stdout;
    };
    const [owned, info, stats] = await Promise.all([
      options.ownedServices.inspectOwnedServices(context.signal),
      docker(
        ["info", "--format", SERVICES_STATS_DOCKER_INFO_TEMPLATE],
        INFO_TIMEOUT_MS,
        INFO_MAX_BUFFER,
      ),
      docker(
        ["stats", "--no-stream", "--format", "{{json .}}"],
        STATS_TIMEOUT_MS,
        STATS_MAX_BUFFER,
      ),
    ]);
    const host = parseDockerInfo(info);
    // An owned container that is not running has no sample of its own; a line
    // holding its name would be another container's.
    return {
      host,
      services: parseDockerStatsLines(
        stats,
        owned
          .filter((snapshot) => snapshot.state === "running")
          .map(({ serviceId, containerId }) => ({ serviceId, containerId })),
        host.memoryBytes,
      ),
    };
  };
}
