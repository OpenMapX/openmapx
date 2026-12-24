/** A Docker host for release-helper tests: `execa("docker", …)` answered from
 * an in-memory set of images, containers and one database fingerprint, on a
 * clock the test moves. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { services as coreServices } from "@openmapx/core/server";
import { parse as parseYaml } from "yaml";
import type { HelperClock } from "../../src/release-helper/attempt";
import { imageIdOf } from "./release-helper-instance";

export interface HealthProbe {
  Start: string;
  ExitCode: number;
}

export interface FakeContainer {
  id: string;
  serviceId: string;
  image: string;
  running: boolean;
  labels: Record<string, string>;
  /** Docker's health status; absent without a healthcheck. */
  health?: string;
  healthLog?: HealthProbe[];
  restartCount?: number;
  startedAt?: string;
}

type Fingerprint = coreServices.DatabaseFingerprint;
type Read = Fingerprint | "fail";

export const containerIdOf = (name: string) => createHash("sha256").update(name).digest("hex");

export const clock = { t: 0 };

/** The helper's clock on `clock.t`: every wait passes at once and moves the time on. */
export const testClock: HelperClock = {
  now: () => clock.t,
  sleep: async (ms) => {
    clock.t += ms;
  },
};

function fingerprintLine(value: Fingerprint): string {
  return `${value.newestMigrationAt ?? 0}|${value.extensionMigrations.count}|${value.extensionMigrations.newestAppliedAt ?? ""}`;
}

function filtersOf(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => (args[index - 1] === "--filter" ? [arg] : []));
}

function matches(container: FakeContainer, filter: string): boolean {
  if (filter === "status=running") return container.running;
  if (filter === "status=exited") return !container.running;
  if (!filter.startsWith("label=")) throw Error(`Unexpected filter ${filter}`);
  const label = filter.slice("label=".length);
  const at = label.indexOf("=");
  return at < 0
    ? label in container.labels
    : container.labels[label.slice(0, at)] === label.slice(at + 1);
}

/** A service's definition in a compose file, or undefined when the file does not define it. */
function definitionOf(composeFile: string, serviceId: string): Record<string, unknown> | undefined {
  return parseYaml(readFileSync(composeFile, "utf8")).services?.[serviceId];
}

