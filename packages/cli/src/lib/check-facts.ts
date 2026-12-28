/**
 * What `openmapx check` reads from the host, the checkout and Docker. The
 * checks themselves are derived from these facts in `check-results.ts`.
 */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AnchoredDirectory,
  leasedUntilByService,
  leaseStoreDirectory,
  openLeaseStore,
} from "@openmapx/core/build-artifacts";
import { services as coreServices, readBoundedRegularFile } from "@openmapx/core/server";
import { instanceStorageRoots, measureStorage, type StorageStatus } from "@openmapx/core/storage";
import { execa } from "execa";
import { z } from "zod";
import type { CheckFacts } from "./check-results";
import { assertCliDeploymentSecrets } from "./deployment-secret-policy";
import { dockerCompose, dockerRun } from "./docker";
import { currentHostLease } from "./host-effect";
import { ensureHostImages } from "./image-acquisition";
import { serviceFileReport } from "./service-file-report";
import { tachyonCoverageProblem } from "./tachyon";
import { codePattern } from "./tachyon-registry";

export interface PsLine {
  Service?: string;
  Name?: string;
  State?: string;
  Health?: string;
  ExitCode?: number;
  Labels?: string;
}

/** A service `openmapx check` judges. */
export interface ServiceRow extends PsLine {
  /** Why the service may be stopped now; a stopped one without a reason is a problem. */
  stoppedReason?: string;
}

type DockerComposeResult = Awaited<ReturnType<typeof dockerCompose>>;
const { CORE_SERVICE_ID } = coreServices;
const DOCKER_READ_TIMEOUT_MS = 30_000;

export async function dockerComposeAfterDeploymentSecretCheck(
  args: string[],
  dependencies: {
    env?: NodeJS.ProcessEnv;
    dockerCompose?: (args: string[]) => Promise<DockerComposeResult>;
  } = {},
): Promise<DockerComposeResult> {
  assertCliDeploymentSecrets(dependencies.env ?? process.env);
  return (dependencies.dockerCompose ?? dockerCompose)(args);
}

interface DeepProbe {
  port: number;
  path: string;
  expect?: string;
}

/**
 * Application-level deep probes per service, restored from the old
 * `manage.sh check` runbook. The renderer's docker healthcheck already covers
 * the "is the process up?" case via `docker compose ps`; this map adds the
 * "is it returning real responses?" check that catches wedged-but-running
 * states (Pelias indexer not finished, MOTIS missing config feeds, etc.).
 *
 * `path` is appended to `http://<service-id>:<port>` and probed from an
 * ephemeral curl container on the openmapx network — no dependency on what
 * tooling each service image happens to ship. `expect` is a substring grep on
 * the response body; omit to require any 2xx.
 */
export const DEEP_PROBES: Record<string, DeepProbe | null> = {
  valhalla: { port: 8002, path: "/status", expect: "tileset_last_modified" },
  osrm: { port: 5000, path: "/nearest/v1/driving/13.405,52.52", expect: "waypoints" },
  motis: { port: 8080, path: "/api/v1/geocode?text=test", expect: "name" },
  otp: { port: 8080, path: "/otp/routers" },
  geors: { port: 2322, path: "/status" },
  nominatim: { port: 8080, path: "/status" },
  tachyon: { port: 8789, path: "/health", expect: "index" },
  photon: { port: 2322, path: "/api?q=test", expect: "features" },
  // The same string every time, as Docker's healthcheck has too: the bundled
  // service sets OVERPASS_ALLOW_DUPLICATE_QUERIES=yes, without which the
  // dispatcher answers a repeated string with a `duplicate_query` error page
  // (HTTP 200, no `elements`) for about 30 seconds. `[timeout:25]` bounds the
  // query. `node(1)` is a cheap liveness query — an empty `elements` array is
  // still a valid 2xx body.
  overpass: {
    port: 80,
    path: "/api/interpreter?data=%5Bout%3Ajson%5D%5Btimeout%3A25%5D%3Bnode(1)%3Bout%3B",
    expect: "elements",
  },
  "regol-server": { port: 8080, path: "/api/status", expect: "slots available" },
  tileserver: { port: 8080, path: "/health" },
  pelias: { port: 4000, path: "/v1/place?ids=whosonfirst:locality:101748479" },
  [CORE_SERVICE_ID.api]: { port: 3001, path: "/health" },
  martin: { port: 3000, path: "/health" },
  // Services whose engine-level healthcheck is the most useful probe — leave to docker.
  [CORE_SERVICE_ID.postgis]: null,
  [CORE_SERVICE_ID.redis]: null,
  [CORE_SERVICE_ID.redisControl]: null,
  elasticsearch: null,
  [CORE_SERVICE_ID.traefik]: null,
  [CORE_SERVICE_ID.web]: null,
  [CORE_SERVICE_ID.wellKnown]: null,
  [CORE_SERVICE_ID.dataManager]: { port: 4000, path: "/status", expect: "ok" },
  "motis-feed-proxy": { port: 80, path: "/healthz" },
  "pelias-pip": { port: 4200, path: "/" },
  "pelias-placeholder": { port: 4100, path: "/parser/findbyid?ids=1" },
};

