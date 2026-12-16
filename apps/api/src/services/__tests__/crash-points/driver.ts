/** The crash-point suite's only seam to the system under test.
 *
 * Scenario files talk to a {@link CrashHost} and nothing else. The host is a
 * fresh installation in a temporary directory, provisioned by the real CLI
 * (`compose release`, `compose render`, `compose up`) against a fake Docker
 * engine and a real PostgreSQL database. The API, the operations agent and the
 * data-manager run as their production entrypoints in OS processes, each in a
 * mount namespace that reproduces its Compose bind mounts, and reach each other
 * through fault proxies. The configuration helper runs the same way when the
 * agent starts it with `docker run`.
 *
 * Updates are an operator's: `openmapx update check`, `apply`, `status`,
 * `finish` and `revert` on the host, by default through the launcher script
 * the release prints (`openmapx launcher print`). The launcher's `docker run`
 * of the installed release's ops-agent image runs the bundled CLI in its own
 * namespaces, with the container's own hostname, hosts and resolv.conf as
 * Docker gives it, and that CLI runs itself again in the candidate's image;
 * the release helper then runs inside that process. The checkout's CLI on the
 * host (`via: "checkout"`) is the outside-launcher form.
 *
 * What may change here when the update system is rewritten: entrypoint paths,
 * environment, how an update or configuration change is submitted, and the
 * operator-exit commands. What scenarios observe stays outward: HTTP answers,
 * job and operation states over public or contract routes, CLI exit codes and
 * messages, the host's update records, lease store and control audit, the
 * Docker trace, and the API's configuration inspect route. */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  createControlRootOperationKey,
  OPS_PROTOCOL_VERSION,
  type OpsJobStatus,
  RELEASE_HELPER_IMAGE_LABEL,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import postgres from "postgres";
import { type RuntimeBundles, runtimeBundles } from "./support/bundles";
import {
  changesStack,
  OPERATOR_CLI_ENTRY,
  operatorLaunch,
  releaseHelperLaunch,
} from "./support/effects";
import {
  type ContainerRecord,
  DUMP_MARKER,
  FakeDockerEngine,
  type FaultRule,
  type Invocation,
  ROLE_SERVICES,
} from "./support/engine";
import { copyKeptEvidence } from "./support/evidence";
import {
  FaultProxy,
  type HeldRequest,
  type ProxiedRequest,
  type ReplyMatch,
} from "./support/fault-proxy";
import { commandLaunchers, reportedApply } from "./support/launchers";
import { runReleaseFence } from "./support/release-fence";
import {
  type BindMount,
  type ContainedIdentity,
  type ContainedProcess,
  containedIdentity,
  launchContained,
  sandboxAvailable,
  writeContainerIdentity,
} from "./support/sandbox";

export type Role = "api" | "agent" | "dm";
export type Link = "api->agent" | "agent->dm" | "dm->agent" | "api->dm";
/** Who sent a Docker invocation: a role, a helper container the agent
 * started, the CLI on the host (the checkout's, or the launcher script
 * itself), the CLI in a launcher container, or another container. */
export type Caller = Role | "helper" | "host-cli" | "launcher" | "container";
/** How an operator runs the OpenMapX CLI on the host: through the installed
 * launcher, as production hosts do, or the checkout's CLI outside it. */
export type OperatorVia = "launcher" | "checkout";
/** The callers that hold a data-manager token, each its own. */
export type DataManagerCaller = "api" | "ops-agent" | "host-cli";

const REPO = fileURLToPath(new URL("../../../../../../", import.meta.url));
const SHIM = fileURLToPath(new URL("./support/docker-shim.mjs", import.meta.url));
const TSX = createRequire(import.meta.url).resolve("tsx/esm");
const REGISTRY = "registry.crash.test/openmapx";
const MANIFEST_REPOSITORY = `${REGISTRY}/release-manifest`;
const RELEASE_IMAGES = ["api", "web", "data-manager", "ops-agent", "transitous-runner"] as const;
/** How long a job, or an update's attempt reaching a phase, is waited for by
 * default: a configuration change can restart the API that runs its job,
 * which the restarted API observes again with a backoff of up to 60 s. */
const JOB_WAIT_MS = 420_000;
/** How long an operator's command is waited for by default: a committed
 * update includes the helper's 60 s soak, and each launcher run starts the
 * bundled CLI. A command still running then is killed and fails the wait. */
const OPERATOR_WAIT_MS = 420_000;
/** An image named by its digest, `<repository>@sha256:<64 hex>`. */
const IMAGE_REFERENCE = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const SERVICE_OF_ROLE: Record<Role, string> = {
  api: "api",
  agent: "ops-agent",
  dm: "data-manager",
};
const ROLE_OF_SERVICE: Record<string, Role> = {
  api: "api",
  "ops-agent": "agent",
  "data-manager": "dm",
};
/** The role a fake container runs; the engine only starts the three role services. */
function roleOf(service: string): Role {
  const role = ROLE_OF_SERVICE[service];
  if (!role) throw new Error(`No role runs service ${service}`);
  return role;
}
const READINESS: Record<Role, string> = {
  api: "/health",
  agent: "/health",
  dm: "/status",
};

/** Why this machine cannot run the suite, or undefined when it can. */
export function crashPointsUnavailable(): string | undefined {
  const reason =
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1"
      ? "set OPENMAPX_RUN_DATABASE_TESTS=1 with a disposable DATABASE_URL"
      : !process.env.DATABASE_URL
        ? "DATABASE_URL is not set"
        : (sandboxAvailable() ??
          (realDocker() ? undefined : "the Docker CLI with Compose is required"));
  // CI asserts the suite runs: a missing prerequisite there is a failure.
  if (reason && process.env.OPENMAPX_RUN_CRASH_POINT_TESTS === "1")
    throw new Error(`The crash-point suite cannot run: ${reason}`);
  return reason;
}

function realDocker(): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory, "docker");
    if (directory && existsSync(candidate) && !candidate.includes("crash-points")) return candidate;
  }
  return undefined;
}

/** Whether a listener could bind the port on the loopback address now. */
async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** The first port of the kernel's ephemeral range, which outgoing connections
 * and listeners on port 0 draw from. */
function ephemeralPortStart(): number {
  try {
    const start = Number(
      readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").split(/\s+/)[0],
    );
    if (Number.isInteger(start) && start > 2048) return start;
  } catch {}
  return 32768;
}

const portsGiven = new Set<number>();

/** A port for a role, below the ephemeral range. The roles bind theirs minutes
 * after the host is created, and meanwhile the driver's own connections,
 * proxies and engine take ephemeral ports; one of them must not take a role's. */
async function rolePort(): Promise<number> {
  const end = ephemeralPortStart();
  const start = Math.max(1024, end - 12_000);
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = randomInt(start, end);
    if (portsGiven.has(port) || !(await portFree(port))) continue;
    portsGiven.add(port);
    return port;
  }
  throw new Error(`No free port between ${start} and ${end}`);
}

function secret(): string {
  return randomBytes(32).toString("hex");
}

async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  options: { timeoutMs: number; intervalMs?: number; what: string },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 250));
  }
  throw new Error(
    `Timed out waiting for ${options.what}${last instanceof Error ? `: ${last.message}` : ""}`,
  );
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Submission {
  status: number;
  jobId?: string;
  body: unknown;
}

/** The image label in which a candidate's release helper lists its interface versions. */
export const HELPER_VERSIONS_LABEL = RELEASE_HELPER_IMAGE_LABEL;

export interface OperatorOptions {
  /** Stop the API's container first and wait until it no longer answers, as
   * an operator does whose API is down. */
  apiDown?: boolean;
  /** The launcher (by default) or the checkout's CLI on the host. */
  via?: OperatorVia;
  /** How long the command may run before it is killed and the wait fails. */
  timeoutMs?: number;
}

/** An operator's command in flight. */
export interface OperatorRun<T extends CliResult = CliResult> {
  /** Resolves once the command ended, with its exit code and output. */
  readonly done: Promise<T>;
  /**
   * Kills the command as `docker kill` of its newest launcher container does
   * (the one doing the work after a re-execution), whatever other command
   * started a launcher since; for the checkout's CLI,
   * SIGKILL to its process group. Resolves with how many it killed.
   */
  kill(): Promise<number>;
  /** Stops the command as Ctrl-C does: SIGTERM, never followed by SIGKILL. */
  stop(): Promise<number>;
}

/** What `update apply` reported, with its exit code and output. */
export interface ApplyResult extends CliResult {
  /** The update it started (`Applying <release> as update <id>`), or null without one. */
  updateId: string | null;
  /** The outcome it reported (`The update <id> to <release> ended <outcome>.`), or null. */
  outcome: string | null;
}

export interface ApplyOptions extends OperatorOptions {
  /** Take the pre-update backup (`update apply` without `--no-backup`). */
  backup?: boolean;
}

/** One lease of the agent's lease store, as `leases.json` holds it. */
export interface HeldLease {
  leaseId: string;
  ownerKind: string;
  /** `host-cli`, `ops-agent` or `data-manager`. */
  executor: string;
  operationKey: string;
  targets: string[];
  state: string;
}

export interface JobView {
  id: string;
  status: string;
  error?: string;
  errorCode?: string;
  /** The outcome an update job ended with (`committed`, `contained`,
   * `rolled_back`, `partial`, `unknown`), as its result names it. */
  outcome?: string;
  terminal: boolean;
}

export interface DockerMatch {
  /** The Docker command: `compose up`, `pull`, `run`, `inspect`, ... */
  command:
    | "compose up"
    | "compose stop"
    | "compose restart"
    | "compose start"
    | "pull"
    | "run"
    /** A `docker run` of the candidate's release helper for an update's
     * attempt (`apply` or `resolve`), never a plan's. */
    | "helper launch"
    | "container inspect"
    | "container ls"
    | "manifest inspect"
    | "info"
    /** Any Compose command that changes containers. */
    | "compose"
    /** Any command that changes containers or images. */
    | "effect"
    | "any";
  /** A Compose service named by the invocation, or the helper for `run`. */
  service?: string;
  /** Who sent it; `operator` is the operator's CLI however it runs: on the
   * host (`host-cli`) or in a launcher container (`launcher`). */
  caller?: Caller | "operator";
  /** A text one of the arguments contains. */
  contains?: string;
}

export interface HeldEffect {
  /** Resolves when a matching invocation reached the engine and is held. */
  readonly entered: Promise<Invocation>;
  /** Lets the held invocation take effect. */
  release(): void;
  /** Answers the held invocation with a Docker error instead. */
  fail(message?: string): void;
}

interface RoleProcess {
  role: Role;
  process: ContainedProcess;
  killedByTest: boolean;
}

function matches(
  match: DockerMatch,
  invocation: Invocation,
  changes: (args: readonly string[]) => boolean,
): boolean {
  if (match.caller === "operator") {
    if (invocation.caller !== "host-cli" && invocation.caller !== "launcher") return false;
  } else if (match.caller && invocation.caller !== match.caller) return false;
  const words = invocation.args;
  const has = (word: string) => words.includes(word);
  switch (match.command) {
    case "compose up":
      if (!(words[0] === "compose" && (has("up") || has("create")))) return false;
      break;
    case "compose stop":
      if (!(words[0] === "compose" && (has("stop") || has("kill")))) return false;
      break;
    case "compose start":
      if (!(words[0] === "compose" && has("start"))) return false;
      break;
    case "compose restart":
      if (!(words[0] === "compose" && has("restart"))) return false;
      break;
    case "pull":
      if (!(words[0] === "pull" || (words[0] === "image" && words[1] === "pull"))) return false;
      break;
    case "run":
      if (!(words[0] === "run" || (words[0] === "container" && words[1] === "run"))) return false;
      break;
    case "helper launch":
      if (!releaseHelperLaunch(words)) return false;
      break;
    case "container inspect":
      if (!((words[0] === "container" && words[1] === "inspect") || words[0] === "inspect"))
        return false;
      break;
    case "container ls":
      if (!((words[0] === "container" && words[1] === "ls") || words[0] === "ps")) return false;
      break;
    case "manifest inspect":
      if (!(words[0] === "manifest" && words[1] === "inspect")) return false;
      break;
    case "compose":
      if (words[0] !== "compose" || !changes(words)) return false;
      break;
    case "info":
      if (words[0] !== "info") return false;
      break;
    case "effect":
      if (!changes(words)) return false;
      break;
    case "any":
      break;
  }
  if (match.contains && !words.some((word) => word.includes(match.contains as string)))
    return false;
  if (match.service) {
    if (match.command === "run")
      return words.some((word) => word.includes(match.service as string));
    return words.at(-1) === match.service || words.includes(match.service);
  }
  return true;
}