/** `docker compose config --hash` stand-in: a digest of the service's rendered definition. */
export function serviceHash(composeFile: string, serviceId: string): string {
  const definition = definitionOf(composeFile, serviceId);
  if (!definition) throw Error(`no such service: ${serviceId}`);
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

export interface MigrationBehaviour {
  /** The exit code; "hang" waits until the container is stopped and exits 143. */
  exit: number | "hang";
  /** A hanging run ignores `docker stop`; the test ends it with `docker.pendingStop`. */
  ignoresStop?: boolean;
  /** The database is at this fingerprint once the run ends (or is stopped). */
  after?: Fingerprint;
  /** Runs when the migration container starts. */
  onStart?: () => void | Promise<void>;
  /** Runs when the run ends, before the client returns. */
  onEnd?: () => void;
}

export const docker = {
  calls: [] as string[][],
  missing: new Set<string>(),
  containers: [] as FakeContainer[],
  database: null as Fingerprint | null,
  reads: [] as Read[],
  unreadableUntil: 0,
  migration: { exit: 0 } as MigrationBehaviour,
  failStart: new Set<string>(),
  onCall: undefined as ((args: readonly string[]) => void) | undefined,
  pendingStop: undefined as (() => void) | undefined,
  /** Services whose first recreate ends unhealthy, or stopped without a healthcheck. */
  unhealthy: new Set<string>(),
  /** Recreates that fail: a service, from one generation or from any. */
  failingRecreates: [] as { revisionId: string | null; serviceId: string }[],
  failFirstRecreate: false,
  recreates: [] as { serviceId: string; composeFile: string }[],
  /** The services of each `compose up` without a recreate. */
  ups: [] as string[][],
  /** What `docker info --format {{.Driver}}` prints. */
  driver: "",
  /** The `PG_MAJOR` each image sets, the volumes Docker has and what the volume probe lists. */
  engines: { majors: {}, volumes: [], listing: "" } as {
    majors: Record<string, number>;
    volumes: string[];
    listing: string;
  },
  reset() {
    this.engines = { majors: {}, volumes: [], listing: "" };
    this.ups = [];
    this.driver = "";
    this.calls = [];
    this.missing = new Set();
    this.containers = [];
    this.database = null;
    this.reads = [];
    this.unreadableUntil = 0;
    this.migration = { exit: 0 };
    this.failStart = new Set();
    this.onCall = undefined;
    this.pendingStop = undefined;
    this.unhealthy = new Set();
    this.failingRecreates = [];
    this.failFirstRecreate = false;
    this.recreates = [];
  },
  unhealthyAfterRecreate(serviceId: string) {
    this.unhealthy.add(serviceId);
  },
  failRecreateFrom(revisionId: string, serviceId: string) {
    this.failingRecreates.push({ revisionId, serviceId });
  },
  failOnFirstRecreate() {
    this.failFirstRecreate = true;
  },
  composeCalls(): string[][] {
    return this.calls.filter((args) => args[0] === "compose");
  },
  composeRuns(): string[][] {
    return this.calls.filter((args) => args[0] === "compose" && subcommand(args) === "run");
  },
  composeFileOf(index: number): string {
    const args = this.composeRuns()[index] ?? [];
    return args[args.indexOf("-f") + 1] ?? "";
  },
  /** The services `compose up --force-recreate` was asked for, in order. */
  recreated(): string[] {
    return this.recreates.map((entry) => entry.serviceId);
  },
  /** The services recreated from this generation's compose file, in order. */
  recreatedFrom(revisionId: string): string[] {
    return this.recreates
      .filter((entry) => entry.composeFile.includes(`/generations/${revisionId}/`))
      .map((entry) => entry.serviceId);
  },
  /** The services `compose rm -sf` stopped and removed. */
  removed(): string[] {
    return this.composeCalls()
      .filter((args) => subcommand(args) === "rm")
      .map((args) => args.at(-1) ?? "");
  },
  stopCalls(): string[][] {
    return this.calls.filter((args) => args[0] === "stop");
  },
  stopped(): string[] {
    return this.stopCalls().flatMap((args) => args.filter((arg) => /^[a-f0-9]{64}$/.test(arg)));
  },
  started(): string[] {
    return this.calls
      .filter((args) => args[0] === "start")
      .flatMap((args) => args.slice(1))
      .filter((id) => !this.failStart.has(id));
  },
};

function subcommand(args: readonly string[]): string | undefined {
  return args[args.indexOf("-f") + 2];
}

/** The project directory Compose labels a container with: the one given, else the first file's directory. */
function workingDirOf(args: readonly string[], composeFile: string): string {
  const at = args.indexOf("--project-directory");
  return at < 0 ? dirname(composeFile) : (args[at + 1] ?? "");
}

function readFingerprint(): string {
  const next = docker.reads.shift();
  if (next === "fail" || clock.t < docker.unreadableUntil) throw Error("postgis is restarting");
  const value = next ?? docker.database;
  if (!value) throw Error("no database");
  return fingerprintLine(value);
}

async function composeRun(args: string[]): Promise<{ exitCode: number; stdout: string }> {
  const labels: Record<string, string> = {
    "com.docker.compose.project": "openmapx",
    "com.docker.compose.service": "api",
    "com.docker.compose.oneoff": "True",
  };
  args.forEach((arg, index) => {
    if (args[index - 1] !== "--label") return;
    const at = arg.indexOf("=");
    labels[arg.slice(0, at)] = arg.slice(at + 1);
  });
  const container: FakeContainer = {
    id: containerIdOf(`migration-${docker.composeRuns().length}`),
    serviceId: "api",
    image: imageIdOf("api-candidate"),
    running: true,
    labels,
  };
  docker.containers.push(container);
  const behaviour = docker.migration;
  await behaviour.onStart?.();
  let exitCode: number;
  if (behaviour.exit === "hang") {
    await new Promise<void>((resolve) => {
      docker.pendingStop = resolve;
    });
    exitCode = 143;
  } else exitCode = behaviour.exit;
  if (behaviour.after) docker.database = behaviour.after;
  docker.containers = docker.containers.filter((entry) => entry !== container);
  behaviour.onEnd?.();
  return { exitCode, stdout: "" };
}

const serviceContainers = (serviceId: string) =>
  docker.containers.filter(
    (container) =>
      container.serviceId === serviceId && container.labels["com.docker.compose.oneoff"] !== "True",
  );

/** `compose up -d --force-recreate --no-deps <id>`: a new container from the compose file's definition. */
function composeRecreate(args: string[]): { stdout: string } {
  const serviceId = args.at(-1) ?? "";
  const composeFile = args[args.indexOf("-f") + 1] ?? "";
  const first = docker.failFirstRecreate && docker.recreates.length === 0;
  docker.recreates.push({ serviceId, composeFile });
  if (
    first ||
    docker.failingRecreates.some(
      (entry) =>
        entry.serviceId === serviceId &&
        (entry.revisionId === null || composeFile.includes(`/generations/${entry.revisionId}/`)),
    )
  )
    throw Error(`Recreating ${serviceId} failed`);
  const definition = definitionOf(composeFile, serviceId);
  if (!definition) throw Error(`no such service: ${serviceId}`);
  const unhealthy = docker.unhealthy.delete(serviceId);
  const healthcheck = definition.healthcheck !== undefined;
  docker.containers = docker.containers.filter(
    (container) => !serviceContainers(serviceId).includes(container),
  );
  docker.containers.push({
    id: containerIdOf(`${serviceId}#${docker.recreates.length}`),
    serviceId,
    image: imageIdOf(String(definition.image)),
    running: !(unhealthy && !healthcheck),
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": serviceId,
      "com.docker.compose.oneoff": "False",
      "com.docker.compose.project.config_files": composeFile,
      "com.docker.compose.project.working_dir": workingDirOf(args, composeFile),
      "com.docker.compose.version": "5.8.1",
      "com.docker.compose.config-hash": serviceHash(composeFile, serviceId),
    },
    ...(healthcheck ? { health: unhealthy ? "unhealthy" : "healthy" } : {}),
    restartCount: 0,
    startedAt: new Date(clock.t).toISOString(),
  });
  return { stdout: "" };
}