export interface ProbeResult {
  status: "ok" | "warn" | "fail";
  detail: string;
}

export function probeFailureDetail(stderr: string, exitCode: number): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^Run 'docker run --help' for more information\.?$/.test(line));
  return lines.at(-1) ?? `exit ${exitCode}`;
}

/**
 * The env file holds deployment credentials. Anything broader than owner-only
 * read/write means another local account on the host can read them. Returns a
 * warning string, or null when the mode is acceptable or the file is absent.
 */
export function envFilePermissionWarning(path: string, mode: number | null): string | null {
  if (mode === null) return null;
  const permissions = mode & 0o777;
  if ((permissions & 0o077) === 0) return null;
  const octal = permissions.toString(8).padStart(3, "0");
  return `${path} is mode 0${octal} — readable beyond its owner. Run: chmod 600 ${path}`;
}

export function composeNetworkName(configText: string): string | null {
  try {
    const config = JSON.parse(configText) as {
      name?: unknown;
      networks?: Record<string, { name?: unknown } | null>;
    };
    const explicitName = config.networks?.openmapx?.name;
    if (typeof explicitName === "string" && explicitName.trim()) return explicitName.trim();
    if (typeof config.name === "string" && config.name.trim()) {
      return `${config.name.trim()}_openmapx`;
    }
  } catch {
    // Fall back to the conventional reference-deployment network below.
  }
  return null;
}

/**
 * Probe image: a small, pinned curl container. curl's ENTRYPOINT is `curl`, so
 * everything after the image name is curl flags. `-f` turns non-2xx responses
 * into a non-zero exit (the "require any 2xx" contract); `-sS` keeps stdout to
 * the body while still surfacing transport errors on stderr.
 */
export const PROBE_IMAGE = "curlimages/curl:8.20.0";

/**
 * Build the argv (after `docker run`) for an in-network HTTP probe: a one-off
 * curl container attached to the compose network. This must run via `docker
 * run`, not `docker compose run` — the latter rejects `--network` ("unknown
 * flag") and treats the image as a service name.
 */
export function buildProbeArgs(network: string, url: string): string[] {
  return ["--rm", "--network", network, PROBE_IMAGE, "-fsS", "--max-time", "5", url];
}

/** What the table's Probe column says for a service that was not probed although probing was on. */
export function skippedProbeDetail(serviceId: string): string {
  const probe = DEEP_PROBES[serviceId];
  if (probe === null) return "skipped: no app-level probe";
  if (probe === undefined) return "skipped: unknown service";
  return "—";
}

const tachyonHealth = z.object({
  ready: z.literal(true),
  index: z.object({
    shards: z
      .array(
        z.object({
          cc: z.string().regex(codePattern),
          data: z.union([z.iso.date(), z.literal("")]),
        }),
      )
      .nonempty(),
  }),
  reloads: z.int().nonnegative(),
  reloadFailed: z.int().nonnegative(),
});

