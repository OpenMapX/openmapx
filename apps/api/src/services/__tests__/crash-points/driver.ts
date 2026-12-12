/** The crash-point suite's only seam to the system under test.
 *
 * Scenario files talk to a {@link CrashHost} and nothing else. The host is a
 * fresh installation in a temporary directory, provisioned by the real CLI
 * (`compose release`, `compose render`, `compose up`) against a fake Docker
 * engine and a real PostgreSQL database. The API, the operations agent and the
 * data-manager run as their production entrypoints in OS processes, each in a
 * mount namespace that reproduces its Compose bind mounts, and reach each other
 * through fault proxies. The candidate's release helper (and the configuration
 * helper) runs the same way when the agent starts it with `docker run`.
 *
 * What may change here when the update system is rewritten: entrypoint paths,
 * environment, how an update or configuration change is submitted, and the
 * operator-exit commands. What scenarios observe stays outward: HTTP answers,
 * job and operation states over public or contract routes, CLI exit codes and
 * messages, the Docker trace, and the API's configuration inspect route. */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createControlRootOperationKey,
  OPS_PROTOCOL_VERSION,
  OPS_PUBLIC_ERROR_MESSAGES,
  type OpsJobStatus,
  RELEASE_HELPER_IMAGE_LABEL,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import postgres from "postgres";
import { type RuntimeBundles, runtimeBundles } from "./support/bundles";
import { changesStack, releaseHelperLaunch } from "./support/effects";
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
import {
  type BindMount,
  type ContainedProcess,
  launchContained,
  sandboxAvailable,
} from "./support/sandbox";

export type Role = "api" | "agent" | "dm";
export type Link = "api->agent" | "agent->dm" | "dm->agent" | "api->dm";
export type Caller = Role | "helper" | "host-cli";
/** The callers that hold a data-manager token, each its own. */
export type DataManagerCaller = "api" | "ops-agent" | "host-cli";

const REPO = fileURLToPath(new URL("../../../../../../", import.meta.url));
const SHIM = fileURLToPath(new URL("./support/docker-shim.mjs", import.meta.url));
const TSX = createRequire(import.meta.url).resolve("tsx/esm");
const REGISTRY = "registry.crash.test/openmapx";
const MANIFEST_REPOSITORY = `${REGISTRY}/release-manifest`;
const RELEASE_IMAGES = ["api", "web", "data-manager", "ops-agent", "transitous-runner"] as const;
/** How long a job is waited for by default: a committed update includes the
 * helper's 60 s soak and two API restarts, each followed by the job's
 * re-observation backoff of up to 60 s. */
const JOB_WAIT_MS = 420_000;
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

