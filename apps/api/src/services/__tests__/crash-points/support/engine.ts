/** A fake Docker engine for the crash-point suite. Every `docker` invocation of
 * every role arrives here through the shim, is recorded in the trace, and is
 * answered from a small model of images, a registry and containers. Compose
 * files are interpreted by the real `docker compose config`, so services,
 * images, environments and config hashes are the ones Compose would use.
 * Fault rules can hold an invocation (a deterministic "effect started"
 * moment), fail it, or report a recreated service as unhealthy. */
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, posix } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import { parseGoTemplate, renderGoTemplate } from "./go-template";
import { releaseFenceCommand } from "./release-fence";

export interface Invocation {
  seq: number;
  caller: string;
  args: string[];
  cwd: string;
  at: number;
  code?: number;
  /** Set once the engine applied the invocation's effect (or answered it). */
  done: boolean;
  /** Set when the engine refused it as a command it does not model. */
  unsupported?: boolean;
  /** The operator command the call was made for, through either launcher level. */
  commandId?: string;
  /** The container a `docker run` created. */
  containerId?: string;
}

interface Request {
  args: string[];
  cwd: string;
  pid: number;
  caller: string;
  /** The operator command the caller's shim names, if it runs for one. */
  commandId?: string;
  env: Record<string, string>;
  stdin: string;
}

interface Answer {
  stdout?: string;
  stderr?: string;
  code: number;
  /** The engine does not model the command (`unsupportedAnswer`). */
  unsupported?: boolean;
}

export interface FaultRule {
  readonly id: number;
  readonly entered: Promise<Invocation>;
  /** Lets a held invocation continue; `fail` answers it with an error instead. */
  release(options?: { fail?: string }): void;
  /** How many invocations matched so far. */
  readonly hits: number;
}

interface Rule {
  id: number;
  match: (invocation: Invocation) => boolean;
  kind: "hold" | "reply" | "fail";
  skip: number;
  times: number;
  hits: number;
  message: string;
  entered: PromiseWithResolvers<Invocation>;
  released: PromiseWithResolvers<{ fail?: string }>;
  onEnter?: (invocation: Invocation) => Promise<void> | void;
}

export interface ImageRecord {
  Id: string;
  RepoTags: string[];
  RepoDigests: string[];
  Labels: Record<string, string>;
  /** Bytes served by `docker cp` from this image's containers, by container path. */
  files: Record<string, string>;
  healthcheck: boolean;
}

export interface ContainerRecord {
  Id: string;
  Name: string;
  Created: string;
  Image: string;
  /** Restarts under the restart policy; the engine never restarts on its own. */
  RestartCount: number;
  Config: {
    Image: string;
    Labels: Record<string, string>;
    Env: string[];
    User: string;
    Hostname: string;
    Cmd: string[];
    Entrypoint: string[] | null;
    /** `docker run -w`; absent for a container of the image's own directory. */
    WorkingDir?: string;
  };
  State: {
    Status: string;
    Running: boolean;
    Pid: number;
    ExitCode: number;
    StartedAt: string;
    FinishedAt: string;
    Health?: {
      Status: string;
      Log?: Array<{ Start: string; End: string; ExitCode: number; Output: string }>;
    };
  };
  HostConfig: {
    Memory: number;
    NanoCpus: number;
    GroupAdd: string[] | null;
    RestartPolicy: { Name: string };
  };
  Mounts: Array<{
    Type: string;
    Name?: string;
    Source: string;
    Destination: string;
    RW: boolean;
    Mode: string;
  }>;
  /** Not part of Docker's answer: the compose service and whether it is a role process. */
  service?: string;
}

export interface EngineHooks {
  execExtension?(container: ContainerRecord, deadline: string, input: Buffer): Promise<Answer>;
  /** The real Docker CLI, for `compose config` only. */
  realDocker: string;
  /** A role service was (re)created or started: run its process. */
  startRole(service: string, container: ContainerRecord): Promise<void>;
  /** A role service was stopped or removed: end its process. */
  stopRole(service: string): Promise<void>;
  /** Whether a role service's process is up and answering. */
  roleState(service: string): "running" | "starting" | "exited";
  /** `docker run` of an image's command, such as the release helper.
   * `kill` signals the command's processes, as Docker signals a container's. */
  runContainer(
    container: ContainerRecord,
    request: Request,
  ): {
    exited: Promise<{ code: number; stdout: string; stderr: string }>;
    kill(signal: "SIGTERM" | "SIGKILL"): void;
  };
  /**
   * One SQL statement on the host's database in a read-only transaction, for
   * `psql -c` in the PostgreSQL service: each row's columns as PostgreSQL's
   * text output, null for NULL.
   */
  queryDatabase(sql: string, options: { timeZone?: string }): Promise<(string | null)[][]>;
  /** A validated host release fence command on its own PostgreSQL connection. */
  runReleaseFence?(statements: string[]): Promise<string>;
  /** `docker compose run` of a one-off container, such as the API's migration.
   * Without it, the engine refuses `compose run`. */
  runOneOff?(
    container: ContainerRecord,
    request: Request,
  ): {
    exited: Promise<{ code: number; stdout: string; stderr: string }>;
    kill(signal: "SIGTERM" | "SIGKILL"): void;
  };
  /** A `pg_dump` in the PostgreSQL service: the archive it writes. */
  dumpDatabase?(): Promise<string>;
  /** Makes the database what an archive {@link dumpDatabase} wrote holds. */
  restoreDatabase?(archive: string): Promise<void>;
}

/** The first line of every archive the engine's `pg_dump` writes. */
export const DUMP_MARKER = "OPENMAPX-CRASH-POINT-DUMP";

/** The Compose service whose `psql` a `compose exec` reaches. */
const DATABASE_SERVICE = "postgis";

export const ROLE_SERVICES = new Set(["api", "data-manager"]);
const PROJECT = "openmapx";
const COMPOSE_VERSION = "2.40.3";

function hex(seed: string, length = 64): string {
  let out = "";
  let counter = 0;
  while (out.length < length)
    out += createHash("sha256").update(`${seed}:${counter++}`).digest("hex");
  return out.slice(0, length);
}