function tachyonProbe(body: string, infraDir?: string): ProbeResult {
  let health: z.infer<typeof tachyonHealth>;
  try {
    health = tachyonHealth.parse(JSON.parse(body));
  } catch {
    return { status: "fail", detail: "invalid Tachyon health response" };
  }
  const { shards } = health.index;
  const loaded = new Map(shards.map(({ cc, data }) => [cc, data]));
  if (loaded.size !== shards.length)
    return { status: "fail", detail: "Duplicate Tachyon shard codes" };
  const problem = infraDir && tachyonCoverageProblem(infraDir, loaded);
  const countries = shards
    .filter(({ cc }) => cc !== "world")
    .map(({ cc }) => cc.toUpperCase())
    .sort();
  const addresses =
    countries.length > 6 ? `${countries.length} countries` : countries.join(", ") || "none";
  const coverage =
    problem || !infraDir
      ? "Coverage unverified"
      : `Address indexes for ${addresses}. Worldwide towns ${loaded.has("world") ? "loaded" : "absent"}`;
  const dates = shards
    .map((s) => s.data)
    .filter(Boolean)
    .sort();
  const first = dates[0];
  const last = dates.at(-1);
  let range = first === last ? first || "undated" : `${first} to ${last}`;
  if (first && dates.length < shards.length) range += `, ${shards.length - dates.length} undated`;
  // Both counts are cumulative. A failure may predate the last successful reload.
  return {
    status: problem ? "fail" : "ok",
    detail:
      `${coverage} (${range}). Reloads since start: ${health.reloads} succeeded, ${health.reloadFailed} failed.` +
      (problem ? ` ${problem}.` : ""),
  };
}

const publishedSearch = z.object({
  gol: z.string().regex(/^osm-\d{8}T\d{6}Z(?:-\d+)?\.gol$/),
  source: z.object({ dev: z.bigint(), ino: z.bigint(), size: z.bigint(), mtimeNs: z.bigint() }),
  builtAt: z.string().optional(),
  fingerprint: z.string().optional(),
});
// Regol serializes u64 inode numbers and nanoseconds as bare JSON integers.
// A runtime without reviver source support cannot attest this pair.
function parseSearchRecord(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && context?.source && /^-?\d+$/.test(context.source))
      return BigInt(context.source);
    return value;
  });
}
function verifySearch(
  infraDir: string,
  probes: Map<string, ProbeResult>,
  observed: Map<string, string>,
) {
  function uncertain(id: string) {
    const probe = probes.get(id);
    if (probe?.status === "ok")
      probes.set(id, {
        status: "warn",
        detail:
          probe.detail +
          " Cannot verify the current regional input. Check the index build and input mount.",
      });
  }
  let verified = false;
  try {
    const root = new AnchoredDirectory(join(infraDir, "data"), undefined, "shared-data");
    try {
      const read = (...parts: string[]) =>
        root.withParent(parts, (path) =>
          readBoundedRegularFile(path, { label: "Regional index", maxBytes: 65536 }).bytes.toString(
            "utf8",
          ),
        );
      const publication = () => read("regol-server", "state.json");
      const record = publication();
      const published = publishedSearch.parse(parseSearchRecord(record));
      const matches = (a: typeof published.source, b: typeof published.source) =>
        a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
      const linked = () =>
        root.withParent([".inputs", "regol-server", "osm-pbf", "data.osm.pbf"], (path) => {
          const file = lstatSync(path, { bigint: true });
          return file.isFile() && matches(published.source, file);
        });
      if (
        !linked() ||
        published.gol !== observed.get("regol-server") ||
        probes.get("regol-server")?.status !== "ok"
      )
        return;
      verified = true;
      if (observed.has("geors")) {
        const pointer = () => read("geors", "state", "current");
        const pair = z
          .string()
          .regex(/^pair-[a-zA-Z0-9]{6}$/)
          .parse(pointer());
        const snapshot = read("geors", "state", pair, "generation.json");
        const { published: geo } = z
          .object({ published: publishedSearch })
          .parse(parseSearchRecord(snapshot));
        if (
          pair !== pointer() ||
          geo.gol !== published.gol ||
          geo.gol !== observed.get("geors") ||
          geo.fingerprint !== published.fingerprint ||
          geo.builtAt !== published.builtAt ||
          !matches(published.source, geo.source)
        )
          uncertain("geors");
      }
      verified = false;
      verified =
        publication() === record && linked() && streetLinksCurrent(infraDir, "regol-server");
    } finally {
      root.close();
    }
  } catch {
    uncertain("geors");
  } finally {
    if (!verified) {
      uncertain("regol-server");
      uncertain("geors");
    }
  }
}
function regolProbe(body: string, observed: Map<string, string>, infraDir?: string): ProbeResult {
  // Never forward the build error text, which can include local paths.
  const data = /^regol: data (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ(?: \(the PBF's mtime\))?)$/m.exec(
    body,
  )?.[1];
  const gol = /^regol: gol (osm-\d{8}T\d{6}Z(?:-\d+)?\.gol)$/m.exec(body)?.[1];
  const build = /^regol: build (idle|building|failed)\b/m.exec(body)?.[1];
  if (!data || !gol || !build) return { status: "fail", detail: "invalid regol status response" };
  observed.set("regol-server", gol);
  const staleLink = infraDir && !streetLinksCurrent(infraDir, "regol-server");
  const state = build === "building" ? "Rebuilding" : `Build ${build}`;
  return {
    status: build !== "idle" || staleLink ? "warn" : "ok",
    detail:
      `Serving ${gol}, data ${data}. ${state}.` +
      (staleLink ? " Check for a single regional extract and run openmapx data link." : ""),
  };
}

const streetFilename = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\.pbf$/);
export function streetLinksCurrent(infraDir: string, engine: "regol-server" | "valhalla") {
  const sources = join(infraDir, "data/osm");
  const single = engine === "regol-server";
  const linked = join(
    infraDir,
    single ? "data/.inputs/regol-server/osm-pbf" : "data/valhalla/osm-pbf",
  );
  const files = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".pbf"));
  try {
    const expected = files(sources);
    return (
      (single ? expected.length === 1 : expected.length > 0) &&
      expected.length === files(linked).length &&
      expected.every((name) => {
        const source = lstatSync(join(sources, name), { bigint: true });
        const target = lstatSync(join(linked, single ? "data.osm.pbf" : name), { bigint: true });
        return (
          source.isFile() &&
          target.isFile() &&
          source.ino === target.ino &&
          source.dev === target.dev
        );
      })
    );
  } catch {
    return false;
  }
}