/** `compose up -d --no-deps <id>…` without a recreate: starts each service's container, creating one when it has none. */
function composeStart(args: string[]): { stdout: string } {
  const composeFile = args[args.indexOf("-f") + 1] ?? "";
  const rest = args.slice(args.indexOf("up") + 1);
  const ids = rest.filter((arg, index) => !arg.startsWith("-") && rest[index - 1] !== "--pull");
  docker.ups.push(ids);
  for (const serviceId of ids) {
    const existing = serviceContainers(serviceId);
    if (existing.length > 0) {
      for (const container of existing) container.running = true;
      continue;
    }
    const definition = definitionOf(composeFile, serviceId);
    if (!definition) throw Error(`no such service: ${serviceId}`);
    docker.containers.push({
      id: containerIdOf(`${serviceId}+${docker.ups.length}`),
      serviceId,
      image: imageIdOf(String(definition.image)),
      running: true,
      labels: {
        "com.docker.compose.project": "openmapx",
        "com.docker.compose.service": serviceId,
        "com.docker.compose.oneoff": "False",
        "com.docker.compose.project.config_files": composeFile,
        "com.docker.compose.project.working_dir": workingDirOf(args, composeFile),
        "com.docker.compose.version": "5.8.1",
        "com.docker.compose.config-hash": serviceHash(composeFile, serviceId),
      },
      ...(definition.healthcheck !== undefined ? { health: "healthy" } : {}),
      restartCount: 0,
      startedAt: new Date(clock.t).toISOString(),
    });
  }
  return { stdout: "" };
}