function digestOf(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function now(): string {
  return new Date().toISOString();
}

/** Splits `repo:tag` or `repo@digest` into the repository and the selector. */
function parseReference(reference: string): { repository: string; tag?: string; digest?: string } {
  const at = reference.indexOf("@");
  if (at >= 0) {
    const named = reference.slice(0, at);
    const colon = named.lastIndexOf(":");
    const repository = colon > named.lastIndexOf("/") ? named.slice(0, colon) : named;
    return { repository, digest: reference.slice(at + 1) };
  }
  const colon = reference.lastIndexOf(":");
  if (colon > reference.lastIndexOf("/"))
    return { repository: reference.slice(0, colon), tag: reference.slice(colon + 1) };
  return { repository: reference, tag: "latest" };
}

export class FakeDockerEngine {
  readonly trace: Invocation[] = [];
  readonly unsupported: string[] = [];
  readonly images = new Map<string, ImageRecord>();
  /** Local reference (`repo:tag`, `repo@digest`, or the image id) to image id. */
  readonly references = new Map<string, string>();
  /** Registry content: `repo:tag` and `repo@digest` to the image and its OCI digest. */
  readonly registry = new Map<string, { imageId: string; digest: string }>();
  readonly containers = new Map<string, ContainerRecord>();
  registryDown = false;
  /** Services whose next (re)created container reports unhealthy. */
  readonly unhealthyServices = new Set<string>();
  /** Every container one of these accepts reports unhealthy when it starts. */
  readonly unhealthyWhen = new Set<(container: ContainerRecord) => boolean>();
  /** Services whose next container fails a healthcheck probe this long after it became healthy. */
  readonly probeFailures = new Map<string, number>();
  private readonly probeTimers = new Set<NodeJS.Timeout>();
  /** The archive the last `pg_restore --list` read, which the restore's swap puts in place. */
  private restoreArchive?: string;
  /** Each database's replay marker: a restore sets it in its scratch database,
   * and the swap moves it to the database the scratch one replaces. */
  private readonly replayMarkers = new Map<string, { backup: string; restoredAt: string }>();
  private rules: Rule[] = [];
  private ruleCounter = 0;
  private server?: Server;
  private sequence = 0;
  private composeQueue: Promise<unknown> = Promise.resolve();
  url = "";
  private readonly secret = randomBytes(24).toString("hex");
  /** Where named volumes of created containers are backed on the host. */
  volumeRoot = "/tmp";
  /** The named volumes containers were created with. They outlive the containers. */
  private readonly volumes = new Set<string>();
  /** Where each answered invocation is appended, for diagnosing a failed run. */
  traceFile?: string;

  constructor(private readonly hooks: EngineHooks) {}

  async listen(): Promise<string> {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 0;
    this.server.keepAliveTimeout = 0;
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/${this.secret}/`;
    return this.url;
  }

  private closed = false;

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.probeTimers) clearTimeout(timer);
    for (const rule of this.rules) rule.released.resolve({ fail: "engine closed" });
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Adds an image to the registry under each reference; returns its id. */
  publishImage(
    references: string[],
    options: {
      labels?: Record<string, string>;
      files?: Record<string, string>;
      healthcheck?: boolean;
    } = {},
  ): { imageId: string; digest: string } {
    const imageId = `sha256:${hex(`image:${references.join(",")}:${JSON.stringify(options.labels ?? {})}:${randomBytes(4).toString("hex")}`)}`;
    const digest = `sha256:${hex(`digest:${imageId}`)}`;
    this.images.set(imageId, {
      Id: imageId,
      RepoTags: [],
      RepoDigests: [],
      Labels: options.labels ?? {},
      files: options.files ?? {},
      healthcheck: options.healthcheck ?? true,
    });
    for (const reference of references) {
      const { repository } = parseReference(reference);
      this.registry.set(reference, { imageId, digest });
      this.registry.set(`${repository}@${digest}`, { imageId, digest });
    }
    return { imageId, digest };
  }

  /** Makes a published image local, as if it had been pulled before. */
  preload(reference: string): string {
    const entry = this.registry.get(reference);
    if (!entry) throw new Error(`Unknown registry reference ${reference}`);
    this.localize(reference, entry);
    return entry.imageId;
  }

  /** Moves a tag in the registry to another image (a new release). */
  retag(reference: string, imageId: string): void {
    const digest = `sha256:${hex(`digest:${imageId}`)}`;
    this.registry.set(reference, { imageId, digest });
  }

  /** Removes a local image, as `docker image rm --force` does; the registry keeps it. */
  removeImage(reference: string): void {
    const imageId = this.references.get(reference);
    if (!imageId) throw new Error(`No local image ${reference}`);
    for (const [local, id] of [...this.references])
      if (id === imageId) this.references.delete(local);
    const image = this.images.get(imageId);
    if (image) {
      image.RepoTags = [];
      image.RepoDigests = [];
    }
  }

  /** Stops a container as `docker stop` does, outside any caller's trace. */
  async stop(reference: string): Promise<void> {
    const answer = await this.stopContainers([reference], "stop");
    if (answer.code !== 0) throw new Error(answer.stderr ?? `docker stop ${reference} failed`);
  }

  /**
   * Signals a container as `docker kill --signal` does, outside any caller's
   * trace: SIGKILL ends its command and resolves once it ended; SIGTERM is
   * only delivered, with no SIGKILL after it.
   */
  async kill(reference: string, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
    const name = signal === "SIGKILL" ? "KILL" : "TERM";
    const answer = await this.stopContainers(["--signal", name, reference], "kill");
    if (answer.code !== 0) throw new Error(answer.stderr ?? `docker kill ${reference} failed`);
  }

  /** Whether a container `docker run` started still runs its command. */
  running(reference: string): boolean {
    const container = this.findContainer(reference);
    return container !== undefined && this.processes.has(container.Id);
  }

  /** The container a Compose service runs in, as `docker inspect` reports it now. */
  serviceContainer(service: string): ContainerRecord | undefined {
    return this.composeContainers(PROJECT, service)[0];
  }

  hold(
    match: (invocation: Invocation) => boolean,
    options: { skip?: number; times?: number; onEnter?: Rule["onEnter"]; after?: boolean } = {},
  ): FaultRule {
    return this.addRule(options.after ? "reply" : "hold", match, options);
  }

  fail(
    match: (invocation: Invocation) => boolean,
    options: { skip?: number; times?: number; message?: string } = {},
  ): FaultRule {
    return this.addRule("fail", match, options);
  }

  private addRule(
    kind: Rule["kind"],
    match: Rule["match"],
    options: { skip?: number; times?: number; message?: string; onEnter?: Rule["onEnter"] },
  ): FaultRule {
    const rule: Rule = {
      id: ++this.ruleCounter,
      match,
      kind,
      skip: options.skip ?? 0,
      times: options.times ?? 1,
      hits: 0,
      message: options.message ?? "Error response from daemon: injected failure",
      entered: Promise.withResolvers(),
      released: Promise.withResolvers(),
      onEnter: options.onEnter,
    };
    this.rules.push(rule);
    return {
      id: rule.id,
      entered: rule.entered.promise,
      release: (value = {}) => rule.released.resolve(value),
      get hits() {
        return rule.hits;
      },
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    // Only processes this host started know the engine's path; any other local
    // process is refused before the engine starts anything on its behalf.
    const expected = Buffer.from(`/${this.secret}/invoke`);
    const presented = Buffer.from(request.url ?? "");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    let parsed: Request;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Request;
    } catch {
      response.writeHead(400).end();
      return;
    }
    const invocation: Invocation = {
      seq: ++this.sequence,
      caller: parsed.caller,
      args: parsed.args,
      cwd: parsed.cwd,
      at: Date.now(),
      done: false,
      ...(typeof parsed.commandId === "string" ? { commandId: parsed.commandId } : {}),
    };
    this.trace.push(invocation);
    let answer: Answer;
    try {
      answer = await this.applyRules(invocation, () => this.execute(parsed, invocation));
    } catch (error) {
      answer = { code: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
    }
    invocation.code = answer.code;
    invocation.done = true;
    if (answer.unsupported) invocation.unsupported = true;
    // A call answered while the host is being removed has nowhere to be logged.
    if (this.traceFile && !this.closed)
      try {
        appendFileSync(
          this.traceFile,
          `${JSON.stringify({ seq: invocation.seq, caller: invocation.caller, args: invocation.args, code: answer.code, stderr: answer.code ? answer.stderr?.slice(0, 2000) : undefined, stdout: (answer.stdout ?? "").slice(0, 300) })}\n`,
        );
      } catch {
        // The trace file is diagnostics only.
      }
    const body = JSON.stringify(answer);
    if (!response.destroyed)
      response.writeHead(200, { "content-type": "application/json" }).end(body);
  }

  private async applyRules(invocation: Invocation, run: () => Promise<Answer>): Promise<Answer> {
    for (const rule of this.rules) {
      if (rule.times <= 0 || !rule.match(invocation)) continue;
      rule.hits++;
      if (rule.skip > 0) {
        rule.skip--;
        continue;
      }
      rule.times--;
      if (rule.kind === "fail") {
        rule.entered.resolve(invocation);
        return { code: 1, stderr: `${rule.message}\n` };
      }
      const answer = rule.kind === "reply" ? await run() : undefined;
      await rule.onEnter?.(invocation);
      rule.entered.resolve(invocation);
      const { fail } = await rule.released.promise;
      if (fail) return { code: 1, stderr: `${fail}\n` };
      return answer ?? run();
    }
    return run();
  }

  private unsupportedAnswer(args: string[]): Answer {
    const line = args.join(" ");
    this.unsupported.push(line);
    return {
      code: 125,
      stderr: `crash-point engine: unsupported docker invocation: ${line}\n`,
      unsupported: true,
    };
  }

  private async execute(request: Request, invocation: Invocation): Promise<Answer> {
    const args = [...request.args];
    while (args[0]?.startsWith("--") && args[0] !== "--version") {
      // Global client flags such as --log-level.
      args.splice(0, args[0].includes("=") ? 1 : 2);
    }
    const [command, ...rest] = args;
    switch (command) {
      case "exec": {
        const [interactive, env, deadline, id, ...argv] = rest;
        const container = id && this.findContainer(id);
        const expires = deadline?.match(/^OPENMAPX_EXTENSION_DEADLINE_AT=(\d+)$/)?.[1];
        if (
          interactive !== "-i" ||
          env !== "-e" ||
          !expires ||
          !this.hooks.execExtension ||
          !container ||
          container.service !== "api" ||
          argv.join(" ") !==
            "node --max-old-space-size=384 --import tsx/esm /app/apps/api/dist/extension-host.js"
        )
          return this.unsupportedAnswer(request.args);
        if (this.hooks.roleState("api") !== "running") return { code: 1, stderr: "API stopped" };
        return this.hooks.execExtension(container, expires, Buffer.from(request.stdin, "base64"));
      }
      case "compose":
        return this.compose(rest, request);
      case "version":
      case "--version":
        return { code: 0, stdout: "Docker version 29.0.0-crash-point\n" };
      case "info":
        return this.info(rest);
      case "ps":
        return this.list(rest);
      case "container":
        return this.container(rest, request, invocation);
      case "image":
        return this.image(rest);
      case "inspect":
        return this.inspectAny(rest);
      case "volume":
        if (rest.join(" ") === "ls --format {{.Name}}")
          return { code: 0, stdout: [...this.volumes].map((name) => `${name}\n`).join("") };
        return this.unsupportedAnswer(request.args);
      case "manifest":
        if (rest[0] === "inspect") return this.manifestInspect(rest.slice(1));
        return this.unsupportedAnswer(request.args);
      case "pull":
        return this.pull(rest);
      case "create":
        return this.createPlain(rest);
      case "cp":
        return this.copy(rest);
      case "rm":
        return this.remove(rest);
      case "run":
        return this.run(rest, request, invocation);
      case "wait":
        return this.wait(rest);
      case "logs":
        return { code: 0, stdout: "" };
      case "stop":
      case "kill":
        return this.stopContainers(rest, command);
      case "start":
        return this.startContainers(rest);
      case "restart":
        await this.stopContainers(rest, "stop");
        return this.startContainers(rest);
      default:
        return this.unsupportedAnswer(request.args);
    }
  }

  private info(args: string[]): Answer {
    const format = flagValue(args, "--format") ?? flagValue(args, "-f");
    const info = {
      OSType: "linux",
      Architecture: "x86_64",
      ServerVersion: "29.0.0",
      ID: "CRASH:POINT",
      Name: "crash-point",
      // A storage driver whose filesystem is not measured: the engine's
      // containers have none, so the host's root is not mistaken for theirs.
      Driver: "vfs",
    };
    return {
      code: 0,
      stdout: format ? `${renderGoTemplate(format, info)}\n` : JSON.stringify(info),
    };
  }

  private container(
    args: string[],
    request: Request,
    invocation?: Invocation,
  ): Promise<Answer> | Answer {
    const [sub, ...rest] = args;
    switch (sub) {
      case "ls":
      case "list":
      case "ps":
        return this.list(rest);
      case "inspect":
        return this.inspectContainers(rest);
      case "rm":
        return this.remove(rest);
      case "stop":
      case "kill":
        return this.stopContainers(rest, sub);
      case "start":
        return this.startContainers(rest);
      case "wait":
        return this.wait(rest);
      case "logs":
        return { code: 0, stdout: "" };
      case "create":
        return this.createPlain(rest);
      case "run":
        return this.run(rest, request, invocation);
      default:
        return this.unsupportedAnswer(request.args);
    }
  }

  private image(args: string[]): Answer | Promise<Answer> {
    const [sub, ...rest] = args;
    if (sub === "inspect") return this.inspectImages(rest);
    if (sub === "pull") return this.pull(rest);
    if (sub === "ls") return { code: 0, stdout: "" };
    if (sub === "rm") return { code: 0, stdout: "" };
    return this.unsupportedAnswer(["image", ...args]);
  }

  private liveState(container: ContainerRecord): ContainerRecord {
    if (
      container.service &&
      ROLE_SERVICES.has(container.service) &&
      container.State.Status !== "exited" &&
      container.State.Status !== "created"
    ) {
      const state = this.hooks.roleState(container.service);
      const running = state !== "exited";
      container.State.Running = running;
      container.State.Status = running ? "running" : "restarting";
      if (container.State.Health && container.State.Health.Status !== "unhealthy")
        container.State.Health.Status = state === "running" ? "healthy" : "starting";
    }
    return container;
  }

  private findContainer(reference: string): ContainerRecord | undefined {
    const direct = this.containers.get(reference);
    if (direct) return this.liveState(direct);
    for (const container of this.containers.values()) {
      if (
        container.Name === `/${reference}` ||
        container.Name === reference ||
        (reference.length >= 12 && container.Id.startsWith(reference))
      )
        return this.liveState(container);
    }
    return undefined;
  }

  private filterContainers(args: string[]): ContainerRecord[] {
    const all = args.includes("-a") || args.includes("--all");
    const filters = flagValues(args, "--filter").concat(flagValues(args, "-f"));
    return [...this.containers.values()]
      .map((container) => this.liveState(container))
      .filter((container) => all || container.State.Running)
      .filter((container) =>
        filters.every((filter) => {
          const [key, ...value] = filter.split("=");
          const expected = value.join("=");
          if (key === "label") {
            const eq = expected.indexOf("=");
            const actual = container.Config.Labels[eq < 0 ? expected : expected.slice(0, eq)];
            return eq < 0 ? actual !== undefined : actual === expected.slice(eq + 1);
          }
          if (key === "name") return container.Name.replace(/^\//, "").includes(expected);
          if (key === "id") return container.Id.startsWith(expected);
          if (key === "status") return container.State.Status === expected;
          if (key === "ancestor")
            return container.Config.Image === expected || container.Image === expected;
          throw new Error(`Unsupported container filter ${filter}`);
        }),
      );
  }

  private list(args: string[]): Answer {
    const containers = this.filterContainers(args);
    const quiet = args.includes("-q") || args.includes("--quiet");
    const truncate = !args.includes("--no-trunc");
    const format = flagValue(args, "--format");
    if (quiet)
      return {
        code: 0,
        stdout: containers.map((c) => `${truncate ? c.Id.slice(0, 12) : c.Id}\n`).join(""),
      };
    const rows = containers.map((c) => ({
      ID: truncate ? c.Id.slice(0, 12) : c.Id,
      Names: c.Name.replace(/^\//, ""),
      Image: c.Config.Image,
      State: c.State.Status,
      Status: c.State.Running ? "Up 1 minute" : "Exited (0) 1 minute ago",
      Labels: Object.entries(c.Config.Labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(","),
      CreatedAt: c.Created,
      // Docker's `.Label "name"`: one label's value, empty when it is absent.
      // `{{json .}}` leaves the method out, as Docker's own JSON has no such field.
      Label: (name: unknown) => c.Config.Labels[String(name)] ?? "",
    }));
    if (!format || format === "json" || format === "{{json .}}")
      return { code: 0, stdout: rows.map((row) => `${JSON.stringify(row)}\n`).join("") };
    return { code: 0, stdout: rows.map((row) => `${renderGoTemplate(format, row)}\n`).join("") };
  }

  /**
   * `docker container inspect` as Docker answers it: every container it can
   * render is printed, and the call exits 1, naming each id that no longer
   * exists and each container the template fails for. Docker renders a
   * template against its typed container first and, when that fails, against
   * the raw JSON with a missing key as an error. The typed form names the id
   * `ID`, so a template naming `.Id` always takes the raw pass.
   */
  private inspectContainers(args: string[]): Answer {
    const format = flagValue(args, "--format") ?? flagValue(args, "-f");
    const ids = positional(args, ["--format", "-f", "--type"]);
    // A format outside the modelled subset still fails loudly.
    if (format) parseGoTemplate(format);
    const missingKeyFails = format !== undefined && /\.Id\b/.test(format);
    const printed: string[] = [];
    const found: unknown[] = [];
    const errors: string[] = [];
    for (const id of ids) {
      const container = this.findContainer(id);
      if (!container) {
        errors.push(`Error response from daemon: No such container: ${id}\n`);
        continue;
      }
      const visible = publicContainer(container);
      if (!format) {
        found.push(visible);
        continue;
      }
      try {
        printed.push(`${renderGoTemplate(format, visible, { missingKeyFails })}\n`);
      } catch (error) {
        errors.push(
          `template parsing error: template: :1: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
    const stdout = format ? printed.join("") : `${JSON.stringify(found, null, 4)}\n`;
    return errors.length > 0 ? { code: 1, stdout, stderr: errors.join("") } : { code: 0, stdout };
  }

  private inspectAny(args: string[]): Answer {
    const type = flagValue(args, "--type");
    if (type === "image") return this.inspectImages(args);
    const ids = positional(args, ["--format", "-f", "--type"]);
    if (type !== "container" && ids.every((id) => this.resolveImage(id)))
      return this.inspectImages(args);
    return this.inspectContainers(args);
  }

  private renderObjects(objects: unknown[], format?: string): Answer {
    if (!format) return { code: 0, stdout: `${JSON.stringify(objects, null, 4)}\n` };
    return {
      code: 0,
      stdout: objects.map((value) => `${renderGoTemplate(format, value)}\n`).join(""),
    };
  }

  private resolveImage(reference: string): ImageRecord | undefined {
    const id =
      this.references.get(reference) ?? (this.images.has(reference) ? reference : undefined);
    if (!id) return undefined;
    const record = this.images.get(id);
    if (!record) return undefined;
    // Only images present locally answer an inspect.
    return this.references.has(reference) || record.RepoTags.length || record.RepoDigests.length
      ? record
      : undefined;
  }

  private inspectImages(args: string[]): Answer {
    const format = flagValue(args, "--format") ?? flagValue(args, "-f");
    const references = positional(args, ["--format", "-f", "--type"]);
    const found: unknown[] = [];
    const errors: string[] = [];
    for (const reference of references) {
      const image = this.resolveImage(reference);
      if (!image) {
        errors.push(`Error: No such image: ${reference}\n`);
        continue;
      }
      found.push({
        Id: image.Id,
        RepoTags: image.RepoTags,
        RepoDigests: image.RepoDigests,
        Os: "linux",
        Architecture: "amd64",
        Config: { Labels: image.Labels },
      });
    }
    return {
      ...this.renderObjects(found, format),
      code: errors.length ? 1 : 0,
      ...(errors.length ? { stderr: errors.join("") } : {}),
    };
  }

  private manifestInspect(args: string[]): Answer {
    const reference = positional(args, ["--insecure"]).at(-1) ?? "";
    if (this.registryDown)
      return {
        code: 1,
        stderr: `Get "https://${reference.split("/")[0]}/v2/": dial tcp: connection refused\n`,
      };
    const entry = this.registry.get(reference);
    if (!entry) return { code: 1, stderr: `no such manifest: ${reference}\n` };
    return {
      code: 0,
      stdout: JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: entry.imageId,
          size: 1024,
        },
        layers: [
          {
            mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
            digest: `sha256:${hex(`layer:${entry.imageId}`)}`,
            size: 4096,
          },
        ],
      }),
    };
  }

  private localize(reference: string, entry: { imageId: string; digest: string }) {
    const image = this.images.get(entry.imageId);
    if (!image) throw new Error(`Registry image ${entry.imageId} is unknown`);
    const { repository, tag } = parseReference(reference);
    const byDigest = `${repository}@${entry.digest}`;
    this.references.set(reference, entry.imageId);
    this.references.set(byDigest, entry.imageId);
    this.references.set(entry.imageId, entry.imageId);
    if (!image.RepoDigests.includes(byDigest)) image.RepoDigests.push(byDigest);
    if (tag && !image.RepoTags.includes(`${repository}:${tag}`)) {
      for (const other of this.images.values())
        other.RepoTags = other.RepoTags.filter((value) => value !== `${repository}:${tag}`);
      image.RepoTags.push(`${repository}:${tag}`);
    }
  }

  private pull(args: string[]): Answer {
    const reference = positional(args, ["--platform", "-q", "--quiet"]).at(-1) ?? "";
    if (this.registryDown)
      return {
        code: 1,
        stderr: `Error response from daemon: Get "https://${reference.split("/")[0]}/v2/": dial tcp: connection refused\n`,
      };
    const entry = this.registry.get(reference);
    if (!entry)
      return { code: 1, stderr: `Error response from daemon: manifest unknown: ${reference}\n` };
    this.localize(reference, entry);
    const { tag } = parseReference(reference);
    return {
      code: 0,
      stdout: `${tag ?? "digest"}: Pulling from ${parseReference(reference).repository}\nDigest: ${entry.digest}\nStatus: Downloaded newer image for ${reference}\n${reference}\n`,
    };
  }

  private newContainer(input: {
    name: string;
    imageId: string;
    imageReference: string;
    labels: Record<string, string>;
    env: string[];
    user?: string;
    groups?: string[] | null;
    mounts?: ContainerRecord["Mounts"];
    cmd?: string[];
    service?: string;
    memory?: number;
    nanoCpus?: number;
  }): ContainerRecord {
    const image = this.images.get(input.imageId);
    const id = hex(`container:${input.name}:${randomBytes(8).toString("hex")}`);
    const container: ContainerRecord = {
      Id: id,
      Name: `/${input.name}`,
      Created: now(),
      Image: input.imageId,
      RestartCount: 0,
      Config: {
        Image: input.imageReference,
        Labels: { ...(image?.Labels ?? {}), ...input.labels },
        Env: input.env,
        User: input.user ?? "",
        Hostname: id.slice(0, 12),
        Cmd: input.cmd ?? [],
        Entrypoint: null,
      },
      State: {
        Status: "created",
        Running: false,
        Pid: 0,
        ExitCode: 0,
        StartedAt: "0001-01-01T00:00:00Z",
        FinishedAt: "0001-01-01T00:00:00Z",
        ...(image?.healthcheck ? { Health: { Status: "starting" } } : {}),
      },
      HostConfig: {
        Memory: input.memory ?? 0,
        NanoCpus: input.nanoCpus ?? 0,
        GroupAdd: input.groups ?? null,
        RestartPolicy: { Name: "unless-stopped" },
      },
      Mounts: input.mounts ?? [],
      ...(input.service ? { service: input.service } : {}),
    };
    this.containers.set(id, container);
    return container;
  }

  private markRunning(container: ContainerRecord) {
    container.State.Status = "running";
    container.State.Running = true;
    container.State.Pid = 1000 + (this.sequence % 50000);
    container.State.StartedAt = now();
    if (container.State.Health) {
      const unhealthy =
        (container.service && this.unhealthyServices.has(container.service)) ||
        [...this.unhealthyWhen].some((accepts) => accepts(container));
      container.State.Health.Status = unhealthy ? "unhealthy" : "healthy";
      const delay = container.service ? this.probeFailures.get(container.service) : undefined;
      if (!unhealthy && container.service && delay !== undefined) {
        this.probeFailures.delete(container.service);
        this.failProbeLater(container, delay);
      }
    }
  }

  /** Records a failed probe in the container's health log once `delayMs` passed;
   * its status stays healthy, as one failure under Docker's retries leaves it. */
  private failProbeLater(container: ContainerRecord, delayMs: number) {
    const timer = setTimeout(() => {
      this.probeTimers.delete(timer);
      const health = container.State.Health;
      if (!health || !container.State.Running) return;
      const start = new Date();
      health.Log = [
        ...(health.Log ?? []),
        {
          Start: start.toISOString(),
          End: new Date(start.getTime() + 50).toISOString(),
          ExitCode: 1,
          Output: "crash-point engine: injected probe failure\n",
        },
      ];
    }, delayMs);
    timer.unref();
    this.probeTimers.add(timer);
  }

  private markExited(container: ContainerRecord, code = 0) {
    container.State.Status = "exited";
    container.State.Running = false;
    container.State.Pid = 0;
    container.State.ExitCode = code;
    container.State.FinishedAt = now();
  }

  private createPlain(args: string[]): Answer {
    const image = positional(args, ["--name", "--label", "--entrypoint", "--pull"])[0] ?? "";
    const record = this.resolveImage(image);
    if (!record)
      return { code: 1, stderr: `Error response from daemon: No such image: ${image}\n` };
    const container = this.newContainer({
      name: flagValue(args, "--name") ?? `crash_${randomBytes(4).toString("hex")}`,
      imageId: record.Id,
      imageReference: image,
      labels: {},
      env: [],
    });
    return { code: 0, stdout: `${container.Id}\n` };
  }

  private copy(args: string[]): Answer {
    const [from, to] = positional(args, ["-a", "-L"]);
    if (!from || !to) return this.unsupportedAnswer(["cp", ...args]);
    const separator = from.indexOf(":");
    const container = this.findContainer(from.slice(0, separator));
    if (!container) return { code: 1, stderr: `Error: No such container:path: ${from}\n` };
    const bytes = this.images.get(container.Image)?.files[from.slice(separator + 1)];
    if (bytes === undefined)
      return {
        code: 1,
        stderr: `Error: Could not find the file ${from.slice(separator + 1)} in container\n`,
      };
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, bytes, { mode: 0o600 });
    return { code: 0, stdout: "" };
  }

  private async remove(args: string[]): Promise<Answer> {
    const ids = positional(args, []).filter((value) => !value.startsWith("-"));
    for (const id of ids) {
      const container = this.findContainer(id);
      if (!container) {
        if (args.includes("-f") || args.includes("--force")) continue;
        return { code: 1, stderr: `Error response from daemon: No such container: ${id}\n` };
      }
      if (container.service && ROLE_SERVICES.has(container.service))
        await this.hooks.stopRole(container.service);
      // Removing a container ends what still runs in it.
      const running = this.processes.get(container.Id);
      if (running) {
        running.kill("SIGKILL");
        await running.done;
      }
      this.containers.delete(container.Id);
    }
    return { code: 0, stdout: `${ids.join("\n")}\n` };
  }

  /**
   * `stop` and `kill`, as Docker does them. A container `docker run` started
   * runs its command until that ends: `stop` sends SIGTERM, waits the grace
   * period (`-t`, ten seconds by default) and then sends SIGKILL; `kill`
   * sends its signal (SIGKILL by default). The container exits with the
   * command's own code. A role service's process is stopped by the host.
   */
  private async stopContainers(args: string[], mode: "stop" | "kill"): Promise<Answer> {
    const ids = positional(args, ["-t", "--time", "-s", "--signal"]);
    const signal = processSignal(flagValue(args, "-s") ?? flagValue(args, "--signal") ?? "KILL");
    if (mode === "kill" && !signal) return this.unsupportedAnswer([mode, ...args]);
    const graceMs = Number(flagValue(args, "-t") ?? flagValue(args, "--time") ?? 10) * 1000;
    for (const id of ids) {
      const container = this.findContainer(id);
      if (!container)
        return { code: 1, stderr: `Error response from daemon: No such container: ${id}\n` };
      const running = this.processes.get(container.Id);
      if (running) {
        if (mode === "kill") {
          running.kill(signal ?? "SIGKILL");
          if (signal === "SIGKILL") await running.done;
        } else await this.stopProcess(running, graceMs);
        continue;
      }
      if (container.service && ROLE_SERVICES.has(container.service))
        await this.hooks.stopRole(container.service);
      this.markExited(container, 0);
    }
    return { code: 0, stdout: `${ids.join("\n")}\n` };
  }

  /** SIGTERM, then SIGKILL once the grace period passed; resolves once the command ended. */
  private async stopProcess(running: RunningProcess, graceMs: number): Promise<void> {
    running.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([
      running.done.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (ended) return;
    running.kill("SIGKILL");
    await running.done;
  }

  /** What `docker run` started and has not ended, by container id. */
  private readonly processes = new Map<string, RunningProcess>();

  private async startContainers(args: string[]): Promise<Answer> {
    const ids = positional(args, ["-a"]);
    for (const id of ids) {
      const container = this.findContainer(id);
      if (!container)
        return { code: 1, stderr: `Error response from daemon: No such container: ${id}\n` };
      this.markRunning(container);
      if (container.service && ROLE_SERVICES.has(container.service))
        await this.hooks.startRole(container.service, container);
    }
    return { code: 0, stdout: `${ids.join("\n")}\n` };
  }

  private async wait(args: string[]): Promise<Answer> {
    const ids = positional(args, []);
    const codes: number[] = [];
    for (const id of ids) {
      const container = this.findContainer(id);
      if (!container)
        return { code: 1, stderr: `Error response from daemon: No such container: ${id}\n` };
      const helper = this.helpers.get(container.Id);
      if (helper) await helper;
      codes.push(container.State.ExitCode);
    }
    return { code: 0, stdout: codes.map((code) => `${code}\n`).join("") };
  }

  private readonly helpers = new Map<string, Promise<number>>();

  private run(args: string[], request: Request, invocation?: Invocation): Answer | Promise<Answer> {
    const valueFlags = [
      "--name",
      "--label",
      "--user",
      "-u",
      "--group-add",
      "--env",
      "-e",
      "--volume",
      "-v",
      "--mount",
      "--entrypoint",
      "--workdir",
      "-w",
      "--network",
      "--restart",
      "--memory",
      "--cpus",
      "--pull",
      "--log-driver",
      "--log-opt",
      "--stop-timeout",
      "--security-opt",
      "--cap-drop",
      "--cap-add",
      "--tmpfs",
      "--hostname",
      "--pids-limit",
      "--ulimit",
    ];
    const booleanFlags = new Set([
      "-d",
      "--detach",
      "--rm",
      "--init",
      "--read-only",
      "-i",
      "-t",
      "--interactive",
      "--tty",
      "--privileged",
    ]);
    let index = 0;
    const values: Record<string, string[]> = {};
    const detached = args.includes("-d") || args.includes("--detach");
    const removeAfter = args.includes("--rm");
    const add = (flag: string, value: string) => {
      values[flag] = [...(values[flag] ?? []), value];
    };
    while (index < args.length) {
      const arg = itemAt(args, index);
      if (!arg.startsWith("-")) break;
      if (booleanFlags.has(arg)) {
        index++;
        continue;
      }
      const eq = arg.indexOf("=");
      if (eq > 0 && valueFlags.includes(arg.slice(0, eq))) {
        add(arg.slice(0, eq), arg.slice(eq + 1));
        index++;
        continue;
      }
      const value = args[index + 1];
      if (!valueFlags.includes(arg) || value === undefined)
        return this.unsupportedAnswer(["run", ...args]);
      add(arg, value);
      index += 2;
    }
    const imageReference = args[index];
    if (imageReference === undefined) return this.unsupportedAnswer(["run", ...args]);
    const cmd = args.slice(index + 1);
    // `docker run` pulls a missing image first, as `--pull missing` does.
    if (
      !this.resolveImage(imageReference) &&
      values["--pull"]?.[0] !== "never" &&
      !this.registryDown
    ) {
      const entry = this.registry.get(imageReference);
      if (entry) this.localize(imageReference, entry);
    }
    const image = this.resolveImage(imageReference);
    if (!image) return { code: 125, stderr: `Unable to find image '${imageReference}' locally\n` };
    const name = values["--name"]?.[0] ?? `crash_${randomBytes(4).toString("hex")}`;
    if ([...this.containers.values()].some((c) => c.Name === `/${name}`))
      return {
        code: 125,
        stderr: `docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.\n`,
      };
    const labels = Object.fromEntries(
      (values["--label"] ?? []).map((label) => {
        const eq = label.indexOf("=");
        return eq < 0 ? [label, ""] : [label.slice(0, eq), label.slice(eq + 1)];
      }),
    );
    const mounts: ContainerRecord["Mounts"] = [];
    for (const volume of [...(values["--volume"] ?? []), ...(values["-v"] ?? [])]) {
      const [source, destination, mode] = volume.split(":");
      if (source === undefined || destination === undefined)
        return this.unsupportedAnswer(["run", ...args]);
      mounts.push({
        Type: "bind",
        Source: source,
        Destination: destination,
        RW: mode !== "ro",
        Mode: mode ?? "",
      });
    }
    for (const mount of values["--mount"] ?? []) {
      const fields = Object.fromEntries(
        mount.split(",").map((part) => {
          const eq = part.indexOf("=");
          return eq < 0 ? [part, "true"] : [part.slice(0, eq), part.slice(eq + 1)];
        }),
      );
      mounts.push({
        Type: fields.type ?? "bind",
        Source: fields.source ?? fields.src ?? "",
        Destination: fields.target ?? fields.destination ?? fields.dst ?? "",
        RW: !(fields.readonly === "true" || fields.ro === "true" || fields.readonly === "1"),
        Mode: "",
      });
    }
    const duplicate = duplicateMountPoint(mounts);
    if (duplicate)
      return {
        code: 125,
        stderr: `docker: Error response from daemon: Duplicate mount point: ${duplicate}\n\nRun 'docker run --help' for more information\n`,
      };
    const env = [...(values["--env"] ?? []), ...(values["-e"] ?? [])];
    const container = this.newContainer({
      name,
      imageId: image.Id,
      imageReference,
      labels,
      env,
      user: values["--user"]?.[0] ?? values["-u"]?.[0],
      groups: values["--group-add"] ?? null,
      mounts,
      cmd,
    });
    if (values["--entrypoint"]?.[0]) container.Config.Entrypoint = [values["--entrypoint"][0]];
    const workdir = values["--workdir"]?.[0] ?? values["-w"]?.[0];
    if (workdir !== undefined) container.Config.WorkingDir = workdir;
    if (invocation) invocation.containerId = container.Id;
    this.markRunning(container);
    const { exited, kill } = this.hooks.runContainer(container, request);
    const finished = exited.then((result) => {
      this.processes.delete(container.Id);
      this.markExited(container, result.code);
      return result;
    });
    this.processes.set(container.Id, { kill, done: finished });
    this.helpers.set(
      container.Id,
      finished.then((result) => result.code),
    );
    if (detached) return { code: 0, stdout: `${container.Id}\n` };
    return finished.then((result) => {
      if (removeAfter) this.containers.delete(container.Id);
      return result;
    });
  }

  private async compose(args: string[], request: Request): Promise<Answer> {
    const global: string[] = [];
    let index = 0;
    const globalValue = new Set([
      "-p",
      "--project-name",
      "-f",
      "--file",
      "--project-directory",
      "--env-file",
      "--profile",
      "--ansi",
      "--progress",
      "--parallel",
    ]);
    for (let arg = args[index]; arg?.startsWith("-"); arg = args[index]) {
      const value = args[index + 1];
      if (globalValue.has(arg) && value !== undefined) {
        global.push(arg, value);
        index += 2;
      } else if (arg.includes("=") && globalValue.has(arg.slice(0, arg.indexOf("=")))) {
        global.push(arg);
        index++;
      } else if (arg === "--dry-run" || arg === "--compatibility") {
        global.push(arg);
        index++;
      } else return this.unsupportedAnswer(["compose", ...args]);
    }
    const sub = args[index];
    const rest = args.slice(index + 1);
    if (sub === "config") return this.realCompose([...global, "config", ...rest], request);
    if (sub === "version") {
      const prefix = rest.includes("--short") ? "" : "Docker Compose version v";
      return { code: 0, stdout: `${prefix}${COMPOSE_VERSION}\n` };
    }
    if (sub === "exec") return this.composeExec(global, rest, request);
    // A one-off container runs for as long as its command does; it holds up
    // no other caller's Compose command meanwhile.
    if (sub === "run") return this.composeRun(global, rest, request);
    // Mutating compose commands of different callers never interleave, as in
    // Docker where each container operation is atomic on the daemon.
    const run = async () => {
      switch (sub) {
        case "up":
        case "create":
          return this.composeUp(global, rest, request, sub === "create");
        case "ps":
          return this.composePs(global, rest, request);
        case "stop":
        case "kill":
          return this.composeStop(global, rest, request);
        case "start":
          return this.composeStart(global, rest, request);
        case "restart":
          await this.composeStop(global, rest, request);
          return this.composeStart(global, rest, request);
        case "rm":
        case "down":
          return this.composeRemove(global, rest, request);
        case "pull":
          return this.composePull(global, rest, request);
        default:
          return this.unsupportedAnswer(["compose", ...args]);
      }
    };
    const result = this.composeQueue.then(run, run);
    this.composeQueue = result.catch(() => undefined);
    return result;
  }

  /**
   * `docker compose run` of a one-off container of a service, as the release
   * helper runs the API's migration: the container carries the service's
   * Compose labels with `oneoff=True` and the `--label` values, runs its
   * command through the host's `runOneOff`, and is removed afterwards with
   * `--rm`. `docker stop` ends the command as it ends a `docker run`'s.
   */
  private async composeRun(global: string[], args: string[], request: Request): Promise<Answer> {
    const unsupported = () => this.unsupportedAnswer(["compose", ...global, "run", ...args]);
    const booleanFlags = new Set(["--rm", "-T", "--no-TTY", "--no-deps"]);
    const valueFlags = new Set(["--pull", "--label", "-l", "--name"]);
    const labels: Record<string, string> = {};
    let remove = false;
    let pullNever = false;
    let name: string | undefined;
    let index = 0;
    for (let arg = args[index]; arg?.startsWith("-"); arg = args[index]) {
      const value = args[index + 1];
      if (booleanFlags.has(arg)) {
        remove ||= arg === "--rm";
        index++;
      } else if (valueFlags.has(arg) && value !== undefined) {
        if (arg === "--label" || arg === "-l") {
          const eq = value.indexOf("=");
          labels[eq < 0 ? value : value.slice(0, eq)] = eq < 0 ? "" : value.slice(eq + 1);
        } else if (arg === "--pull") pullNever = value === "never";
        else name = value;
        index += 2;
      } else return unsupported();
    }
    const [service, ...command] = args.slice(index);
    if (!service || command.length === 0 || !this.hooks.runOneOff) return unsupported();
    const { model, files, directory, project } = await this.composeModel(global, request);
    const spec = model.services[service];
    if (!spec) return { code: 1, stderr: `no such service: ${service}\n` };
    let imageId = this.references.get(spec.image);
    if (!imageId) {
      const refusesPull = pullNever || spec.pull_policy === "never";
      const entry = !refusesPull && !this.registryDown ? this.registry.get(spec.image) : undefined;
      if (!entry)
        return { code: 1, stderr: `Error response from daemon: No such image: ${spec.image}\n` };
      this.localize(spec.image, entry);
      imageId = entry.imageId;
    }
    // No `service` field: a one-off container runs no role process.
    const container = this.newContainer({
      name: name ?? `${project}-${service}-run-${randomBytes(6).toString("hex")}`,
      imageId,
      imageReference: spec.image,
      labels: {
        ...(spec.labels ?? {}),
        "com.docker.compose.project": project,
        "com.docker.compose.service": service,
        "com.docker.compose.container-number": "1",
        "com.docker.compose.oneoff": "True",
        "com.docker.compose.project.working_dir": directory,
        "com.docker.compose.project.config_files": files.join(","),
        "com.docker.compose.image": imageId,
        "com.docker.compose.version": COMPOSE_VERSION,
        ...labels,
      },
      env: Object.entries(spec.environment ?? {}).map(([key, value]) =>
        value === null ? key : `${key}=${value}`,
      ),
      user: spec.user,
      groups: spec.group_add ?? null,
      mounts: this.composeMounts(model, project, spec),
      cmd: command,
    });
    delete container.State.Health;
    this.markRunning(container);
    const { exited, kill } = this.hooks.runOneOff(container, request);
    const finished = exited.then((result) => {
      this.processes.delete(container.Id);
      this.markExited(container, result.code);
      return result;
    });
    this.processes.set(container.Id, { kill, done: finished });
    this.helpers.set(
      container.Id,
      finished.then((result) => result.code),
    );
    const result = await finished;
    if (remove) this.containers.delete(container.Id);
    return result;
  }

  /**
   * `compose exec` into the running PostgreSQL service, the only service a
   * role execs into. Ordinary queries are read-only. Complete, validated host
   * fence commands run in their own session. Dumps and restores are
   * modelled on the migration ledger alone: the dump holds the ledger's rows
   * and the restore's swap puts them back, which is what the database
   * fingerprint reads. Any other service or command is refused as unsupported.
   */
  private async composeExec(global: string[], args: string[], request: Request): Promise<Answer> {
    const unsupported = () => this.unsupportedAnswer(["compose", ...global, "exec", ...args]);
    const booleanFlags = new Set(["-T", "--no-TTY", "--privileged"]);
    const valueFlags = new Set(["-e", "--env", "-u", "--user", "-w", "--workdir", "--index"]);
    const env: Record<string, string> = {};
    let index = 0;
    for (let arg = args[index]; arg?.startsWith("-"); arg = args[index]) {
      const value = args[index + 1];
      if (booleanFlags.has(arg)) index++;
      else if (valueFlags.has(arg) && value !== undefined) {
        if (arg === "-e" || arg === "--env") {
          const eq = value.indexOf("=");
          const name = eq < 0 ? value : value.slice(0, eq);
          const given = eq < 0 ? request.env[name] : value.slice(eq + 1);
          if (given !== undefined) env[name] = given;
        }
        index += 2;
      } else return unsupported();
    }
    const [service, ...command] = args.slice(index);
    const known = ["psql", "pg_isready", "pg_restore", "dropdb", "createdb", "bash"];
    if (service !== DATABASE_SERVICE || !known.includes(command[0] ?? "")) return unsupported();
    const project = flagValuesFrom(global, ["-p", "--project-name"])[0] ?? PROJECT;
    if (!this.composeContainers(project, service).some((container) => container.State.Running))
      return { code: 1, stderr: `service "${service}" is not running\n` };
    const stdin = request.stdin ? Buffer.from(request.stdin, "base64").toString("utf8") : "";
    const rest = command.slice(1);
    switch (command[0]) {
      case "psql": {
        if (rest.includes("-w")) {
          if (
            stdin ||
            !this.hooks.runReleaseFence ||
            !["launcher", "host-cli"].includes(request.caller)
          )
            return unsupported();
          const fence = releaseFenceCommand(rest);
          if (!fence) return unsupported();
          try {
            return { code: 0, stdout: `${await this.hooks.runReleaseFence(fence.statements)}\n` };
          } catch (error) {
            return {
              code: 1,
              stderr: `ERROR:  ${error instanceof Error ? error.message : String(error)}\n`,
            };
          }
        }
        return this.psql(rest, env, stdin, () => unsupported());
      }
      case "pg_isready":
        return { code: 0, stdout: "/var/run/postgresql:5432 - accepting connections\n" };
      case "pg_restore":
        return this.restoreListing(rest, stdin, () => unsupported());
      case "dropdb":
      case "createdb": {
        // Only a restore's scratch database and the database it replaced.
        const database = positional(rest, ["-U", "--username"]).at(-1) ?? "";
        if (!/^[a-z0-9_]+__(restore|previous)$/.test(database)) return unsupported();
        // A dropped or new database holds no marker.
        this.replayMarkers.delete(database);
        return { code: 0, stdout: "" };
      }
      default:
        return this.dump(rest, () => unsupported());
    }
  }

  /** A backup's `pg_dump`, run by its supervisor script, which reports
   * `<token> DONE <status>` on stderr: the archive of the host's ledger. */
  private async dump(args: string[], unsupported: () => Answer): Promise<Answer> {
    const [option, , program, token, dumper, ...dumpArgs] = args;
    if (
      option !== "-c" ||
      program !== "openmapx-backup-pg-dump" ||
      !token ||
      dumper !== "pg_dump" ||
      !dumpArgs.includes("--format=custom") ||
      !this.hooks.dumpDatabase
    )
      return unsupported();
    try {
      return { code: 0, stdout: await this.hooks.dumpDatabase(), stderr: `\n${token} DONE 0\n` };
    } catch (error) {
      return {
        code: 1,
        stderr: `pg_dump: error: ${error instanceof Error ? error.message : String(error)}\n${token} DONE 1\n`,
      };
    }
  }

  /** `pg_restore --list` of an archive on stdin: an archive of the ledger has
   * no entries to list. The restore's swap later puts it in place. */
  private restoreListing(args: string[], stdin: string, unsupported: () => Answer): Answer {
    if (!args.includes("--list") || !args.some((arg) => arg.startsWith("--section=")))
      return unsupported();
    if (!stdin.startsWith(DUMP_MARKER))
      return {
        code: 1,
        stderr: "pg_restore: error: input file does not appear to be a valid archive\n",
      };
    this.restoreArchive = stdin;
    return { code: 0, stdout: "" };
  }

  /** A script `psql` reads on stdin, as a restore sends them: the swap of the
   * restored database puts the listed archive in place, with the replay
   * marker the restore set in the scratch database, and the restore's final
   * transaction deletes that marker when it is the one the restore read.
   * Giving the scratch database the live one's settings, closing restored
   * jobs and revoking access to the replaced database change nothing the
   * ledger holds. */
  private async psqlScript(
    script: string,
    database: string | undefined,
    unsupported: () => Answer,
  ): Promise<Answer> {
    const swapped = script.includes("RENAME TO")
      ? /'([a-z0-9_]+)__restore'/.exec(script)?.[1]
      : undefined;
    if (swapped !== undefined) {
      const archive = this.restoreArchive;
      this.restoreArchive = undefined;
      if (!archive || !this.hooks.restoreDatabase)
        return { code: 1, stderr: "ERROR:  the restored database does not exist\n" };
      try {
        await this.hooks.restoreDatabase(archive);
      } catch (error) {
        return {
          code: 1,
          stderr: `ERROR:  ${error instanceof Error ? error.message : String(error)}\n`,
        };
      }
      const move = (from: string, to: string) => {
        const marker = this.replayMarkers.get(from);
        this.replayMarkers.delete(from);
        if (marker) this.replayMarkers.set(to, marker);
        else this.replayMarkers.delete(to);
      };
      move(swapped, `${swapped}__previous`);
      move(`${swapped}__restore`, swapped);
      return { code: 0, stdout: "" };
    }
    if (/^INSERT INTO restore_replay_pending /m.test(script)) {
      const [backup] = psqlBindArguments(script);
      if (backup === undefined || database === undefined || !/^[a-z0-9_]+__restore$/.test(database))
        return unsupported();
      this.replayMarkers.set(database, {
        backup,
        restoredAt: new Date().toISOString().replace(/Z$/, "000Z"),
      });
      return { code: 0, stdout: "INSERT 0 1\n" };
    }
    if (/^DELETE FROM restore_replay_pending /m.test(script)) {
      const [restoredAt] = psqlBindArguments(script);
      const marker = database === undefined ? undefined : this.replayMarkers.get(database);
      if (restoredAt === undefined || database === undefined || marker?.restoredAt !== restoredAt)
        return {
          code: 3,
          stderr: "ERROR:  the replay marker changed during replay\n",
        };
      this.replayMarkers.delete(database);
      return { code: 0, stdout: "" };
    }
    const settings = script
      .split("\n")
      .filter(Boolean)
      .every((line) =>
        /^(ALTER DATABASE \S+ OWNER TO |REVOKE ALL ON DATABASE |GRANT .+ ON DATABASE )/.test(line),
      );
    if (
      settings ||
      script.includes("REVOKE CONNECT, TEMPORARY ON DATABASE") ||
      /^UPDATE admin_job$/m.test(script)
    )
      return { code: 0, stdout: "" };
    return unsupported();
  }

  /** `psql` with one `-c` statement, unaligned and without headers (`-At`),
   * or with a script on stdin. */
  private async psql(
    args: string[],
    env: Record<string, string>,
    stdin: string,
    unsupported: () => Answer,
  ): Promise<Answer> {
    let sql: string | undefined;
    let database: string | undefined;
    let separator = "|";
    let unaligned = false;
    let tuplesOnly = false;
    for (let index = 0; index < args.length; index++) {
      let arg = itemAt(args, index);
      const value = args[index + 1];
      if (/^-[AtXq]+c?$/.test(arg)) {
        unaligned ||= arg.includes("A");
        tuplesOnly ||= arg.includes("t");
        if (!arg.endsWith("c")) continue;
        arg = "-c";
      }
      if (arg === "--no-align" || arg === "--tuples-only" || arg === "--single-transaction") {
        unaligned ||= arg === "--no-align";
        tuplesOnly ||= arg === "--tuples-only";
        continue;
      }
      if (value === undefined) return unsupported();
      if (arg === "-c" || arg === "--command") {
        if (sql !== undefined) return unsupported();
        sql = value;
      } else if (arg === "-F" || arg === "--field-separator") separator = value;
      else if (arg === "-v" || arg === "--set") {
        if (value !== "ON_ERROR_STOP=1") return unsupported();
      } else if (arg === "-d" || arg === "--dbname") database = value;
      else if (!["-U", "--username"].includes(arg)) return unsupported();
      index++;
    }
    if (sql === undefined && stdin) return this.psqlScript(stdin, database, unsupported);
    if (sql === undefined || !unaligned || !tuplesOnly) return unsupported();
    // A restore's read of its replay marker, which only the engine's swap brings in.
    if (/\bFROM restore_replay_pending\b/.test(sql) && !sql.includes("to_regclass")) {
      const marker = database === undefined ? undefined : this.replayMarkers.get(database);
      return {
        code: 0,
        stdout: marker
          ? `${JSON.stringify({ backup: marker.backup, restoredAt: marker.restoredAt })}\n`
          : "",
      };
    }
    try {
      const rows = await this.hooks.queryDatabase(sql, {
        ...(env.PGTZ ? { timeZone: env.PGTZ } : {}),
      });
      return {
        code: 0,
        stdout: rows.map((row) => `${row.map((value) => value ?? "").join(separator)}\n`).join(""),
      };
    } catch (error) {
      return {
        code: 1,
        stderr: `ERROR:  ${error instanceof Error ? error.message : String(error)}\n`,
      };
    }
  }

  private realCompose(args: string[], request: Request): Promise<Answer> {
    return new Promise((resolve) => {
      execFile(
        this.hooks.realDocker,
        ["compose", ...args],
        {
          cwd: request.cwd,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? "/tmp",
            ...request.env,
          },
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          resolve({ code, stdout, stderr });
        },
      );
    });
  }

  private async composeModel(global: string[], request: Request) {
    const config = await this.realCompose([...global, "config", "--format", "json"], request);
    if (config.code !== 0) throw new Error(config.stderr ?? "compose config failed");
    const hashes = await this.realCompose([...global, "config", "--hash", "*"], request);
    if (hashes.code !== 0) throw new Error(hashes.stderr ?? "compose config --hash failed");
    const model = JSON.parse(config.stdout ?? "{}") as ComposeModel;
    const hash = new Map(
      (hashes.stdout ?? "")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [service, value] = line.trim().split(/\s+/);
          if (!service || !value) throw new Error(`Unexpected compose hash line: ${line}`);
          return [service, value];
        }),
    );
    const files = flagValuesFrom(global, ["-f", "--file"]);
    const directory =
      flagValuesFrom(global, ["--project-directory"])[0] ??
      (files[0] ? dirname(files[0]) : request.cwd);
    return {
      model,
      hash,
      files,
      directory,
      project: flagValuesFrom(global, ["-p", "--project-name"])[0] ?? model.name ?? PROJECT,
    };
  }

  /** The compose service a compose container runs; compose labels every container it makes. */
  private serviceOf(container: ContainerRecord): string {
    const service = container.Config.Labels["com.docker.compose.service"];
    if (service === undefined)
      throw new Error(`Compose container ${container.Id} has no service label`);
    return service;
  }

  /** A project's service containers; one-off `compose run` containers are none of them. */
  private composeContainers(project: string, service?: string): ContainerRecord[] {
    return [...this.containers.values()]
      .map((container) => this.liveState(container))
      .filter(
        (container) =>
          container.Config.Labels["com.docker.compose.project"] === project &&
          container.Config.Labels["com.docker.compose.oneoff"] !== "True" &&
          (!service || container.Config.Labels["com.docker.compose.service"] === service),
      );
  }

  private async composeUp(
    global: string[],
    args: string[],
    request: Request,
    createOnly: boolean,
  ): Promise<Answer> {
    const valueFlags = new Set([
      "--pull",
      "-t",
      "--timeout",
      "--wait-timeout",
      "--scale",
      "--exit-code-from",
      "--attach",
      "--no-attach",
    ]);
    const services: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = itemAt(args, i);
      if (valueFlags.has(arg)) i++;
      else if (!arg.startsWith("-")) services.push(arg);
    }
    const force = args.includes("--force-recreate");
    const noRecreate = args.includes("--no-recreate");
    const noStart = args.includes("--no-start") || createOnly;
    const pullNever = flagValue(args, "--pull") === "never";
    const { model, hash, files, directory, project } = await this.composeModel(global, request);
    const selected = services.length ? services : Object.keys(model.services);
    const messages: string[] = [];
    for (const name of selected) {
      const spec = model.services[name];
      if (!spec) return { code: 1, stderr: `no such service: ${name}\n` };
      let imageId = this.references.get(spec.image);
      if (!imageId) {
        const refusesPull = pullNever || spec.pull_policy === "never";
        const entry =
          !refusesPull && !this.registryDown ? this.registry.get(spec.image) : undefined;
        if (!entry)
          return {
            code: 1,
            stderr: `Error response from daemon: pull access denied for ${spec.image}, repository does not exist or may require 'docker login'\n`,
          };
        this.localize(spec.image, entry);
        imageId = entry.imageId;
      }
      const existing = this.composeContainers(project, name);
      const current = existing[0];
      const configHash = hash.get(name) ?? "";
      const unchanged =
        current &&
        current.Image === imageId &&
        current.Config.Labels["com.docker.compose.config-hash"] === configHash;
      if (current && (noRecreate || (unchanged && !force))) {
        if (!noStart && !current.State.Running) {
          this.markRunning(current);
          if (ROLE_SERVICES.has(name)) await this.hooks.startRole(name, current);
          messages.push(`Container ${current.Name.slice(1)} Started`);
        } else messages.push(`Container ${current.Name.slice(1)} Running`);
        continue;
      }
      // The daemon refuses the new container before the old one is replaced.
      const mounts = this.composeMounts(model, project, spec);
      const duplicate = duplicateMountPoint(mounts);
      if (duplicate)
        return {
          code: 1,
          stderr: `${messages.map((line) => ` ${line}`).join("\n")}\nError response from daemon: Duplicate mount point: ${duplicate}\n`,
        };
      for (const old of existing) {
        if (ROLE_SERVICES.has(name)) await this.hooks.stopRole(name);
        this.containers.delete(old.Id);
        messages.push(`Container ${old.Name.slice(1)} Recreate`);
      }
      const container = this.newContainer({
        name: spec.container_name ?? `${project}-${name}-1`,
        imageId,
        imageReference: spec.image,
        service: name,
        labels: {
          ...(spec.labels ?? {}),
          "com.docker.compose.project": project,
          "com.docker.compose.service": name,
          "com.docker.compose.container-number": "1",
          "com.docker.compose.oneoff": "False",
          "com.docker.compose.project.working_dir": directory,
          "com.docker.compose.project.config_files": files.join(","),
          "com.docker.compose.config-hash": configHash,
          "com.docker.compose.image": imageId,
          "com.docker.compose.version": COMPOSE_VERSION,
        },
        env: Object.entries(spec.environment ?? {}).map(([key, value]) =>
          value === null ? key : `${key}=${value}`,
        ),
        user: spec.user,
        groups: spec.group_add ?? null,
        mounts,
        memory: memoryBytes(spec.deploy?.resources?.limits?.memory ?? spec.mem_limit),
        nanoCpus: Math.round(Number(spec.deploy?.resources?.limits?.cpus ?? spec.cpus ?? 0) * 1e9),
      });
      if (!spec.healthcheck || spec.healthcheck.disable) delete container.State.Health;
      if (!noStart) {
        this.markRunning(container);
        this.unhealthyServices.delete(name);
        if (ROLE_SERVICES.has(name)) await this.hooks.startRole(name, container);
        messages.push(`Container ${container.Name.slice(1)} Started`);
      }
    }
    return { code: 0, stderr: `${messages.map((line) => ` ${line}`).join("\n")}\n` };
  }

  /** The mounts Docker reports for a Compose service: its volumes of every
   * type, and its secrets and configs as read-only file binds. A named
   * volume is backed by a directory under the engine's volume root. */
  private composeMounts(model: ComposeModel, project: string, spec: ComposeService) {
    const mounts: ContainerRecord["Mounts"] = [];
    for (const volume of spec.volumes ?? []) {
      const rw = !volume.read_only;
      if (volume.type === "volume") {
        const name = model.volumes?.[volume.source]?.name ?? `${project}_${volume.source}`;
        const source = join(this.volumeRoot, name);
        mkdirSync(source, { recursive: true, mode: 0o755 });
        this.volumes.add(name);
        mounts.push({
          Type: "volume",
          Name: name,
          Source: source,
          Destination: volume.target,
          RW: rw,
          Mode: rw ? "rw" : "ro",
        });
      } else
        mounts.push({
          Type: volume.type,
          Source: volume.source ?? "",
          Destination: volume.target,
          RW: rw,
          Mode: rw ? "rw" : "ro",
        });
    }
    for (const secret of spec.secrets ?? [])
      mounts.push({
        Type: "bind",
        Source: model.secrets?.[secret.source]?.file ?? "",
        Destination: `/run/secrets/${secret.target ?? secret.source}`,
        RW: false,
        Mode: "ro",
      });
    for (const config of spec.configs ?? []) {
      const target = config.target?.startsWith("/")
        ? config.target
        : `/${config.target ?? config.source}`;
      mounts.push({
        Type: "bind",
        Source: model.configs?.[config.source]?.file ?? "",
        Destination: target,
        RW: false,
        Mode: "ro",
      });
    }
    return mounts;
  }

  private async composePs(global: string[], args: string[], request: Request): Promise<Answer> {
    const { project } = await this.composeModel(global, request);
    const services = args.filter(
      (value) =>
        !value.startsWith("-") &&
        value !== flagValue(args, "--format") &&
        value !== flagValue(args, "--status") &&
        value !== flagValue(args, "--filter"),
    );
    const all = args.includes("-a") || args.includes("--all");
    const quiet = args.includes("-q") || args.includes("--quiet");
    const rows = this.composeContainers(project)
      .filter((c) => all || c.State.Running)
      .filter((c) => !services.length || services.includes(this.serviceOf(c)));
    if (quiet) return { code: 0, stdout: rows.map((c) => `${c.Id}\n`).join("") };
    const format = flagValue(args, "--format");
    const objects = rows.map((c) => ({
      ID: c.Id,
      Name: c.Name.slice(1),
      Names: c.Name.slice(1),
      Image: c.Config.Image,
      Service: c.Config.Labels["com.docker.compose.service"],
      Project: project,
      State: c.State.Status,
      Health: c.State.Health?.Status ?? "",
      Status: c.State.Running ? "Up 1 minute" : "Exited",
      ExitCode: c.State.ExitCode,
      Labels: Object.entries(c.Config.Labels)
        .map(([k, v]) => `${k}=${v}`)
        .join(","),
    }));
    if (format === "json" || format === "{{json .}}")
      return { code: 0, stdout: objects.map((o) => `${JSON.stringify(o)}\n`).join("") };
    if (format)
      return { code: 0, stdout: objects.map((o) => `${renderGoTemplate(format, o)}\n`).join("") };
    return { code: 0, stdout: objects.map((o) => `${o.Name} ${o.State}\n`).join("") };
  }

  private servicesOf(args: string[], skipValue: string[]): string[] {
    const services: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = itemAt(args, i);
      if (skipValue.includes(arg)) i++;
      else if (!arg.startsWith("-")) services.push(arg);
    }
    return services;
  }

  private async composeStop(global: string[], args: string[], request: Request): Promise<Answer> {
    const { project } = await this.composeModel(global, request);
    const services = this.servicesOf(args, ["-t", "--timeout", "-s", "--signal"]);
    for (const container of this.composeContainers(project)) {
      const service = this.serviceOf(container);
      if (services.length && !services.includes(service)) continue;
      if (ROLE_SERVICES.has(service)) await this.hooks.stopRole(service);
      this.markExited(container, 0);
    }
    return { code: 0, stderr: "" };
  }

  private async composeStart(global: string[], args: string[], request: Request): Promise<Answer> {
    const { project } = await this.composeModel(global, request);
    const services = this.servicesOf(args, []);
    for (const container of this.composeContainers(project)) {
      const service = this.serviceOf(container);
      if (services.length && !services.includes(service)) continue;
      this.markRunning(container);
      if (ROLE_SERVICES.has(service)) await this.hooks.startRole(service, container);
    }
    return { code: 0, stderr: "" };
  }

  private async composeRemove(global: string[], args: string[], request: Request): Promise<Answer> {
    const { project } = await this.composeModel(global, request);
    const services = this.servicesOf(args, ["-t", "--timeout", "--rmi"]);
    for (const container of this.composeContainers(project)) {
      const service = this.serviceOf(container);
      if (services.length && !services.includes(service)) continue;
      if (ROLE_SERVICES.has(service)) await this.hooks.stopRole(service);
      this.containers.delete(container.Id);
    }
    return { code: 0, stderr: "" };
  }

  private async composePull(global: string[], args: string[], request: Request): Promise<Answer> {
    const { model } = await this.composeModel(global, request);
    const services = this.servicesOf(args, ["--policy"]);
    for (const [name, spec] of Object.entries(model.services)) {
      if (services.length && !services.includes(name)) continue;
      const answer = this.pull([spec.image]);
      if (answer.code !== 0) return answer;
    }
    return { code: 0, stderr: "" };
  }

  /** Every invocation of a caller that changes containers or images. */
  effects(caller?: string): Invocation[] {
    return this.trace.filter(
      (invocation) => (!caller || invocation.caller === caller) && isEffect(invocation.args),
    );
  }
}