export interface HostOptions {
  /** Mount the agent's state directory on a small tmpfs the test can fill. */
  smallStateFilesystem?: boolean;
  /** Release N+1 names a newer database migration head than release N, so
   * its update migrates the database before it replaces any service. */
  migrates?: boolean;
}

/** An update as its records on the host name it. */
export interface UpdateView {
  updateId: string;
  /** The configuration generation the update started from (G0). */
  fromRevisionId: string;
  /** The generation the update committed (G1), once it did. */
  committedRevisionId: string | null;
  /** Whether the update is still open: no outcome, or one that leaves it open. */
  open: boolean;
  /** The outcome its newest attempt recorded, or null while it has none. */
  outcome: string | null;
  phase: string | null;
  failedService: string | null;
  /** Its attempts in order: the mode, who launched it, the lease it ran under
   * and the launcher container it ran in (null outside a launcher). */
  attempts: Array<{
    mode: string;
    launchedBy: string;
    leaseId: string;
    launcherContainerId: string | null;
  }>;
}

/** A Compose service's container as `docker inspect` reports it. */
export interface ServiceContainer {
  id: string;
  /** `running`, `exited`, `restarting`, ... */
  status: string;
  /** The healthcheck's status, or undefined without one. */
  health?: string;
  imageId: string;
  /** The configuration generation whose Compose file created it. */
  revisionId: string | undefined;
}

/** A fault in the next migration of the database. */
type MigrationFault =
  | { kind: "fail" }
  | {
      kind: "hold";
      /** Whether the migration commits before it is held. */
      committed: boolean;
      started: PromiseWithResolvers<void>;
    };

export class CrashHost {
  readonly root: string;
  readonly hostDir: string;
  readonly infraDir: string;
  private readonly binDir: string;
  private readonly workDir: string;
  private readonly engine: FakeDockerEngine;
  private readonly proxies: Record<Link, FaultProxy>;
  private readonly ports: Record<Role, number>;
  private readonly roles = new Map<Role, RoleProcess>();
  private readonly helpers = new Set<ContainedProcess>();
  /** The launcher containers that run, oldest first, by container id, with
   * the operator command each runs for (`commandLaunchers`). */
  private readonly launchers: Array<{
    containerId: string;
    commandId: string | null;
    process: ContainedProcess;
  }> = [];
  /** The identity each container `docker run` started ran as, kept after it ended. */
  private readonly containerIdentities = new Map<string, ContainedIdentity>();
  /** The operator's processes on the host: launcher scripts and checkout CLIs. */
  private readonly operatorProcesses = new Set<ChildProcess>();
  private operatorCommands = 0;
  /** Where the launcher `openmapx launcher print` wrote is installed. */
  private readonly launcherPath: string;
  private launcherReady?: Promise<void>;
  private readonly environment: Record<string, string>;
  /** The host's superuser session, as the operator's CLI has it. */
  private databaseUrl = "";
  private databaseName = "";
  private databaseServer = { hostname: "", port: "" };
  private readonly operationDeadlines = new Map<string, number>();
  private admin?: { cookie: string; userId: string };
  private closed = false;
  private bundles?: RuntimeBundles;
  /** Release image name by image id, for `docker run` of a release image. */
  private readonly imageNames = new Map<string, string>();
  /** Each release's images by name, as its manifest pins them (`<repository>@<digest>`). */
  private readonly releaseImages: Record<"current" | "next", Record<string, string>> = {
    current: {},
    next: {},
  };
  /** The releases; `nextDigest` is N+1's manifest digest once `update check` found it. */
  readonly release = { current: "", next: "", nextDigest: "" };

  private constructor(root: string, ports: Record<Role, number>) {
    this.root = root;
    this.hostDir = join(root, "host");
    this.infraDir = join(this.hostDir, "infra", "docker");
    this.binDir = join(root, "bin");
    this.workDir = join(root, "work");
    this.launcherPath = join(this.binDir, "openmapx");
    this.ports = ports;
    this.environment = {};
    const docker = realDocker();
    if (!docker) throw new Error("The Docker CLI with Compose is required");
    this.engine = new FakeDockerEngine({
      realDocker: docker,
      startRole: (service, container) => this.startRoleProcess(roleOf(service), container),
      stopRole: async (service) => this.stopRoleProcess(roleOf(service)),
      roleState: (service) => this.roleState(roleOf(service)),
      runContainer: (container, request) =>
        this.runContainer(container, request.env, request.commandId ?? null),
      queryDatabase: (sql, options) => this.queryDatabase(sql, options),
      runReleaseFence: (statements) => runReleaseFence(this.databaseUrl, statements),
      runOneOff: (container) => this.runOneOff(container),
      dumpDatabase: () => this.dumpLedger(),
      restoreDatabase: (archive) => this.restoreLedger(archive),
    });
    this.proxies = {
      "api->agent": new FaultProxy(`http://127.0.0.1:${ports.agent}`),
      "agent->dm": new FaultProxy(`http://127.0.0.1:${ports.dm}`),
      "dm->agent": new FaultProxy(`http://127.0.0.1:${ports.agent}`),
      "api->dm": new FaultProxy(`http://127.0.0.1:${ports.dm}`),
    };
  }

  /** A fresh installation on release N, with release N+1 published. */
  static async open(options: HostOptions = {}): Promise<CrashHost> {
    const root = mkdtempSync(join(tmpdir(), "openmapx-crash-"));
    chmodSync(root, 0o755);
    const host = new CrashHost(root, {
      api: await rolePort(),
      agent: await rolePort(),
      dm: await rolePort(),
    });
    try {
      await host.provision(options);
      return host;
    } catch (error) {
      await host.close("provisioning");
      throw error;
    }
  }

  private async provision(options: HostOptions) {
    mkdirSync(this.binDir, { recursive: true, mode: 0o755 });
    mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
    this.step("build the runtime bundles");
    this.bundles = await runtimeBundles(REPO);
    this.copyCheckout();
    if (options.smallStateFilesystem) this.mountStateFilesystem();
    this.engine.traceFile = join(this.workDir, "docker-trace.jsonl");
    this.engine.volumeRoot = join(this.root, "volumes");
    await this.engine.listen();
    this.writeDockerShims();
    for (const proxy of Object.values(this.proxies)) await proxy.listen();
    await this.createDatabase();
    this.publishReleases(options);
    this.writeEnvironment();
    this.step("select release N");
    await this.cliOk(["compose", "release"]);
    this.step("render");
    await this.cliOk(["compose", "render"]);
    await this.provisionDatabaseRoles();
    this.publishThirdPartyImages();
    this.step("compose up");
    await this.cliOk(["compose", "up"]);
    this.step("wait for the roles");
    await this.waitReady(["api", "dm", "agent"]);
    // A fresh data-manager runs its startup data jobs; one that fails keeps
    // admission closed until its interrupted-job reconciler has observed it.
    // The installation counts as settled once a data job is admitted again.
    this.step("wait for data admission");
    await waitFor(async () => ((await this.submitDataJob()).status === 200 ? true : undefined), {
      timeoutMs: 180_000,
      intervalMs: 2000,
      what: "the data-manager to admit a data job",
    });
    // The channel then names N+1. A scenario checks for it as an operator
    // does (`checkUpdate`, or the first `applyUpdate`), so a scenario that
    // updates nothing starts no CLI.
    this.step("publish release N+1");
    this.publishNextRelease();
    this.step("installed");
  }

  /**
   * Installs the launcher script of release N on the host, as an operator
   * does, before the first command that runs through it: `openmapx launcher
   * print --image <N's ops-agent image>`, with that image as its bootstrap
   * image. Once a generation exists the script runs the image the current
   * generation names in `cli-image`.
   */
  private async installLauncher() {
    this.step("install the launcher");
    const image = this.releaseImageReference("current", "ops-agent");
    const printed = await this.cliOk(["launcher", "print", "--image", image]);
    if (
      !printed.stdout.startsWith("#!/bin/sh\n") ||
      !printed.stdout.includes(`\nBOOTSTRAP_IMAGE='${image}'\n`) ||
      !printed.stdout.includes(`\nCLI_ENTRY=${OPERATOR_CLI_ENTRY}\n`)
    )
      throw new Error(`openmapx launcher print wrote no launcher for ${image}:\n${printed.stdout}`);
    writeFileSync(this.launcherPath, printed.stdout, { mode: 0o755, flag: "wx" });
  }

  /** Asks the data-manager to start a short data job (a dataset reload), as
   * an operator does with the host CLI. 200 is admitted; 409 is busy. */
  async submitDataJob(): Promise<Submission> {
    return this.callDataManager("host-cli", "POST", "/datasets/reload");
  }