function valhallaProbe(body: string, infraDir?: string): ProbeResult {
  if (infraDir && !streetLinksCurrent(infraDir, "valhalla"))
    return {
      status: "warn",
      detail:
        "Cannot match the linked Valhalla inputs to the regional downloads. Check the extracts, run openmapx data link and verify again before activation.",
    };
  try {
    const { openmapx_osm: osm } = z
      .object({
        openmapx_osm: z.object({
          state: z.enum(["current", "changed", "unknown"]),
          files: z.array(streetFilename).max(256),
        }),
      })
      .parse(JSON.parse(body));
    if (osm.state === "current" && osm.files.length)
      return { status: "ok", detail: `Graph built from ${osm.files.join(", ")}.` };
    if (osm.state === "changed")
      return {
        status: "warn",
        detail: `Serving the previous graph (${osm.files.join(", ")}). During maintenance stop Valhalla and run openmapx data activate-valhalla.`,
      };
  } catch {
    // Older supervisors cannot attest the PBF used to build the graph.
  }
  return {
    status: "warn",
    detail:
      "Graph input unverified. Check tile-only settings before running openmapx data activate-valhalla during maintenance.",
  };
}

function motisProbe(infraDir: string): ProbeResult {
  const root = join(infraDir, "data", "motis");
  const read = (name: string): unknown => {
    const { bytes } = readBoundedRegularFile(join(root, name), {
      label: "MOTIS state",
      maxBytes: 4 * 1024 ** 2,
    });
    return JSON.parse(bytes.toString("utf8"));
  };
  try {
    const slot = z.enum(["A", "B"]);
    const state = z
      .object({ activeSlot: slot, datasetEpoch: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) })
      .parse(read("slot-state.json"));
    const live = z
      .object({ role: z.literal("live"), phase: z.literal("serving"), slot })
      .parse(read("serving-live.json"));
    const dir = join("slots", live.slot);
    const manifest = z
      .object({
        epoch: z.string(),
        operationsPolicy: z.object({ osmInput: streetFilename.optional() }),
      })
      .parse(read(join(dir, "motis-candidate-manifest.json")));
    if (state.activeSlot !== live.slot || state.datasetEpoch !== manifest.epoch)
      return {
        status: "warn",
        detail: "MOTIS serving slot or epoch differs from the committed timetable.",
      };
    const detail = `Serving slot ${live.slot}, epoch ${state.datasetEpoch}.`;
    const osm = manifest.operationsPolicy.osmInput;
    if (!osm) return { status: "ok", detail };
    const input = lstatSync(join(infraDir, "data", "osm", osm), { throwIfNoEntry: false });
    const served = lstatSync(join(root, dir, osm));
    if (
      !input?.isFile() ||
      !served.isFile() ||
      served.dev !== input.dev ||
      served.ino !== input.ino
    )
      return {
        status: "warn",
        detail: `${detail} Cannot match ${osm} to the regional download. Check the extract and run openmapx data sync.`,
      };
    return { status: "ok", detail: `${detail} Streets from ${osm}.` };
  } catch {
    return {
      status: "warn",
      detail: "Cannot verify the active MOTIS timetable. Check transit sync and serving state.",
    };
  }
}