interface ComposeModel {
  name?: string;
  services: Record<string, ComposeService>;
  volumes?: Record<string, { name?: string }>;
  secrets?: Record<string, { file?: string }>;
  configs?: Record<string, { file?: string }>;
}

interface ComposeService {
  image: string;
  /** `never` on every service OpenMapX renders: Compose then refuses a missing image. */
  pull_policy?: string;
  secrets?: Array<{ source: string; target?: string }>;
  configs?: Array<{ source: string; target?: string }>;
  container_name?: string;
  environment?: Record<string, string | null>;
  labels?: Record<string, string>;
  user?: string;
  group_add?: string[];
  volumes?: Array<{ type: string; source: string; target: string; read_only?: boolean }>;
  healthcheck?: { disable?: boolean };
  deploy?: { resources?: { limits?: { memory?: string | number; cpus?: string | number } } };
  mem_limit?: string | number;
  cpus?: string | number;
}

function memoryBytes(value: string | number | undefined): number {
  if (value === undefined) return 0;
  if (typeof value === "number") return value;
  const match = /^([0-9.]+)\s*([kmgt]?)i?b?$/i.exec(value.trim());
  if (!match) return Number(value) || 0;
  const scale = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[
    (match[2] ?? "").toLowerCase() as "" | "k" | "m" | "g" | "t"
  ];
  return Math.round(Number(match[1]) * scale);
}