  /** Calls a data-manager route directly, with the token rendered for one
   * caller, and returns the reply. */
  async callDataManager(
    caller: DataManagerCaller,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Submission> {
    return bearerRequest(
      `http://127.0.0.1:${this.ports.dm}${path}`,
      readFileSync(join(this.infraDir, "secrets", `data-manager-${caller}-token`), "utf8").trim(),
      method,
      body,
    );
  }

  /**
   * The agent's state directory on its own small tmpfs, so a test can fill it.
   * The agent's control records live there too, and it refuses new work with
   * less than 64 MiB free, so the filesystem leaves room above that.
   */
  private mountStateFilesystem() {
    const state = join(this.infraDir, "state");
    mkdirSync(state, { recursive: true, mode: 0o755 });
    const uid = process.geteuid?.() ?? 0;
    const gid = process.getegid?.() ?? 0;
    const result = spawnSync(
      "sudo",
      [
        "-n",
        "mount",
        "-t",
        "tmpfs",
        "-o",
        `size=128m,mode=0755,uid=${uid},gid=${gid}`,
        "tmpfs",
        state,
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) throw new Error(`Cannot mount the state filesystem: ${result.stderr}`);
    this.stateFilesystem = state;
  }

  private step(message: string) {
    if (process.env.OPENMAPX_CRASH_DEBUG === "1")
      process.stderr.write(`[crash-points ${new Date().toISOString()}] ${message}\n`);
  }

  private copyCheckout() {
    mkdirSync(this.hostDir, { recursive: true, mode: 0o755 });
    // The release's service manifests and service files, without anything a
    // build or an earlier run left in the checkout.
    const skipped = new Set(["node_modules", "dist", "coverage", ".turbo", ".next"]);
    for (const entry of [
      "services",
      "integrations",
      "pnpm-workspace.yaml",
      "package.json",
      "turbo.json",
    ])
      cpSync(join(REPO, entry), join(this.hostDir, entry), {
        recursive: true,
        filter: (source) => !skipped.has(source.replace(/^.*\//s, "")),
      });
    const infraSource = join(REPO, "infra", "docker");
    for (const file of [
      ".env.example",
      "feeds-overlay.example.json",
      "feeds-overlay.schema.json",
      "gbfs-catalog.lock.json",
      "gbfs-catalog.lock.schema.json",
      "transitous.lock.json",
      "transport-apis.lock.json",
      "transport-apis.lock.schema.json",
      "secrets/README.md",
      "secrets/.gitignore",
      "dashboards/transit-providers.json",
    ]) {
      const target = join(this.infraDir, file);
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      cpSync(join(infraSource, file), target);
    }
    for (const path of [
      this.hostDir,
      join(this.hostDir, "infra"),
      this.infraDir,
      join(this.infraDir, "secrets"),
    ])
      chmodSync(path, 0o755);
    chmodSync(join(this.infraDir, "secrets"), 0o700);
  }

  private async createDatabase() {
    const admin = postgres(process.env.DATABASE_URL as string, { max: 1, onnotice: () => {} });
    this.databaseName = `crash_${randomBytes(6).toString("hex")}`;
    // The roles refuse a placeholder password in production mode: each host
    // gets its own owner role with a random one.
    const password = randomBytes(24).toString("base64url");
    try {
      await admin.unsafe(`CREATE ROLE ${this.databaseName} LOGIN SUPERUSER PASSWORD '${password}'`);
      await admin.unsafe(`CREATE DATABASE ${this.databaseName} OWNER ${this.databaseName}`);
    } finally {
      await admin.end({ timeout: 2 });
    }
    const url = new URL(process.env.DATABASE_URL as string);
    // The roles resolve no names but localhost: they get the server's address.
    url.hostname = (await lookup(url.hostname, { family: 4 })).address;
    url.pathname = `/${this.databaseName}`;
    url.username = this.databaseName;
    url.password = password;
    this.databaseUrl = url.toString();
    this.databaseServer = { hostname: url.hostname, port: url.port || "5432" };
  }

  /** Creates the API's and data-manager's roles and the extensions in this
   * host's database as the PostGIS entrypoint does when PostGIS starts: its
   * own SQL, with the passwords `compose render` wrote. psql's `\gexec` runs each row of the
   * preceding query as a statement. The roles are server-wide, so each host
   * sets their passwords again. */
  private async provisionDatabaseRoles() {
    const script = readFileSync(join(REPO, "services/postgis/scripts/sync-password.sh"), "utf8");
    const start = script.indexOf('run_sql "$APP_DB" <<SQL\n');
    const end = script.indexOf("\nSQL\n", start);
    if (start < 0 || end < 0) throw new Error("The PostGIS entrypoint's role SQL was not found");
    const password = (name: string) =>
      readFileSync(join(this.infraDir, "secrets", name), "utf8")
        .replace(/\n+$/, "")
        .replaceAll("'", "''");
    const values: Record<string, string> = {
      API_ROLE: "openmapx_api",
      DATA_MANAGER_ROLE: "openmapx_data_manager",
      TILES_ROLE: "openmapx_tiles",
      TILES_OWNER: "openmapx_tiles_owner",
      ESCAPED_API_PASSWORD: password("postgres-api-password"),
      ESCAPED_DATA_MANAGER_PASSWORD: password("postgres-data-manager-password"),
    };
    const sql = script
      .slice(script.indexOf("\n", start) + 1, end)
      .replace(/\$\{([A-Z_]+)\}/g, (match, name: string) => {
        const value = values[name];
        if (value === undefined) throw new Error(`The role SQL expands ${match}`);
        return value;
      })
      .replaceAll("\\$", "$");
    const database = postgres(this.databaseUrl, {
      max: 1,
      onnotice: () => {},
      connection: { search_path: "pg_catalog,pg_temp" },
    });
    try {
      const chunks = sql.split(/^\\gexec$/m);
      await database.begin(async (transaction) => {
        for (const [index, chunk] of chunks.entries()) {
          const results: unknown[] = await transaction.unsafe(chunk).simple();
          if (index === chunks.length - 1) continue;
          // Several statements answer one result each; `\gexec` takes the last.
          const rows = (Array.isArray(results[0]) ? results.at(-1) : results) as Record<
            string,
            string
          >[];
          for (const row of rows) {
            const statement = Object.values(row)[0];
            if (statement) await transaction.unsafe(statement).simple();
          }
        }
      });
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  /** `psql -c` in the PostgreSQL service: this host's database, as its owner,
   * in a read-only transaction, so a statement there can change nothing. */
  private async queryDatabase(
    sql: string,
    options: { timeZone?: string },
  ): Promise<(string | null)[][]> {
    const database = postgres(this.databaseUrl, {
      max: 1,
      onnotice: () => {},
      ...(options.timeZone ? { connection: { TimeZone: options.timeZone } } : {}),
    });
    try {
      return await database.begin("read only", async (transaction) => {
        // A single extended-protocol statement cannot end the read-only
        // transaction and run a later command outside it.
        const rows = await transaction.unsafe(sql, { simple: false }).raw();
        return rows.map((row) => row.map((value) => (value === null ? null : value.toString())));
      });
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  private releaseSequence = 1000;

  /** The migration head each release names: the checkout's newest migration,
   * and for N+1 of a migrating host one a minute newer. */
  private readonly migrationHeads = {
    current: { tag: "", when: 0 },
    next: { tag: "", when: 0 },
  };

  private releaseManifest(
    release: string,
    images: Record<string, string>,
    head: { tag: string; when: number },
  ) {
    this.releaseSequence += 1;
    const sourceSequence = this.releaseSequence;
    const builtAt = new Date(
      Date.parse("2026-11-01T12:00:00.000Z") + (sourceSequence - 1000) * 1000,
    ).toISOString();
    const sourceRevision = createHash("sha1").update(release).digest("hex");
    return `${JSON.stringify({
      buildMetadata: {
        images: Object.fromEntries(
          [...RELEASE_IMAGES]
            .sort((a, b) => a.localeCompare(b))
            .map((name) => [
              name,
              { builtAt, coldRefreshedAt: builtAt, inputHash: "0".repeat(64), sourceRevision },
            ]),
        ),
        version: 1,
      },
      createdAt: builtAt,
      databaseMigrationHead: head,
      images: Object.fromEntries(Object.entries(images).sort(([a], [b]) => a.localeCompare(b))),
      producer: {
        event: "push",
        repository: "openmapx/openmapx",
        runAttempt: 1,
        runId: 1,
        sourceRevision,
        workflowPath: ".github/workflows/ci.yml",
      },
      release,
      schemaVersion: 1,
      sourceSequence,
      stateEpoch: services.RELEASE_STATE_EPOCH,
    })}`;
  }

  /** Release N is selected at install; N+1 is what `main` points at afterwards. */
  private publishReleases(options: HostOptions) {
    const newest = JSON.parse(
      readFileSync(join(REPO, "apps/api/src/db/migrations/meta/_journal.json"), "utf8"),
    ).entries.at(-1) as { tag: string; when: number };
    Object.assign(this.migrationHeads.current, { tag: newest.tag, when: newest.when });
    Object.assign(
      this.migrationHeads.next,
      options.migrates
        ? { tag: "9999_crash_point_migration", when: newest.when + 60_000 }
        : this.migrationHeads.current,
    );
    const publish = (
      release: string,
      head: { tag: string; when: number },
      images: Record<string, string>,
    ) => {
      for (const name of RELEASE_IMAGES) {
        const { digest, imageId } = this.engine.publishImage([`${REGISTRY}/${name}:${release}`], {
          labels: {
            "org.opencontainers.image.version": release,
            "openmapx.configuration-handoff.version": "1",
            "openmapx.release-helper.versions": "1",
          },
        });
        this.imageNames.set(imageId, name);
        images[name] = `${REGISTRY}/${name}@${digest}`;
      }
      const manifest = this.releaseManifest(release, images, head);
      const published = this.engine.publishImage([`${MANIFEST_REPOSITORY}:${release}`], {
        files: { "/release-manifest.json": manifest },
        healthcheck: false,
      });
      return { ...published, manifest };
    };
    this.release.current = "crash-release-n";
    this.release.next = "crash-release-n1";
    const current = publish(
      this.release.current,
      { ...this.migrationHeads.current },
      this.releaseImages.current,
    );
    const next = publish(
      this.release.next,
      { ...this.migrationHeads.next },
      this.releaseImages.next,
    );
    this.engine.retag(`${MANIFEST_REPOSITORY}:main`, current.imageId);
    this.nextManifestImage = next.imageId;
  }

  private nextManifestImage = "";

  /** Points the followed release channel at N+1, as a new publication would. */
  private publishNextRelease() {
    this.engine.retag(`${MANIFEST_REPOSITORY}:main`, this.nextManifestImage);
  }

  private publishThirdPartyImages() {
    const config = spawnText(
      realDocker() as string,
      [
        "compose",
        "--env-file",
        join(this.infraDir, ".env"),
        "-f",
        join(this.infraDir, "state/ops-agent/configuration/current/docker-compose.generated.yml"),
        "config",
        "--format",
        "json",
      ],
      this.infraDir,
    );
    const model = JSON.parse(config) as { services: Record<string, { image: string }> };
    for (const spec of Object.values(model.services)) {
      if (spec.image.startsWith(`${REGISTRY}/`)) continue;
      if (!this.thirdPartyImages.includes(spec.image)) this.thirdPartyImages.push(spec.image);
      this.engine.publishImage([spec.image]);
      this.engine.preload(spec.image);
    }
    this.thirdPartyImages.sort((a, b) => a.localeCompare(b));
  }

  private readonly thirdPartyImages: string[] = [];

  /** The images of release N's generation outside the release: the engines and
   * other third-party services, as their references name them. */
  engineImages(): readonly string[] {
    return this.thirdPartyImages;
  }

  private writeEnvironment() {
    const values = {
      DOMAIN: "localhost",
      ACME_EMAIL: "crash-points@example.org",
      POSTGRES_PASSWORD: secret(),
      BETTER_AUTH_SECRET: secret(),
      OPENMAPX_HOST_DIR: this.hostDir,
      DOCKER_GID: String(process.getegid?.() ?? 0),
      TRANSITOUS_COUNTRIES: "de",
      TRANSITOUS_SYNC_CRON: "disabled",
      // The first notable-places build downloads from Wikidata for minutes and
      // holds the data-manager target meanwhile; the suite stays offline.
      NOTABLE_PLACES_REFRESH_CRON: "off",
      OPENMAPX_RELEASE: "main",
      OPENMAPX_RELEASE_MANIFEST_REPOSITORY: MANIFEST_REPOSITORY,
      OPENMAPX_DOCKER_CONFIG_DIR: join(this.root, "docker-config"),
    };
    mkdirSync(values.OPENMAPX_DOCKER_CONFIG_DIR, { recursive: true, mode: 0o700 });
    Object.assign(values, this.environment);
    Object.assign(this.environment, values);
    writeFileSync(
      join(this.infraDir, ".env"),
      `${Object.entries(values)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n")}\n`,
      { mode: 0o600 },
    );
  }

  /**
   * Writes one `docker` shim wrapper per caller so Compose invocations that
   * strip the caller's environment to `composeEnvironment()` still reach the
   * fake engine with their caller role intact.
   */
  private writeDockerShims() {
    this.writeDockerShim(this.binDir, {});
    for (const caller of ["api", "dm", "agent", "helper", "container", "host-cli", "launcher"]) {
      this.writeDockerShim(join(this.binDir, caller), { role: caller });
    }
  }

  private writeDockerShim(dir: string, config: { role?: string; commandId?: string }) {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const configPath = join(dir, "shim.json");
    writeFileSync(configPath, JSON.stringify({ engine: this.engine.url, ...config }), {
      mode: 0o644,
    });
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(SHIM)} --openmapx-crash-config ${JSON.stringify(configPath)} "$@"\n`,
      { mode: 0o755 },
    );
  }

  /**
   * The `docker` shim of one operator command's processes of `caller`. Its
   * config names the command, so every Docker call of the command and the
   * containers it starts, through either launcher level, are the command's,
   * whatever environment a call keeps.
   */
  private commandShim(caller: string, commandId: string): string {
    const dir = join(this.binDir, "commands", commandId, caller);
    if (!existsSync(join(dir, "docker"))) this.writeDockerShim(dir, { role: caller, commandId });
    return dir;
  }

  /** The PATH every process of this host sees: the Docker shim first, the
   * operator command's own when it runs for one. */
  private path(caller?: string, commandId?: string | null): string {
    return [
      ...(caller && commandId ? [this.commandShim(caller, commandId)] : []),
      ...(caller ? [join(this.binDir, caller)] : []),
      this.binDir,
      dirname(process.execPath),
      "/usr/local/sbin",
      "/usr/local/bin",
      "/usr/sbin",
      "/usr/bin",
      "/sbin",
      "/bin",
    ].join(":");
  }

  private roleEnvironment(role: Role, container: ContainerRecord): Record<string, string> {
    const env: Record<string, string> = {};
    for (const entry of container.Config.Env) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    delete env.REDIS_URL;
    delete env.REDIS_PASSWORD_FILE;
    delete env.NODE_OPTIONS;
    Object.assign(env, this.roleOverrides[role] ?? {});
    Object.assign(env, {
      PATH: this.path(role),
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(this.ports[role]),
      OPENMAPX_CRASH_DOCKER_ENGINE: this.engine.url,
      OPENMAPX_CRASH_ROLE: role,
    });
    // Each role keeps its own database role and password file from the
    // rendered service; only the server and database are this host's.
    if (env.DATABASE_URL) {
      const url = new URL(env.DATABASE_URL);
      url.hostname = this.databaseServer.hostname;
      url.port = this.databaseServer.port;
      url.pathname = `/${this.databaseName}`;
      env.DATABASE_URL = url.toString();
    }
    if (role === "api") {
      env.OPS_AGENT_URL = this.proxies["api->agent"].url;
      env.DATA_MANAGER_URL = this.proxies["api->dm"].url;
    } else if (role === "dm") {
      env.OPS_AGENT_URL = this.proxies["dm->agent"].url;
      env.INTERNAL_API_URL = `http://127.0.0.1:${this.ports.api}`;
    } else {
      env.DATA_MANAGER_URL = this.proxies["agent->dm"].url;
    }
    return env;
  }

  private binds(container: ContainerRecord): BindMount[] {
    return container.Mounts.filter(
      (mount) => (mount.Type === "bind" || mount.Type === "volume") && mount.Source,
    ).map((mount) => ({
      source: mount.Source,
      target: mount.Destination,
      readOnly: !mount.RW,
    }));
  }

  private identity(container: ContainerRecord) {
    const [uid, gid] = container.Config.User.split(":").map(Number);
    return {
      uid: Number.isInteger(uid) ? (uid as number) : (process.geteuid?.() ?? 0),
      gid: Number.isInteger(gid) ? (gid as number) : (process.getegid?.() ?? 0),
      groups: (container.HostConfig.GroupAdd ?? []).map(Number).filter(Number.isInteger),
    };
  }

  /** The image command of a role, as its Dockerfile runs it. */
  private roleCommand(role: Role): { argv: string[]; cwd: string } {
    const bundles = this.bundles as RuntimeBundles;
    if (role === "agent")
      return {
        argv: [process.execPath, join(bundles.opsAgent, "agent.mjs")],
        cwd: join(REPO, "apps/ops-agent"),
      };
    if (role === "dm")
      return {
        argv: [process.execPath, join(bundles.dataManager, "supervisor.mjs")],
        cwd: join(REPO, "services/data-manager"),
      };
    return {
      argv: [process.execPath, "--import", TSX, join(REPO, "apps/api/src/server.ts")],
      cwd: join(REPO, "apps/api"),
    };
  }

  private async startRoleProcess(role: Role, container: ContainerRecord) {
    await this.stopRoleProcess(role);
    // A role started again must not race its predecessor's socket.
    const port = this.ports[role];
    await waitFor(async () => ((await portFree(port)) ? true : undefined), {
      timeoutMs: 30_000,
      what: `${role}'s port ${port} to be free`,
      intervalMs: 200,
    });
    const command = this.roleCommand(role);
    const launched = launchContained({
      name: `${role}-${Date.now()}`,
      workDir: this.workDir,
      argv: command.argv,
      env: this.roleEnvironment(role, container),
      binds: this.binds(container),
      ...this.identity(container),
      cwd: command.cwd,
    });
    const record: RoleProcess = { role, process: launched, killedByTest: false };
    this.roles.set(role, record);
    await launched.started;
    const startedAt = Date.now();
    void launched.exited.then(({ code, signal }) => {
      try {
        writeFileSync(
          join(this.workDir, `${role}.log`),
          `${launched.output()}\n[crash-points] ${role} exited (${code ?? signal})\n`,
          { flag: "a" },
        );
      } catch (error) {
        // A role that a recreate started while the host closed exits after
        // the host's files are gone.
        if (!this.closed) throw error;
      }
      if (this.closed || record.killedByTest || this.roles.get(role) !== record) return;
      // The container's restart policy: a crashed process comes back, with
      // Docker's doubling delay while it keeps crashing right away.
      const quick = Date.now() - startedAt < 10_000;
      const delay = quick ? Math.min((this.restartDelays.get(role) ?? 500) * 2, 15_000) : 1000;
      this.restartDelays.set(role, delay);
      setTimeout(() => {
        if (this.closed || this.roles.get(role) !== record) return;
        void this.startRoleProcess(role, container);
      }, delay);
    });
  }

  private readonly restartDelays = new Map<Role, number>();

  private async stopRoleProcess(role: Role) {
    const current = this.roles.get(role);
    if (!current) return;
    this.roles.delete(role);
    current.killedByTest = true;
    current.process.kill("SIGTERM");
    const exited = await Promise.race([
      current.process.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
    ]);
    if (!exited) {
      current.process.kill("SIGKILL");
      await current.process.exited;
    }
  }

  private roleState(role: Role): "running" | "starting" | "exited" {
    const current = this.roles.get(role);
    if (!current || current.killedByTest) return "exited";
    return "running";
  }

  /**
   * `docker run` of a release image: its command runs from the matching
   * bundle, in its own namespaces, with the container's own identity files
   * (`…/containers/<id>/hostname`, `hosts`, `resolv.conf`) as Docker mounts
   * them. A run of the bundled CLI (`node /app/apps/ops-agent/dist/cli.mjs`)
   * is a launcher container: the operator's CLI, in the run's working
   * directory, sending its Docker commands as `launcher`. A container started
   * for an operator command (`commandId`) runs for that command too.
   */
  private runContainer(
    container: ContainerRecord,
    callerEnv: Record<string, string>,
    commandId: string | null,
  ) {
    const bundles = this.bundles as RuntimeBundles;
    const env: Record<string, string> = { HOME: "/tmp" };
    for (const entry of container.Config.Env) {
      const eq = entry.indexOf("=");
      // As Docker does: a bare name takes the client's value, or is unset.
      const value = eq > 0 ? entry.slice(eq + 1) : callerEnv[entry];
      if (value !== undefined) env[eq > 0 ? entry.slice(0, eq) : entry] = value;
    }
    const image = this.imageNames.get(container.Image);
    const command = [...(container.Config.Entrypoint ?? []), ...container.Config.Cmd];
    // The image's init process only forwards signals; the PID namespace's
    // first process takes its place.
    if (command[0]?.endsWith("/tini")) command.splice(0, command[1] === "--" ? 2 : 1);
    const helper = command.some(
      (value) => value.includes("configuration-handoff") || value.includes("release-helper"),
    );
    const launcher = command[0] === "node" && command[1] === OPERATOR_CLI_ENTRY;
    const caller: Caller = helper ? "helper" : launcher ? "launcher" : "container";
    Object.assign(env, {
      PATH: this.path(caller, commandId),
      OPENMAPX_CRASH_DOCKER_ENGINE: this.engine.url,
      OPENMAPX_CRASH_ROLE: caller,
    });
    if (image !== "ops-agent" || command.length === 0)
      return {
        exited: Promise.resolve({
          code: 127,
          stdout: "",
          stderr: `crash-point engine runs only the operations-agent image's commands\n`,
        }),
        kill: () => {},
      };
    const imageDist = `${dirname(OPERATOR_CLI_ENTRY)}/`;
    const argv = command.map((value, index) =>
      index === 0 && value === "node"
        ? process.execPath
        : value.startsWith(imageDist)
          ? join(bundles.opsAgent, value.slice(imageDist.length))
          : value.startsWith("dist/")
            ? join(bundles.opsAgent, value.slice("dist/".length))
            : value,
    );
    const identity = join(this.root, "containers", container.Id);
    writeContainerIdentity(identity, container.Id);
    const launched = launchContained({
      name: `${caller}-${Date.now()}-${container.Id.slice(0, 12)}`,
      workDir: this.workDir,
      argv,
      env,
      binds: this.binds(container),
      ...this.identity(container),
      // A helper runs where its image does; a launcher in the instance, as `-w` names it.
      cwd: (launcher && container.Config.WorkingDir) || join(REPO, "apps/ops-agent"),
      identity,
    });
    this.containerIdentities.set(container.Id, launched.identity);
    if (launcher) this.launchers.push({ containerId: container.Id, commandId, process: launched });
    else this.helpers.add(launched);
    const exited = launched.exited.then(({ code }) => {
      if (helper) writeFileSync(join(this.workDir, "helper.log"), launched.output(), { flag: "a" });
      this.helpers.delete(launched);
      const index = this.launchers.findIndex((entry) => entry.process === launched);
      if (index >= 0) this.launchers.splice(index, 1);
      return { code: code ?? 137, stdout: launched.stdout(), stderr: launched.stderr() };
    });
    return { exited, kill: (signal: "SIGTERM" | "SIGKILL") => launched.kill(signal) };
  }

  private async waitReady(roles: Role[], timeoutMs = 180_000) {
    for (const role of roles) {
      await waitFor(
        async () => {
          const current = this.roles.get(role);
          if (!current) return undefined;
          const response = await fetch(`http://127.0.0.1:${this.ports[role]}${READINESS[role]}`, {
            signal: AbortSignal.timeout(2000),
          });
          return response.status === 200 ? true : undefined;
        },
        { timeoutMs, what: `${role} to answer`, intervalMs: 500 },
      ).catch((error) => {
        throw new Error(`${(error as Error).message}\n${this.logs(role).slice(-4000)}`);
      });
    }
  }

  logs(role: Role | "helper"): string {
    const live = role === "helper" ? "" : (this.roles.get(role)?.process.output() ?? "");
    const file = join(this.workDir, `${role}.log`);
    return `${existsSync(file) ? readFileSync(file, "utf8") : ""}${live}`;
  }

  async cli(args: string[], options: { env?: Record<string, string> } = {}): Promise<CliResult> {
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ["--import", TSX, join(REPO, "packages/cli/src/index.ts"), ...args],
        {
          cwd: this.hostDir,
          env: {
            HOME: process.env.HOME ?? this.root,
            PATH: this.path("host-cli"),
            OPENMAPX_ROOT_DIR: this.hostDir,
            OPENMAPX_CRASH_DOCKER_ENGINE: this.engine.url,
            OPENMAPX_CRASH_ROLE: "host-cli",
            ...options.env,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }

  private async cliOk(args: string[]) {
    const result = await this.cli(args);
    if (result.code !== 0)
      throw new Error(
        `openmapx ${args.join(" ")} exited ${result.code}\n${result.stdout}\n${result.stderr}\nunsupported docker: ${this.engine.unsupported.join("\n")}`,
      );
    return result;
  }

  /**
   * Runs an operator's `openmapx` command on the host and resolves once it
   * ended. Through the launcher (the default) it is the installed script,
   * `sh <root>/bin/openmapx <argv>`, run as the instance's owner with no
   * Docker host or context set, as an operator runs it; with `via:
   * "checkout"` it is the checkout's CLI. Its output is kept in
   * `work/operator-<n>.log`. A command still running after `timeoutMs` is
   * killed with what it started, and the wait fails.
   */
  async operator(argv: string[], options: OperatorOptions = {}): Promise<CliResult> {
    return (await this.startOperator(argv, options)).done;
  }

  /** Starts an operator's command (see {@link operator}) and returns it in flight. */
  async startOperator(argv: string[], options: OperatorOptions = {}): Promise<OperatorRun> {
    const via = options.via ?? "launcher";
    // Concurrent commands must wait for the same complete, exclusively created launcher.
    if (via === "launcher") {
      this.launcherReady ??= this.installLauncher();
      await this.launcherReady;
    }
    if (options.apiDown) await this.stopService("api");
    const number = ++this.operatorCommands;
    // Names the command in its shim, which every launcher it starts, at
    // either level, inherits: its kill and its timeout reach only those.
    const commandId = `operator-${String(number).padStart(3, "0")}`;
    const home = process.env.HOME ?? this.root;
    const child =
      via === "launcher"
        ? spawn("sh", [this.launcherPath, ...argv], {
            cwd: this.hostDir,
            // Nothing else of a shell's environment: the script passes none
            // of it on, and its own `docker` is the host's (the shim).
            env: {
              HOME: home,
              PATH: this.path("host-cli", commandId),
              OPENMAPX_ROOT_DIR: this.hostDir,
            },
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          })
        : spawn(
            process.execPath,
            ["--import", TSX, join(REPO, "packages/cli/src/index.ts"), ...argv],
            {
              cwd: this.hostDir,
              env: {
                HOME: home,
                PATH: this.path("host-cli", commandId),
                OPENMAPX_ROOT_DIR: this.hostDir,
                OPENMAPX_CRASH_DOCKER_ENGINE: this.engine.url,
                OPENMAPX_CRASH_ROLE: "host-cli",
              },
              stdio: ["ignore", "pipe", "pipe"],
              detached: true,
            },
          );
    this.operatorProcesses.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const ended = new Promise<CliResult>((resolve) => {
      child.once("close", (code, signal) => {
        this.operatorProcesses.delete(child);
        resolve({ code: code ?? exitCodeOf(signal), stdout, stderr });
      });
    });
    // The launcher containers of this command that run, never another command's.
    const own = () => commandLaunchers(this.launchers, commandId);
    const signal = async (name: "SIGTERM" | "SIGKILL"): Promise<number> => {
      if (via === "launcher") {
        const newest = own().at(-1);
        return newest ? this.signalLauncher(newest.containerId, name) : 0;
      }
      if (child.exitCode !== null || child.signalCode !== null) return 0;
      // A kill takes the CLI's Docker clients with it; a stop is Ctrl-C's
      // SIGTERM to the CLI alone, which it handles.
      if (name === "SIGKILL") killProcessGroup(child, "SIGKILL");
      else child.kill("SIGTERM");
      if (name === "SIGKILL") await ended;
      return 1;
    };
    const timeoutMs = options.timeoutMs ?? OPERATOR_WAIT_MS;
    const done = (async () => {
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        ended,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (outcome) {
        this.keepOperatorLog(number, via, argv, outcome);
        return outcome;
      }
      for (const launcher of own().reverse())
        await this.signalLauncher(launcher.containerId, "SIGKILL");
      killProcessGroup(child, "SIGKILL");
      const killed = await ended;
      this.keepOperatorLog(number, via, argv, killed, `killed after ${timeoutMs / 1000} s`);
      throw new Error(
        `openmapx ${argv.join(" ")} did not end within ${timeoutMs / 1000} s and was killed; last calls:\n${this.lastCalls()}\n${killed.stdout}\n${killed.stderr}`,
      );
    })();
    // A scenario that only kills the command may never await it.
    done.catch(() => undefined);
    return { done, kill: () => signal("SIGKILL"), stop: () => signal("SIGTERM") };
  }

  /** Writes one operator command's output to `work/operator-<n>.log`, which a failed scenario keeps. */
  private keepOperatorLog(
    number: number,
    via: OperatorVia,
    argv: readonly string[],
    result: CliResult,
    note?: string,
  ) {
    try {
      writeFileSync(
        join(this.workDir, `operator-${String(number).padStart(3, "0")}.log`),
        `$ openmapx ${argv.join(" ")} (${via})\n--- stdout\n${result.stdout}\n--- stderr\n${result.stderr}\n--- exit ${result.code}${note ? ` (${note})` : ""}\n`,
        { mode: 0o600 },
      );
    } catch (error) {
      // A command that ends while the host is removed has nowhere to be logged.
      if (!this.closed) throw error;
    }
  }

  /** The newest Docker invocations, for a failure's message. */
  private lastCalls(count = 12): string {
    return this.engine.trace
      .slice(-count)
      .map((call) => `${call.caller} ${call.code ?? "…"} ${call.args.join(" ").slice(0, 200)}`)
      .join("\n");
  }

  /**
   * Signals a launcher container as `docker kill --signal` does; resolves with
   * 1 once delivered (for SIGKILL, once it ended), or 0 when it no longer runs.
   */
  private async signalLauncher(containerId: string, name: "SIGTERM" | "SIGKILL"): Promise<number> {
    if (!this.engine.running(containerId)) return 0;
    try {
      await this.engine.kill(containerId, name);
      return 1;
    } catch {
      // It ended meanwhile.
      return 0;
    }
  }

  /** The newest launcher container that runs, or undefined without one. */
  private newestLauncher(): { containerId: string } | undefined {
    return this.launchers.filter((launcher) => this.engine.running(launcher.containerId)).at(-1);
  }

  /**
   * Kills the operator's command that runs now, as `docker kill` of its
   * newest launcher container does: after a re-execution, the candidate's
   * container that holds the update's lease. Without a launcher container, it
   * kills the newest checkout CLI's process group. Resolves with how many it
   * killed.
   */
  async killOperator(): Promise<number> {
    const launcher = this.newestLauncher();
    if (launcher) return this.signalLauncher(launcher.containerId, "SIGKILL");
    const child = [...this.operatorProcesses].at(-1);
    if (!child) return 0;
    const ended = new Promise((resolve) => child.once("close", resolve));
    killProcessGroup(child, "SIGKILL");
    await ended;
    return 1;
  }

  /**
   * Stops the operator's command that runs now as Ctrl-C does: SIGTERM to its
   * newest launcher container (Docker forwards a client's signal to it), or
   * to the newest checkout CLI, never followed by SIGKILL. Resolves with how
   * many it signalled.
   */
  async stopOperator(): Promise<number> {
    const launcher = this.newestLauncher();
    if (launcher) return this.signalLauncher(launcher.containerId, "SIGTERM");
    const child = [...this.operatorProcesses].at(-1);
    if (!child) return 0;
    child.kill("SIGTERM");
    return 1;
  }

  /** Stops a service's container as `docker stop` does and, for a role, waits
   * until it no longer answers. */
  async stopService(service: string): Promise<void> {
    await this.engine.stop(this.containerId(service));
    const role = ROLE_OF_SERVICE[service];
    if (role)
      await waitFor(async () => ((await this.answers(role)) ? undefined : true), {
        timeoutMs: 30_000,
        what: `${service} to stop answering`,
      });
  }

  /**
   * `openmapx update check`, as an operator runs it before an update. It must
   * name the checked release and its manifest digest and offer exactly that
   * pair to `update apply`; a check that finds N+1 records its digest for
   * {@link applyUpdate}.
   */
  async checkUpdate(
    options: OperatorOptions = {},
  ): Promise<{ releaseId: string; digest: string; output: CliResult }> {
    const output = await this.operator(["update", "check"], options);
    const text = `${output.stdout}\n${output.stderr}`;
    const releaseId = /Checked release: ([A-Za-z0-9._-]+)/.exec(text)?.[1];
    const digest = /Manifest digest: (?:sha256:)?([a-f0-9]{64})/.exec(text)?.[1];
    if (output.code !== 0 || !releaseId || !digest)
      throw new Error(`openmapx update check exited ${output.code} without a release:\n${text}`);
    const offered =
      /Apply it: openmapx update apply --release-id ([A-Za-z0-9._-]+) --digest (?:sha256:)?([a-f0-9]{64})/.exec(
        text,
      );
    if (offered?.[1] !== releaseId || offered[2] !== digest)
      throw new Error(`openmapx update check did not offer to apply ${releaseId}:\n${text}`);
    if (releaseId === this.release.next) this.release.nextDigest = digest;
    return { releaseId, digest, output };
  }

  /**
   * `openmapx update apply` of release N+1, as `update check` offered it
   * (which runs first when N+1 was not checked yet), without the pre-update
   * backup unless `backup` is set. Resolves once the command ended.
   */
  async applyUpdate(options: ApplyOptions = {}): Promise<ApplyResult> {
    return (await this.startApply(options)).done;
  }

  /** Starts `update apply` (see {@link applyUpdate}) and returns it in flight. */
  async startApply(options: ApplyOptions = {}): Promise<OperatorRun<ApplyResult>> {
    const { backup = false, ...operator } = options;
    if (!this.release.nextDigest) await this.checkUpdate({ via: operator.via });
    const run = await this.startOperator(
      [
        "update",
        "apply",
        "--release-id",
        this.release.next,
        "--digest",
        this.release.nextDigest,
        ...(backup ? [] : ["--no-backup"]),
      ],
      operator,
    );
    const release = this.release.next;
    const done = run.done.then((result) => ({
      ...result,
      ...reportedApply(`${result.stdout}\n${result.stderr}`, release),
    }));
    done.catch(() => undefined);
    return { done, kill: run.kill, stop: run.stop };
  }

  get unsupportedDocker(): readonly string[] {
    return this.engine.unsupported;
  }

  async kill(role: Role): Promise<void> {
    const current = this.roles.get(role);
    if (!current) return;
    current.killedByTest = true;
    current.process.kill("SIGKILL");
    await current.process.exited;
  }

  /** Starts a killed role again in its existing container, as Docker's restart policy would. */
  async restart(role: Role): Promise<void> {
    const container = [...this.engine.containers.values()].find(
      (value) => value.service === SERVICE_OF_ROLE[role],
    );
    if (!container) throw new Error(`No container runs ${role}`);
    await this.startRoleProcess(role, container);
    await this.waitReady([role]);
  }

  /** Holds the first matching Docker invocation until released. `timeoutMs`
   * (180 s by default) bounds how long `entered` waits for it. */
  blockDocker(match: DockerMatch, options: { skip?: number; timeoutMs?: number } = {}): HeldEffect {
    const { timeoutMs = 180_000, ...holding } = options;
    const rule: FaultRule = this.engine.hold(
      (invocation) => matches(match, invocation, (args) => this.changes(args)),
      holding,
    );
    // A run that never reaches the effect fails with what the engine saw last,
    // instead of hanging until the suite's own timeout.
    const entered = Promise.race([
      rule.entered,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `No Docker invocation matched ${JSON.stringify(match)} within ${timeoutMs / 1000} s; last calls:\n${this.engine.trace
                  .slice(-12)
                  .map(
                    (call) =>
                      `${call.caller} ${call.code ?? "…"} ${call.args.join(" ").slice(0, 200)}`,
                  )
                  .join("\n")}`,
              ),
            ),
          timeoutMs,
        );
        void rule.entered.then(() => clearTimeout(timer));
      }),
    ]);
    entered.catch(() => undefined);
    return {
      entered,
      release: () => rule.release(),
      fail: (message = "Error response from daemon: injected failure") =>
        rule.release({ fail: message }),
    };
  }

  /** The next container created for the service reports unhealthy. */
  unhealthyAfterRecreate(service: string) {
    this.engine.unhealthyServices.add(service);
  }

  /** The service's container from release N+1's image reports unhealthy once
   * the database migration committed: every one started until `remove`, as
   * a broken image keeps failing. A container of release N's image stays
   * healthy. */
  unhealthyAfterMigration(service: (typeof RELEASE_IMAGES)[number]): { remove(): void } {
    const image = this.releaseImageId("next", service);
    const accepts = (container: ContainerRecord) =>
      this.migrationCommitted && container.service === service && container.Image === image;
    this.engine.unhealthyWhen.add(accepts);
    return { remove: () => this.engine.unhealthyWhen.delete(accepts) };
  }

  /** The next container started for the service fails one healthcheck probe
   * `delayMs` after it became healthy, while it keeps running. */
  failProbeAfter(service: string, delayMs: number) {
    this.engine.probeFailures.set(service, delayMs);
  }

  private migrationFault?: MigrationFault;
  private migrationCommitted = false;

  /** The next database migration fails before it commits anything. */
  failMigration() {
    this.migrationFault = { kind: "fail" };
  }

  /**
   * Kills the operator's update once its attempt reaches `phase`, as
   * {@link killOperator} does, and returns how many it killed. For
   * `migrating`, the next migration is held running (after it committed, with
   * `migrationCommitted`, or before, so stopping it rolls its transaction
   * back) and the operator is killed while it runs; the migration container
   * keeps running until it is stopped, as Docker's would. Call it before the
   * update is started.
   */
  async killOperatorDuringPhase(
    phase: string,
    options: { migrationCommitted?: boolean } = {},
  ): Promise<number> {
    if (phase === "migrating") {
      const started = Promise.withResolvers<void>();
      this.migrationFault = {
        kind: "hold",
        committed: options.migrationCommitted ?? false,
        started,
      };
      let ran = false;
      void started.promise.then(() => {
        ran = true;
      });
      await waitFor(() => (ran ? true : undefined), {
        timeoutMs: JOB_WAIT_MS,
        what: "the database migration to run",
      });
    } else
      await waitFor(() => (this.update()?.phase === phase ? true : undefined), {
        timeoutMs: JOB_WAIT_MS,
        what: `the update's attempt to reach ${phase}`,
      });
    return this.killOperator();
  }

  /** A `docker compose run` the release helper starts: only the API's migration
   * runs, against the host's database, as the fault set for it says. */
  private runOneOff(container: ContainerRecord) {
    const refused = (stderr: string) => ({
      exited: Promise.resolve({ code: 127, stdout: "", stderr }),
      kill: () => {},
    });
    if (!container.Config.Cmd.includes("dist/migrate.js"))
      return refused("crash-point engine runs only the API's migration in a one-off container\n");
    const fault = this.migrationFault;
    this.migrationFault = undefined;
    if (fault?.kind === "fail")
      return {
        exited: Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "Database migration failed: injected failure\n",
        }),
        kill: () => {},
      };
    const ended = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
    // A stop ends the migration: one still open rolls its transaction back,
    // one that already committed keeps its rows and only exits.
    const kill = (signal: "SIGTERM" | "SIGKILL") =>
      ended.resolve({
        code: signal === "SIGKILL" ? 137 : 143,
        stdout: "",
        stderr: fault?.committed
          ? "Database migration stopped after it committed\n"
          : "Database migration stopped before it finished; it rolled back\n",
      });
    void (async () => {
      try {
        if (!fault || fault.committed) await this.commitMigration();
        if (fault) fault.started.resolve();
        else ended.resolve({ code: 0, stdout: "", stderr: "" });
      } catch (error) {
        ended.resolve({ code: 1, stdout: "", stderr: `${(error as Error).message}\n` });
      }
    })();
    return { exited: ended.promise, kill };
  }

  /** What the candidate's migration leaves in the ledger: a row at its head. */
  private async commitMigration() {
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      await database`
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${`crash-point-${this.migrationHeads.next.tag}`}, ${this.migrationHeads.next.when})`;
    } finally {
      await database.end({ timeout: 2 });
    }
    this.migrationCommitted = true;
  }