/** The error a job carries when the agent refused a release it cannot apply. */
export const RELEASE_REFUSED_MESSAGE = OPS_PUBLIC_ERROR_MESSAGES.release_refused;
/** The image label in which a candidate's release helper lists its interface versions. */
export const HELPER_VERSIONS_LABEL = RELEASE_HELPER_IMAGE_LABEL;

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
  caller?: Caller;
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
  if (match.caller && invocation.caller !== match.caller) return false;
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
  /** Its attempts in order: the mode, who launched it and the lease it ran under. */
  attempts: Array<{ mode: string; launchedBy: string; leaseId: string }>;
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
  readonly release = { current: "", next: "", nextDigest: "" };

  private constructor(root: string, ports: Record<Role, number>) {
    this.root = root;
    this.hostDir = join(root, "host");
    this.infraDir = join(this.hostDir, "infra", "docker");
    this.binDir = join(root, "bin");
    this.workDir = join(root, "work");
    this.ports = ports;
    this.environment = {};
    const docker = realDocker();
    if (!docker) throw new Error("The Docker CLI with Compose is required");
    this.engine = new FakeDockerEngine({
      realDocker: docker,
      startRole: (service, container) => this.startRoleProcess(roleOf(service), container),
      stopRole: async (service) => this.stopRoleProcess(roleOf(service)),
      roleState: (service) => this.roleState(roleOf(service)),
      runContainer: (container, request) => this.runContainer(container, request.env),
      queryDatabase: (sql, options) => this.queryDatabase(sql, options),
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
    this.step("publish and check release N+1");
    this.publishNextRelease();
    const checked = await this.checkForUpdate();
    if (checked.releaseId !== this.release.next)
      throw new Error(`The update check found ${checked.releaseId}, not ${this.release.next}`);
    this.step("installed");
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
        const rows = await transaction.unsafe(sql).raw();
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
    const publish = (release: string, head: { tag: string; when: number }) => {
      const images: Record<string, string> = {};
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
    const current = publish(this.release.current, { ...this.migrationHeads.current });
    const next = publish(this.release.next, { ...this.migrationHeads.next });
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
    const writeShim = (dir: string, role?: string) => {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      const configPath = join(dir, "shim.json");
      writeFileSync(
        configPath,
        JSON.stringify({ engine: this.engine.url, ...(role ? { role } : {}) }),
        { mode: 0o644 },
      );
      writeFileSync(
        join(dir, "docker"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(SHIM)} --openmapx-crash-config ${JSON.stringify(configPath)} "$@"\n`,
        { mode: 0o755 },
      );
    };
    writeShim(this.binDir);
    for (const caller of ["api", "dm", "agent", "helper", "container", "host-cli"]) {
      writeShim(join(this.binDir, caller), caller);
    }
  }

  /** The PATH every process of this host sees: the Docker shim first. */
  private path(caller?: string): string {
    return [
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

  /** `docker run` of a release image: its command runs from the matching bundle. */
  private runContainer(container: ContainerRecord, callerEnv: Record<string, string>) {
    const bundles = this.bundles as RuntimeBundles;
    const env: Record<string, string> = { HOME: "/tmp" };
    for (const entry of container.Config.Env) {
      const eq = entry.indexOf("=");
      // As Docker does: a bare name takes the client's value, or is unset.
      const value = eq > 0 ? entry.slice(eq + 1) : callerEnv[entry];
      if (value !== undefined) env[eq > 0 ? entry.slice(0, eq) : entry] = value;
    }
    const helper = container.Config.Cmd.some(
      (value) => value.includes("configuration-handoff") || value.includes("release-helper"),
    );
    const caller = helper ? "helper" : "container";
    Object.assign(env, {
      PATH: this.path(caller),
      OPENMAPX_CRASH_DOCKER_ENGINE: this.engine.url,
      OPENMAPX_CRASH_ROLE: caller,
    });
    const image = this.imageNames.get(container.Image);
    const command = [...(container.Config.Entrypoint ?? []), ...container.Config.Cmd];
    // The image's init process only forwards signals; the PID namespace's
    // first process takes its place.
    if (command[0]?.endsWith("/tini")) command.splice(0, command[1] === "--" ? 2 : 1);
    if (image !== "ops-agent" || command.length === 0)
      return {
        exited: Promise.resolve({
          code: 127,
          stdout: "",
          stderr: `crash-point engine runs only the operations-agent image's commands\n`,
        }),
        kill: () => {},
      };
    const argv = command.map((value, index) =>
      index === 0 && value === "node"
        ? process.execPath
        : value.startsWith("dist/")
          ? join(bundles.opsAgent, value.slice("dist/".length))
          : value,
    );
    const launched = launchContained({
      name: `${helper ? "helper" : "container"}-${Date.now()}`,
      workDir: this.workDir,
      argv,
      env,
      binds: this.binds(container),
      ...this.identity(container),
      cwd: join(REPO, "apps/ops-agent"),
    });
    this.helpers.add(launched);
    const exited = launched.exited.then(({ code }) => {
      if (helper) writeFileSync(join(this.workDir, "helper.log"), launched.output(), { flag: "a" });
      this.helpers.delete(launched);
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
   * Kills every running release helper once the update's attempt reaches
   * `phase`, as `docker kill` would, and returns how many it killed. For
   * `migrating`, the next migration is held running (after it committed, with
   * `migrationCommitted`, or before, so stopping it rolls its transaction
   * back) and the helper is killed while it runs; the migration container
   * keeps running until it is stopped, as Docker's would. Call it before the
   * update is submitted.
   */
  async killHelperDuringPhase(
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
    return this.killHelpers();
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

  /**
   * Runs the host CLI as an operator does on the host. With `apiDown`, the
   * API's container is stopped first and the call waits until the API no
   * longer answers.
   */
  async runHostCli(argv: string[], options: { apiDown?: boolean } = {}): Promise<CliResult> {
    if (options.apiDown) {
      await this.engine.stop(this.containerId("api"));
      await waitFor(async () => ((await this.answers("api")) ? undefined : true), {
        timeoutMs: 30_000,
        what: "the API to stop answering",
      });
    }
    return this.cli(argv);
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
   * The host restarts: every process ends at once, the roles' and the
   * helpers', as the machine goes down. Docker then starts again the role
   * containers that were up, as their restart policy says; a container
   * `docker run` started without one stays exited. Resolves once the roles
   * answer again.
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
    await this.killHelpers();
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
      })),
    };
  }

  /** The leases the agent's lease store holds, by id and the kind of their owner. */
  heldLeases(): Array<{ leaseId: string; ownerKind: string }> {
    const file = join(this.infraDir, "state", "ops-agent", "leases.json");
    if (!existsSync(file)) return [];
    const store = JSON.parse(readFileSync(file, "utf8")) as {
      leases?: Array<{ leaseId: string; ownerKind: string }>;
    };
    return (store.leases ?? []).map(({ leaseId, ownerKind }) => ({ leaseId, ownerKind }));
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

  /** Checks for an update through the API and waits for the check to finish. */
  async checkForUpdate(): Promise<{ releaseId?: string; digest?: string }> {
    const check = await this.api("POST", "/api/admin/system/updates/check", {}, { fresh: true });
    if (check.status !== 200)
      throw new Error(`Update check refused: ${check.status} ${JSON.stringify(check.body)}`);
    const jobId = (check.body as { jobId: string }).jobId;
    await this.waitForJob(jobId);
    const system = await this.api("GET", "/api/admin/system");
    const release = (
      system.body as { release?: { availableReleaseId?: string; availableDigest?: string } }
    ).release;
    // The admin panel applies exactly what the check reported.
    if (release?.availableReleaseId === this.release.next && release.availableDigest)
      this.release.nextDigest = release.availableDigest;
    return { releaseId: release?.availableReleaseId, digest: release?.availableDigest };
  }

  /** Submits the system update to release N+1, as the admin panel does. */
  async submitUpdate(options: { backup?: boolean } = {}): Promise<Submission> {
    const response = await this.api(
      "POST",
      "/api/admin/system/updates/apply",
      {
        confirmation: "UPDATE OPENMAPX",
        createBackup: options.backup ?? false,
        releaseId: this.release.next,
        expectedDigest: this.release.nextDigest,
      },
      { fresh: true },
    );
    return {
      status: response.status,
      body: response.body,
      ...(typeof (response.body as { jobId?: unknown })?.jobId === "string"
        ? { jobId: (response.body as { jobId: string }).jobId }
        : {}),
    };
  }

  /** Starts, stops or restarts one service from the admin panel. */
  async serviceAction(service: string, action: "start" | "stop" | "restart"): Promise<Submission> {
    const response = await this.api(
      "POST",
      `/api/admin/services/${service}/action`,
      { action },
      // The admin panel names each intent with a key it keeps for retries.
      { fresh: true, headers: { "idempotency-key": `crash-point-${randomUUID()}` } },
    );
    const jobId = (response.body as { jobId?: unknown })?.jobId;
    return {
      status: response.status,
      body: response.body,
      ...(typeof jobId === "string" ? { jobId } : {}),
    };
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
      result?: { errorCode?: string; outcome?: unknown } | null;
      logs?: unknown;
    };
    this.lastJobs.set(id, job);
    return {
      id: job.id,
      status: job.status,
      ...(job.error ? { error: job.error } : {}),
      ...(job.result?.errorCode ? { errorCode: job.result.errorCode } : {}),
      ...(typeof job.result?.outcome === "string" ? { outcome: job.result.outcome } : {}),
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

function spawnText(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}