function publicContainer(container: ContainerRecord) {
  const { service: _service, ...visible } = container;
  return visible;
}

export function isEffect(args: readonly string[]): boolean {
  const list = args.filter((value) => !value.startsWith("-"));
  const [command, sub] = list;
  if (command === "compose") {
    const action = args.find((value) =>
      [
        "up",
        "create",
        "stop",
        "kill",
        "start",
        "restart",
        "rm",
        "down",
        "pull",
        "run",
        "exec",
      ].includes(value),
    );
    return action !== undefined;
  }
  if (command === "container" || command === "image")
    return ["rm", "stop", "kill", "start", "run", "create", "pull", "restart"].includes(sub ?? "");
  return ["run", "create", "rm", "stop", "kill", "start", "restart", "pull", "exec"].includes(
    command ?? "",
  );
}

interface RunningProcess {
  kill(signal: "SIGTERM" | "SIGKILL"): void;
  /** Resolves once the command ended and its container is marked exited. */
  done: Promise<unknown>;
}

/** The signal a `docker kill -s` value names, among those the engine sends; null for any other. */
function processSignal(value: string): "SIGTERM" | "SIGKILL" | null {
  const name = value.toUpperCase().replace(/^SIG/, "");
  if (name === "KILL" || name === "9") return "SIGKILL";
  if (name === "TERM" || name === "15") return "SIGTERM";
  return null;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (const [i, arg] of args.entries()) {
    if (arg === flag) return args[i + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function flagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (const [i, arg] of args.entries()) {
    const next = args[i + 1];
    if (arg === flag && next !== undefined) values.push(next);
    else if (arg.startsWith(`${flag}=`)) values.push(arg.slice(flag.length + 1));
  }
  return values;
}

function flagValuesFrom(args: readonly string[], flags: string[]): string[] {
  return flags.flatMap((flag) => flagValues(args, flag));
}

/** Arguments that are not flags or the values of the named flags. */
function positional(args: readonly string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = itemAt(args, i);
    if (valueFlags.includes(arg)) i++;
    else if (arg.startsWith("-")) continue;
    else out.push(arg);
  }
  return out;
}

/** The arguments of a script's first `\bind`, as psql reads single-quoted ones. */
function psqlBindArguments(script: string): string[] {
  const line = script.split("\n").find((candidate) => candidate.includes(" \\bind "));
  if (!line) return [];
  const list = line.slice(line.indexOf(" \\bind ") + 7);
  return [...list.matchAll(/'((?:[^'\\]|''|\\.)*)'/g)].map((match) =>
    (match[1] ?? "").replace(/''/g, "'").replace(/\\(.)/g, "$1"),
  );
}

export { digestOf };

/** The first container path mounted twice, which the daemon refuses with
 * "Duplicate mount point". Paths compare as Docker cleans them. */
function duplicateMountPoint(mounts: ContainerRecord["Mounts"]): string | undefined {
  const seen = new Set<string>();
  for (const mount of mounts) {
    const target = posix.normalize(mount.Destination).replace(/(.)\/+$/, "$1");
    if (seen.has(target)) return target;
    seen.add(target);
  }
  return undefined;
}