  /** A backup's `pg_dump`: the migration ledger's rows, which is what the
   * database fingerprint and a restore's version check read. */
  private async dumpLedger(): Promise<string> {
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      const rows = await database<{ hash: string; created_at: string }[]>`
        SELECT hash, created_at::text AS created_at FROM drizzle.__drizzle_migrations ORDER BY id`;
      return `${DUMP_MARKER}\n${JSON.stringify(rows.map((row) => [row.hash, row.created_at]))}\n`;
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  /** A restore's swap: the ledger becomes the archive's rows again. */
  private async restoreLedger(archive: string) {
    if (this.runningMigrations().length)
      throw Error("A migration still runs during database restore");
    const rows = JSON.parse(archive.slice(DUMP_MARKER.length + 1)) as [string, string][];
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      await database.begin(async (transaction) => {
        await transaction`DELETE FROM drizzle.__drizzle_migrations`;
        for (const [hash, createdAt] of rows)
          await transaction`
            INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
            VALUES (${hash}, ${createdAt}::bigint)`;
      });
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  /** Inspect the fixture database independently of the CLI and its attempt lease. */
  async releaseFence(updateId: string | undefined) {
    if (!updateId) throw Error("No update id was recorded");
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      const [row] = await database<{ status: string; outcome: string | null }[]>`
        SELECT status, outcome FROM data_manager.configuration_fence
        WHERE maintenance_id=${updateId}::uuid AND candidate_id=${updateId}::uuid
          AND input->'ownerPrepare'->>'executor'='host-cli'`;
      return row ?? null;
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  runningMigrations(): string[] {
    return [...this.engine.containers.values()]
      .filter((c) => c.State.Running && c.Config.Cmd.includes("dist/migrate.js"))
      .map((c) => c.Id);
  }

  /** The newest migration the database's ledger records (`created_at`), as
   * the database fingerprint reads it; null when it records none. */
  async migrationHead(): Promise<number | null> {
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      const [row] = await database<{ newest: string | null }[]>`
        SELECT max(created_at)::text AS newest FROM drizzle.__drizzle_migrations`;
      return row?.newest ? Number(row.newest) : null;
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  /** The migration head a release's manifest names (`when`). */
  releaseMigrationHead(release: "current" | "next"): number {
    return this.migrationHeads[release].when;
  }

  /** Lists `label` as the interface versions of release N+1's release helper,
   * on its operations-agent image's `openmapx.release-helper.versions`. */
  candidateHelperVersions(label: string) {
    const image = this.engine.images.get(this.releaseImageId("next", "ops-agent"));
    if (!image) throw new Error("Release N+1's operations-agent image is unknown");
    image.Labels[RELEASE_HELPER_IMAGE_LABEL] = label;
  }

  /** Removes a local image, as `docker image rm --force` would; the registry keeps it. */
  removeImage(reference: string) {
    this.engine.removeImage(reference);
  }

  /** Whether the host has the image a reference names. */
  hasImage(reference: string): boolean {
    return this.engine.references.has(reference);
  }

  /** Whether a role's readiness route answers 200 now. */
  async answers(role: Role): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.ports[role]}${READINESS[role]}`, {
        signal: AbortSignal.timeout(2000),
      });
      return response.status === 200;
    } catch {
      return false;
    }
  }

  /**
   * The host restarts: every process ends at once, the roles', the helpers',
   * the operator's commands and their launcher containers, as the machine
   * goes down. Docker then starts again the role containers that were up, as
   * their restart policy says; a container `docker run` started without one
   * stays exited, and one started with `--rm` is gone. Resolves once the
   * roles answer again.
   */
  async restartHost(): Promise<void> {
    const up = [...this.engine.containers.values()].filter(
      (container) =>
        container.service !== undefined &&
        ROLE_SERVICES.has(container.service) &&
        container.Config.Labels["com.docker.compose.oneoff"] !== "True" &&
        container.State.Status !== "exited" &&
        container.State.Status !== "created",
    );
    const roles = [...this.roles.values()];
    this.roles.clear();
    for (const role of roles) {
      role.killedByTest = true;
      role.process.kill("SIGKILL");
    }
    await Promise.all([this.killHelpers(), this.killOperatorProcesses()]);
    await Promise.all(roles.map((role) => role.process.exited));
    for (const container of up)
      await this.startRoleProcess(roleOf(container.service as string), container);
    await this.waitReady(up.map((container) => roleOf(container.service as string)));
  }

  /** Make publication of the service selection fail until the obstruction is removed. */
  blockSelectionWrite(): () => void {
    const path = services.serviceSelectionPath(this.infraDir);
    rmSync(path, { force: true });
    mkdirSync(path);
    return () => rmSync(path, { recursive: true });
  }

  selectionMatchesCurrent(): boolean {
    const current = join(
      this.infraDir,
      services.CURRENT_CONFIGURATION,
      services.SERVICE_SELECTION_FILE,
    );
    return readFileSync(current).equals(readFileSync(services.serviceSelectionPath(this.infraDir)));
  }

  /** The configuration generation the host's pointer names now. */
  currentRevision(): string | null {
    return services.currentConfigurationGeneration(this.infraDir);
  }

  /** The newest update the host's records name, or null when there is none. */
  update(): UpdateView | null {
    const update = services.listReleaseUpdates(this.infraDir)[0];
    if (!update) return null;
    const progress = services.readReleaseProgress(this.infraDir, update.updateId);
    const attempts = services.listReleaseAttempts(this.infraDir, update.updateId);
    const newest = attempts.at(-1);
    const open = services.openReleaseUpdate(this.infraDir);
    return {
      updateId: update.updateId,
      fromRevisionId: update.from.revisionId,
      committedRevisionId: progress?.committedRevisionId ?? null,
      open: open?.update.updateId === update.updateId,
      outcome:
        newest !== undefined && progress?.attemptId === newest.attemptId
          ? (progress.outcome ?? null)
          : null,
      phase: progress?.phase ?? null,
      failedService: progress?.failedService ?? null,
      attempts: attempts.map((attempt) => ({
        mode: attempt.mode,
        launchedBy: attempt.launchedBy,
        leaseId: attempt.leaseId,
        launcherContainerId: attempt.launcherContainerId,
      })),
    };
  }

  /** The newest update's own record (`update.json`), or null without one. */
  updateRecord(): ReleaseUpdateRecord | null {
    const update = services.listReleaseUpdates(this.infraDir)[0];
    return update ? services.readReleaseUpdate(this.infraDir, update.updateId) : null;
  }

  /** Every update directory, including unpublished staging ones (`.host-apply-<id>`). */
  updateDirectories(): string[] {
    const directory = services.releaseUpdatesDirectory(this.infraDir);
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter((name) =>
      /^(?:\.host-apply-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name),
    );
  }

  /**
   * The applies staged and not published (`release-updates/.host-apply-<id>/`),
   * with the lease and launcher container their staged attempt names, if any.
   */
  stagedApplies(): Array<{
    updateId: string;
    attempt: { leaseId: string; launcherContainerId: string | null } | null;
  }> {
    const directory = services.releaseUpdatesDirectory(this.infraDir);
    return this.updateDirectories()
      .filter((name) => name.startsWith(".host-apply-"))
      .map((name) => {
        const file = join(directory, name, "attempt-1.json");
        const attempt = existsSync(file)
          ? (JSON.parse(readFileSync(file, "utf8")) as {
              leaseId: string;
              launcherContainerId: string | null;
            })
          : null;
        return {
          updateId: name.slice(".host-apply-".length),
          attempt: attempt
            ? { leaseId: attempt.leaseId, launcherContainerId: attempt.launcherContainerId }
            : null,
        };
      });
  }

  /** The host operator's audit entries (`state/ops-agent/control-audit.jsonl`), oldest first. */
  controlAudit(): Array<Record<string, unknown> & { action: string }> {
    const file = join(this.infraDir, "state", "ops-agent", "control-audit.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown> & { action: string });
  }

  /** The names of the backups in the host's backup store. */
  backupNames(): string[] {
    const directory = join(this.infraDir, "backups");
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  }

  /** The leases the agent's lease store holds, with their owner and targets. */
  heldLeases(): HeldLease[] {
    const file = join(this.infraDir, "state", "leases", "leases.json");
    if (!existsSync(file)) return [];
    const store = JSON.parse(readFileSync(file, "utf8")) as {
      leases?: Array<{
        leaseId: string;
        ownerKind: string;
        state?: string;
        targets?: string[];
        owner?: { executor?: string; operationKey?: string };
      }>;
    };
    return (store.leases ?? []).map((lease) => ({
      leaseId: lease.leaseId,
      ownerKind: lease.ownerKind,
      executor: lease.owner?.executor ?? "",
      operationKey: lease.owner?.operationKey ?? "",
      targets: [...(lease.targets ?? [])],
      state: lease.state ?? "",
    }));
  }

  /** The host leases an operator's release command holds (`release.apply`, `release.finish`, `release.revert`). */
  hostReleaseLeases(): HeldLease[] {
    return this.heldLeases().filter(
      (lease) => lease.executor === "host-cli" && lease.ownerKind.startsWith("release."),
    );
  }

  /** The container a Compose service runs in now, or undefined without one. */
  serviceContainer(service: string): ServiceContainer | undefined {
    const container = this.engine.serviceContainer(service);
    if (!container) return undefined;
    const files = container.Config.Labels["com.docker.compose.project.config_files"] ?? "";
    return {
      id: container.Id,
      status: container.State.Status,
      ...(container.State.Health ? { health: container.State.Health.Status } : {}),
      imageId: container.Image,
      revisionId: files && !files.includes(",") ? basename(dirname(files)) : undefined,
    };
  }

  registryOutage(down: boolean) {
    this.engine.registryDown = down;
  }

  dropReply(link: Link, match: ReplyMatch): Promise<ProxiedRequest> {
    return this.proxies[link].dropReply(requestMatch(match));
  }

  /** Drop the admission reply but let the agent finish checking the live
   * services before killing the API. Hold the fence request until then so
   * the API cannot observe a finished preparation before it dies. */
  async interruptMaintenancePrepare(): Promise<void> {
    const lost = this.dropReply("api->agent", {
      method: "POST",
      path: /^\/v1\/operations$/,
      kind: "configurationMaintenance.prepare",
    });
    const fence = this.holdRequest("agent->dm", {
      method: "POST",
      path: /\/configuration-maintenance\/prepare$/,
    });
    const [, request] = await Promise.all([lost, fence.entered]);
    await this.kill("api");
    fence.forward();
    await this.waitUntil(
      async () => request.status === 200,
      60_000,
      "the data-manager to confirm the prepared fence",
    );
  }

  /** Keeps the next matching request on a link from its receiver until released. */
  holdRequest(link: Link, match: ReplyMatch): HeldRequest {
    return this.proxies[link].holdRequest(requestMatch(match));
  }

  /** Kills every running helper container, as `docker kill` would. */
  async killHelpers(): Promise<number> {
    const running = [...this.helpers];
    for (const helper of running) helper.kill("SIGKILL");
    await Promise.all(running.map((helper) => helper.exited));
    return running.length;
  }

  /** Ends every operator process on the host and every launcher container's
   * command at once, as a machine going down does. */
  private async killOperatorProcesses(): Promise<void> {
    const launchers = this.launchers.map((launcher) => launcher.process);
    for (const launcher of launchers) launcher.kill("SIGKILL");
    const processes = [...this.operatorProcesses];
    const ended = processes.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once("close", () => resolve());
        }),
    );
    for (const child of processes) killProcessGroup(child, "SIGKILL");
    await Promise.all([...launchers.map((launcher) => launcher.exited), ...ended]);
  }

  /** Cancels a job from the admin panel. */
  async cancelJob(id: string): Promise<{ status: number; body: unknown }> {
    return this.api("POST", `/api/admin/jobs/${id}/cancel`, {}, { fresh: true });
  }

  private readonly roleOverrides: Partial<Record<Role, Record<string, string>>> = {};
  private notablePlacesSource?: { server: Server; requests: number; release: () => void };

  /** Starts a long data job: the data-manager's first notable-places build,
   * whose source answers only when {@link finishLongDataJob} is called. The
   * data-manager restarts with that build enabled, as after an operator
   * turned it on, and the call returns once the job reached its source. */
  async startLongDataJob(): Promise<void> {
    const held: Array<() => void> = [];
    let released = false;
    const source = {
      requests: 0,
      release: () => {
        released = true;
        for (const answer of held.splice(0)) answer();
      },
    } as {
      server: Server;
      requests: number;
      release: () => void;
    };
    // A refusal the build does not retry, so the job ends on the answer; a
    // busy status would be retried, and a retried request held again.
    source.server = createHttpServer((_request, response) => {
      source.requests++;
      const answer = () => response.writeHead(400).end("closed");
      if (released) answer();
      else held.push(answer);
    });
    await new Promise<void>((resolve) => source.server.listen(0, "127.0.0.1", resolve));
    this.notablePlacesSource = source;
    const port = (source.server.address() as { port: number }).port;
    this.roleOverrides.dm = {
      NOTABLE_PLACES_REFRESH_CRON: "0 2 1 * *",
      NOTABLE_PLACES_SPARQL_URL: `http://127.0.0.1:${port}/sparql`,
    };
    await this.restart("dm");
    await waitFor(() => (source.requests > 0 ? true : undefined), {
      timeoutMs: 120_000,
      what: "the long data job to reach its source",
    });
  }

  /** Lets the long data job's source answer (with an error), ending the job. */
  finishLongDataJob(): void {
    this.notablePlacesSource?.release();
  }

  private stateFilesystem?: string;
  /** Fills the agent's state filesystem, so its next write fails with ENOSPC. */
  fillStateFilesystem(): void {
    if (!this.stateFilesystem) throw new Error("Open the host with a small state filesystem");
    const filler = join(this.stateFilesystem, ".crash-point-filler");
    const block = Buffer.alloc(1024 * 1024);
    try {
      for (;;) appendFileSync(filler, block);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOSPC") throw error;
    }
    try {
      for (;;) appendFileSync(filler, Buffer.alloc(1));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOSPC") throw error;
    }
  }

  /** Frees what {@link fillStateFilesystem} took. */
  freeStateFilesystem(): void {
    if (this.stateFilesystem)
      rmSync(join(this.stateFilesystem, ".crash-point-filler"), { force: true });
  }

  /** The requests one fault proxy saw, with the operation kind and status. */
  requests(link: Link): readonly ProxiedRequest[] {
    return this.proxies[link].requests;
  }

  /** Whether an invocation changes the stack's containers, images or database. */
  private changes(args: readonly string[]): boolean {
    return changesStack(args, this.engine.trace);
  }

  /** Invocations that change the stack's containers, images or database. */
  dockerEffects(filter: Partial<DockerMatch> & { since?: number } = {}): Invocation[] {
    const { since = 0, ...match } = filter;
    const changes = (args: readonly string[]) => this.changes(args);
    return this.engine.trace.filter(
      (invocation) =>
        invocation.seq > since &&
        changes(invocation.args) &&
        matches({ command: match.command ?? "any", ...match } as DockerMatch, invocation, changes),
    );
  }

  /** Every Docker invocation of a caller, read-only ones included. */
  dockerCalls(filter: Partial<DockerMatch> & { since?: number } = {}): Invocation[] {
    const { since = 0, ...match } = filter;
    const changes = (args: readonly string[]) => this.changes(args);
    return this.engine.trace.filter(
      (invocation) =>
        invocation.seq > since &&
        matches({ command: match.command ?? "any", ...match } as DockerMatch, invocation, changes),
    );
  }

  /**
   * The launcher's `docker run`s of the CLI after `since`: who sent each (the
   * script on the host is `host-cli`, a re-execution `launcher`), the image it
   * ran, the release it named in `OPENMAPX_LAUNCHER_RELEASE` and the command;
   * the operator command it ran for (`operator-<n>`), the launcher container
   * it started and that container's identity, or null where none started.
   */
  operatorLaunches(since = 0): Array<{
    caller: string;
    image: string;
    release: string | null;
    command: string[];
    commandId: string | null;
    containerId: string | null;
    identity: ContainedIdentity | null;
  }> {
    return this.engine.trace
      .filter((invocation) => invocation.seq > since && operatorLaunch(invocation.args))
      .map(({ caller, args, commandId, containerId }) => {
        const entrypoint = args.indexOf("--entrypoint");
        const release = args
          .find(
            (arg, index) =>
              args[index - 1] === "-e" && arg.startsWith("OPENMAPX_LAUNCHER_RELEASE="),
          )
          ?.slice("OPENMAPX_LAUNCHER_RELEASE=".length);
        return {
          caller,
          image: args[entrypoint + 2] ?? "",
          release: release ?? null,
          command: args.slice(args.indexOf(OPERATOR_CLI_ENTRY) + 1),
          commandId: commandId ?? null,
          containerId: containerId ?? null,
          identity: (containerId && this.containerIdentities.get(containerId)) || null,
        };
      });
  }

  /**
   * The identity the launcher script gives the CLI it runs: the owner of
   * `infra/docker/state` (of the instance before that exists), with the group
   * of the host's Docker socket added, as the script reads them with
   * `ls -ldn` and `ls -ldLn`. A re-execution keeps it.
   */
  launcherIdentity(): ContainedIdentity {
    const state = join(this.infraDir, "state");
    const owner = lstatSync(existsSync(state) ? state : this.hostDir);
    return containedIdentity({
      uid: owner.uid,
      gid: owner.gid,
      groups: [statSync("/var/run/docker.sock").gid],
    });
  }

  /** A point in the Docker trace; later filters count only what follows it. */
  mark(): number {
    return this.engine.trace.at(-1)?.seq ?? 0;
  }

  /** The image each Compose service's container runs. */
  /** The id of the container a Compose service runs in, as `docker ps` shows it. */
  containerId(service: string): string {
    const container = [...this.engine.containers.values()].find(
      (value) => value.service === service,
    );
    if (!container) throw new Error(`No container runs ${service}`);
    return container.Id;
  }

  runningImages(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const container of this.engine.containers.values())
      if (container.service) out[container.service] = container.Image;
    return out;
  }