function inspected(container: FakeContainer, format: string): string {
  if (format.includes(".RestartCount"))
    return JSON.stringify({
      id: container.id,
      image: container.image,
      restartCount: container.restartCount ?? 0,
      state: {
        Status: container.running ? "running" : "exited",
        Running: container.running,
        StartedAt: container.startedAt ?? new Date(0).toISOString(),
        ...(container.health
          ? { Health: { Status: container.health, Log: container.healthLog ?? [] } }
          : {}),
      },
    });
  if (format.includes(".State.Running") && format.includes(".Config.Labels}}"))
    return JSON.stringify({
      id: container.id,
      running: container.running,
      labels: container.labels,
    });
  if (format.includes(".Config.Labels}}"))
    return JSON.stringify({ id: container.id, image: container.image, labels: container.labels });
  return JSON.stringify({
    id: container.id,
    image: container.image,
    service: container.labels["com.docker.compose.service"],
    oneoff: container.labels["com.docker.compose.oneoff"],
    configFiles: container.labels["com.docker.compose.project.config_files"],
    state: container.running ? "running" : "exited",
    health: container.health ?? null,
  });
}

/**
 * `docker container inspect --format <template> <id>…` as Docker answers it:
 * every container it can render is printed, and the call exits 1, naming each
 * id that no longer exists and each container the template fails for. A
 * template naming `.Id` runs against the container's raw JSON, where a key
 * the container lacks (`State.Health` without a healthcheck) fails it, unless
 * `index` reads that key.
 */
function inspectContainers(args: readonly string[]): { stdout: string } {
  const formatAt = args.indexOf("--format");
  const format = args[formatAt + 1] ?? "";
  const ids = args.slice(formatAt + 2);
  const lines: string[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    const container = docker.containers.find((entry) => entry.id === id);
    if (!container) errors.push(`Error response from daemon: No such container: ${id}`);
    else if (format.includes(".Id") && /\.State\.Health\b/.test(format) && !container.health)
      errors.push(
        'template parsing error: template: :1: executing "" at <.State.Health>: map has no entry for key "Health"',
      );
    else lines.push(inspected(container, format));
  }
  const stdout = lines.join("\n");
  if (errors.length === 0) return { stdout };
  const stderr = errors.join("\n");
  throw Object.assign(
    Error(`Command failed with exit code 1: docker ${args.join(" ")}\n\n${stderr}\n\n${stdout}`),
    { exitCode: 1, stdout, stderr },
  );
}

