import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import {
  agentStoreLeases,
  type LeaseSettlement,
  provisionControlDirectories,
  rootLeaseAdmission,
} from "@openmapx/core/build-artifacts";
import { createCatalogPinSet, readCatalogPinSet } from "@openmapx/core/catalog-pins";
import { appendErasureRequest, initializeErasureJournal } from "@openmapx/core/erasure-journal";
import {
  canonicalJson,
  createControlRootOperationKey,
  executionFingerprint,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import {
  backupReleaseSelector,
  dependentClosure,
  type RestoreInstanceDeps,
  type RestoreInstanceInput,
  reexecuteInBackupRelease,
  registerRestoreInstanceCommand,
  restoreInstance,
  STOP_AFTER_SWAP_EXIT_CODE,
} from "../src/commands/backup-restore-instance";
import type { RenderRepoOptions } from "../src/commands/compose";
import type { RestoreBackupInput } from "../src/lib/backup-restore";
import { CheckFactsError } from "../src/lib/check-facts";
import type { CheckFacts } from "../src/lib/check-results";
import { cliProcessOptions } from "../src/lib/execution-deadline";
import { HostAttemptStillRunning } from "../src/lib/host-attempt-takeover";
import { HostTargetsBusyError } from "../src/lib/host-effect";
import { PROVIDER_POLICY_BASELINE } from "../src/lib/provider-baseline";
import { RECOVERY_KIT_TEST_KEYS, writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

// These tests refuse held targets; none waits for a holder to finish.
rootLeaseAdmission.waitMs = 250;

const {
  RESTORE_INSTANCE_CONFIGURATION_FILE,
  RESTORE_INSTANCE_STATE_FILE,
  RESTORE_INSTANCE_PLATFORM_FILE,
  readRestoreInstanceState,
} = coreServices;

const MANIFEST_DIGEST = "a".repeat(64);
const OCI_DIGEST = "d".repeat(64);
const CONTAINER_ID = "f".repeat(64);
const ARGV = ["backup", "restore-instance", "b1"];
const KIT_ENV = [
  "DOMAIN=backup.example.test",
  "POSTGRES_PASSWORD=kit-database-password-0123456789",
  "UID=1",
  "GID=1",
  "OPENMAPX_HOST_DIR=/srv/old-host",
  "RETENTION_BACKUP_DAYS=90",
  "",
].join("\n");
const LAUNCHER_VARIABLES = [
  "OPENMAPX_LAUNCHER_VERSION",
  "OPENMAPX_LAUNCHER_RELEASE",
  "OPENMAPX_LAUNCHER_IMAGE",
  "OPENMAPX_RELEASE_MANIFEST_REPOSITORY",
] as const;
const DAY = 24 * 60 * 60 * 1000;

let root: string;
let infra: string;
let saved: Record<string, string | undefined>;
let lines: string[];
let dockerCalls: string[][];
let composeObjects: { containers: string; volumes: string };
let loadEnv: ReturnType<typeof vi.fn<() => void>>;

const ALL_STEPS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** A stack whose every check passes. */
function healthyFacts(overrides: Partial<CheckFacts> = {}): CheckFacts {
  return {
    envProblem: null,
    envPermissionWarning: null,
    stateErrors: [],
    serviceFileReport: [],
    integrationWarnings: [],
    userProblems: [],
    rows: [{ Service: "api", State: "running", Health: "healthy" }],
    probes: new Map(),
    storage: null,
    logDrivers: new Map(),
    containerLoggingValue: null,
    ...overrides,
  };
}
/** The release the backup's selector resolves to. */
const RELEASE_MANIFEST = {
  release: "v1.0.0",
  databaseMigrationHead: { tag: "0001_database_objects", when: PROVIDER_POLICY_BASELINE },
} as unknown as coreServices.ReleaseManifest;

/** A trapped `process.exit`: the process is gone, so nothing after it runs. */
class ProcessExit extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

/** What the fakes of steps 4 to 9 did, in order. */
let calls: string[];
let renderCalls: RenderRepoOptions[];
let restoreCalls: RestoreBackupInput[];
let composeCalls: string[][];
/** Each image presence request, with how many compose calls preceded it. */
let imageCalls: Array<{ ids: string[]; withDependencies: boolean; afterCompose: number }>;
let exitCodes: number[];
let resolvedSelectors: string[];
let resolvedDigest: string;
/** Calls of the fakes that fail once, by name. */
let failing: Set<string>;
/** What the live platform database says about the restore. */
let live: { marker: string | null; recorded: boolean };
let refusedRoles: Array<{ role: string; reason: "foreign-owner" | "invalid" }>;
/** What step 9's checks read, or why they cannot be read. */
let checkFacts: CheckFacts | Error;
let storeLockHeld: boolean;
let underStoreLock: string[];
/** The fake lease store: every lease taken, and those still held. */
let leases: {
  acquired: Array<{
    kind: string;
    targets: string[];
    budgetMs: number;
    leaseId: string;
    extensionRecords: boolean;
  }>;
  held: Set<string>;
  /** The kind of a held lease another operation took, by lease id. */
  kinds: Map<string, string>;
  settled: LeaseSettlement[];
};
/** The services the applied generation renders. */
let rendered: string[];
let heldLease: { leaseId: string; owner: { operationKey: string } } | undefined;
let takeOver: ReturnType<typeof vi.fn<RestoreInstanceDeps["takeOverDeadHostAttempt"]>>;
let registry: Array<Record<string, unknown>>;

/** A registered service as the registry lists it. */
function service(
  id: string,
  options: { dependsOn?: string[]; extension?: string; roles?: string[] } = {},
): Record<string, unknown> {
  return {
    manifest: {
      id,
      container: {
        image: `example/${id}`,
        ...(options.dependsOn
          ? { dependsOn: options.dependsOn.map((name) => ({ service: name })) }
          : {}),
      },
      ...(options.roles
        ? { requests: { database: { roles: options.roles.map((name) => ({ name })) } } }
        : {}),
    },
    directory: "",
    isBuiltIn: options.extension === undefined,
    enabled: true,
    ...(options.extension
      ? {
          extension: {
            id: options.extension,
            approvedGrants: (options.roles ?? []).map((name) => `database-role:${name}`),
          },
        }
      : {}),
  };
}

/** Throws once for a fake named in `failing`. */
function failOnce(name: string): void {
  if (failing.delete(name)) throw new Error(`${name} failed`);
}

beforeEach(() => {
  calls = [];
  renderCalls = [];
  restoreCalls = [];
  composeCalls = [];
  imageCalls = [];
  exitCodes = [];
  resolvedSelectors = [];
  resolvedDigest = `sha256:${MANIFEST_DIGEST}`;
  failing = new Set();
  live = { marker: null, recorded: false };
  refusedRoles = [];
  checkFacts = healthyFacts();
  storeLockHeld = false;
  underStoreLock = [];
  leases = { acquired: [], held: new Set(), kinds: new Map(), settled: [] };
  rendered = ["api", "postgis"];
  heldLease = undefined;
  // The earlier run's launcher container is gone: a held lease is taken over.
  takeOver = vi.fn<RestoreInstanceDeps["takeOverDeadHostAttempt"]>(async (input) =>
    leases.held.has(input.leaseId)
      ? { tookOver: true, operationKey: `op${input.leaseId.slice(1)}` }
      : { tookOver: false, operationKey: null },
  );
  registry = [
    service("api", { dependsOn: ["postgis"] }),
    service("demo-store", { extension: "demo-ext", roles: ["demo_store"] }),
    service("demo-store-api", { extension: "demo-ext", dependsOn: ["demo-store"] }),
    service("postgis"),
  ];
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "omx-restore-instance-")));
  infra = join(root, "instance", "infra", "docker");
  for (const [name, mode] of [
    ["state", 0o700],
    ["state/host", 0o700],
    ["state/api", 0o700],
    ["state/api/runtime", 0o700],
    ["state/api/erasure", 0o700],
    ["data", 0o755],
    ["secrets", 0o700],
    ["backups", 0o700],
  ] as const) {
    mkdirSync(join(infra, name), { recursive: true, mode: 0o755 });
    chmodSync(join(infra, name), mode);
  }
  writeFileSync(join(root, "instance", "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "instance", "services"));
  saved = Object.fromEntries(LAUNCHER_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of LAUNCHER_VARIABLES) delete process.env[name];
  // By default the run is already in the backup's release.
  process.env.OPENMAPX_LAUNCHER_VERSION = "1";
  process.env.OPENMAPX_LAUNCHER_RELEASE = `sha256:${MANIFEST_DIGEST}`;
  lines = [];
  dockerCalls = [];
  composeObjects = { containers: "", volumes: "" };
  loadEnv = vi.fn<() => void>();
});

afterEach(() => {
  for (const name of LAUNCHER_VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function printed(): string {
  return lines.join("\n");
}

const failIfCalled = async (): Promise<number> => {
  throw new Error("re-executed");
};

function deps(overrides: Partial<RestoreInstanceDeps> = {}): Partial<RestoreInstanceDeps> {
  return {
    docker: async (args) => {
      dockerCalls.push([...args]);
      const kind = args[0] === "volume" ? "volumes" : "containers";
      return { exitCode: 0, stdout: composeObjects[kind], stderr: "" };
    },
    ownContainerId: async () => CONTAINER_ID,
    euid: () => statSync(join(root, "instance")).uid,
    loadEnv,
    print: (line) => lines.push(line),
    error: (line) => lines.push(line),
    withHostTargets: async (input, effect) => {
      const targets = registry.map((entry) => (entry.manifest as { id: string }).id).sort();
      // Every service is a target: any held lease refuses, as the store would.
      const [busy] = leases.held;
      if (busy !== undefined) {
        throw new HostTargetsBusyError(`postgis is held by ${busy}`, {
          leaseId: busy,
          ownerKind: leases.kinds.get(busy) ?? "backup.restore-instance",
          owner: { executor: "host-cli", operationKey: `op${busy.slice(1)}` },
          state: "held",
        } as never);
      }
      const number = leases.acquired.length + 1;
      const lease = { leaseId: `L${number}`, owner: { operationKey: `op${number}` } };
      calls.push("acquire lease");
      leases.acquired.push({
        kind: input.kind,
        targets: input.targets === "all" ? targets : [...input.targets],
        budgetMs: input.budgetMs,
        leaseId: lease.leaseId,
        extensionRecords: existsSync(coreServices.integrationRecordsDirectory(infra)),
      });
      leases.held.add(lease.leaseId);
      if (failing.delete("killed after admission")) throw new ProcessExit(137);
      heldLease = lease;
      const owner = { operationKey: lease.owner.operationKey } as never;
      try {
        const result = await effect();
        leases.settled.push(input.settlementOf(owner, result));
        leases.held.delete(lease.leaseId);
        return result;
      } catch (error) {
        // An exited process settles nothing: its lease stays held.
        if (!(error instanceof ProcessExit)) {
          leases.settled.push(input.settlementOf(owner, undefined));
          leases.held.delete(lease.leaseId);
        }
        throw error;
      } finally {
        heldLease = undefined;
      }
    },
    currentHostLease: () => heldLease,
    // The store's side of a take-over: a lease taken over is gone.
    takeOverDeadHostAttempt: async (input) => {
      const result = await takeOver(input);
      if (result.tookOver) leases.held.delete(input.leaseId);
      return result;
    },
    renderedServices: async () => rendered,
    resolveRelease: async (selector) => {
      resolvedSelectors.push(selector);
      failOnce("resolve");
      return {
        manifest: RELEASE_MANIFEST,
        manifestDigest: resolvedDigest,
        ociDigest: `sha256:${OCI_DIGEST}`,
      };
    },
    registry: async () => ({ list: () => registry as never }),
    render: async (options) => {
      calls.push("render");
      renderCalls.push(options);
      failOnce("render");
      return { enabledServiceIds: ["api", "postgis"] };
    },
    ensureImages: async (ids, options) => {
      imageCalls.push({
        ids: [...ids],
        withDependencies: options.withDependencies,
        afterCompose: composeCalls.length,
      });
      failOnce(`images ${ids.join(" ")}`);
    },
    applyHardlinksBeforeStart: async () => {},
    verifyRenderedOverrides: () => {},
    compose: async (args) => {
      composeCalls.push([...args]);
      const name = args.includes("--no-deps") ? "up postgis" : "up";
      calls.push(name);
      return failing.delete(name) ? 1 : 0;
    },
    waitForDatabase: async () => {
      calls.push("wait for database");
    },
    provisionDatabaseRoles: async (extensionId) => {
      calls.push(`provision ${extensionId}`);
      failOnce("provision");
      return { refused: refusedRoles };
    },
    withBackupStoreLock: async (effect) => {
      storeLockHeld = true;
      try {
        return await effect();
      } finally {
        storeLockHeld = false;
      }
    },
    dropPreviousDatabases: async () => {
      calls.push("drop previous");
      if (storeLockHeld) underStoreLock.push("drop previous");
      return [];
    },
    liveRestore: async () => live,
    replay: async () => {
      calls.push("replay");
      if (storeLockHeld) underStoreLock.push("replay");
    },
    restoreBackup: async (_infraDir, input) => {
      calls.push("restore");
      if (storeLockHeld) underStoreLock.push("restore");
      restoreCalls.push(input);
      failOnce("restore");
      input.onSwapped?.("openmapx");
      return { stopped: [] };
    },
    runCli: async (args) => {
      calls.push(`openmapx ${args.join(" ")}`);
      return 0;
    },
    checkFacts: async () => {
      calls.push("check");
      if (checkFacts instanceof Error) throw checkFacts;
      return checkFacts;
    },
    exit: (code) => {
      exitCodes.push(code);
      throw new ProcessExit(code);
    },
    ...overrides,
  };
}

function run(
  input: Partial<RestoreInstanceInput> = {},
  overrides: Partial<RestoreInstanceDeps> = {},
): Promise<number> {
  return restoreInstance(
    {
      infraDir: infra,
      releaseRepository: coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY,
      name: "b1",
      resume: false,
      yes: true,
      localRelease: false,
      stopAfterSwap: false,
      ask: async () => true,
      reexecute: failIfCalled,
      argv: ARGV,
      ...input,
    },
    deps(overrides),
  );
}

interface BackupOptions {
  createdAt?: string;
  expiresAt?: string;
  release?: { release: string; manifestDigest: string; ociDigest: string | null } | null;
  scope?: string;
  env?: string;
  keys?: Partial<typeof RECOVERY_KIT_TEST_KEYS>;
  selection?: boolean;
  feedProxy?: Buffer;
  /** Extensions installed on the source host, with an integration each. */
  extensions?: Array<{ id: string; version: string }>;
  /** What the manifest's extension-state component lists, when it differs. */
  manifestExtensions?: Array<{ id: string; version: string }>;
  /** Replaces the kit's platform.json. */
  kitPlatform?: string;
  /** Sets the kit's configuration.json. */
  kitConfiguration?: string;
  kitOverrides?: string;
  /** Runs on the source host before its kit is written. */
  prepare?: (source: string) => void | Promise<void>;
  /** Services with a volume archive, beside the platform database's dump. */
  volumes?: string[];
  /** Services with a database dump of their own, beside the platform database's. */
  databases?: string[];
}

/** An integration the operations agent installed and recorded, on `infraDir`. */
function writeAgentIntegration(infraDir: string, integrationId: string, extensionId: string) {
  const paths = coreServices.hostStatePaths(infraDir);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const store = join(paths.customIntegrations, integrationId);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const contents = `{"id":"${integrationId}"}\n`;
  writeFileSync(join(store, "manifest.json"), contents);
  const records = coreServices.integrationRecordsDirectory(infraDir);
  mkdirSync(records, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(records, `${integrationId}.json`),
    JSON.stringify({
      version: 1,
      integrationId,
      extensionId,
      status: "ok",
      reason: null,
      source: { kind: "upload", sha256: "b".repeat(64) },
      files: [{ path: "manifest.json", sha256: sha256(contents) }],
      pending: null,
    }),
    { mode: 0o600 },
  );
}

/** An instance backup in the store, made from a source host of its own. */
async function addBackup(name: string, options: BackupOptions = {}) {
  const source = join(mkdtempSync(join(root, "source-")), "infra", "docker");
  mkdirSync(source, { recursive: true, mode: 0o755 });
  writeFileSync(join(source, ".env"), options.env ?? KIT_ENV, { mode: 0o600 });
  const keys = writeRecoveryKitSources(source, options.keys);
  mkdirSync(join(source, "state"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(source, coreServices.INSTANCE_ID_FILE),
    "11111111-1111-4111-8111-111111111111",
    { mode: 0o600 },
  );
  if (options.selection) {
    const selection = coreServices.serviceSelectionPath(source);
    mkdirSync(dirname(selection), { recursive: true, mode: 0o700 });
    writeFileSync(selection, '{"version":1,"services":["postgis"]}\n', { mode: 0o600 });
  }
  if (options.feedProxy) {
    writeFileSync(join(source, "secrets", "transitous-feed-proxy.age"), options.feedProxy, {
      mode: 0o600,
    });
  }
  const extensions = options.extensions ?? [];
  for (const extension of extensions) writeAgentIntegration(source, extension.id, extension.id);
  await options.prepare?.(source);
  const directory = join(infra, "backups", name);
  mkdirSync(directory, { mode: 0o700 });
  const kitFile = join(directory, "recovery-kit.tar");
  const { journal, instanceId } = await coreServices.writeRecoveryKit(source, kitFile);
  if (
    options.kitPlatform !== undefined ||
    options.kitConfiguration !== undefined ||
    options.kitOverrides !== undefined
  ) {
    const { entries } = await coreServices.readRecoveryKit(kitFile);
    const replaced = [...entries.values()]
      .filter(
        (entry) =>
          options.kitConfiguration === undefined ||
          entry.path !== coreServices.RECOVERY_KIT_CONFIGURATION_PATH,
      )
      .map((entry) =>
        entry.path === "platform.json" && options.kitPlatform !== undefined
          ? { ...entry, bytes: Buffer.from(options.kitPlatform) }
          : entry,
      );
    if (options.kitConfiguration !== undefined)
      replaced.push({
        path: coreServices.RECOVERY_KIT_CONFIGURATION_PATH,
        mode: 0o600,
        bytes: Buffer.from(options.kitConfiguration),
      });
    if (options.kitOverrides !== undefined)
      replaced.push({
        path: "service-overrides.json",
        mode: 0o600,
        bytes: Buffer.from(options.kitOverrides),
      });
    rmSync(kitFile);
    writeFileSync(kitFile, ustar(replaced), { mode: 0o600 });
  }
  const stateFile = join(directory, "extension-state.tar.gz");
  await coreServices.writeExtensionState(source, stateFile, {
    readInstalledExtensions: async () => extensions,
  });
  const file = (path: string) => {
    const bytes = readFileSync(path);
    return { sizeBytes: bytes.length, sha256: sha256(bytes) };
  };
  const createdAt = options.createdAt ?? new Date(Date.now() - DAY).toISOString();
  const dump = join(directory, "postgis__openmapx-pgdata.dump");
  writeFileSync(dump, "dump", { mode: 0o600 });
  const volumes = (options.volumes ?? []).map((id) => {
    const archive = join(directory, `${id}__${id}-data.tar.gz`);
    writeFileSync(archive, `${id} archive`, { mode: 0o600 });
    return {
      kind: "volume",
      service: id,
      volume: `${id}-data`,
      resolvedName: `openmapx_${id}-data`,
      file: `${id}__${id}-data.tar.gz`,
      ...file(archive),
    };
  });
  const databases = (options.databases ?? []).map((id) => {
    const archive = join(directory, `${id}__${id}-data.dump`);
    writeFileSync(archive, `${id} dump`, { mode: 0o600 });
    return {
      kind: "database",
      service: id,
      volume: `${id}-data`,
      file: `${id}__${id}-data.dump`,
      ...file(archive),
      postgresUser: "postgres",
      postgresDb: id.replace(/-/g, "_"),
    };
  });
  const manifest = {
    formatVersion: 1,
    instanceId,
    name,
    createdAt,
    expiresAt: options.expiresAt ?? coreServices.backupRetentionExpiry(createdAt, 36500),
    scope: options.scope ?? "instance",
    labels: {},
    release:
      options.release === undefined
        ? { release: "v1.0.0", manifestDigest: MANIFEST_DIGEST, ociDigest: OCI_DIGEST }
        : options.release,
    databaseMigration: { tag: null, when: PROVIDER_POLICY_BASELINE },
    keys: {
      secretsKey: sha256(keys.secretsKey),
      erasureJournalKey: sha256(keys.erasureJournalKey),
    },
    services: ["postgis", ...(options.databases ?? []), ...(options.volumes ?? [])].map((id) => ({
      id,
      version: "1.0.0",
    })),
    components: [
      {
        kind: "database",
        service: "postgis",
        volume: "openmapx-pgdata",
        file: "postgis__openmapx-pgdata.dump",
        ...file(dump),
        postgresUser: "postgres",
        postgresDb: "openmapx",
      },
      ...databases,
      ...volumes,
      {
        kind: "extension-state",
        file: "extension-state.tar.gz",
        ...file(stateFile),
        extensions: options.manifestExtensions ?? extensions,
      },
      { kind: "recovery-kit", file: "recovery-kit.tar", ...file(kitFile), journal },
    ],
  };
  writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return { directory, source, keys };
}

function envOf(): Record<string, string | undefined> {
  return parseEnv(readFileSync(join(infra, ".env"), "utf8"));
}

function state() {
  return readRestoreInstanceState(infra);
}

function stepsDone(): string[] {
  return Object.keys(state()?.steps ?? {}).sort();
}

/** Nothing but the progress file, at most, below `infra/docker`'s state and secrets. */
function expectNoKitFiles(): void {
  expect(existsSync(join(infra, ".env"))).toBe(false);
  expect(readdirSync(join(infra, "secrets"))).toEqual([]);
  expect(existsSync(join(infra, coreServices.INSTANCE_ID_FILE))).toBe(false);
  expect(existsSync(join(infra, RESTORE_INSTANCE_PLATFORM_FILE))).toBe(false);
}

/** No kit file and no progress file: the host is not fenced. */
function expectUnfenced(): void {
  expectNoKitFiles();
  expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
}

/** A ustar archive of regular files, as the kit reader reads one. */
function ustar(entries: ReadonlyArray<{ path: string; mode: number; bytes: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, "0")}\0`;
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.path, 0, 100, "utf8");
    header.write(octal(entry.mode, 8), 100, "ascii");
    header.write(octal(0, 8), 108, "ascii");
    header.write(octal(0, 8), 116, "ascii");
    header.write(octal(entry.bytes.length, 12), 124, "ascii");
    header.write(octal(0, 12), 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\u000000", 257, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, entry.bytes, Buffer.alloc((512 - (entry.bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

describe("the release switch", () => {
  it("re-executes by registry digest only with an explicitly trusted custom repository and passes its exit code through", async () => {
    process.env.OPENMAPX_LAUNCHER_RELEASE = `sha256:${"b".repeat(64)}`;
    await addBackup("b1", {
      env: `${KIT_ENV}OPENMAPX_RELEASE_MANIFEST_REPOSITORY=registry.example/ns/release-manifest\n`,
    });
    const reexecute = vi.fn(async () => 3);
    await expect(run({ reexecute })).resolves.toBe(1);
    expect(printed()).toContain("--release-repository");
    expect(reexecute).not.toHaveBeenCalled();
    const releaseRepository = "registry.example/ns/release-manifest";
    await expect(run({ reexecute, releaseRepository })).resolves.toBe(3);
    expect(process.env.OPENMAPX_RELEASE_MANIFEST_REPOSITORY).toBeUndefined();
    expect(reexecute).toHaveBeenCalledWith(
      `sha256:${OCI_DIGEST}`,
      [...ARGV, "--release-repository", releaseRepository],
      {
        repository: releaseRepository,
        migrationWhen: PROVIDER_POLICY_BASELINE,
        manifestDigest: `sha256:${MANIFEST_DIGEST}`,
      },
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
    expect(printed()).not.toContain("kit-database-password");
  });

  it("re-executes from a launcher that names no release", async () => {
    delete process.env.OPENMAPX_LAUNCHER_RELEASE;
    await addBackup("b1");
    const reexecute = vi.fn(async () => 0);
    await expect(run({ reexecute })).resolves.toBe(0);
    expect(reexecute).toHaveBeenCalledOnce();
    expect(process.env.OPENMAPX_RELEASE_MANIFEST_REPOSITORY).toBeUndefined();
  });

  it("selects the release by its version when the backup recorded no registry digest", async () => {
    process.env.OPENMAPX_LAUNCHER_RELEASE = `sha256:${"b".repeat(64)}`;
    await addBackup("b1", {
      release: { release: "v1.0.0", manifestDigest: MANIFEST_DIGEST, ociDigest: null },
    });
    const reexecute = vi.fn(async () => 0);
    await run({ reexecute });
    expect(reexecute).toHaveBeenCalledWith("v1.0.0", ARGV, {
      repository: coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY,
      migrationWhen: PROVIDER_POLICY_BASELINE,
      manifestDigest: `sha256:${MANIFEST_DIGEST}`,
    });
    expect(() => backupReleaseSelector({ release: "main-0123abc", ociDigest: null })).toThrow(
      "This backup's release has no registry digest and no version to select it by",
    );
    expect(backupReleaseSelector({ release: "v1.0.0", ociDigest: OCI_DIGEST })).toBe(
      `sha256:${OCI_DIGEST}`,
    );
  });

  it("refuses a backup whose release has neither a registry digest nor a version", async () => {
    process.env.OPENMAPX_LAUNCHER_RELEASE = `sha256:${"b".repeat(64)}`;
    await addBackup("b1", {
      release: { release: "main-0123abc", manifestDigest: MANIFEST_DIGEST, ociDigest: null },
    });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("no registry digest and no version to select it by");
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it("does not re-execute when the launcher already runs the backup's release", async () => {
    await addBackup("b1");
    await run();
    expect(printed()).toContain(
      `Running restore-instance in release v1.0.0 (sha256:${MANIFEST_DIGEST})`,
    );
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("refuses to switch the release outside the launcher", async () => {
    delete process.env.OPENMAPX_LAUNCHER_VERSION;
    delete process.env.OPENMAPX_LAUNCHER_RELEASE;
    await addBackup("b1");
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "Run restore-instance through the openmapx launcher, which can switch to the backup's release",
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it.each([false, true])(
    "refuses local backup under launcher before writing state (flag %s)",
    async (localRelease) => {
      await addBackup("b1", { release: null });
      await expect(run({ localRelease })).resolves.toBe(1);
      expect(printed()).toContain("pnpm openmapx backup restore-instance b1 --local-release");
      expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
      expectNoKitFiles();
    },
  );

  it("refuses a local-release backup without the flag and restores it with the flag", async () => {
    delete process.env.OPENMAPX_LAUNCHER_VERSION;
    delete process.env.OPENMAPX_LAUNCHER_RELEASE;
    await addBackup("b1", { release: null });
    const ownContainerId = vi.fn(async () => null);
    await expect(run({}, { ownContainerId })).resolves.toBe(1);
    expect(printed()).toContain(
      "This backup was made by a locally built release; pass --local-release to restore it with this CLI",
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
    await run({ localRelease: true }, { ownContainerId });
    expect(ownContainerId).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ backup: "b1", cliRelease: null });
    expect(stepsDone()).toEqual(ALL_STEPS);
    // A local release resolves nothing and renders without a release.
    expect(resolvedSelectors).toEqual([]);
    expect(renderCalls.map((options) => options.release)).toEqual([null, null]);
    expect(state()?.lease?.launcherContainerId).toBeNull();
  });

  it("refuses to start under the launcher when its own container cannot be identified", async () => {
    await addBackup("b1");
    await expect(run({}, { ownContainerId: async () => null })).resolves.toBe(1);
    expect(printed()).toContain(
      "Cannot identify this launcher container; run openmapx control status",
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
    expectNoKitFiles();
  });
});

describe("step 1", () => {
  it("records the backup, its manifest digest and the release, and creates the progress file once", async () => {
    await addBackup("b1");
    // A conflicting file stops step 2 before it changes the host.
    writeFileSync(join(infra, ".env"), "existing=value\n", { mode: 0o600 });
    await run({});
    const manifest = readFileSync(join(infra, "backups", "b1", "manifest.json"));
    expect(state()).toMatchObject({
      version: 1,
      backup: "b1",
      manifestSha256: sha256(manifest),
      cliRelease: `sha256:${MANIFEST_DIGEST}`,
      lease: null,
      completedAt: null,
    });
    expect(statSync(join(infra, RESTORE_INSTANCE_STATE_FILE)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["root", 0],
    ["another user", 1_000_000],
  ])("refuses %s before writing anything", async (_who, uid) => {
    await addBackup("b1");
    await expect(run({}, { euid: () => uid })).resolves.toBe(1);
    const owner = statSync(join(root, "instance")).uid;
    expect(printed()).toContain(
      `Run restore-instance as the owner of ${join(root, "instance")} (uid ${owner})`,
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
    expectNoKitFiles();
  });

  it("refuses a backup that is not an instance backup", async () => {
    await addBackup("b1", { scope: "services" });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "Backup b1 is a services backup; restore-instance needs an instance backup",
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it("accepts a backup within its own ceiling and refuses one past it", async () => {
    const createdAt = new Date(Date.now() - 45 * DAY).toISOString();
    await addBackup("b1", {
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + 90 * DAY).toISOString(),
    });
    await run();
    expect(stepsDone()).toEqual(ALL_STEPS);

    const old = new Date(Date.now() - 100 * DAY).toISOString();
    rmSync(join(root, "instance"), { recursive: true });
    mkdirSync(join(infra, "backups"), { recursive: true, mode: 0o755 });
    mkdirSync(join(infra, "secrets"), { mode: 0o700 });
    await addBackup("b1", {
      createdAt: old,
      expiresAt: new Date(Date.parse(old) + 90 * DAY).toISOString(),
    });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toMatch(/Backup b1 expired on .* and cannot be restored/);
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it("refuses a backup whose files do not match its manifest", async () => {
    const { directory } = await addBackup("b1");
    const kit = join(directory, "recovery-kit.tar");
    const bytes = readFileSync(kit);
    bytes[bytes.length - 1] = 1;
    writeFileSync(kit, bytes);
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "Backup b1 does not match its manifest: recovery-kit.tar has another digest",
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it("refuses a host that already has a secrets key", async () => {
    await addBackup("b1");
    writeFileSync(join(infra, "secrets", "secrets-key"), RECOVERY_KIT_TEST_KEYS.secretsKey, {
      mode: 0o444,
    });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("infra/docker/secrets/secrets-key exists");
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it.each([
    ["containers", { containers: "0123abcd\n", volumes: "" }],
    ["volumes", { containers: "", volumes: "openmapx_openmapx-pgdata\n" }],
  ])("refuses a host whose compose project has %s", async (_kind, objects) => {
    await addBackup("b1");
    composeObjects = objects;
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      `The compose project ${coreServices.STACK_PROJECT} already has containers or volumes on this host`,
    );
    expect(dockerCalls).toContainEqual(
      expect.arrayContaining([`label=com.docker.compose.project=${coreServices.STACK_PROJECT}`]),
    );
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it("refuses to start a second run while one is open", async () => {
    await addBackup("b1");
    failing.add("render");
    await run();
    const before = readFileSync(join(infra, RESTORE_INSTANCE_STATE_FILE));
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "A restore-instance run of backup b1 is already open on this host; pass --resume to continue it",
    );
    expect(readFileSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toEqual(before);
  });
});

describe("recovering applied service overrides", () => {
  const key = "traefik/config/dynamic/auth.yml";
  const proxy = "traefik/config/traefik.yml";
  const prefix = "overrides/services/";
  const release = createHash("sha256").update("release").digest("hex");
  const base = "d".repeat(64);
  const bytes = Buffer.from("PRIVATE_AUTH_RULE").toString("base64");
  const dynamic = { key, release: null, base: null, bytes };
  const fixed = { key: proxy, release, base, bytes };
  const archive = (files: unknown[]) => JSON.stringify({ version: 1, files });

  beforeEach(() => {
    const directory = join(root, "instance/services/traefik");
    mkdirSync(join(directory, "config/dynamic"), { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "config/traefik.yml"), "release", { mode: 0o600 });
    registry.push({ ...service("traefik"), directory });
  });

  it("writes the recorded files privately before render and preserves stale override warnings", async () => {
    await addBackup("b1", { kitOverrides: archive([fixed, dynamic]) });
    failing.add("render");
    expect(await run(), printed()).toBe(1);
    expect(stepsDone(), printed()).toEqual(["1", "2", "3"]);
    for (const file of [key, proxy]) {
      const target = join(infra, prefix + file);
      expect(readFileSync(target, "utf8")).toBe("PRIVATE_AUTH_RULE");
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(statSync(target).uid).toBe(process.getuid?.());
    }
    const inputs = coreServices.readServiceOverrides(
      infra,
      coreServices.releaseServiceFiles(registry as never),
    );
    expect(
      coreServices.staleOverrides(infra, inputs, { record: false }).map((o) => o.path),
    ).toEqual(["config/traefik.yml"]);
    expect(await run({ resume: true }), printed()).toBe(0);
    expect(printed()).not.toContain("PRIVATE_AUTH_RULE");
  });

  it.each(["intact", "changed during image pull"])(
    "round-trips the applied proxy rules and writable seed through both renders (%s)",
    async (scenario) => {
      function put(path: string, value: string) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, value, { mode: 0o600 });
      }
      function builtin(id: string): coreServices.LoadedService {
        return {
          manifest: {
            id,
            name: id,
            version: "1.0.0",
            quality: "built-in",
            container: { image: `example/${id}`, tag: "1" },
          },
          directory: join(root, "instance/services", id),
          isBuiltIn: true,
          enabled: false,
        };
      }
      const seed = "valhalla/config/valhalla.json";
      const working = "data/valhalla/config/valhalla.json";
      const valhalla = builtin("valhalla");
      valhalla.manifest.bindMounts = [
        {
          source: "config/valhalla.json",
          target: "/custom_files/valhalla.json",
          readOnly: false,
          writableCopy: `@infra:${working}`,
        },
      ];
      const services = [builtin("traefik"), valhalla];
      registry.push({ ...valhalla });
      put(join(root, "instance/services", seed), "default seed");
      put(join(root, "instance/services/traefik/config/dynamic/middlewares.yml"), "defaults");
      const render = (infraDir: string, restoreInstanceRunId?: string) =>
        coreServices.commitConfigurationGeneration({
          infraDir,
          services,
          restoreInstanceRunId,
          input: {
            domain: "maps.example.test",
            selectedRoots: ["traefik", "valhalla"],
            serviceConfigs: [],
            serviceSecrets: [],
          },
        });
      await addBackup("b1", {
        prepare: async (source) => {
          put(join(source, prefix + proxy), "private policy");
          put(join(source, prefix + key), "PRIVATE_AUTH_RULE");
          put(join(source, prefix + seed), "operator seed");
          await render(source);
          put(join(root, "instance/services", proxy), "updated release");
          await render(source);
          put(join(source, working), "container edit");
        },
      });

      const stale: string[][] = [];
      const live = join(infra, "state/host/traefik/dynamic/auth.yml");
      const result = await run(
        {},
        {
          render: async (options) => {
            await render(infra, options.restoreInstanceRunId);
            const inputs = coreServices.readServiceOverrides(
              infra,
              coreServices.releaseServiceFiles(services),
            );
            stale.push(
              coreServices.staleOverrides(infra, inputs, { record: false }).map((o) => o.path),
            );
            return { enabledServiceIds: ["traefik", "valhalla"] };
          },
          ensureImages: async (_, options) => {
            if (options.withDependencies && scenario === "changed during image pull")
              put(live, "different");
          },
          verifyRenderedOverrides: coreServices.checkRestoredOverrideGeneration,
        },
      );
      expect(stale, printed()).toEqual([["config/traefik.yml"], ["config/traefik.yml"]]);
      expect(readFileSync(join(infra, working), "utf8")).toBe("operator seed");
      expect(printed()).not.toContain("PRIVATE_AUTH_RULE");
      if (scenario === "intact") {
        expect(result, printed()).toBe(0);
        expect(calls).toContain("up");
        expect(readFileSync(live, "utf8")).toBe("PRIVATE_AUTH_RULE");
      } else {
        expect(result, printed()).toBe(1);
        expect(stepsDone()).toContain("7");
        expect(calls).not.toContain("up");
        expect(printed()).toContain("Cannot verify the restored service overrides");
      }
    },
  );

  it("resumes a recorded but interrupted private file write", async () => {
    await addBackup("b1", { kitOverrides: archive([fixed, dynamic]) });
    failing.add("render");
    expect(await run()).toBe(1);
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    const target = join(infra, prefix + key);
    const temporary = join(dirname(target), ".auth.yml.1234567890abcdef.tmp");
    rmSync(target);
    writeFileSync(temporary, "partial", { mode: 0o600 });
    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      steps: { "1": recorded.steps["1"] ?? { at: new Date().toISOString() } },
      lease: null,
      completedAt: null,
    });
    expect(await run({ resume: true }), printed()).toBe(0);
    expect(existsSync(temporary)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("PRIVATE_AUTH_RULE");
  });

  it("requires a release with a proxy even for a new dynamic rule", async () => {
    registry.pop();
    await addBackup("b1", { kitOverrides: archive([dynamic]) });
    expect(await run()).toBe(1);
    expectUnfenced();
  });

  it("stops if an access rule is removed during the final image pull", async () => {
    await addBackup("b1", { kitOverrides: archive([dynamic]) });
    expect(
      await run(
        {},
        {
          ensureImages: async (ids) => {
            if (ids.includes("api")) rmSync(join(infra, prefix + key));
          },
        },
      ),
      printed(),
    ).toBe(1);
    expect(stepsDone()).toContain("7");
    expect(calls).not.toContain("up");
    expect(printed()).toContain("Cannot restore service overrides");
  });

  it.each([
    { ...fixed, release: base },
    { ...fixed, key: "api/custom.sh" },
    { ...dynamic, key: "traefik/config/dynamic/generated-routes.yml" },
    { ...dynamic, key: "traefik/config/dynamic/../traefik.yml" },
    { ...dynamic, key: "traefik/config/dynamic/other.js" },
    { ...dynamic, key: "../../.env" },
  ])("rejects an untrusted target or release before writing the kit ($key)", async (file) => {
    await addBackup("b1", { kitOverrides: archive([file]) });
    expect(await run()).toBe(1);
    expectUnfenced();
    expect(calls).not.toContain("render");
    expect(printed()).not.toContain("PRIVATE_AUTH_RULE");
  });

  it.each([
    "existing",
    "unexpected",
    "absent in backup",
    "linked parent",
    "writable parent",
    "writable history directory",
  ])("refuses a conflicting destination (%s) before writing any secrets", async (problem) => {
    await addBackup(
      "b1",
      problem === "absent in backup" ? {} : { kitOverrides: archive([dynamic]) },
    );
    const dir = join(infra, "overrides");
    if (problem === "linked parent") symlinkSync(root, dir);
    else if (problem === "writable history directory") {
      const directory = join(infra, "state/host");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o775);
    } else if (problem === "writable parent") {
      mkdirSync(dir);
      chmodSync(dir, 0o775);
    } else {
      const target = join(
        infra,
        prefix + (problem === "existing" ? key : "traefik/config/dynamic/new.toml"),
      );
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, "different", { mode: 0o600 });
    }
    expect(await run()).toBe(1);
    expectNoKitFiles();
    expect(calls).not.toContain("render");
  });

  it.each(["deleted", "edited", "added", "public"])(
    "checks for %s overrides on resume before starting services",
    async (problem) => {
      await addBackup("b1", { kitOverrides: archive([dynamic]) });
      failing.add("render");
      expect(await run()).toBe(1);
      const target = join(infra, prefix + key);
      expect(readFileSync(target, "utf8")).toBe("PRIVATE_AUTH_RULE");
      if (problem === "deleted") rmSync(target);
      if (problem === "edited") writeFileSync(target, "changed");
      if (problem === "public") chmodSync(target, 0o644);
      if (problem === "added")
        writeFileSync(join(dirname(target), "other.toml"), "new", { mode: 0o600 });
      expect(await run({ resume: true })).toBe(1);
      expect(printed()).not.toContain("PRIVATE_AUTH_RULE");
      expect(renderCalls).toHaveLength(1);
    },
  );
});

const feedPath = "data/overrides/feeds-overlay.json";
const feedBytes = JSON.stringify({
  version: 1,
  sources: [],
  patches: [{ sourceId: "de:test", skip: true }],
  quarantine: [],
});
const stamp = "2026-10-12T12:00:00.000Z";
const commit = "b".repeat(40);
const selectedPair = createCatalogPinSet(
  {
    ref: `main@${"a".repeat(40)}`,
    submodules: { "transitland-atlas": "c".repeat(40) },
    lockedBy: "test",
    lockedAt: stamp,
  },
  {
    schemaVersion: 1,
    source: "mobilitydata-gbfs",
    commit,
    url: `https://raw.githubusercontent.com/MobilityData/gbfs/${commit}/systems.csv`,
    sha256: "d".repeat(64),
    lockedAt: stamp,
    lockedBy: "test",
  },
);
const priorPair = createCatalogPinSet(
  { ...selectedPair.transitous, ref: `main@${"f".repeat(40)}` },
  selectedPair.gbfs,
);
function writeTransitInputs(source: string) {
  const write = (path: string, value: unknown) => {
    const file = join(source, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  };
  write(feedPath, JSON.parse(feedBytes));
  write("transitous.lock.json", priorPair.transitous);
  write("gbfs-catalog.lock.json", priorPair.gbfs);
  for (const pair of [priorPair, selectedPair])
    write(`catalog-pins/generations/${pair.generationId}.json`, pair);
  write("catalog-pins/current.json", {
    version: 1,
    generationId: selectedPair.generationId,
    commitId: randomUUID(),
    committedAt: stamp,
  });
}

describe("recovering local transit inputs", () => {
  it("initializes just the selected pair under this host's authority before the first render", async () => {
    const { source, directory } = await addBackup("b1", { prepare: writeTransitInputs });
    mkdirSync(join(infra, "catalog-pins"), { mode: 0o755 });
    const bytes = readFileSync(join(directory, "recovery-kit.tar"));
    expect(bytes.includes(priorPair.generationId)).toBe(false);
    expect(bytes.includes("e".repeat(64))).toBe(false);
    failing.add("render");
    expect(await run()).toBe(1);
    expect(stepsDone(), printed()).toEqual(["1", "2", "3"]);
    expect(readFileSync(join(infra, feedPath), "utf8")).toBe(feedBytes);
    expect(statSync(join(infra, feedPath)).mode & 0o777).toBe(0o600);
    for (const lock of ["transitous.lock.json", "gbfs-catalog.lock.json"])
      expect(existsSync(join(infra, lock))).toBe(false);
    const pins = join(infra, "catalog-pins");
    expect(readCatalogPinSet(join(root, "instance"))).toEqual(selectedPair);
    expect(readdirSync(join(pins, "generations"))).toEqual([`${selectedPair.generationId}.json`]);
    const pointer = readFileSync(join(pins, "current.json"));
    expect(pointer).not.toEqual(readFileSync(join(source, "catalog-pins/current.json")));
    expect(await run({ resume: true }), printed()).toBe(0);
    expect(readFileSync(join(pins, "current.json"))).toEqual(pointer);
  });

  it.each([
    feedPath,
    "catalog-pins/current.json",
    "transitous.lock.json",
    "gbfs-catalog.lock.json",
  ])("refuses a foreign %s before writing kit files", async (path) => {
    await addBackup("b1", { prepare: writeTransitInputs });
    const file = join(infra, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "PRIVATE_VALUE", { mode: 0o600 });
    expect(await run()).toBe(1);
    expectNoKitFiles();
    expect(readFileSync(file, "utf8")).toBe("PRIVATE_VALUE");
    expect(printed()).not.toContain("PRIVATE_VALUE");
  });

  it("does not activate a target's feed overlay or selection when the backup has neither", async () => {
    await addBackup("b1");
    writeTransitInputs(infra);
    expect(await run()).toBe(1);
    expectNoKitFiles();
  });

  it.each([selectedPair, priorPair])(
    "leaves a checkout's original locks untouched ($generationId)",
    async (checkout) => {
      delete process.env.OPENMAPX_LAUNCHER_VERSION;
      delete process.env.OPENMAPX_LAUNCHER_RELEASE;
      await addBackup("b1", { release: null, prepare: writeTransitInputs });
      const locks = [
        ["transitous.lock.json", checkout.transitous],
        ["gbfs-catalog.lock.json", checkout.gbfs],
      ] as const;
      for (const [file, pin] of locks)
        writeFileSync(join(infra, file), JSON.stringify({ $schema: "local", ...pin }), {
          mode: 0o644,
        });
      expect(await run({ localRelease: true }), printed()).toBe(0);
      expect(readCatalogPinSet(join(root, "instance"))).toEqual(selectedPair);
      for (const [file, pin] of locks) {
        expect(readFileSync(join(infra, file), "utf8")).toBe(
          JSON.stringify({ $schema: "local", ...pin }),
        );
        expect(state()?.wrote).not.toContain(file);
      }
    },
  );

  it.each(["incomplete", "invalid", "no-selection"])(
    "refuses unsafe checkout seeds (%s)",
    async (mode) => {
      delete process.env.OPENMAPX_LAUNCHER_VERSION;
      delete process.env.OPENMAPX_LAUNCHER_RELEASE;
      await addBackup("b1", {
        release: null,
        ...(mode === "no-selection" ? {} : { prepare: writeTransitInputs }),
      });
      writeFileSync(join(infra, "transitous.lock.json"), JSON.stringify(priorPair.transitous));
      if (mode !== "incomplete")
        writeFileSync(
          join(infra, "gbfs-catalog.lock.json"),
          mode === "invalid" ? "PRIVATE_VALUE" : JSON.stringify(priorPair.gbfs),
        );
      expect(await run({ localRelease: true })).toBe(1);
      expectNoKitFiles();
      expect(printed()).not.toContain("PRIVATE_VALUE");
    },
  );

  it.each(["data", "data/overrides"])(
    "refuses a shared writable %s before restoring any private files",
    async (path) => {
      await addBackup("b1", { prepare: writeTransitInputs });
      mkdirSync(join(infra, path), { recursive: true });
      chmodSync(join(infra, path), 0o775);
      expect(await run()).toBe(1);
      expectNoKitFiles();
      expect(printed()).toContain("transit feed overlay");
    },
  );

  it("secures an existing overlay directory and reports later corruption during restore", async () => {
    await addBackup("b1", { prepare: writeTransitInputs });
    const directory = dirname(join(infra, feedPath));
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o755);
    failing.add("render");
    expect(await run()).toBe(1);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    writeFileSync(join(infra, feedPath), "PRIVATE_VALUE");
    expect(await run({ resume: true })).toBe(1);
    expect(printed()).toContain("transit feed overlay changed during recovery");
    expect(printed()).not.toContain("PRIVATE_VALUE");
  });

  it("identifies the held MOTIS operation before selection without clearing it", async () => {
    await addBackup("b1", { prepare: writeTransitInputs });
    provisionControlDirectories(infra);
    const deadlineAt = Date.now() + 60_000;
    const operationKey = createControlRootOperationKey({
      notAfter: deadlineAt,
      nonce: randomBytes(16),
    });
    const kind = "catalog-pins.initialize";
    const operationFingerprint = "d".repeat(64);
    const store = agentStoreLeases(infra, "host-cli");
    const held = await store.acquire({
      owner: {
        executor: "host-cli",
        principal: "host-cli",
        executionId: randomUUID(),
        operationKey,
        operationFingerprint,
        deadlineAt,
        fingerprint: executionFingerprint({ kind, operationFingerprint, deadlineAt }),
      },
      ownerKind: kind,
      targets: ["motis"],
    });
    expect(await run()).toBe(1);
    expect(printed()).toContain(`openmapx control resolve --op ${operationKey} --as failed`);
    expect(printed()).toContain("restore-instance --resume");
    expect(stepsDone()).toEqual(["1"]);
    expect(readCatalogPinSet(join(root, "instance"))).toBeNull();
    expect(await store.read(held.leaseId)).toMatchObject({ leaseId: held.leaseId });
  }, 15_000);

  it("identifies a held catalogue lease after selection without taking it over", async () => {
    await addBackup("b1", { prepare: writeTransitInputs });
    leases.held.add("L9");
    leases.kinds.set("L9", "catalog-pins.initialize");
    expect(await run()).toBe(1);
    expect(readCatalogPinSet(join(root, "instance"))).toEqual(selectedPair);
    expect(printed()).toContain("openmapx control resolve --op op9 --as failed");
    expect(printed()).toContain("restore-instance --resume");
    expect(takeOver).not.toHaveBeenCalled();
  });

  it.each(["before", "after"])(
    "can resume the file step %s catalogue pointer selection",
    async (when) => {
      await addBackup("b1", { prepare: writeTransitInputs });
      failing.add("render");
      expect(await run()).toBe(1);
      const recorded = state();
      if (!recorded) throw new Error("no progress file");
      const file = join(infra, "catalog-pins/current.json");
      const first = readFileSync(file);
      if (when === "before") rmSync(file);
      coreServices.writeRestoreInstanceState(infra, {
        ...recorded,
        steps: { "1": recorded.steps["1"] ?? { at: new Date().toISOString() } },
        lease: null,
        completedAt: null,
      });
      expect(await run({ resume: true }), printed()).toBe(0);
      expect(readCatalogPinSet(join(root, "instance"))).toEqual(selectedPair);
      if (when === "after") expect(readFileSync(file)).toEqual(first);
    },
  );

  it("checks a completed file step again before resuming a render", async () => {
    await addBackup("b1", { prepare: writeTransitInputs });
    failing.add("render");
    expect(await run()).toBe(1);
    expect(stepsDone(), printed()).toEqual(["1", "2", "3"]);
    writeFileSync(join(infra, "catalog-pins/current.json"), "{}");
    expect(await run({ resume: true })).toBe(1);
    expect(printed()).toContain("transit catalogues changed during recovery");
    expect(stepsDone()).toEqual(["1", "2", "3"]);
  });
});

describe("step 2", () => {
  it("does not reinstate provider approvals from the recovery kit's environment", async () => {
    await addBackup("b1", {
      env: [
        KIT_ENV,
        "DATA_USE_APPROVED_SOURCES=old-review",
        'export DATA_USE_APPROVED_SOURCES = "newer-review"',
        "BASEMAP_ONLINE_APPROVED=true",
        "MAPTILER_SATELLITE_PROXY_APPROVED=true",
        "DATA_USE_ALLOW_NON_COMMERCIAL=true",
        "DATA_USE_ALLOW_GREY_AREA=true",
        "DATA_USE_LOCAL_QUERIES_ONLY=true",
        "BASEMAP_PROVIDER=openfreemap",
      ].join("\n"),
    });
    await run();
    const env = envOf();
    expect(env.BASEMAP_PROVIDER).toBe("openfreemap");
    expect(env.DATA_USE_LOCAL_QUERIES_ONLY).toBe("true");
    expect(env.DATA_USE_APPROVED_SOURCES).toBeFalsy();
    expect(env.BASEMAP_ONLINE_APPROVED).toBeFalsy();
    expect(env.MAPTILER_SATELLITE_PROXY_APPROVED).toBeFalsy();
    expect(env.DATA_USE_ALLOW_NON_COMMERCIAL).toBeFalsy();
    expect(env.DATA_USE_ALLOW_GREY_AREA).toBeFalsy();
    expect(printed()).not.toContain("newer-review");
  });

  it("preserves explicit denials in the recovered environment", async () => {
    await addBackup("b1", {
      env: `${KIT_ENV}DATA_USE_ALLOW_GREY_AREA=0\nBASEMAP_ONLINE_APPROVED=false\n`,
    });
    await run();
    expect(envOf()).toMatchObject({
      DATA_USE_ALLOW_GREY_AREA: "0",
      BASEMAP_ONLINE_APPROVED: "false",
    });
  });

  it("writes the kit with forced modes and rewrites the host's own settings", async () => {
    const feedProxy = Buffer.from([0, 1, 2, 0xff, 0x0a, 0x0d]);
    await addBackup("b1", {
      feedProxy,
      prepare: (source) => {
        // Recorded modes the restore does not take over.
        chmodSync(join(source, ".env"), 0o400);
        chmodSync(join(source, "secrets", "secrets-key"), 0o400);
      },
    });
    await run();
    const secrets = join(infra, "secrets");
    for (const [file, value] of [
      ["secrets-key", RECOVERY_KIT_TEST_KEYS.secretsKey],
      ["erasure-journal-key", RECOVERY_KIT_TEST_KEYS.erasureJournalKey],
      ["offline-package-principal-key", RECOVERY_KIT_TEST_KEYS.offlinePackagePrincipalKey],
    ] as const) {
      const stats = statSync(join(secrets, file));
      expect(stats.mode & 0o777).toBe(0o444);
      expect(stats.nlink).toBe(1);
      expect(readFileSync(join(secrets, file), "utf8")).toBe(value);
    }
    expect(statSync(join(infra, ".env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(secrets, "transitous-feed-proxy.age"))).toEqual(feedProxy);
    expect(statSync(join(infra, "state", "api", "erasure")).mode & 0o777).toBe(0o700);
    expect(statSync(join(infra, "state", "api", "erasure", "journal.jsonl")).mode & 0o777).toBe(
      0o600,
    );
    expect(statSync(join(infra, RESTORE_INSTANCE_PLATFORM_FILE)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(infra, RESTORE_INSTANCE_PLATFORM_FILE), "utf8"))).toEqual({
      version: 1,
    });
    const kit = await coreServices.readRecoveryKit(
      join(infra, "backups", "b1", "recovery-kit.tar"),
    );
    expect(coreServices.readInstanceId(infra)).toBe(kit.instanceId);
    const rebuilt = coreServices.parseBackupManifest(
      JSON.parse(readFileSync(join(infra, "backups/b1/manifest.json"), "utf8")),
      "b1",
    );
    expect(
      coreServices.backupOwnership(
        rebuilt,
        coreServices.readInstanceId(infra),
        coreServices.readBackupKeyFingerprints(infra),
      ),
    ).toEqual({
      foreign: false,
      incompatibleKeys: false,
    });

    const owner = statSync(join(root, "instance"));
    expect(envOf()).toMatchObject({
      DOMAIN: "backup.example.test",
      UID: String(owner.uid),
      GID: String(owner.gid),
      OPENMAPX_HOST_DIR: join(root, "instance"),
    });
    for (const key of ["UID", "GID", "OPENMAPX_HOST_DIR"]) {
      expect(printed()).toContain(`Rewrote ${key} in infra/docker/.env`);
    }
    expect(printed()).not.toContain("kit-database-password");
    expect(loadEnv).toHaveBeenCalledOnce();
    expect(state()?.wrote).toEqual(
      expect.arrayContaining([
        ".env",
        RESTORE_INSTANCE_PLATFORM_FILE,
        coreServices.INSTANCE_ID_FILE,
        "secrets/secrets-key",
        "secrets/erasure-journal-key",
        "secrets/offline-package-principal-key",
        "state/api/erasure/journal.jsonl",
        "secrets/transitous-feed-proxy.age",
      ]),
    );
  });

  it("writes no service selection when the kit has none, and the kit's when it has one", async () => {
    await addBackup("b1");
    await run();
    expect(existsSync(coreServices.serviceSelectionPath(infra))).toBe(false);
    expect(state()?.wrote).not.toContain("state/host/service-selection.json");

    rmSync(join(root, "instance"), { recursive: true });
    mkdirSync(join(infra, "backups"), { recursive: true, mode: 0o755 });
    mkdirSync(join(infra, "secrets"), { mode: 0o700 });
    await addBackup("b1", { selection: true });
    await run();
    expect(readFileSync(coreServices.serviceSelectionPath(infra), "utf8")).toBe(
      '{"version":1,"services":["postgis"]}\n',
    );
    expect(state()?.wrote).toContain("state/host/service-selection.json");
  });

  it("asks before using a newer backup's journal and stops on no without fencing the host", async () => {
    await addBackup("older-restored", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    await addBackup("newer-journal", { createdAt: new Date(Date.now() - DAY).toISOString() });
    const ask = vi.fn(async () => false);
    await expect(run({ name: "older-restored", yes: false, ask })).resolves.toBe(1);
    expect(ask).toHaveBeenCalledWith(
      "Is this the newest backup on any target? Erasures after it are lost.",
    );
    expect(printed()).toContain("newer-journal");
    expect(printed()).toContain("run restore-instance again, or pass --yes");
    expectUnfenced();
    // What the message offers is accepted.
    await run({ name: "older-restored", yes: true });
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("asks again in a resumed step 2 and names --resume when stopped there", async () => {
    await addBackup("older-restored", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    await run({ name: "older-restored" });
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    rmSync(join(infra, ".env"));
    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      steps: { "1": recorded.steps["1"] ?? { at: new Date().toISOString() } },
      lease: null,
      completedAt: null,
    });
    await addBackup("newer-journal", { createdAt: new Date(Date.now() - DAY).toISOString() });
    const ask = vi.fn(async () => false);
    await expect(run({ name: "older-restored", resume: true, yes: false, ask })).resolves.toBe(1);
    expect(ask).toHaveBeenCalledOnce();
    expect(printed()).toContain("run restore-instance --resume again, or pass --resume --yes");
    expect(stepsDone()).toEqual(["1"]);
    await run({ name: "older-restored", resume: true, yes: true });
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("refuses a newer journal backup whose coverage starts after the restored backup", async () => {
    await addBackup("older-restored", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    await addBackup("newer-journal", {
      createdAt: new Date(Date.now() - DAY).toISOString(),
      prepare: (source) => {
        const journal = join(source, "state", "api", "erasure", "journal.jsonl");
        rmSync(journal);
        initializeErasureJournal(
          journal,
          Buffer.from(RECOVERY_KIT_TEST_KEYS.erasureJournalKey, "base64url"),
          new Date(Date.now() - 2 * DAY),
        );
      },
    });
    await expect(run({ name: "older-restored" })).resolves.toBe(1);
    expect(printed()).toContain(
      "Backup older-restored predates the erasure journal coverage of newer-journal and cannot be restored safely",
    );
    expectUnfenced();
  });

  it("refuses a kit whose platform.json this release does not accept", async () => {
    await addBackup("b1", { kitPlatform: '{"version":1,"unknownField":true}\n' });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("The recovery kit's platform.json is not valid in this release");
    expectUnfenced();
  });

  it("refuses a kit whose configuration.json this release cannot use, without naming a value", async () => {
    await addBackup("b1", {
      kitConfiguration: JSON.stringify({
        version: 1,
        serviceConfigs: [],
        serviceSecrets: [{ serviceId: "Bad Id", values: { SECRETS_KEY: "kit-secret-value" } }],
      }),
    });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "The recovery kit's configuration.json is not valid in this release",
    );
    expect(printed()).not.toContain("kit-secret-value");
    expectUnfenced();
    expect(existsSync(join(infra, RESTORE_INSTANCE_CONFIGURATION_FILE))).toBe(false);
  });

  it("removes temporary copies an interrupted write left, and nothing else", async () => {
    await addBackup("b1");
    await run();
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      steps: { "1": recorded.steps["1"] ?? { at: new Date().toISOString() } },
      lease: null,
      completedAt: null,
    });
    const leftovers = [
      join(infra, "secrets", ".secrets-key.0123456789abcdef.tmp"),
      join(infra, "..env.fedcba9876543210.tmp"),
      join(
        infra,
        "state",
        `restore-instance-platform.json.tmp-123-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`,
      ),
    ];
    for (const path of leftovers) writeFileSync(path, "copy", { mode: 0o600 });
    const kept = join(infra, "secrets", ".secrets-key.backup");
    writeFileSync(kept, "kept", { mode: 0o600 });
    await run({ resume: true });
    for (const path of leftovers) expect(existsSync(path)).toBe(false);
    expect(readFileSync(kept, "utf8")).toBe("kept");
  });

  it("uses the newer backup's journal when the question is answered", async () => {
    const older = await addBackup("older-restored", {
      createdAt: new Date(Date.now() - 3 * DAY).toISOString(),
    });
    const newer = await addBackup("newer-journal", {
      createdAt: new Date(Date.now() - DAY).toISOString(),
      prepare: async (source) => {
        await appendErasureRequest(
          join(source, "state", "api", "erasure", "journal.jsonl"),
          Buffer.from(RECOVERY_KIT_TEST_KEYS.erasureJournalKey, "base64url"),
          "erased-user",
        );
      },
    });
    const journal = (source: string) =>
      readFileSync(join(source, "state", "api", "erasure", "journal.jsonl"));
    rmSync(join(newer.directory, "postgis__openmapx-pgdata.dump"));
    expect(journal(newer.source)).not.toEqual(journal(older.source));
    const ask = vi.fn(async () => true);
    await run({ name: "older-restored", ask });
    // --yes answers the question without asking.
    expect(ask).not.toHaveBeenCalled();
    expect(readFileSync(join(infra, "state", "api", "erasure", "journal.jsonl"))).toEqual(
      journal(newer.source),
    );
    expect(printed()).toContain("newer-journal");
  });

  it("skips a newer journal of a different instance", async () => {
    await addBackup("b1", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    await addBackup("other-instance", {
      prepare: async (source) => {
        writeFileSync(
          join(source, coreServices.INSTANCE_ID_FILE),
          "22222222-2222-4222-8222-222222222222",
        );
      },
    });
    await run();
    expect(printed()).not.toContain("other-instance");
  });

  it("refuses a renamed journal candidate before writing", async () => {
    await addBackup("b1", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    const newer = await addBackup("newer-journal");
    renameSync(newer.directory, `${newer.directory}-copy`);
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("newer-journal-copy");
    expectUnfenced();
  });

  it.each(["recovery-kit.tar", "manifest.json"])(
    "refuses a missing newest %s before writing",
    async (file) => {
      await addBackup("b1", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
      const newer = await addBackup("newer-journal");
      rmSync(join(newer.directory, file));
      await expect(run()).resolves.toBe(1);
      expect(printed()).toContain("newer-journal");
      expect(printed()).toContain(file);
      expectUnfenced();
    },
  );

  it("refuses a newer backup of another key set as the journal's source before writing", async () => {
    await addBackup("older-restored", { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    await addBackup("newer-journal", {
      createdAt: new Date(Date.now() - DAY).toISOString(),
      keys: { secretsKey: Buffer.alloc(32, 99).toString("base64url") },
    });
    await expect(run({ name: "older-restored" })).resolves.toBe(1);
    expect(printed()).toContain(
      "The newest instance backup newer-journal, whose erasure journal a restore uses, belongs to another key set than older-restored",
    );
    expectUnfenced();
  });

  it("refuses a backup the kit's own retention no longer covers before writing", async () => {
    await addBackup("b1", {
      createdAt: new Date(Date.now() - 45 * DAY).toISOString(),
      env: KIT_ENV.replace("RETENTION_BACKUP_DAYS=90", "RETENTION_BACKUP_DAYS=30"),
    });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "Backup b1 exceeds the 30-day retention of its recovery kit and cannot be restored",
    );
    expectUnfenced();
  });

  it("refuses a kit file this run did not write", async () => {
    await addBackup("b1");
    writeFileSync(join(infra, ".env"), "DOMAIN=other.example\n", { mode: 0o600 });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "infra/docker/.env exists, and this restore-instance run did not write it",
    );
    expect(readFileSync(join(infra, ".env"), "utf8")).toBe("DOMAIN=other.example\n");
    expect(readdirSync(join(infra, "secrets"))).toEqual([]);
    expect(state()?.wrote).toEqual([]);
  });

  it("refuses a kit directory that is a link before writing", async () => {
    await addBackup("b1");
    const elsewhere = mkdtempSync(join(root, "elsewhere-"));
    rmSync(join(infra, "state/api/erasure"), { recursive: true });
    symlinkSync(elsewhere, join(infra, "state", "api", "erasure"));
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("infra/docker/state/api/erasure is not a directory");
    expectNoKitFiles();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("resumes after a kill between listing a path and creating it", async () => {
    await addBackup("b1");
    await run();
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    // As killed right after listing .env, its first file: nothing else written yet.
    rmSync(join(infra, ".env"));
    rmSync(join(infra, RESTORE_INSTANCE_PLATFORM_FILE));
    rmSync(join(infra, coreServices.INSTANCE_ID_FILE));
    rmSync(join(infra, "secrets"), { recursive: true });
    rmSync(join(infra, "state", "api", "erasure"), { recursive: true });
    rmSync(coreServices.hostStatePaths(infra).directory, { recursive: true });
    mkdirSync(join(infra, "secrets"), { mode: 0o700 });
    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      steps: { "1": recorded.steps["1"] ?? { at: new Date().toISOString() } },
      wrote: [".env"],
      lease: null,
      completedAt: null,
    });
    loadEnv.mockClear();
    await run({ resume: true });
    expect(envOf()).toMatchObject({ DOMAIN: "backup.example.test" });
    expect(stepsDone()).toEqual(ALL_STEPS);
    // Once at the start of the resume, once after step 2 wrote .env.
    expect(loadEnv).toHaveBeenCalledTimes(2);
  });

  it("rewrites a path it listed on resume", async () => {
    await addBackup("b1");
    await run();
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    writeFileSync(join(infra, ".env"), "half-written", { mode: 0o600 });
    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      steps: { "1": recorded.steps["1"] ?? { at: new Date().toISOString() } },
      lease: null,
      completedAt: null,
    });
    await run({ resume: true });
    expect(envOf()).toMatchObject({ DOMAIN: "backup.example.test" });
  });
});

describe("step 3", () => {
  const demo = [{ id: "demo-ext", version: "1.2.0" }];

  it("restores the extension records and their files", async () => {
    await addBackup("b1", { extensions: demo });
    await run();
    expect(
      readFileSync(
        join(coreServices.hostStatePaths(infra).customIntegrations, "demo-ext", "manifest.json"),
        "utf8",
      ),
    ).toBe('{"id":"demo-ext"}\n');
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("refuses an archive whose extension list differs from the manifest's before publishing it", async () => {
    await addBackup("b1", {
      extensions: demo,
      manifestExtensions: [{ id: "demo-ext", version: "1.3.0" }],
    });
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "The extension state archive does not match the backup's manifest: extension demo-ext is version 1.2.0 in the archive and 1.3.0 in the manifest",
    );
    expect(existsSync(coreServices.hostStatePaths(infra).customIntegrations)).toBe(false);
    expect(stepsDone()).toEqual(["1", "2"]);
  });

  it("resumes after a kill following its rename: equal state is accepted, other state refused", async () => {
    await addBackup("b1", { extensions: demo });
    // Stops at step 4, so the run stays open.
    failing.add("render");
    await expect(run()).resolves.toBe(1);
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    const { "3": _done, ...earlier } = recorded.steps;
    coreServices.writeRestoreInstanceState(infra, { ...recorded, steps: earlier });
    await run({ resume: true });
    expect(stepsDone()).toEqual(ALL_STEPS);

    coreServices.writeRestoreInstanceState(infra, { ...recorded, steps: earlier });
    writeFileSync(
      join(coreServices.hostStatePaths(infra).customIntegrations, "demo-ext", "manifest.json"),
      "changed",
    );
    await expect(run({ resume: true })).resolves.toBe(1);
    expect(printed()).toContain(
      "Extension state on this host differs from the backup; reset and start again",
    );
    expect(stepsDone()).toEqual(["1", "2"]);
  });
});

describe("resume", () => {
  it("refuses without an open run", async () => {
    await addBackup("b1");
    await expect(run({ resume: true })).resolves.toBe(1);
    expect(printed()).toContain("No restore-instance run is open on this host");
  });

  it("skips the steps already done and refuses another backup or another release", async () => {
    await addBackup("b1");
    await addBackup("other", { createdAt: new Date(Date.now() - 2 * DAY).toISOString() });
    await run();
    writeFileSync(join(infra, ".env"), "DOMAIN=kept.example\n", { mode: 0o600 });
    await run({ resume: true });
    expect(readFileSync(join(infra, ".env"), "utf8")).toBe("DOMAIN=kept.example\n");

    await expect(run({ name: "other", resume: true })).resolves.toBe(1);
    expect(printed()).toContain("The open restore-instance run restores backup b1, not other");

    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    coreServices.writeRestoreInstanceState(infra, { ...recorded, manifestSha256: "0".repeat(64) });
    await expect(run({ resume: true })).resolves.toBe(1);
    expect(printed()).toContain("The manifest of backup b1 changed since the open run started");

    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      cliRelease: `sha256:${"c".repeat(64)}`,
    });
    await expect(run({ resume: true })).resolves.toBe(1);
    expect(printed()).toContain(
      `The open restore-instance run started in release sha256:${"c".repeat(64)}`,
    );
  });

  it("does not check the host's emptiness on resume", async () => {
    await addBackup("b1");
    await run();
    composeObjects = { containers: "0123abcd\n", volumes: "" };
    dockerCalls = [];
    await run({ resume: true });
    expect(dockerCalls).toEqual([]);
  });
});

describe("steps 4 to 9", () => {
  const demo = [{ id: "demo-ext", version: "1.2.0" }];

  it("restores host records and private values before rendering, then reconciles after role provisioning and start", async () => {
    const id = "demo-ext";
    const transactionId = `txn1_${"d".repeat(24)}`;
    const values = [{ key: "label", value: "private-instance-setting" }];
    await addBackup("b1", {
      extensions: demo,
      prepare(source) {
        const path = coreServices.integrationRecordPath(source, id);
        const child = JSON.parse(readFileSync(path, "utf8"));
        const artifact = "https://example.org/demo.tar.gz";
        child.source = { ...child.source, kind: "artifact", url: artifact };
        writeFileSync(path, JSON.stringify(child));
        coreServices.writeExtensionRecord(source, {
          version: 1,
          id,
          pending: null,
          previous: null,
          next: {
            transactionId,
            state: "enabled",
            sourceTrust: "community",
            approvedGrants: {},
            settingsRef: transactionId,
            manifest: {
              id,
              name: "Demo",
              version: "1.2.0",
              platform: "1.0",
              integrations: [{ id, artifact, sha256: child.source.sha256 }],
              config: [
                { key: "label", targets: [{ component: "integration:demo-ext", key: "label" }] },
              ],
            },
            repositories: {},
            integrations: {
              [id]: {
                transactionId: `itx1_${"e".repeat(24)}`,
                digest: sha256(coreServices.fingerprintJson(child.files)),
              },
            },
          },
        });
        coreServices.restoreExtensionValues(
          source,
          new Map([
            [
              "extension-settings.json",
              { bytes: Buffer.from(JSON.stringify([{ id, ref: transactionId, values }])) },
            ],
          ]),
        );
      },
    });
    const render = vi.fn(async () => {
      const record = coreServices.readExtensionRecord(infra, id);
      if (!record) throw Error("Missing parent before render");
      expect(coreServices.readExtensionValues(infra, record.next)).toEqual(values);
      return { enabledServiceIds: ["postgis", "api"] };
    });
    const reconcileExtensions = vi.fn(async (directory: string) => {
      expect(calls).toContain("provision demo-ext");
      expect(calls.at(-1)).toBe("up");
      expect(coreServices.readExtensionRecord(directory, id)?.next.transactionId).toBe(
        transactionId,
      );
    });
    await expect(run({}, { render, reconcileExtensions })).resolves.toBe(0);
    expect(render).toHaveBeenCalledTimes(2);
    expect(reconcileExtensions).toHaveBeenCalledExactlyOnceWith(infra);
    expect(printed()).not.toContain("private-instance-setting");
  });
  it("takes a restore-instance lease on every service once the extension records exist, and records it first", async () => {
    await addBackup("b1", { extensions: demo });
    await expect(run()).resolves.toBe(0);
    expect(leases.acquired).toEqual([
      {
        kind: "backup.restore-instance",
        targets: ["api", "demo-store", "demo-store-api", "postgis"],
        budgetMs: 24 * 3600_000,
        leaseId: "L1",
        extensionRecords: true,
      },
    ]);
    expect(state()?.lease).toEqual({
      leaseId: "L1",
      operationKey: "op1",
      launcherContainerId: CONTAINER_ID,
    });
    expect(leases.held.size).toBe(0);
    expect(leases.settled[0]).toMatchObject({ outcome: "committed", publication: "committed" });
  });

  it("renders without database-role services and their dependents first, with them after provisioning, and completes", async () => {
    await addBackup("b1", { extensions: demo });
    await expect(run()).resolves.toBe(0);
    expect(calls).toEqual([
      "acquire lease",
      "render",
      "up postgis",
      "wait for database",
      "provision demo-ext",
      "drop previous",
      "restore",
      "render",
      "up",
      "check",
      "openmapx data status",
    ]);
    const runId = state()?.runId;
    expect(resolvedSelectors).toEqual([`sha256:${OCI_DIGEST}`]);
    const kitPlatform = JSON.parse(
      readFileSync(join(infra, RESTORE_INSTANCE_PLATFORM_FILE), "utf8"),
    );
    expect(renderCalls[0]).toEqual({
      platform: kitPlatform,
      release: RELEASE_MANIFEST,
      excludeServiceIds: ["demo-store", "demo-store-api"],
      restoreInstanceRunId: runId,
      pullMissingImages: true,
    });
    expect(renderCalls[1]).toEqual({
      release: RELEASE_MANIFEST,
      restoreInstanceRunId: runId,
      pullMissingImages: true,
    });
    // Step 5 waits for the health check, which passes only once the platform roles exist.
    expect(composeCalls).toEqual([
      ["up", "-d", "--wait", "--wait-timeout", "600", "--no-deps", "postgis"],
      ["up", "-d", "api", "postgis"],
    ]);
    // Each start's images, by the same services and dependency rule, are present before it.
    expect(imageCalls).toEqual([
      { ids: ["postgis"], withDependencies: false, afterCompose: 0 },
      { ids: ["api", "postgis"], withDependencies: true, afterCompose: 1 },
    ]);
    expect(restoreCalls).toEqual([
      expect.objectContaining({
        backupId: "b1",
        serviceIds: ["postgis"],
        stopRunning: true,
        leaveStopped: false,
      }),
    ]);
    // Services first, then the store, as the host's own restore does.
    expect(underStoreLock).toEqual(["drop previous", "restore"]);
    expect(stepsDone()).toEqual(ALL_STEPS);
    expect(state()?.completedAt).not.toBeNull();
    expect(printed()).toContain("openmapx data status");
  });

  it("brings back an extension's settings and generated secrets for both renders, then removes the copy", async () => {
    const storeSecrets = { SECRETS_KEY: "generated-store-secret" };
    await addBackup("b1", {
      extensions: demo,
      // The source host applied the extension's settings, as its admin panel did.
      prepare: async (source) => {
        await coreServices.commitConfigurationGeneration({
          infraDir: source,
          services: [
            {
              manifest: {
                id: "demo-store",
                name: "demo-store",
                version: "1.0.0",
                quality: "built-in",
                container: { image: "example/demo-store", tag: "1" },
                configSchema: {
                  type: "object",
                  required: ["SECRETS_KEY"],
                  properties: {
                    REGION: { type: "string" },
                    SECRETS_KEY: { type: "string", "x-openmapx-secret": true },
                  },
                },
              },
              directory: "/trusted/services/demo-store",
              isBuiltIn: true,
              enabled: false,
            },
          ],
          input: {
            domain: "backup.example.test",
            selectedRoots: [],
            serviceConfigs: [{ serviceId: "demo-store", values: { REGION: "eu" } }],
            serviceSecrets: [{ serviceId: "demo-store", values: storeSecrets }],
          },
        });
      },
    });
    const modes: number[] = [];
    await expect(
      run(
        {},
        {
          render: async (options) => {
            modes.push(statSync(join(infra, RESTORE_INSTANCE_CONFIGURATION_FILE)).mode & 0o777);
            calls.push("render");
            renderCalls.push(options);
            return { enabledServiceIds: ["api", "postgis"] };
          },
        },
      ),
    ).resolves.toBe(0);
    const configuration = {
      serviceConfigs: [{ serviceId: "demo-store", values: { REGION: "eu" } }],
      serviceSecrets: [{ serviceId: "demo-store", values: storeSecrets }],
    };
    expect(renderCalls.map((options) => options.configuration)).toEqual([
      configuration,
      configuration,
    ]);
    expect(modes).toEqual([0o600, 0o600]);
    expect(state()?.wrote).toContain(RESTORE_INSTANCE_CONFIGURATION_FILE);
    // The second render's generation holds them now.
    expect(existsSync(join(infra, RESTORE_INSTANCE_CONFIGURATION_FILE))).toBe(false);
    expect(printed()).not.toContain(storeSecrets.SECRETS_KEY);
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("keeps the kit configuration for the second render when resuming before step 8", async () => {
    const configuration = {
      serviceConfigs: [{ serviceId: "demo-store", values: { REGION: "eu" } }],
      serviceSecrets: [{ serviceId: "demo-store", values: { SECRETS_KEY: "resumed-secret" } }],
    };
    await addBackup("b1", {
      extensions: demo,
      kitConfiguration: JSON.stringify({ version: 1, ...configuration }),
    });
    failing.add("restore");
    await expect(run()).resolves.toBe(1);
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(renderCalls).toHaveLength(1);
    expect(existsSync(join(infra, RESTORE_INSTANCE_CONFIGURATION_FILE))).toBe(true);
    renderCalls = [];

    await expect(run({ resume: true })).resolves.toBe(0);
    expect(renderCalls).toHaveLength(1);
    expect(renderCalls.at(-1)?.configuration).toEqual(configuration);
    expect(existsSync(join(infra, RESTORE_INSTANCE_CONFIGURATION_FILE))).toBe(false);
    expect(printed()).not.toContain("resumed-secret");
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("renders from the applied generation on a resume after the second render removed the copy", async () => {
    await addBackup("b1", {
      kitConfiguration: JSON.stringify({
        version: 1,
        serviceConfigs: [],
        serviceSecrets: [],
      }),
    });
    failing.add("up");
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("docker compose up -d api postgis failed (exit 1)");
    expect(renderCalls[1]).toHaveProperty("configuration");
    expect(existsSync(join(infra, RESTORE_INSTANCE_CONFIGURATION_FILE))).toBe(false);
    renderCalls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0]).not.toHaveProperty("configuration");
  });

  it("refuses a pre-beta backup before starting the backup release", async () => {
    const { directory } = await addBackup("b1");
    const path = join(directory, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.databaseMigration = { tag: "0001_database_objects", when: 1797807026266 };
    writeFileSync(path, JSON.stringify(manifest));
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("provider policy baseline");
    expect(renderCalls).toEqual([]);
    expectUnfenced();
  });

  it("refuses a schema newer than the pinned release before any write", async () => {
    const { directory } = await addBackup("b1");
    const path = join(directory, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.databaseMigration = { tag: null, when: PROVIDER_POLICY_BASELINE + 1 };
    writeFileSync(path, JSON.stringify(manifest));
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("newer than");
    expect(printed()).toContain("compatible release");
    expectUnfenced();
    expect(renderCalls).toEqual([]);
  });

  it("refuses a release whose canonical digest differs from the backup's before rendering", async () => {
    await addBackup("b1");
    resolvedDigest = `sha256:${"9".repeat(64)}`;
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      `The release sha256:${OCI_DIGEST} resolves to the canonical digest sha256:${"9".repeat(64)}, not the backup's sha256:${MANIFEST_DIGEST}`,
    );
    expect(renderCalls).toEqual([]);
    expectUnfenced();
    expect(leases.held.size).toBe(0);
  });

  it("refuses a database role that is refused", async () => {
    await addBackup("b1", { extensions: demo });
    refusedRoles = [{ role: "demo_store", reason: "foreign-owner" }];
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "The database role demo_store of extension demo-ext was refused (foreign-owner)",
    );
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5"]);
    expect(restoreCalls).toEqual([]);
  });

  it("fails a step whose compose up fails", async () => {
    await addBackup("b1");
    failing.add("up postgis");
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "docker compose up -d --wait --wait-timeout 600 --no-deps postgis failed (exit 1)",
    );
    expect(stepsDone()).toEqual(["1", "2", "3", "4"]);
  });

  it.each([
    ["postgis", ["1", "2", "3", "4"], 0],
    ["api postgis", ["1", "2", "3", "4", "5", "6", "7"], 1],
  ])("starts nothing when an image of %s cannot be pulled", async (ids, done, composed) => {
    await addBackup("b1");
    failing.add(`images ${ids}`);
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(`images ${ids} failed`);
    expect(composeCalls).toHaveLength(composed);
    expect(stepsDone()).toEqual(done);
  });

  it("records the failing checks of step 9 and still completes", async () => {
    await addBackup("b1");
    checkFacts = healthyFacts({
      stateErrors: ["bad state"],
      rows: [{ Service: "valhalla", State: "running", Health: "unhealthy" }],
    });
    await expect(run()).resolves.toBe(0);
    expect(printed()).toContain(
      "The checks found failures: deployment.state, service.health:valhalla",
    );
    expect(readRestoreInstanceState(infra)?.steps["9"]).toEqual({
      at: expect.any(String),
      failedChecks: ["deployment.state", "service.health:valhalla"],
    });
    expect(state()?.completedAt).not.toBeNull();
  });

  it("records no failing check when every check passes", async () => {
    await addBackup("b1");
    await expect(run()).resolves.toBe(0);
    expect(state()?.steps["9"]).toEqual({ at: expect.any(String), failedChecks: [] });
  });

  it("completes when the check facts never arrive within ten minutes", async () => {
    await addBackup("b1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let checking!: () => void;
      const started = new Promise<void>((resolve) => {
        checking = resolve;
      });
      let options: ReturnType<typeof cliProcessOptions> | undefined;
      const result = run(
        {},
        {
          checkFacts: () => {
            options = cliProcessOptions();
            checking();
            return new Promise<CheckFacts>(() => {});
          },
        },
      );
      await started;
      expect(options?.timeout).toBe(600_000);
      expect(options?.cancelSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(599_999);
      expect(state()?.completedAt).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBe(0);
      expect(options?.cancelSignal?.aborted).toBe(true);
      expect(state()?.steps["9"]).toEqual({
        at: expect.any(String),
        failedChecks: [],
        problem: "The checks did not finish within 10 minutes",
      });
      expect(state()?.completedAt).not.toBeNull();
      expect(calls.at(-1)).toBe("openmapx data status");
      expect(cliProcessOptions()).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "the containers cannot be listed",
      new CheckFactsError("permission denied\nwhile trying to connect", 1, {
        envProblem: null,
        envPermissionWarning: null,
        stateErrors: [],
        serviceFileReport: [],
        integrationWarnings: [],
      }),
      "permission denied",
    ],
    ["the facts cannot be read", new Error("x".repeat(600)), `${"x".repeat(499)}…`],
    ["a string is thrown", "read failed\nextra detail", "read failed"],
    ["undefined is thrown", undefined, "undefined"],
    ["null is thrown", null, "null"],
  ])("records a one-line problem when %s and still completes", async (_name, error, problem) => {
    await addBackup("b1");
    await expect(
      run(
        {},
        {
          checkFacts: async () => {
            calls.push("check");
            throw error;
          },
        },
      ),
    ).resolves.toBe(0);
    expect(state()?.steps["9"]).toEqual({ at: expect.any(String), failedChecks: [], problem });
    expect(printed()).toContain(`The checks could not run: ${problem}`);
    expect(calls.slice(-2)).toEqual(["check", "openmapx data status"]);
    expect(state()?.completedAt).not.toBeNull();
  });

  it("stops after the swap without releasing the lease or recording step 7", async () => {
    await addBackup("b1");
    await run({ stopAfterSwap: true });
    expect(exitCodes).toEqual([STOP_AFTER_SWAP_EXIT_CODE]);
    expect(STOP_AFTER_SWAP_EXIT_CODE).toBe(75);
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect([...leases.held]).toEqual(["L1"]);
    expect(state()?.completedAt).toBeNull();
  });

  it("accepts --stop-after-swap only with --yes", async () => {
    await addBackup("b1");
    await expect(run({ stopAfterSwap: true, yes: false })).resolves.toBe(1);
    expect(printed()).toContain("--stop-after-swap is accepted only with --yes");
    expect(existsSync(join(infra, RESTORE_INSTANCE_STATE_FILE))).toBe(false);
  });

  it("resumes after a stop that left its lease held, takes the lease over and runs only replay", async () => {
    await addBackup("b1");
    await run({ stopAfterSwap: true });
    const runId = state()?.runId;
    live = { marker: "b1", recorded: false };
    takeOver.mockResolvedValue({ tookOver: true, operationKey: "op1" });
    calls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(takeOver).toHaveBeenCalledWith(
      expect.objectContaining({
        infraDir: infra,
        leaseId: "L1",
        launcherContainerId: CONTAINER_ID,
      }),
    );
    const owner = { operationKey: "op1" } as never;
    expect(takeOver.mock.calls[0]?.[0].settlement(owner)).toEqual({
      identity: owner,
      outcome: "committed",
      publication: "committed",
      terminalReceiptDigest: createHash("sha256")
        .update(canonicalJson({ kind: "backup.restore-instance", runId, outcome: "taken-over" }))
        .digest("hex"),
    });
    expect(printed()).toContain("Took over the lease of the interrupted run op1");
    expect(calls.filter((name) => name === "restore")).toEqual([]);
    expect(calls.filter((name) => name === "replay")).toEqual(["replay"]);
    expect(underStoreLock).toContain("replay");
    expect(state()?.lease?.leaseId).toBe("L2");
    expect(state()?.completedAt).not.toBeNull();
  });

  it("restores the other services' data again before the replay on a resume after the swap", async () => {
    await addBackup("b1", { volumes: ["timeline"] });
    await run({ stopAfterSwap: true });
    live = { marker: "b1", recorded: false };
    restoreCalls = [];
    calls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(restoreCalls).toEqual([
      expect.objectContaining({ backupId: "b1", serviceIds: ["timeline"], stopRunning: true }),
    ]);
    expect(calls.indexOf("restore")).toBeLessThan(calls.indexOf("replay"));
  });

  it("skips a restore the live database already recorded", async () => {
    await addBackup("b1");
    failing.add("render");
    await run();
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    coreServices.writeRestoreInstanceState(infra, {
      ...recorded,
      steps: {
        ...recorded.steps,
        "4": { at: recorded.startedAt },
        "5": { at: recorded.startedAt },
        "6": { at: recorded.startedAt },
      },
    });
    live = { marker: null, recorded: true };
    calls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(calls).not.toContain("restore");
    expect(calls).not.toContain("replay");
    expect(stepsDone()).toEqual(ALL_STEPS);
  });

  it("refuses a resume whose live database waits for the replay of another backup", async () => {
    await addBackup("b1");
    await run({ stopAfterSwap: true });
    live = { marker: "other", recorded: false };
    await expect(run({ resume: true })).resolves.toBe(1);
    expect(printed()).toContain(
      "The live platform database waits for the replay of backup other, not b1; reset and start again",
    );
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("refuses to resume while the earlier run's launcher container still runs", async () => {
    await addBackup("b1");
    await run({ stopAfterSwap: true });
    const before = readFileSync(join(infra, RESTORE_INSTANCE_STATE_FILE), "utf8");
    takeOver.mockRejectedValue(new HostAttemptStillRunning("op1", CONTAINER_ID));
    await expect(run({ resume: true })).resolves.toBe(1);
    expect(printed()).toContain(`Another restore-instance run is still active (${CONTAINER_ID})`);
    expect(leases.acquired).toHaveLength(1);
    expect(readFileSync(join(infra, RESTORE_INSTANCE_STATE_FILE), "utf8")).toBe(before);
  });

  it("resumes a run started outside the launcher only after control resolve released its lease", async () => {
    delete process.env.OPENMAPX_LAUNCHER_VERSION;
    delete process.env.OPENMAPX_LAUNCHER_RELEASE;
    await addBackup("b1", { release: null });
    await run({ localRelease: true, stopAfterSwap: true });
    expect(state()?.lease).toEqual({
      leaseId: "L1",
      operationKey: "op1",
      launcherContainerId: null,
    });
    takeOver.mockRejectedValueOnce(new HostAttemptStillRunning("op1", null));
    await expect(run({ resume: true, localRelease: true })).resolves.toBe(1);
    expect(printed()).toContain(
      "The interrupted restore-instance run op1 was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run openmapx control resolve --op op1 --as failed, then run restore-instance --resume again.",
    );
    expect(leases.acquired).toHaveLength(1);
    expect(state()?.steps["7"]).toBeUndefined();
    // The lease is gone after control resolve.
    leases.held.clear();
    live = { marker: "b1", recorded: false };
    await expect(run({ resume: true, localRelease: true })).resolves.toBe(0);
    expect(leases.acquired).toHaveLength(2);
    expect(state()?.completedAt).not.toBeNull();
  });

  it("resumes at the step that failed and refuses another backup", async () => {
    await addBackup("b1", { extensions: demo });
    await addBackup("other", { createdAt: new Date(Date.now() - 2 * DAY).toISOString() });
    failing.add("restore");
    await expect(run()).resolves.toBe(1);
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(leases.held.size).toBe(0);
    calls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(calls).toEqual([
      "acquire lease",
      // The database server is started again, should a reboot have stopped it.
      "up postgis",
      "wait for database",
      "drop previous",
      "restore",
      "render",
      "up",
      "check",
      "openmapx data status",
    ]);
    await expect(run({ name: "other", resume: true })).resolves.toBe(1);
  });

  it("drops a leftover previous database before restoring", async () => {
    await addBackup("b1");
    await run();
    expect(calls.indexOf("drop previous")).toBeLessThan(calls.indexOf("restore"));
    expect(calls.indexOf("drop previous")).toBeGreaterThan(calls.indexOf("wait for database"));
  });

  it("starts every database service of the backup the generation renders, and waits for their health", async () => {
    await addBackup("b1", { databases: ["dawarich-postgis", "absent-postgis"] });
    rendered = ["api", "dawarich-postgis", "postgis"];
    await expect(run()).resolves.toBe(0);
    expect(composeCalls[0]).toEqual([
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "600",
      "--no-deps",
      "postgis",
      "dawarich-postgis",
    ]);
    expect(restoreCalls[0]?.serviceIds).toEqual(["postgis", "dawarich-postgis", "absent-postgis"]);
  });

  it("starts the database services again on a resume before the first pending step from 6 on", async () => {
    await addBackup("b1");
    failing.add("provision");
    await expect(run()).resolves.toBe(1);
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5"]);
    calls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(calls.slice(0, 5)).toEqual([
      "acquire lease",
      "up postgis",
      "wait for database",
      "provision demo-ext",
      "drop previous",
    ]);
    expect(calls.filter((name) => name === "up postgis")).toHaveLength(1);
  });

  it("does not start the database services again on a resume at step 8", async () => {
    await addBackup("b1");
    failing.add("up");
    await expect(run()).resolves.toBe(1);
    expect(stepsDone()).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    calls = [];
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(calls).not.toContain("up postgis");
  });

  it("takes over a lease a killed run took and did not record yet, once, and retries", async () => {
    await addBackup("b1");
    failing.add("killed after admission");
    await run();
    // The kill came after the admission and before the lease was written.
    expect(state()?.lease).toEqual({
      leaseId: null,
      operationKey: null,
      launcherContainerId: CONTAINER_ID,
    });
    expect([...leases.held]).toEqual(["L1"]);
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(takeOver).toHaveBeenCalledOnce();
    expect(takeOver).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: "L1", launcherContainerId: CONTAINER_ID }),
    );
    expect(printed()).toContain("Took over the lease of the interrupted run op1");
    expect(state()?.lease?.leaseId).toBe("L2");
    expect(state()?.completedAt).not.toBeNull();
  });

  it("refuses, without a take-over, a lease of another operation", async () => {
    await addBackup("b1");
    leases.held.add("L9");
    leases.kinds.set("L9", "service.restart");
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain("postgis is held by L9");
    expect(takeOver).not.toHaveBeenCalled();
    expect(stepsDone()).toEqual(["1", "2", "3"]);
  });

  it("names control resolve for a restore-instance lease it cannot take over", async () => {
    await addBackup("b1");
    leases.held.add("L9");
    await expect(run()).resolves.toBe(1);
    expect(printed()).toContain(
      "run openmapx control resolve --op op9 --as failed, then run restore-instance --resume",
    );
    expect(takeOver).not.toHaveBeenCalled();
  });

  it("takes over a lease a run killed after it completed left held, then reports it complete", async () => {
    await addBackup("b1");
    await expect(run()).resolves.toBe(0);
    const recorded = state();
    if (!recorded) throw new Error("no progress file");
    // As killed after the final save, before the lease was released.
    leases.held.add("L1");
    await expect(run({ resume: true })).resolves.toBe(0);
    expect(takeOver).toHaveBeenCalledWith(expect.objectContaining({ leaseId: "L1" }));
    expect(leases.held.size).toBe(0);
    expect(printed()).toContain("completed at");
  });
});

describe("dependentClosure", () => {
  it("adds every service whose dependencies reach one of the ids, transitively", () => {
    const services = [
      service("a"),
      service("b", { dependsOn: ["a"] }),
      service("c", { dependsOn: ["b"] }),
      service("d"),
    ];
    expect(dependentClosure({ list: () => services as never }, ["a"])).toEqual(["a", "b", "c"]);
    expect(dependentClosure({ list: () => services as never }, [])).toEqual([]);
  });
});

describe("the instance directory in .env", () => {
  it("names the real path, quoted, outside the launcher", async () => {
    delete process.env.OPENMAPX_LAUNCHER_VERSION;
    delete process.env.OPENMAPX_LAUNCHER_RELEASE;
    await addBackup("b1", { release: null });
    const link = join(root, "linked");
    symlinkSync(join(root, "instance"), link);
    await run({ infraDir: join(link, "infra", "docker"), localRelease: true });
    expect(envOf().OPENMAPX_HOST_DIR).toBe(join(root, "instance"));
    expect(readFileSync(join(infra, ".env"), "utf8")).toContain(
      `OPENMAPX_HOST_DIR="${join(root, "instance")}"`,
    );
  });

  it("refuses a directory .env cannot hold before fencing the host", async () => {
    await addBackup("b1");
    const spaced = join(root, "with space");
    symlinkSync(join(root, "instance"), spaced);
    await expect(run({ infraDir: join(spaced, "infra", "docker") })).resolves.toBe(1);
    expect(printed()).toContain(
      `The instance directory ${JSON.stringify(spaced)} contains the character " ", which infra/docker/.env cannot hold`,
    );
    expectUnfenced();
  });
});

describe("reexecuteInBackupRelease", () => {
  const sha = (character: string) => `sha256:${character.repeat(64)}`;
  const releaseManifest = (prefix: string) => ({
    schemaVersion: 1,
    release: "v1.0.0",
    images: {
      api: `${prefix}/api@${sha("a")}`,
      web: `${prefix}/web@${sha("b")}`,
      "data-manager": `${prefix}/data-manager@${sha("c")}`,
      cli: `${prefix}/cli@${sha("d")}`,
      "transitous-runner": `${prefix}/transitous-runner@${sha("e")}`,
    },
    ...releaseProvenance(),
    product: {
      version: "1.0.0",
      migrationCount: 2,
      migrationLockSha256: "f".repeat(64),
      upgradeHistory: [],
      upgradeOrigins: [],
    },
  });
  const canonical = (manifest: unknown, prefix = "ghcr.io/openmapx") =>
    `sha256:${coreServices.releaseManifestDigest(coreServices.parseReleaseManifest(JSON.stringify(manifest), prefix))}`;

  /** A registry serving `manifest` under the registry digest `sha("1")`. */
  function registry(manifest: unknown) {
    const calls: string[][] = [];
    const docker: coreServices.ReleaseResolutionDocker = async (args) => {
      calls.push([...args]);
      if (args[0] === "image" && args[1] === "pull")
        return { stdout: `Digest: ${sha("1")}\n`, stderr: "" };
      if (args[0] === "image") return { stdout: `${sha("2")}\n`, stderr: "" };
      if (args[0] === "create") return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
      if (args[0] === "cp") {
        writeFileSync(String(args[2]), JSON.stringify(manifest), { mode: 0o600 });
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    return { docker, calls };
  }

  it("resolves in the manifest repository the operator names and runs the verified image", async () => {
    process.env.OPENMAPX_RELEASE_MANIFEST_REPOSITORY =
      "registry.example.org/other/release-manifest";
    const manifest = releaseManifest("registry.example.org/fork");
    const { docker, calls } = registry(manifest);
    const pull = vi.fn(async () => undefined);
    const runImage = vi.fn(async () => 7);
    const injected = { docker, pull, run: runImage };
    const options = {
      migrationWhen: manifest.databaseMigrationHead.when,
      manifestDigest: canonical(manifest, "registry.example.org/fork"),
      repository: "registry.example.org/fork/release-manifest",
    };
    await expect(reexecuteInBackupRelease(sha("1"), ARGV, options, injected)).resolves.toBe(7);
    expect(calls[0]).toEqual([
      "image",
      "pull",
      `registry.example.org/fork/release-manifest@${sha("1")}`,
    ]);
    expect(pull).toHaveBeenCalledWith(`registry.example.org/fork/cli@${sha("d")}`);
    expect(runImage).toHaveBeenCalledWith({
      image: `registry.example.org/fork/cli@${sha("d")}`,
      release: canonical(manifest, "registry.example.org/fork"),
      argv: ARGV,
    });
  });

  it("refuses a newer database schema before pulling or running the release image", async () => {
    const manifest = releaseManifest("ghcr.io/openmapx");
    const { docker } = registry(manifest);
    const pull = vi.fn(async () => undefined);
    const run = vi.fn(async () => 0);
    await expect(
      reexecuteInBackupRelease(
        sha("1"),
        ARGV,
        {
          repository: coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY,
          manifestDigest: canonical(manifest),
          migrationWhen: manifest.databaseMigrationHead.when + 1,
        },
        { docker, pull, run },
      ),
    ).rejects.toThrow("newer than the selected release");
    expect(pull).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a manifest of another canonical digest before pulling its image", async () => {
    const manifest = releaseManifest("ghcr.io/openmapx");
    const { docker } = registry(manifest);
    const pull = vi.fn(async () => undefined);
    const runImage = vi.fn(async () => 0);
    const injected = { docker, pull, run: runImage };
    await expect(
      reexecuteInBackupRelease(
        sha("1"),
        ARGV,
        {
          manifestDigest: sha("0"),
          migrationWhen: manifest.databaseMigrationHead.when,
          repository: coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY,
        },
        injected,
      ),
    ).rejects.toThrow(`not ${sha("0")}; nothing was re-executed`);
    expect(pull).not.toHaveBeenCalled();
    expect(runImage).not.toHaveBeenCalled();
  });
});

describe("registerRestoreInstanceCommand", () => {
  it("offers restore-instance with --resume, --yes and --local-release", () => {
    process.env.OPENMAPX_RELEASE_MANIFEST_REPOSITORY =
      "registry.example/untrusted/release-manifest";
    const program = new Command();
    const backup = program.command("backup");
    registerRestoreInstanceCommand(backup);
    const command = backup.commands.find((entry) => entry.name() === "restore-instance");
    expect(command?.opts().releaseRepository).toBe(
      coreServices.DEFAULT_RELEASE_MANIFEST_REPOSITORY,
    );
    expect(command?.registeredArguments.map((argument) => argument.name())).toEqual(["name"]);
    expect(command?.options.map((option) => option.long)).toEqual([
      "--release-repository",
      "--resume",
      "--yes",
      "--local-release",
      "--stop-after-swap",
    ]);
    expect(command?.helpInformation()).not.toContain("--stop-after-swap");
  });
});