  /** The image id release N+1 uses for a release image name. */
  releaseImageId(release: "current" | "next", name: (typeof RELEASE_IMAGES)[number]): string {
    const tag = release === "current" ? this.release.current : this.release.next;
    const entry = this.engine.registry.get(`${REGISTRY}/${name}:${tag}`);
    if (!entry) throw new Error(`Unknown release image ${name}`);
    return entry.imageId;
  }

  /** The reference a release's manifest pins for an image name, `<repository>@<digest>`. */
  releaseImageReference(
    release: "current" | "next",
    name: (typeof RELEASE_IMAGES)[number],
  ): string {
    const reference = this.releaseImages[release][name];
    if (!reference || !IMAGE_REFERENCE.test(reference))
      throw new Error(`Unknown release image ${name}`);
    return reference;
  }

  private async adminSession(): Promise<{ cookie: string; userId: string }> {
    if (this.admin) return this.admin;
    const email = `admin-${randomUUID()}@example.org`;
    const password = `Crash-${secret()}`;
    const base = `http://127.0.0.1:${this.ports.api}`;
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://localhost" },
      body: JSON.stringify({ email, password, name: "Crash point administrator" }),
    });
    if (signUp.status >= 400)
      throw new Error(`Administrator sign-up failed: ${signUp.status} ${await signUp.text()}`);
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    let userId: string;
    try {
      const [row] = await database<{ id: string }[]>`
        UPDATE "user" SET role = 'admin', email_verified = true WHERE email = ${email} RETURNING id`;
      if (!row) throw new Error("The administrator account was not created");
      userId = row.id;
    } finally {
      await database.end({ timeout: 2 });
    }
    const signIn = await fetch(`${base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://localhost" },
      body: JSON.stringify({ email, password }),
    });
    if (signIn.status >= 400)
      throw new Error(`Administrator sign-in failed: ${signIn.status} ${await signIn.text()}`);
    const cookie = signIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    this.admin = { cookie, userId };
    return this.admin;
  }

  /** An authenticated administrator request to the API. */
  async api(
    method: string,
    path: string,
    body?: unknown,
    options: { fresh?: boolean; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: unknown }> {
    const { cookie } = await this.adminSession();
    // Maintenance requests are rate limited per client network. A request that
    // must reach admission comes from its own loopback address, as a request
    // from another administrator's workstation would.
    const localAddress = options.fresh
      ? `127.0.0.${10 + (this.clientCounter++ % 240)}`
      : "127.0.0.1";
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port: this.ports.api,
          path,
          method,
          localAddress,
          headers: {
            cookie,
            origin: "https://localhost",
            ...options.headers,
            ...(payload === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(payload),
                }),
          },
          timeout: 60_000,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown = text;
            try {
              parsed = JSON.parse(text);
            } catch {
              // Not JSON.
            }
            resolve({ status: response.statusCode ?? 0, body: parsed });
          });
        },
      );
      request.on("error", reject);
      request.on("timeout", () => request.destroy(new Error(`API ${method} ${path} timed out`)));
      request.end(payload);
    });
  }

  private clientCounter = 0;

  /**
   * Change the default region through Admin. Data Manager and the agent
   * consume it, so applying the reviewed preview fences data jobs, renders
   * a generation and replaces both services before releasing the fence.
   */
  async changeDefaultRegion(defaultRegion: string): Promise<Submission> {
    const current = await this.api("GET", "/api/admin/platform/configuration");
    if (current.status !== 200)
      throw new Error(
        `The platform configuration is unavailable: ${current.status} ${JSON.stringify(current.body)}`,
      );
    const headers = { "idempotency-key": `crash-point-${randomUUID()}` };
    const preview = await this.api(
      "POST",
      "/api/admin/platform/configuration/preview",
      {
        expectedCurrentRevisionId: (current.body as { expectedCurrentRevisionId: string | null })
          .expectedCurrentRevisionId,
        changes: {
          version: 1,
          defaultRegion: { source: "database", value: defaultRegion },
        },
      },
      { fresh: true, headers },
    );
    if (preview.status !== 200)
      throw new Error(
        `The platform preview was refused: ${preview.status} ${JSON.stringify(preview.body)}`,
      );
    const reviewed = (
      preview.body as {
        preview: {
          expectedCurrentRevisionId: string | null;
          previewFingerprint: string;
          requiredConfirmation: Record<string, boolean>;
        };
      }
    ).preview;
    const response = await this.api(
      "POST",
      "/api/admin/platform/configuration/apply",
      {
        expectedCurrentRevisionId: reviewed.expectedCurrentRevisionId,
        previewFingerprint: reviewed.previewFingerprint,
        confirmations: reviewed.requiredConfirmation,
      },
      { fresh: true, headers },
    );
    const jobId = (response.body as { jobId?: unknown })?.jobId;
    return {
      status: response.status,
      body: response.body,
      ...(typeof jobId === "string" ? { jobId } : {}),
    };
  }

  /**
   * Queues an Apply of data-manager as an extension change does when it
   * changes what Data Manager consumes: the retained `service.apply` row,
   * with the request digest the API records, which its job runner takes up.
   */
  async queueDataManagerApply(): Promise<string> {
    const { userId } = await this.adminSession();
    const payload = { service: "data-manager" };
    const key = `crash-point-${randomUUID()}`;
    const digest = createHash("sha256")
      .update("openmapx-maintenance-request-v1\0")
      .update(canonicalJson({ type: "service.apply", payload, actorId: userId }))
      .digest("hex");
    const database = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      const [row] = await database<{ id: string }[]>`
        INSERT INTO admin_job (type, status, created_by_user_id, payload)
        VALUES ('service.apply', 'queued', ${userId},
          ${database.json({ ...payload, _maintenanceRequest: { actorId: userId, key, digest } })})
        RETURNING id`;
      if (!row) throw new Error("The Data Manager Apply was not queued");
      return row.id;
    } finally {
      await database.end({ timeout: 2 });
    }
  }

  /** The agent operations the API submitted, as the agent admitted them. */
  agentOperations(
    kind?: string,
  ): Array<{ kind: string; operationId: string; operationKey?: string }> {
    const seen = new Map<string, { kind: string; operationId: string; operationKey?: string }>();
    const kinds = kind ? requestKinds(kind) : undefined;
    for (const entry of this.proxies["api->agent"].requests) {
      if (entry.method !== "POST" || !entry.kind || !entry.operationId) continue;
      if (kinds && !kinds.includes(entry.kind)) continue;
      seen.set(entry.operationId, {
        kind: entry.kind,
        operationId: entry.operationId,
        ...(entry.operationKey ? { operationKey: entry.operationKey } : {}),
      });
    }
    return [...seen.values()];
  }

  /** A request to the agent's operations contract, as the API makes it. */
  private agentRequest(method: string, path: string, body?: unknown) {
    return bearerRequest(
      `${this.proxies["api->agent"].url}${path}`,
      readFileSync(join(this.infraDir, "secrets", "ops-agent-api-token"), "utf8").trim(),
      method,
      body,
      { "x-ops-protocol-version": String(OPS_PROTOCOL_VERSION) },
    );
  }

  /** A fresh operation key, as the API mints one for a mutation. */
  newOperationKey(): string {
    // A mutation names its deadline in its key and again in each request.
    const deadline = Date.now() + 30 * 60_000;
    const key = createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) });
    this.operationDeadlines.set(key, deadline);
    return key;
  }

  /** Submits one operation to the agent under a key from `newOperationKey`,
   * as the API does, and returns the agent's answer. */
  async submitAgentOperation(
    operationKey: string,
    operation: Record<string, unknown>,
  ): Promise<{ status: number; operationId?: string; body: unknown }> {
    const deadline = this.operationDeadlines.get(operationKey);
    if (deadline === undefined) throw new Error("Unknown operation key; use newOperationKey");
    const now = Date.now();
    const reply = await this.agentRequest("POST", "/v1/operations", {
      version: 1,
      requestId: `ops1_${randomBytes(12).toString("base64url")}`,
      operationKey,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 20_000).toISOString(),
      operation,
      execution: { requestedDeadlineAt: deadline },
    });
    const operationId = (reply.body as { result?: { operationId?: string } }).result?.operationId;
    return { ...reply, ...(operationId ? { operationId } : {}) };
  }

  /** The agent's account of one operation: its state, or why it has none. */
  async operation(
    operationId: string,
  ): Promise<{ status: number; state?: string; errorClass?: string }> {
    const response = await this.agentRequest("GET", `/v1/operations/${operationId}`);
    // A status names a failed operation's class in its own `errorClass`; a
    // refused read names its class in the error envelope.
    const body = response.body as {
      result?: Partial<Pick<OpsJobStatus, "state" | "errorClass">>;
      error?: { class?: string };
    };
    const errorClass = body.result?.errorClass ?? body.error?.class;
    return {
      status: response.status,
      ...(body.result?.state ? { state: body.result.state } : {}),
      ...(errorClass ? { errorClass } : {}),
    };
  }

  /** A job as the admin Activity view reports it. */
  async job(id: string): Promise<JobView> {
    const response = await this.api("GET", `/api/admin/jobs/${id}`);
    if (response.status !== 200) throw new Error(`Job ${id} is unavailable: ${response.status}`);
    const job = response.body as {
      id: string;
      status: string;
      error?: string | null;
      result?: {
        errorCode?: string;
        outcome?: unknown;
        configuration?: { outcome?: unknown } | null;
      } | null;
      logs?: unknown;
    };
    this.lastJobs.set(id, job);
    // A configuration change names its outcome in its configuration result.
    const outcome = job.result?.outcome ?? job.result?.configuration?.outcome;
    return {
      id: job.id,
      status: job.status,
      ...(job.error ? { error: job.error } : {}),
      ...(job.result?.errorCode ? { errorCode: job.result.errorCode } : {}),
      ...(typeof outcome === "string" ? { outcome } : {}),
      terminal: ["succeeded", "failed", "cancelled"].includes(job.status),
    };
  }

  private readonly lastJobs = new Map<string, unknown>();

  /** Waits until an outward condition holds. */
  async waitUntil(probe: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
    await waitFor(async () => ((await probe()) ? true : undefined), {
      timeoutMs,
      intervalMs: 2000,
      what,
    });
  }

  /** The job once terminal, or as it stands when the wait ends: an update the
   * system holds for the operator stays unfinished on purpose. */
  async settledJob(id: string, timeoutMs: number): Promise<JobView> {
    try {
      return await this.waitForJob(id, { timeoutMs });
    } catch {
      return this.job(id);
    }
  }

  async waitForJob(
    id: string,
    options: { timeoutMs?: number; until?: (job: JobView) => boolean } = {},
  ): Promise<JobView> {
    const until = options.until ?? ((job: JobView) => job.terminal);
    try {
      const job = await waitFor(
        async () => {
          const view = await this.job(id);
          return until(view) ? view : undefined;
        },
        { timeoutMs: options.timeoutMs ?? JOB_WAIT_MS, what: `job ${id}`, intervalMs: 500 },
      );
      this.step(
        `job ${id}: ${JSON.stringify(this.lastJobs.get(id)).slice(0, 8000)}\nunsupported docker: ${this.engine.unsupported.join("\n")}`,
      );
      return job;
    } catch (error) {
      throw new Error(
        `${(error as Error).message}\nlast seen: ${JSON.stringify(this.lastJobs.get(id)).slice(0, 6000)}`,
      );
    }
  }

  /** Copies the host into a private staging directory, then keeps only what
   * holds no token or password of the run (`support/evidence.ts`). */
  private keepEvidence(testName: string) {
    const name = `${testName.replace(/[^a-z0-9]+/gi, "-").slice(0, 80)}-${Date.now()}`;
    const target = join(evidenceRoot(), name);
    const staging = mkdtempSync(join(tmpdir(), "openmapx-crash-host-"));
    try {
      copyEvidence(this.workDir, join(staging, "work"));
      copyEvidence(join(this.infraDir, "state"), join(staging, "state"));
      copyKeptEvidence(staging, target);
    } finally {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        spawnSync("sudo", ["-n", "rm", "-rf", staging], { stdio: "ignore" });
      }
    }
    process.stderr.write(`[crash-points] kept the logs of "${testName}" in ${target}\n`);
  }

  /** Stops every role and removes the host. `keepAs` names a failed test:
   * its role logs, Docker trace and release update records are copied first
   * to `OPENMAPX_CRASH_LOG_DIR`, or by default to one new private directory
   * per run under the system temp directory. */
  async close(keepAs?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const role of [...this.roles.keys()]) {
      const current = this.roles.get(role);
      if (!current) continue;
      current.killedByTest = true;
      current.process.kill("SIGKILL");
      await current.process.exited;
    }
    for (const helper of this.helpers) {
      helper.kill("SIGKILL");
      await helper.exited;
    }
    await this.killOperatorProcesses();
    await this.engine.close();
    for (const proxy of Object.values(this.proxies)) await proxy.close().catch(() => undefined);
    if (this.notablePlacesSource) {
      this.notablePlacesSource.release();
      this.notablePlacesSource.server.closeAllConnections();
      await new Promise<void>((resolve) => this.notablePlacesSource?.server.close(() => resolve()));
    }
    if (keepAs) this.keepEvidence(keepAs);
    if (this.stateFilesystem)
      spawnSync("sudo", ["-n", "umount", "--lazy", this.stateFilesystem], { stdio: "ignore" });
    if (this.databaseName && process.env.OPENMAPX_CRASH_KEEP !== "1") {
      const admin = postgres(process.env.DATABASE_URL as string, { max: 1, onnotice: () => {} });
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${this.databaseName} WITH (FORCE)`);
        await admin.unsafe(`DROP ROLE IF EXISTS ${this.databaseName}`);
      } catch {
        // A database left behind is removed with its disposable server.
      } finally {
        await admin.end({ timeout: 2 });
      }
    }
    if (process.env.OPENMAPX_CRASH_KEEP !== "1")
      rmSync(this.root, { recursive: true, force: true });
  }
}