/** The `execa` stand-in: answers every Docker call a release helper makes. */
export async function fakeExeca(
  name: string,
  args: string[],
): Promise<{ stdout: string; exitCode?: number }> {
  if (name !== "docker") throw Error("Unexpected external process");
  docker.calls.push([...args]);
  docker.onCall?.(args);
  if (args[0] === "image" && args[1] === "inspect") {
    const reference = args.at(-1) ?? "";
    if (docker.missing.has(reference)) throw Error(`No such image: ${reference}`);
    if (args.includes("{{json .Config.Env}}")) {
      const major = docker.engines.majors[reference];
      return { stdout: JSON.stringify(major === undefined ? [] : [`PG_MAJOR=${major}`]) };
    }
    return { stdout: `${imageIdOf(reference)}\n` };
  }
  if (args[0] === "volume" && args[1] === "ls")
    return { stdout: docker.engines.volumes.join("\n") };
  // No probe container is left from an earlier probe.
  if (args[0] === "ps" && args.includes("--filter")) return { stdout: "" };
  if (args[0] === "run" && args.includes("--network")) return { stdout: docker.engines.listing };
  if (args[0] === "compose") {
    if (args.join(" ") === "compose version --short") return { stdout: "5.8.1\n" };
    const command = subcommand(args);
    if (command === "exec") return { stdout: `${readFingerprint()}\n` };
    if (command === "run") return composeRun(args);
    if (command === "up")
      return args.includes("--force-recreate") ? composeRecreate(args) : composeStart(args);
    if (command === "config" && args.includes("--images")) {
      const file = args[args.indexOf("-f") + 1] ?? "";
      const services = parseYaml(readFileSync(file, "utf8")).services as Record<
        string,
        Record<string, unknown>
      >;
      return {
        stdout: Object.values(services)
          .map((definition) => String(definition.image))
          .join("\n"),
      };
    }
    if (command === "rm") {
      const serviceId = args.at(-1) ?? "";
      docker.containers = docker.containers.filter(
        (container) => !serviceContainers(serviceId).includes(container),
      );
      return { stdout: "" };
    }
    const hashAt = args.indexOf("--hash");
    if (command === "config" && hashAt > 0) {
      const file = args[args.indexOf("-f") + 1] ?? "";
      const ids = (args[hashAt + 1] ?? "").split(",");
      return { stdout: ids.map((id) => `${id} ${serviceHash(file, id)}`).join("\n") };
    }
    throw Error(`Unexpected docker ${args.join(" ")}`);
  }
  if (args[0] === "container" && args[1] === "ls") {
    const filters = filtersOf(args);
    return {
      stdout: docker.containers
        .filter((container) => filters.every((filter) => matches(container, filter)))
        .map((container) => container.id)
        .join("\n"),
    };
  }
  if (args[0] === "container" && args[1] === "inspect") return inspectContainers(args);
  if (args[0] === "stop") {
    for (const container of docker.containers)
      if (args.includes(container.id)) container.running = false;
    if (
      docker.pendingStop &&
      !docker.migration.ignoresStop &&
      docker.containers.some(
        (container) =>
          args.includes(container.id) && container.labels["com.docker.compose.oneoff"] === "True",
      )
    ) {
      const resolve = docker.pendingStop;
      docker.pendingStop = undefined;
      resolve();
    }
    return { stdout: "" };
  }
  if (args[0] === "start") {
    for (const id of args.slice(1)) {
      if (docker.failStart.has(id)) throw Error(`Cannot start ${id}`);
      const container = docker.containers.find((entry) => entry.id === id);
      if (container) container.running = true;
    }
    return { stdout: "" };
  }
  if (args[0] === "rm") {
    docker.containers = docker.containers.filter((container) => !args.includes(container.id));
    return { stdout: "" };
  }
  if (args[0] === "info") return { stdout: `${docker.driver}\n` };
  throw Error(`Unexpected docker ${args.join(" ")}`);
}

/** The container a generation created for the service from its compose file, running. */
export function serviceContainer(serviceId: string, revisionFile: string): FakeContainer {
  return {
    id: containerIdOf(serviceId),
    serviceId,
    image: imageIdOf(serviceId),
    running: true,
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": serviceId,
      "com.docker.compose.oneoff": "False",
      "com.docker.compose.project.config_files": revisionFile,
      "com.docker.compose.project.working_dir": dirname(revisionFile),
    },
  };
}

/**
 * One running container for every service a generation's compose file
 * defines, as `compose up` of that file creates them: its image, its config
 * hash, and healthy when the definition has a healthcheck.
 */
export function generationContainers(composeFile: string): FakeContainer[] {
  return Object.entries(
    parseYaml(readFileSync(composeFile, "utf8")).services as Record<
      string,
      Record<string, unknown>
    >,
  ).map(([serviceId, definition]) => ({
    ...serviceContainer(serviceId, composeFile),
    image: imageIdOf(String(definition.image)),
    labels: {
      ...serviceContainer(serviceId, composeFile).labels,
      "com.docker.compose.version": "5.8.1",
      "com.docker.compose.config-hash": serviceHash(composeFile, serviceId),
    },
    ...(definition.healthcheck !== undefined ? { health: "healthy" } : {}),
    restartCount: 0,
    startedAt: new Date(clock.t).toISOString(),
  }));
}