async function runDeepProbe(
  serviceId: string,
  network: string,
  probe: DeepProbe,
  observed: Map<string, string>,
  infraDir?: string,
): Promise<ProbeResult> {
  const url = `http://${coreServices.serviceNetworkAlias(serviceId)}:${probe.port}${probe.path}`;
  const result = await dockerRun(buildProbeArgs(network, url));

  if (result.exitCode !== 0) {
    return { status: "fail", detail: probeFailureDetail(result.stderr, result.exitCode) };
  }
  if (probe.expect && !result.stdout.toLowerCase().includes(probe.expect.toLowerCase())) {
    return { status: "fail", detail: `response missing "${probe.expect}"` };
  }
  if (serviceId === "tachyon") return tachyonProbe(result.stdout, infraDir);
  if (serviceId === "valhalla") return valhallaProbe(result.stdout, infraDir);
  if (serviceId === "motis" && infraDir) return motisProbe(infraDir);
  if (serviceId === "regol-server") return regolProbe(result.stdout, observed, infraDir);
  if (serviceId === "geors") {
    try {
      const { gol, stale } = z
        .object({
          gol: z.string().regex(/^osm-\d{8}T\d{6}Z(?:-\d+)?\.gol$/),
          stale: z.boolean(),
        })
        .parse(JSON.parse(result.stdout));
      observed.set("geors", gol);
      return {
        status: stale ? "warn" : "ok",
        detail: stale
          ? `Serving ${gol}. Check the input link and rebuild logs.`
          : `Serving ${gol}.`,
      };
    } catch {
      return { status: "fail", detail: "invalid geors status response" };
    }
  }
  return { status: "ok", detail: "" };
}

/**
 * The deep probes of the running, settled services. The probe image is made
 * present once, before the first probe runs; when it cannot be, every
 * service that would be probed fails with the reason and none runs.
 */