/** The API requests that carry an effect a scenario names by its operation
 * kind. A maintenance's generation is the first step the agent runs inside
 * `configurationMaintenance.apply`, so the API's request that renders a
 * generation is either `stack.render` or that apply. */
function requestKinds(kind: string): readonly string[] {
  return kind === "stack.render" ? ["stack.render", "configurationMaintenance.apply"] : [kind];
}

function requestMatch(match: ReplyMatch): ReplyMatch {
  return typeof match.kind === "string" ? { ...match, kind: requestKinds(match.kind) } : match;
}

let defaultEvidenceRoot: string | undefined;

/** Where failed scenarios keep their evidence: `OPENMAPX_CRASH_LOG_DIR`, or
 * one private directory this run creates under the system temp directory, so
 * no other user can place or read anything there. */
function evidenceRoot(): string {
  const configured = process.env.OPENMAPX_CRASH_LOG_DIR;
  if (configured) return configured;
  defaultEvidenceRoot ??= mkdtempSync(join(tmpdir(), "openmapx-crash-logs-"));
  return defaultEvidenceRoot;
}

/** Copies a directory the roles wrote, as root where their identities
 * differ from the test's, and leaves the copy readable by the test's user. */
function copyEvidence(source: string, target: string) {
  if (!existsSync(source)) return;
  mkdirSync(dirname(target), { recursive: true });
  const copied = spawnSync("sudo", ["-n", "cp", "-a", source, target], { stdio: "ignore" });
  if (copied.status === 0) {
    spawnSync("sudo", ["-n", "chown", "-R", `${process.getuid?.() ?? 0}`, target], {
      stdio: "ignore",
    });
    return;
  }
  try {
    cpSync(source, target, { recursive: true, force: true });
  } catch (error) {
    writeFileSync(`${target}.unreadable`, `${(error as Error).message}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  }
}

/** A JSON request with a bearer token; the reply's body parsed when it is JSON. */
async function bearerRequest(
  url: string,
  token: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

/** A process's exit status as a shell reports it: 128 plus the number of the signal that ended it. */
function exitCodeOf(signal: NodeJS.Signals | null): number {
  return signal ? 128 + (osConstants.signals[signal] ?? 0) : 1;
}

/** Signals a process started with `detached` and everything in its process group. */
function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group ended meanwhile.
  }
}

function spawnText(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}