export async function probeRunningServices(
  rows: readonly PsLine[],
  network: string,
  ensureProbeImage: () => Promise<unknown>,
  infraDir?: string,
): Promise<Map<string, ProbeResult>> {
  const probes = new Map<string, ProbeResult>();
  const observed = new Map<string, string>();
  let image: { ready: true } | { ready: false; detail: string } | undefined;
  for (const row of rows) {
    const service = row.Service ?? "(unknown)";
    const state = (row.State ?? "unknown").toLowerCase();
    const health = (row.Health ?? "").toLowerCase();
    if (state !== "running" || health === "starting") continue;
    const probe = DEEP_PROBES[service];
    if (!probe) continue;
    image ??= await ensureProbeImage().then(
      () => ({ ready: true }) as const,
      (error: unknown) => ({
        ready: false as const,
        detail: `probe image unavailable: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    if (!image.ready) {
      probes.set(service, { status: "fail", detail: image.detail });
      continue;
    }
    probes.set(service, await runDeepProbe(service, network, probe, observed, infraDir));
  }
  if (infraDir && observed.size) verifySearch(infraDir, probes, observed);
  return probes;
}

async function detectComposeNetwork(): Promise<string> {
  // Read the network name from this checkout's rendered config. `compose ls`
  // lists every project on the host and its first row may belong to an
  // unrelated deployment (for example the docs stack).
  const result = await dockerCompose(["config", "--format", "json"]);
  if (result.exitCode === 0) {
    const name = composeNetworkName(result.stdout);
    if (name) return name;
  }
  return `${coreServices.STACK_PROJECT}_openmapx`;
}

/**
 * Installed integrations the operations agent does not load, and why: not
 * installed through it, changed since, or needing a reinstall after an
 * upgrade. Empty from source, where nothing is recorded.
 */
export function installedIntegrationWarnings(rootDir: string): string[] {
  if (!coreServices.embeddedBuiltInIntegrationManifests()) return [];
  try {
    return coreServices
      .loadTrustedIntegrationAuthority(rootDir)
      .problems.map(
        ({ integrationId, problem }) => `Integration "${integrationId}" is not loaded: ${problem}`,
      );
  } catch (error) {
    return [`Installed integrations could not be checked: ${(error as Error).message}`];
  }
}

/**
 * What stops stack commands until the operator acts: an `.env` that is not the
 * operator's alone, which every stack command refuses.
 */
export function deploymentStateErrors(infraDir: string): string[] {
  return [coreServices.deploymentEnvironmentFileProblem(join(infraDir, ".env"))].filter(
    (error): error is string => error !== null,
  );
}

interface ComposeConfigService {
  user?: unknown;
  restart?: unknown;
}

const STOPPED_STATES = ["exited", "created", "dead"];

function stoppedReason(
  row: PsLine & { Service: string },
  config: ComposeConfigService,
  leased: ReadonlySet<string>,
): string | undefined {
  if ((coreServices.ON_DEMAND_SERVICE_IDS as readonly string[]).includes(row.Service))
    return "runs only when needed";
  if (leased.has(row.Service)) return "an operation holds it";
  const restarted = config.restart === "always" || config.restart === "unless-stopped";
  if (row.State === "exited" && row.ExitCode === 0 && !restarted) return "finished";
  return undefined;
}

/**
 * The services to judge: every running container of the stack, then every
 * selected service without one, by its stopped container or as "not created".
 * Containers of `compose run`, and stopped ones of deselected services, are
 * left out.
 */
export function serviceRows(
  listed: readonly PsLine[],
  selected: Readonly<Record<string, ComposeConfigService>>,
  leased: ReadonlySet<string>,
): ServiceRow[] {
  const containers = listed.filter(
    (row) => !row.Labels?.split(",").includes("com.docker.compose.oneoff=True"),
  );
  const rows: ServiceRow[] = containers.filter(
    (row) => !STOPPED_STATES.includes(row.State?.toLowerCase() ?? ""),
  );
  const present = new Set(rows.map((row) => row.Service));
  for (const [Service, config] of Object.entries(selected)) {
    if (present.has(Service)) continue;
    const container = containers.find((row) => row.Service === Service);
    const row = { ...(container ?? { State: "not created" }), Service };
    const reason = stoppedReason(row, config, leased);
    rows.push(reason === undefined ? row : { ...row, stoppedReason: reason });
  }
  return rows;
}

/** The services another operation holds now, such as a backup that stopped them to archive their files. */
function leasedServices(infraDir: string): Set<string> {
  const own = currentHostLease()?.leaseId;
  const store = openLeaseStore({
    directory: leaseStoreDirectory(infraDir),
    purpose: "host-cli",
  });
  try {
    const until = leasedUntilByService(store.list().filter((lease) => lease.leaseId !== own));
    return new Set([...until].filter(([, at]) => Date.parse(at) > Date.now()).map(([id]) => id));
  } catch {
    // Without the leases a stopped service counts as a problem; the other checks still run.
    return new Set();
  }
}

/**
 * How the deployment's user (UID and GID in .env) disagrees with the checkout's
 * owner, the uid running this check and the stack's running containers. Only
 * services Compose runs as a user are compared with what their containers were
 * created with.
 */
export function deploymentUserProblems(input: {
  infraDir: string;
  processUid: number | undefined;
  /** `docker compose config --format json`'s services. */
  composeServices: Record<string, ComposeConfigService>;
  /** The user each running container was created with, by Compose service. */
  runningUsers: Map<string, string>;
}): string[] {
  const problems: string[] = [];
  let assigned: { uid?: number; gid?: number };
  try {
    assigned = coreServices.readDeploymentUserAssignments(input.infraDir);
  } catch (error) {
    return [(error as Error).message];
  }
  const owner = coreServices.checkoutMountedAt(input.infraDir)
    ? coreServices.checkoutOwner(input.infraDir)
    : null;
  if (assigned.uid === undefined || assigned.gid === undefined) {
    problems.push(
      owner
        ? `infra/docker/.env sets no ${assigned.uid === undefined ? "UID" : "GID"}: the next render writes UID and GID from the instance directory's owner (uid ${owner.uid}, gid ${owner.gid}). Run \`openmapx compose render\`.`
        : `infra/docker/.env sets no ${assigned.uid === undefined ? "UID" : "GID"}: run \`openmapx compose render\` on the host, as the instance directory's owner, which writes UID and GID from that owner.`,
    );
    return problems;
  }
  const { uid } = assigned as { uid: number };
  if (owner && uid !== owner.uid) {
    problems.push(
      `UID in infra/docker/.env is ${uid}, but the instance directory belongs to uid ${owner.uid}: the stack's containers would not own the files they share with it.`,
    );
  }
  if (input.processUid !== undefined && input.processUid !== uid) {
    problems.push(
      `This check runs as uid ${input.processUid}, not as the deployment's user (UID=${uid}): run renders and stack commands as that user.`,
    );
  }
  for (const [service, config] of Object.entries(input.composeServices)) {
    if (typeof config.user !== "string" || config.user === "") continue;
    const running = input.runningUsers.get(service);
    if (running !== undefined && running !== config.user) {
      problems.push(
        `${service} runs as ${running ? `"${running}"` : "its image's default user"}, not "${config.user}": recreate it with \`openmapx services update ${service}\`.`,
      );
    }
  }
  return problems;
}

/**
 * Runs `docker inspect --format <format>` on containers listed a moment
 * before; a container removed since is left out. Null when Docker fails.
 */
async function inspectRunning(names: readonly string[], format: string): Promise<string | null> {
  try {
    const { output } = await coreServices.inspectListedContainers(names, async (listed) => {
      const result = await execa("docker", ["inspect", "--format", format, ...listed], {
        reject: false,
        timeout: DOCKER_READ_TIMEOUT_MS,
      });
      if (result.exitCode !== 0)
        throw Object.assign(new Error("docker inspect failed"), {
          stderr: String(result.stderr ?? ""),
        });
      return String(result.stdout ?? "");
    });
    return output;
  } catch {
    return null;
  }
}

/** The user each running stack container was created with, by Compose service. */
async function runningContainerUsers(names: string[]): Promise<Map<string, string>> {
  const users = new Map<string, string>();
  const output = await inspectRunning(
    names,
    '{{index .Config.Labels "com.docker.compose.service"}}\t{{.Config.User}}',
  );
  for (const line of (output ?? "").split("\n")) {
    const [service, user = ""] = line.split("\t");
    if (service) users.set(service, user.trim());
  }
  return users;
}

/**
 * The log driver of each running container and its `max-size` option, by
 * Compose service. A container whose driver cannot be read is left out.
 */
export function parseLogDrivers(
  output: string,
  serviceByContainer: ReadonlyMap<string, string>,
): Map<string, { driver: string; maxSize: string | null }> {
  const drivers = new Map<string, { driver: string; maxSize: string | null }>();
  for (const line of output.split("\n")) {
    const [name = "", driver = "", ...rest] = line.trim().split(/\s+/);
    const maxSize = rest.join(" ");
    const service = serviceByContainer.get(name.replace(/^\//, ""));
    if (!service || !driver) continue;
    drivers.set(service, {
      driver,
      maxSize: maxSize === "" || maxSize === "<no value>" ? null : maxSize,
    });
  }
  return drivers;
}

async function runningLogDrivers(
  rows: readonly PsLine[],
): Promise<Map<string, { driver: string; maxSize: string | null }>> {
  const serviceByContainer = new Map<string, string>();
  for (const row of rows) {
    if (row.State?.toLowerCase() === "running" && row.Name && row.Service)
      serviceByContainer.set(row.Name, row.Service);
  }
  const output = await inspectRunning(
    [...serviceByContainer.keys()],
    '{{.Name}} {{.HostConfig.LogConfig.Type}} {{index .HostConfig.LogConfig.Config "max-size"}}',
  );
  return parseLogDrivers(output ?? "", serviceByContainer);
}

/** Docker's storage driver, or null when Docker cannot say. */
async function dockerStorageDriver(): Promise<string | null> {
  try {
    const result = await execa("docker", ["info", "--format", "{{.Driver}}"], {
      reject: false,
      timeout: DOCKER_READ_TIMEOUT_MS,
    });
    const driver = result.exitCode === 0 ? String(result.stdout ?? "").trim() : "";
    return driver || null;
  } catch {
    return null;
  }
}

/** The instance's filesystems, measured as the operations agent measures them. */
async function instanceStorage(infraDir: string): Promise<StorageStatus | null> {
  try {
    return await measureStorage(instanceStorageRoots(infraDir, await dockerStorageDriver()));
  } catch {
    return null;
  }
}

/** The facts read before the stack's containers are listed. */
export type CheckFactsBeforeListing = Pick<
  CheckFacts,
  | "envProblem"
  | "envPermissionWarning"
  | "stateErrors"
  | "serviceFileReport"
  | "integrationWarnings"
>;

/**
 * The stack's containers could not be listed. `exitCode` is the exit code
 * `openmapx check` ends with; `before` holds what was read until then.
 */
export class CheckFactsError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly before: CheckFactsBeforeListing,
  ) {
    super(message);
    this.name = "CheckFactsError";
  }
}

/**
 * Reads everything the checks are derived from. Throws `CheckFactsError` when
 * the stack's containers or its selected services cannot be read, and the
 * deployment secret policy's error when `.env` holds a placeholder.
 */
export async function gatherCheckFacts(input: {
  infraDir: string;
  probe: boolean;
}): Promise<CheckFacts> {
  const { infraDir } = input;
  const envPath = join(infraDir, ".env");
  let envMode: number | null = null;
  try {
    envMode = statSync(envPath).mode;
  } catch {
    // A missing local .env is handled by compose; this advisory stays non-fatal.
  }
  const envProblem = coreServices.deploymentEnvironmentFileProblem(envPath);
  const before: CheckFactsBeforeListing = {
    envProblem,
    envPermissionWarning: envProblem === null ? envFilePermissionWarning(envPath, envMode) : null,
    // The unsafe .env is its own check.
    stateErrors: deploymentStateErrors(infraDir).filter((error) => error !== envProblem),
    // The service files: the overrides in use and what a host render would refuse.
    serviceFileReport: await serviceFileReport(),
    // Integrations the operations agent installed are trusted by its records;
    // only its fixed CLI reads them, so a check from source has none to report.
    integrationWarnings: installedIntegrationWarnings(resolve(infraDir, "..", "..")),
  };

  const result = await dockerComposeAfterDeploymentSecretCheck(["ps", "--all", "--format", "json"]);
  if (result.exitCode !== 0)
    throw new CheckFactsError(
      result.stderr || "docker compose ps failed",
      result.exitCode ?? 1,
      before,
    );
  const config = await dockerCompose(["config", "--format", "json"]);
  if (config.exitCode !== 0)
    throw new CheckFactsError(
      config.stderr || "docker compose config failed",
      config.exitCode,
      before,
    );
  let composeServices: Record<string, ComposeConfigService>;
  let rows: ServiceRow[];
  try {
    composeServices =
      (JSON.parse(config.stdout) as { services?: Record<string, ComposeConfigService> }).services ??
      {};
    rows = serviceRows(
      coreServices.parseComposePsJson(result.stdout) as PsLine[],
      composeServices,
      leasedServices(infraDir),
    );
  } catch (error) {
    throw new CheckFactsError(error instanceof Error ? error.message : String(error), 1, before);
  }

  // The deployment's user against the checkout, this process and the
  // running containers.
  const runningUsers = await runningContainerUsers(
    rows
      .filter((row) => row.State === "running" && typeof row.Name === "string")
      .map((row) => row.Name as string),
  );
  const userProblems = deploymentUserProblems({
    infraDir,
    processUid: process.geteuid?.(),
    composeServices,
    runningUsers,
  });

  const probes =
    input.probe && rows.length > 0
      ? await probeRunningServices(
          rows,
          await detectComposeNetwork(),
          () => ensureHostImages([PROBE_IMAGE], { infraDir }),
          infraDir,
        )
      : new Map<string, ProbeResult>();

  return {
    ...before,
    userProblems,
    rows,
    probes,
    storage: await instanceStorage(infraDir),
    logDrivers: await runningLogDrivers(rows),
    containerLoggingValue: coreServices.readContainerLoggingValue(process.env),
  };
}
