import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { dump as yamlDump } from "js-yaml";
import {
  CAPABILITY_ENDPOINTS_ENV,
  CAPABILITY_SECRET_PREFIX,
  capabilityEndpoints,
  PLATFORM_CAPABILITY_CONSUMERS,
} from "./capability-endpoints";
import { serviceConfigEnvName } from "./config-env-names";
import { configSchemaKeys } from "./config-resolver";
import { resolveConsumesDependencies } from "./consumes-dependencies";
import {
  type ContainerLoggingMode,
  DEFAULT_CONTAINER_LOGGING,
  readContainerLoggingMode,
} from "./container-logging";
import { serviceContainerName, serviceNetworkAlias } from "./core-service-ids";
import { STACK_PROJECT } from "./deployment";
import {
  EXTENSION_LABEL,
  EXTENSION_NETWORK_TARGETS,
  EXTENSION_PLATFORM_MEMBER_IDS,
  EXTENSION_REACHABLE_SERVICE_IDS,
  EXTENSIONS_NETWORK,
  EXTENSIONS_SUBNET_ENV,
  EXTENSIONS_SUBNET_READER_IDS,
  hostPathTouchesCheckout,
  peerNetworkName,
  platformServiceNetworkName,
  readExtensionsSubnet,
} from "./extension-networks";
import {
  EXTERNAL_PROXY_NETWORK_KEY,
  PROXY_CERT_RESOLVER_LABEL_VALUE,
  PROXY_ENTRYPOINT_LABEL_VALUE,
  readExternalProxyNetwork,
} from "./external-proxy";
import { extensionOsmQueryEngine } from "./osm-query-engines";
import {
  buildProducerIndex,
  type ProducerEntry,
  type ProducerIndex,
  selectProducer,
} from "./producer-index";
import { detectConsumesCycle } from "./resolver";
import {
  isRuntimeResourceKey,
  resolveServiceRuntimeResources,
  runtimeResourceNumber,
} from "./runtime-resources";
import { assertRenderSandbox } from "./sandbox-policy";
import type {
  HardlinkEntry,
  LoadedService,
  RenderResult,
  ServiceBindMount,
  ServiceConsumes,
  ServiceManifest,
} from "./types";
import { serviceContainerImageReference } from "./types";

function communityNetworkName(serviceId: string): string {
  const normalized = serviceId
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) {
    throw new Error(`Community service "${serviceId}" does not produce a valid network name`);
  }
  const name = `openmapx-community-${normalized}`;
  if (name.length > 255) {
    throw new Error(`Community service "${serviceId}" produces an overlong network name`);
  }
  return name;
}

const PRIVATE_NETWORK_PREFIX = "openmapx-private-";

function privateNetworkName(name: string): string {
  return `${PRIVATE_NETWORK_PREFIX}${name}`;
}

/**
 * The private networks a built-in joins. A bridge (a service that stays on
 * `openmapx`) joins only while an enabled bundle member, one that left
 * `openmapx`, declares the network, so a default install without that bundle
 * renders no stray network.
 */
function joinedPrivateNetworks(service: LoadedService, allServices: LoadedService[]): string[] {
  const m = service.manifest;
  return (m.privateNetworks ?? [])
    .filter(
      (name) =>
        m.platformNetwork === false ||
        allServices.some(
          (other) =>
            other.isBuiltIn &&
            other.enabled &&
            other.manifest.platformNetwork === false &&
            other.manifest.privateNetworks?.includes(name),
        ),
    )
    .map(privateNetworkName);
}

/**
 * A stable IPv6 ULA /64 per private network, inside the `openmapx` network's
 * fd4d:5058::/48 but never its fd4d:5058::/64, so members keep the same
 * dual-stack egress as the shared network without daemon address pools.
 */
function privateNetworkSubnet(network: string): string {
  const digest = createHash("sha256").update(network).digest();
  const block = digest.readUInt16BE(0) || 1;
  return `fd4d:5058:0:${block.toString(16)}::/64`;
}

function assertUniqueCommunityNetworkNames(services: LoadedService[]): void {
  const owners = new Map<string, string>();
  for (const service of services) {
    if (service.isBuiltIn) continue;
    const network = communityNetworkName(service.manifest.id);
    const existing = owners.get(network);
    if (existing && existing !== service.manifest.id) {
      throw new Error(
        `Community network normalization collision: services "${existing}" and "${service.manifest.id}" both resolve to "${network}"`,
      );
    }
    owners.set(network, service.manifest.id);
  }
}

function assertUniquePeerNetworkNames(services: LoadedService[]): void {
  const owners = new Map<string, string>();
  for (const service of services) {
    if (service.isBuiltIn || !service.extension) continue;
    const network = peerNetworkName(service.extension.id);
    const existing = owners.get(network);
    if (existing && existing !== service.extension.id) {
      throw new Error(
        `Peer network normalization collision: extensions "${existing}" and "${service.extension.id}" both resolve to "${network}"`,
      );
    }
    owners.set(network, service.extension.id);
  }
}

/** The one subnet a render gives the extensions network and its readers. */
function renderedExtensionsSubnet(ctx: Pick<RenderContext, "extensionsSubnet">): string {
  return readExtensionsSubnet({ [EXTENSIONS_SUBNET_ENV]: ctx.extensionsSubnet });
}

/**
 * The extension networks a built-in always joins while it is rendered, so
 * installing or removing an extension never recreates it.
 */
function builtInExtensionNetworks(serviceId: string): string[] {
  return [
    ...((EXTENSION_PLATFORM_MEMBER_IDS as readonly string[]).includes(serviceId)
      ? [EXTENSIONS_NETWORK]
      : []),
    ...(EXTENSION_NETWORK_TARGETS.has(serviceId) ? [platformServiceNetworkName(serviceId)] : []),
  ];
}

/**
 * The networks a community service joins: its own, where its declared aliases
 * live, and one more for each approved grant that names a network. On those it
 * answers only to its project-unique name.
 */
function communityServiceNetworks(
  service: LoadedService,
  ctx: RenderContext,
  uniqueAlias: string,
  osmEngineId: string | undefined,
): Record<string, { aliases: string[] }> {
  const m = service.manifest;
  const approved = new Set<string>(service.extension?.approvedGrants ?? []);
  const own = () => ({ aliases: [uniqueAlias] });
  const networks: Record<string, { aliases: string[] }> = {
    [communityNetworkName(m.id)]: {
      aliases: [...new Set([uniqueAlias, ...(m.container.networkAliases ?? [])])],
    },
  };
  const allServices = ctx.allServices ?? [service];
  for (const id of m.requests?.platformServices ?? []) {
    if (!approved.has(`platform-service:${id}`)) continue;
    if (!(EXTENSION_REACHABLE_SERVICE_IDS as readonly string[]).includes(id)) {
      throw new Error(
        `Service "${m.id}" requests platform service "${id}"; extensions may request: ${EXTENSION_REACHABLE_SERVICE_IDS.join(", ")}`,
      );
    }
    if (id === "overpass") {
      if (osmEngineId) networks[platformServiceNetworkName(osmEngineId)] = own();
      else
        ctx.warnings?.push(
          `service "${m.id}": platform service "overpass" is unavailable. Enable regol-server or Overpass and apply "${m.id}" again`,
        );
      continue;
    }
    const target = allServices.find((other) => other.isBuiltIn && other.manifest.id === id);
    if (!target?.enabled) {
      ctx.warnings?.push(
        `service "${m.id}": platform service "${id}" is not enabled; the service starts without reach to it. After enabling "${id}", apply "${m.id}" again`,
      );
      continue;
    }
    networks[platformServiceNetworkName(id)] = own();
  }
  if (m.requests?.reachableByPlatform && approved.has("reachable-by-platform")) {
    networks[EXTENSIONS_NETWORK] = own();
  }
  if (m.requests?.peerServices && service.extension && approved.has("peer-services")) {
    networks[peerNetworkName(service.extension.id)] = own();
  }
  return networks;
}

/** A community service's granted host directories, in Compose's long syntax. */
function grantedHostPathMounts(service: LoadedService, ctx: RenderContext): ComposeBindMount[] {
  const m = service.manifest;
  const approved = new Set<string>(service.extension?.approvedGrants ?? []);
  // Only the infra directory locates the checkout: the compose directory may be
  // a generation alias at another depth.
  const infraDir = ctx.checkoutInfraDir ?? ctx.infraDir;
  const mounts: ComposeBindMount[] = [];
  for (const path of m.requests?.hostPaths ?? []) {
    // The grant names the access mode, so an approved read-only directory can
    // never be mounted writable.
    if (!approved.has(`host-path:${path.source}:${path.readOnly ? "ro" : "rw"}`)) continue;
    if (!infraDir) {
      throw new Error(
        `Service "${m.id}" requests host path ${path.source}, which renders only when the OpenMapX checkout is known`,
      );
    }
    if (hostPathTouchesCheckout(path.source, infraDir)) {
      throw new Error(
        `Service "${m.id}" requests host path ${path.source}, which reaches the OpenMapX checkout`,
      );
    }
    // The long syntax keeps the target one path: in the short one, a `:` in it
    // would add mount options.
    mounts.push({
      type: "bind",
      source: path.source,
      target: path.target,
      read_only: path.readOnly,
    });
  }
  return mounts;
}

function consumesKey(consumes: ServiceConsumes): string {
  return consumes.instance ? `${consumes.type}/${consumes.instance}` : consumes.type;
}

/**
 * Resolve a consumer entry to the producer that satisfies it, or `null` when
 * the entry is explicitly optional and no producer is found. Throws on missing
 * required producers and ambiguity.
 */
function resolveProducer(
  consumes: ServiceConsumes,
  consumerId: string,
  index: ProducerIndex,
): ProducerEntry | null {
  const selection = selectProducer(consumes, index);
  if (selection.kind === "found") return selection.entry;
  if (selection.kind === "ambiguous") {
    // Multiple producer instances and the consumer didn't pick one.
    throw new Error(
      `Service "${consumerId}" consumes type "${consumes.type}" without specifying an \`instance\`, but multiple producer instances are installed: ${selection.candidates.map((c) => c.produces.instance ?? "<default>").join(", ")}. Add \`instance\` to disambiguate.`,
    );
  }
  if (consumes.required === false) return null;
  throw new Error(
    consumes.instance !== undefined
      ? `Service "${consumerId}" consumes (type "${consumes.type}", instance "${consumes.instance}") but no producer with that instance is installed.`
      : `Service "${consumerId}" consumes required data type "${consumes.type}" but no producer is installed.`,
  );
}

/** Local hardlink target dir used by both consumer mount paths and the plan. */
function hardlinkTargetDir(consumerId: string, c: ServiceConsumes): string {
  // Keep the PBF outside regol's writable index so the service can only
  // access the hardlink through its read-only input mount.
  const root = consumerId === "regol-server" ? "data/.inputs" : "data";
  const base = `${root}/${consumerId}/${c.type}`;
  return c.instance ? `${base}/${c.instance}` : base;
}

export interface RenderContext {
  /** Deployment override or saved preference. Never conveys public API permission. */
  osmQueryPrimaryEngine?: string;
  /** The release a generation pins: the image of each pinned built-in service. */
  releasePins?: {
    images: Readonly<Record<string, string>>;
    /** The release's version, the default of `OPENMAPX_VERSION` in built-in services. */
    version?: string;
  };
  platform?: import("./platform-configuration").PlatformConfiguration;
  platformValues?: import("./platform-configuration").PlatformValues;
  domain?: string;
  /**
   * Per-consumer-entry mount paths keyed by the same `<type>` / `<type>/<instance>`
   * key shape used in the producer index. The renderer wires this up
   * automatically; callers don't usually pass it.
   */
  consumesPaths?: Map<string, string>;
  /**
   * Absolute directory the generated compose file will be written to. Used to
   * render bind-mount sources as paths relative to the compose file location
   * (how docker-compose resolves them). When absent, absolute paths are emitted.
   */
  composeOutDir?: string;
  /**
   * Absolute path to the durable infra root. This is normally identical to
   * `composeOutDir`, but differs when compose is rendered through a stable
   * generation pointer. `@infra:` sources and generated data-consumer mounts
   * must remain rooted here rather than following the generation directory.
   */
  infraDir?: string;
  /**
   * The host's path of the infra root, where it differs from `infraDir`: a
   * renderer inside the API container sees the checkout at another path than
   * the host, and a granted host path is a host path. Defaults to `infraDir`.
   */
  checkoutInfraDir?: string;
  /**
   * Full list of services in the registry. Required for resolving
   * `@service:<slug>:<path>` bind-mount sources (the renderer needs to know
   * the target service's directory). When absent, the consuming service is
   * treated as the only service available.
   */
  allServices?: LoadedService[];
  /**
   * Per-service admin/env-resolved configuration values, merged into the
   * rendered `container.environment` so operator-set values actually reach
   * the container. Caller (CLI or API) is responsible for computing the map
   * — the renderer is pure and does not read the DB or process.env itself.
   *
   * Precedence inside this map is the caller's concern. When merged into the
   * container env, these values override any matching key declared on the
   * manifest's `container.environment`, since operator config is expected to
   * win over manifest defaults. Values are stringified via `String(value)` at
   * merge time (docker-compose env values are strings).
   */
  resolvedServiceConfigs?: Map<string, Record<string, unknown>>;
  /**
   * Per-service non-secret config keys whose effective value comes from the
   * host environment (`SERVICE_<ID>_<KEY>`). The renderer writes each as the
   * Compose reference `${SERVICE_<ID>_<KEY>:-}`, so the value stays in
   * `infra/docker/.env` and never enters the rendered YAML. The reference is
   * platform-generated, so it is written after a community service's own
   * values are escaped; it can only name the service's own namespace. A key
   * that is not a non-secret field of the service's configSchema is refused.
   */
  serviceConfigEnvKeys?: Map<string, string[]>;
  /**
   * Per-service list of secret config keys that currently have a vault value.
   * The renderer wires each as a Docker `secrets:` mount (source
   * `<serviceId>__<KEY>` → target `<KEY>`, mounted at `/run/secrets/<KEY>`) and
   * sets `<KEY>_FILE=/run/secrets/<KEY>` in the environment — the *path*, never
   * the value. The secret values themselves are written to
   * `<composeOutDir>/.generated-secrets/<serviceId>/<KEY>` by the generation
   * writer. The renderer stays pure: it only needs the key names. May contain
   * services outside the rendered subset — their top-level `secrets:` entries
   * are kept too.
   */
  serviceSecretKeys?: Map<string, string[]>;
  /**
   * Optional override for the host-path existence check used by
   * `bindMounts[].optional`. Defaults to `node:fs`'s `existsSync`. Tests
   * inject a fake here to avoid touching the real filesystem; production
   * callers should leave it unset.
   */
  existsSync?: (path: string) => boolean;
  /**
   * Per-render advisory sink. The renderer appends one entry per skipped
   * optional bind mount (host source missing). When omitted, advisories are
   * still emitted on the `RenderResult.warnings` field.
   */
  warnings?: string[];
  /**
   * Per-render sink for writable `@infra:data/...` bind-mount source dirs and
   * the hardlink targets consumers mount from the data directory (as
   * absolute host paths). The deploy step pre-creates these as the invoking
   * (data-owning) user before `docker compose up`, so docker doesn't auto-create
   * them as root — which would leave a non-root container (and the data-manager
   * pipeline) unable to write into its own data dir. Surfaced on
   * `RenderResult.writableBindDirs` when omitted.
   */
  bindDirSink?: string[];
  /**
   * Docker network of an operator-run reverse proxy (see `external-proxy.ts`).
   * `undefined` reads `OPENMAPX_PROXY_NETWORK`; `null` forces the bundled
   * Traefik regardless of the environment.
   */
  externalProxyNetwork?: string | null;
  /**
   * Log driver of the containers whose manifest sets no `logging` (see
   * `container-logging.ts`): `local` writes the rotating default, `daemon`
   * leaves the driver to the Docker daemon. `undefined` reads
   * `OPENMAPX_CONTAINER_LOGGING`; `null` writes the default regardless of the
   * environment.
   */
  containerLogging?: ContainerLoggingMode | null;
  /**
   * IPv4 subnet of the extensions network, as `.env` sets it; `undefined`
   * means the default. Rendered into the network and into the environment of
   * the built-ins that exclude it from their trusted proxies, never read from
   * this process's environment.
   */
  extensionsSubnet?: string;
  /**
   * Where a generation keeps the files built-in services mount from a service
   * directory: the host path of `path` of `serviceId` in its service-file
   * tree, or undefined for one it doesn't hold, which is mounted from the
   * service's directory as before.
   */
  serviceFileSource?: (serviceId: string, path: string) => string | undefined;
}

function externalProxyNetwork(ctx: RenderContext): string | undefined {
  if (ctx.externalProxyNetwork === null) return undefined;
  return ctx.externalProxyNetwork ?? readExternalProxyNetwork();
}

function containerLoggingMode(ctx: RenderContext): ContainerLoggingMode {
  if (ctx.containerLogging === null) return "local";
  return ctx.containerLogging ?? readContainerLoggingMode();
}

/**
 * Compose variable that moves a first-party service's published host port, so
 * a host that already uses the default port can relocate it from `.env`:
 * `<SERVICE>_HOST_PORT`, or `<SERVICE>_HOST_PORT_<CONTAINER_PORT>` when the
 * service publishes more than one container port.
 */
export function hostPortVariable(
  manifest: ServiceManifest,
  containerPort: number,
): string | undefined {
  const containerPorts = new Set((manifest.exposure?.hostPorts ?? []).map((p) => p.container));
  if (!containerPorts.has(containerPort)) return undefined;
  const base = `${manifest.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_HOST_PORT`;
  return containerPorts.size === 1 ? base : `${base}_${containerPort}`;
}

// Maps `@`-prefixed special bind sources (literals only) to concrete host
// paths. Parameterized special sources like `@service:<slug>:<path>` are
// handled separately in `resolveBindSource` because they need access to the
// other service's directory.
const SPECIAL_BIND_SOURCE_PATHS: Record<string, string> = {
  "@docker-socket": "/var/run/docker.sock",
};

const SERVICE_BIND_PREFIX = "@service:";
const INFRA_BIND_PREFIX = "@infra:";

function toComposePath(absolute: string, composeOutDir: string | undefined): string {
  if (!composeOutDir) return absolute;
  const rel = relative(composeOutDir, absolute);
  // Ensure docker-compose sees it as a path (not a volume name).
  if (!rel.startsWith(".") && !isAbsolute(rel)) return `./${rel}`;
  return rel;
}

/**
 * Resolved bind-mount source. `src` is the string written into compose
 * (compose-relative path or pass-through `$VAR`); `absoluteHostPath` is the
 * concrete host path when known, used to back the `optional` existence check.
 * `null` for `$VAR` sources because the path is resolved by docker-compose at
 * stack-up time and is therefore unknown to the renderer.
 */
interface ResolvedBindSource {
  src: string;
  absoluteHostPath: string | null;
  /** Render writes it with the generation: a service-file tree or a writable copy. */
  written?: boolean;
}

function resolveBindSource(
  bm: ServiceBindMount,
  service: LoadedService,
  allServices: LoadedService[],
  composeOutDir: string | undefined,
  infraDir: string | undefined,
  serviceFileSource?: RenderContext["serviceFileSource"],
): ResolvedBindSource {
  // A file the container rewrites is mounted from its writable copy, which
  // render seeds from the release's file.
  if (bm.writableCopy && service.isBuiltIn) {
    return {
      ...resolveBindSource(
        { ...bm, source: bm.writableCopy, writableCopy: undefined },
        service,
        allServices,
        composeOutDir,
        infraDir,
      ),
      written: true,
    };
  }
  // Compose-variable pass-through. Sources that start with `$` — including
  // `${VAR}`, `${VAR:-default}`, and `$VAR` — are emitted verbatim so the
  // Docker Compose parser does the substitution at stack-up time. This is
  // how the API opts into a "host path = container path" bind mount for
  // Docker-outside-of-Docker admin control without having to bake the
  // operator's host path into the manifest.
  if (bm.source.startsWith("$")) {
    return { src: bm.source, absoluteHostPath: null };
  }
  // Literal special sources (e.g. @docker-socket) — emit the concrete path.
  const concrete = SPECIAL_BIND_SOURCE_PATHS[bm.source];
  if (concrete) {
    return { src: concrete, absoluteHostPath: concrete };
  }

  // @infra:<rel-path> — mount from the compose-file directory (infra/docker/).
  // Used by data-manager so its /data is the same host directory that
  // consumer services bind via their `consumes` mounts.
  if (bm.source.startsWith(INFRA_BIND_PREFIX)) {
    const relPath = bm.source.slice(INFRA_BIND_PREFIX.length);
    if (!composeOutDir) {
      // No compose dir known — emit the relative path unchanged so downstream
      // callers can still introspect the source.
      return { src: `./${relPath}`, absoluteHostPath: null };
    }
    const absolute = resolve(infraDir ?? composeOutDir, relPath);
    return { src: toComposePath(absolute, composeOutDir), absoluteHostPath: absolute };
  }

  // @service:<slug>:<rel-path> — mount from another built-in service's directory.
  if (bm.source.startsWith(SERVICE_BIND_PREFIX)) {
    const rest = bm.source.slice(SERVICE_BIND_PREFIX.length);
    const colonIdx = rest.indexOf(":");
    if (colonIdx < 0) {
      throw new Error(
        `bindMount source "${bm.source}" on service "${service.manifest.id}": missing ':<rel-path>' after slug`,
      );
    }
    const slug = rest.slice(0, colonIdx);
    const relPath = rest.slice(colonIdx + 1);
    const target = allServices.find((s) => s.manifest.id === slug);
    if (!target) {
      throw new Error(
        `bindMount source "${bm.source}" on service "${service.manifest.id}": service "${slug}" not found in registry`,
      );
    }
    // Provenance first: a manifest's own `quality` string is not a trust signal.
    if (!target.isBuiltIn) {
      throw new Error(
        `bindMount source "${bm.source}" on service "${service.manifest.id}": @service:<slug> is only allowed to reference built-in services (target "${slug}" is "${target.manifest.quality}")`,
      );
    }
    const copy = serviceFileSource?.(slug, relPath);
    const absolute = copy ?? resolve(target.directory, relPath);
    return {
      src: toComposePath(absolute, composeOutDir),
      absoluteHostPath: absolute,
      written: copy !== undefined,
    };
  }

  // Plain relative path — the release's copy in the generation's tree, or
  // (outside a generation) the consuming service's own directory.
  const copy = service.isBuiltIn ? serviceFileSource?.(service.manifest.id, bm.source) : undefined;
  const absolute = copy ?? resolve(service.directory, bm.source);
  return {
    src: toComposePath(absolute, composeOutDir),
    absoluteHostPath: absolute,
    written: copy !== undefined,
  };
}

/** A bind mount in Compose's long volume syntax. */
export interface ComposeBindMount {
  type: "bind";
  source: string;
  target: string;
  read_only: boolean;
}

export interface ComposeServiceSnippet {
  image: string;
  container_name: string;
  expose?: string[];
  ports?: string[];
  command?: string[] | string;
  entrypoint?: string[] | string;
  environment?: Record<string, string>;
  env_file?: string[];
  working_dir?: string;
  user?: string;
  group_add?: string[];
  shm_size?: string;
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  devices?: string[];
  privileged?: boolean;
  network_mode?: string;
  networks?: string[] | Record<string, { aliases?: string[] }>;
  volumes?: Array<string | ComposeBindMount>;
  secrets?: Array<{ source: string; target: string }>;
  labels?: Record<string, string>;
  restart?: string;
  stop_grace_period?: string;
  healthcheck?: Record<string, unknown>;
  depends_on?: Record<string, { condition: string }>;
  logging?: { driver: string; options?: Record<string, string> };
  pull_policy?: "never";
  deploy?: {
    resources?: {
      limits?: { memory?: string; cpus?: string; pids?: number };
      reservations?: {
        devices?: Array<{ driver: string; count: number | "all"; capabilities: string[] }>;
      };
    };
  };
}

/**
 * The most processes and threads one community container may hold. It is far
 * above what a small service needs and well below what a fork loop takes to
 * starve the host.
 */
const COMMUNITY_PIDS_LIMIT = 512;

/**
 * Built-in services that still run without the privilege lock
 * (`no-new-privileges`). Every other built-in service gets it, as every
 * community service does.
 *
 * The lock stops a process from gaining privileges through a setuid binary or a
 * file capability. A service that starts as root and drops to its own user
 * keeps working; one whose non-root process calls `sudo`, `su` or another
 * setuid helper does not. The services listed here run third-party images
 * whose start-up no automated check exercises, so nothing has shown yet that
 * they start with the lock.
 *
 * Remove an id once the service has been started with the lock and found
 * healthy. Never add an id unless the service is shown to need privilege
 * escalation, and say why next to it.
 */
export const BUILT_IN_SERVICES_WITHOUT_PRIVILEGE_LOCK: ReadonlySet<string> = new Set([
  "brouter",
  "dawarich-app",
  "dawarich-postgis",
  "dawarich-redis",
  "dawarich-sidekiq",
  "elasticsearch",
  "local-ai",
  "martin",
  "motis",
  "motis-feed-proxy",
  "motis-staging",
  "nominatim",
  "osrm",
  "otp",
  "overpass",
  "pelias",
  "pelias-pip",
  "pelias-placeholder",
  "photon",
  "tileserver",
  "valhalla",
]);

export function escapeComposeInterpolation(value: string): string {
  return value.replaceAll("$", () => "$$");
}

function escapeComposeValue(value: unknown): unknown {
  if (typeof value === "string") return escapeComposeInterpolation(value);
  if (Array.isArray(value)) return value.map(escapeComposeValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        escapeComposeInterpolation(key),
        escapeComposeValue(child),
      ]),
    );
  }
  return value;
}

/**
 * Escape every string and every object key of a community service's snippet,
 * so Compose reads it back as the literal text and never substitutes a host
 * variable. The walk covers the whole snippet rather than a list of fields, so
 * a field added later is escaped too. Call it once the snippet is complete,
 * before the platform's own service-config references are written.
 */
export function deepEscapeCommunitySnippet(snippet: ComposeServiceSnippet): void {
  for (const [key, value] of Object.entries(snippet)) {
    Object.assign(snippet, { [key]: escapeComposeValue(value) });
  }
}

/** A variable name Compose can interpolate. */
const COMPOSE_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Point each env-sourced config key at its host variable,
 * `${SERVICE_<ID>_<KEY>:-}`. Only a non-secret field of the service's own
 * configSchema qualifies, so the reference never names another variable. A
 * key whose variable name Compose cannot parse (`a.b`, `foo-bar`) would break
 * the whole file or interpolate a different variable, so its reference is
 * escaped like any other value and reaches the container as text.
 */
function writeServiceConfigEnvReferences(
  snippet: ComposeServiceSnippet,
  m: ServiceManifest,
  envKeys: readonly string[],
): void {
  if (envKeys.length === 0) return;
  const fields = new Set(configSchemaKeys(m.configSchema).map(({ key }) => key));
  const env = snippet.environment ?? {};
  for (const key of envKeys) {
    if (isRuntimeResourceKey(key)) throw Error("Resource settings require validated scalar values");
    if (!fields.has(key)) {
      throw new Error(
        `Service "${m.id}": env-sourced config key "${key}" is not a non-secret configSchema field`,
      );
    }
    const name = serviceConfigEnvName(m.id, key);
    const reference = `\${${name}:-}`;
    env[key] = COMPOSE_VARIABLE.test(name) ? reference : escapeComposeInterpolation(reference);
  }
  snippet.environment = env;
}

/** Top-level Docker secret name for a service's vault key (namespaced per service). */
export function serviceSecretName(serviceId: string, key: string): string {
  return `${serviceId}__${key}`;
}

/**
 * Compose `file:` source for a service secret, relative to the compose-file
 * directory. The API's render step writes the decrypted value to this exact
 * path so the rendered `secrets:` block and the on-disk files never drift.
 */
export function serviceSecretFilePath(serviceId: string, key: string): string {
  return `./${GENERATED_SECRETS_DIRNAME}/${serviceId}/${key}`;
}

/**
 * Directory of a configuration generation that holds the per-service secret
 * files.
 */
export const GENERATED_SECRETS_DIRNAME = ".generated-secrets";

export function renderServiceSnippet(
  service: LoadedService,
  ctx: RenderContext,
): ComposeServiceSnippet {
  assertRenderSandbox(service, ctx.allServices ?? [service]);

  const m = service.manifest;
  const c = m.container;
  const pinned = service.isBuiltIn ? ctx.releasePins?.images[m.id] : undefined;
  const snippet: ComposeServiceSnippet = {
    image: pinned ?? serviceContainerImageReference(c),
    // Every service's container has the same name as its network alias, so
    // code addresses it through `serviceContainerName` rather than Compose's
    // `<project>-<service>-<n>`. Service ids are unique, and no id may start
    // with the alias prefix, so these names cannot collide within the stack.
    container_name: serviceContainerName(m.id),
  };

  if (c.expose?.length) snippet.expose = c.expose.map((p) => String(p));

  if (m.exposure?.hostPorts?.length) {
    snippet.ports = m.exposure.hostPorts.map((p) => {
      const proto = p.protocol ? `/${p.protocol}` : "";
      // Docker publishes an omitted bind address on every host interface. Keep
      // that opt-in behavior for audited first-party manifests, but make the
      // safe default for community services explicit and local-only.
      const bindAddress = p.bindAddress ?? (service.isBuiltIn ? undefined : "127.0.0.1");
      // Compose's short port syntax needs an IPv6 address in brackets.
      const bind = bindAddress
        ? `${bindAddress.includes(":") ? `[${bindAddress}]` : bindAddress}:`
        : "";
      // Only a first-party port can take a host-port variable. A community
      // port is literal text, whatever its manifest string contains.
      const variable = service.isBuiltIn ? hostPortVariable(m, p.container) : undefined;
      const host = variable ? `\${${variable}:-${p.host}}` : String(p.host);
      return `${bind}${host}:${p.container}${proto}`;
    });
  }

  if (c.command !== undefined) snippet.command = c.command;
  if (c.entrypoint !== undefined) snippet.entrypoint = c.entrypoint;
  // This one audited command slot publishes TileJSON URLs. Do not leave a
  // stale host DOMAIN reference after platform domain adoption, and do not
  // evaluate arbitrary command templates.
  if (
    service.isBuiltIn &&
    m.id === "tileserver" &&
    ctx.platform?.domain?.source === "database" &&
    ctx.platformValues &&
    Array.isArray(snippet.command)
  ) {
    const command = [...snippet.command];
    const position = command.indexOf("--public_url");
    if (position < 0 || command[position + 1] !== "https://${DOMAIN:-localhost}/tiles/")
      throw Error("Tileserver public origin slot changed; review platform rendering");
    command[position + 1] = `https://${ctx.platformValues.domain}/tiles/`;
    snippet.command = command;
  }
  // Env files are deployment files under the infra root (built-in services
  // only), so a generation directory resolves them back to it.
  if (c.envFile?.length) {
    const envRoot = ctx.infraDir ?? ctx.composeOutDir;
    snippet.env_file = envRoot
      ? c.envFile.map((file) => toComposePath(resolve(envRoot, file), ctx.composeOutDir))
      : [...c.envFile];
  }
  if (c.environment) snippet.environment = { ...c.environment };
  // Only known platform slots in audited built-in manifests may be adopted.
  // Host-owned slots keep their original Compose interpolation byte-for-byte.
  if (service.isBuiltIn && snippet.environment && ctx.platform && ctx.platformValues) {
    const slots = {
      DOMAIN: "domain",
      ACME_EMAIL: "acmeEmail",
      OPENMAPX_RELEASE: "releaseSelector",
      OPENMAPX_REGION: "defaultRegion",
      RETENTION_BACKUP_DAYS: "backupRetentionDays",
      BACKUP_RECIPIENTS: "backupRecipients",
    } as const;
    const adoptedValue = (field: (typeof slots)[keyof typeof slots]) => {
      const value = ctx.platformValues?.[field];
      // A list is written as its host variable spells it: comma-separated.
      return Array.isArray(value) ? value.join(",") : String(value ?? "");
    };
    for (const [key, value] of Object.entries(snippet.environment)) {
      snippet.environment[key] = value.replace(
        /\$\{(DOMAIN|ACME_EMAIL|OPENMAPX_RELEASE|OPENMAPX_REGION|RETENTION_BACKUP_DAYS|BACKUP_RECIPIENTS)(?::-[^}]*)?\}/g,
        (reference, variable: keyof typeof slots) => {
          const field = slots[variable];
          return ctx.platform?.[field]?.source === "database"
            ? escapeComposeInterpolation(adoptedValue(field))
            : reference;
        },
      );
    }
  }
  // A pinned release names the version a built-in service reports, unless the
  // operator sets OPENMAPX_VERSION.
  const releaseVersion = ctx.releasePins?.version;
  if (service.isBuiltIn && snippet.environment && releaseVersion) {
    for (const [key, value] of Object.entries(snippet.environment)) {
      snippet.environment[key] = value.replace(
        /\$\{OPENMAPX_VERSION(?::-[^}]*)?\}/g,
        `\${OPENMAPX_VERSION:-${releaseVersion}}`,
      );
    }
  }
  // Overlay operator-resolved config onto the manifest's baseline environment.
  // Resolved values win over manifest defaults (that's the whole point of
  // admin/env config). Keys with `undefined`/`null` values are skipped so a
  // partial config map doesn't blank out manifest defaults.
  const ownResolved = ctx.resolvedServiceConfigs?.get(m.id);
  if (
    service.isBuiltIn &&
    m.id === "motis-staging" &&
    ["OPENMAPX_MEMORY_MIB", "OPENMAPX_CPU_LIMIT"].some((key) => ownResolved?.[key] !== undefined)
  )
    throw Error("Configure the primary MOTIS slot to coordinate both resource limits");
  const motis = ctx.resolvedServiceConfigs?.get("motis");
  const resolved =
    service.isBuiltIn && m.id === "motis-staging"
      ? {
          ...ownResolved,
          ...Object.fromEntries(
            Object.entries(motis ?? {}).filter(
              ([key]) => key === "OPENMAPX_MEMORY_MIB" || key === "OPENMAPX_CPU_LIMIT",
            ),
          ),
        }
      : ownResolved;
  if (resolved) {
    const env = snippet.environment ?? {};
    for (const [key, value] of Object.entries(resolved)) {
      if (value === undefined || value === null) continue;
      if (isRuntimeResourceKey(key)) {
        if (!service.isBuiltIn) throw Error("Community resource override forbidden");
        if (key === "OPENMAPX_JAVA_HEAP_MIB") {
          if (m.id !== "elasticsearch") throw Error("Unsupported heap override");
          const heap = runtimeResourceNumber(key, value);
          env.ES_JAVA_OPTS = `-Xms${heap}m -Xmx${heap}m`;
        }
        continue;
      }
      env[key] =
        m.id === "valhalla" && service.isBuiltIn && typeof value === "boolean"
          ? value
            ? "True"
            : "False"
          : String(value);
    }
    if (Object.keys(env).length > 0) snippet.environment = env;
  }
  // Keep the transit preflight's declared envelope consistent with both slots.
  // Its profile minimums, headroom and runtime checks remain authoritative.
  if (service.isBuiltIn && m.id === "data-manager" && motis) {
    const env = snippet.environment ?? {};
    if (motis.OPENMAPX_MEMORY_MIB !== undefined)
      env.MOTIS_SLOT_MEMORY_GB = String(
        runtimeResourceNumber("OPENMAPX_MEMORY_MIB", motis.OPENMAPX_MEMORY_MIB) / 1024,
      );
    if (motis.OPENMAPX_CPU_LIMIT !== undefined)
      env.MOTIS_SLOT_CPU = String(
        runtimeResourceNumber("OPENMAPX_CPU_LIMIT", motis.OPENMAPX_CPU_LIMIT),
      );
    snippet.environment = env;
  }
  // Vault secrets (the container track): mount each as a Docker secret at
  // `/run/secrets/<KEY>` and point `<KEY>_FILE` at it. The value never enters
  // the environment (which is exposed via `docker inspect`/`/proc/environ`);
  // the consumer reads the file. Source name is namespaced per service so two
  // services can declare the same key without colliding in the top-level block.
  const secretKeys = ctx.serviceSecretKeys?.get(m.id) ?? [];
  if (secretKeys.length > 0) {
    snippet.secrets = secretKeys.map((key) => ({
      source: serviceSecretName(m.id, key),
      target: key,
    }));
    const env = snippet.environment ?? {};
    // A provider's token is named by its endpoint below, not by a variable.
    for (const key of secretKeys)
      if (!key.startsWith(CAPABILITY_SECRET_PREFIX)) env[`${key}_FILE`] = `/run/secrets/${key}`;
    snippet.environment = env;
  }
  // A platform consumer finds each provider of what it consumes here, always
  // set so the variable is stable; an empty map when nothing provides it.
  if (service.isBuiltIn && Object.hasOwn(PLATFORM_CAPABILITY_CONSUMERS, m.id)) {
    const endpoints: Record<
      string,
      Array<{ serviceId: string; url: string; tokenFile?: string }>
    > = {};
    for (const endpoint of capabilityEndpoints(
      m.id,
      ctx.allServices ?? [service],
      ctx.serviceSecretKeys ?? new Map(),
    )) {
      endpoints[endpoint.capability] = [
        ...(endpoints[endpoint.capability] ?? []),
        {
          serviceId: endpoint.serviceId,
          url: endpoint.url,
          ...(endpoint.tokenKey ? { tokenFile: `/run/secrets/${endpoint.tokenKey}` } : {}),
        },
      ];
    }
    snippet.environment = {
      ...snippet.environment,
      [CAPABILITY_ENDPOINTS_ENV]: escapeComposeInterpolation(JSON.stringify(endpoints)),
    };
  }
  // Written over whatever `.env` (an `envFile` of the API) holds, so the API
  // never excludes a subnet other than the one this render gives the network.
  if (
    service.isBuiltIn &&
    (EXTENSIONS_SUBNET_READER_IDS as readonly string[]).includes(m.id) &&
    c.networkMode !== "host"
  ) {
    snippet.environment = {
      ...snippet.environment,
      [EXTENSIONS_SUBNET_ENV]: renderedExtensionsSubnet(ctx),
    };
  }
  if (c.workingDir) snippet.working_dir = c.workingDir;
  if (c.user) snippet.user = c.user;
  if (c.shmSize) snippet.shm_size = c.shmSize;
  if (c.capAdd?.length) snippet.cap_add = c.capAdd;
  if (service.isBuiltIn && c.capDrop?.length) snippet.cap_drop = c.capDrop;
  if (c.devices?.length) snippet.devices = c.devices;
  if (c.privileged) snippet.privileged = true;

  // Every service answers to its project-unique name on each of the stack's own
  // networks, and internal callers use only that name. Compose also registers
  // the bare service ID, but a service that joins an operator's shared proxy
  // network could resolve a bare ID there to another project's container.
  const uniqueAlias = serviceNetworkAlias(m.id);
  const grantsOverpass =
    !service.isBuiltIn &&
    m.requests?.platformServices?.includes("overpass") &&
    service.extension?.approvedGrants.includes("platform-service:overpass");
  const osmEngine = grantsOverpass
    ? extensionOsmQueryEngine(ctx.allServices ?? [], ctx.osmQueryPrimaryEngine)
    : undefined;
  const aliasesWith = (declared: readonly string[]) => ({
    aliases: [...new Set([uniqueAlias, ...declared])],
  });
  if (c.networkMode === "host") {
    snippet.network_mode = "host";
  } else if (!service.isBuiltIn) {
    snippet.networks = communityServiceNetworks(service, ctx, uniqueAlias, osmEngine?.serviceId);
  } else {
    const allServices = ctx.allServices ?? [service];
    const networks = [
      ...(m.platformNetwork === false ? [] : ["openmapx"]),
      ...joinedPrivateNetworks(service, allServices),
      ...builtInExtensionNetworks(m.id),
    ];
    // Docker Compose long-form: `networks: { openmapx: { aliases: [...] } }`.
    // Declared aliases go on the service's home network: `openmapx`, or its
    // private networks when it stays off the shared one. Docker takes the
    // default gateway from the network whose name sorts first, and `openmapx`
    // sorts before every extension network, so egress stays on it.
    const aliasNetworks = networks.includes("openmapx")
      ? ["openmapx"]
      : networks.filter((network) => network.startsWith(PRIVATE_NETWORK_PREFIX));
    snippet.networks = Object.fromEntries(
      networks.map((network) => [
        network,
        aliasesWith(aliasNetworks.includes(network) ? (c.networkAliases ?? []) : []),
      ]),
    );
  }

  // Behind an operator-run proxy, a routed first-party service also joins that
  // proxy's network. Community services never receive a platform route.
  const proxyNetwork = externalProxyNetwork(ctx);
  if (proxyNetwork && service.isBuiltIn && m.exposure?.proxy?.enabled && snippet.networks) {
    const networks = Array.isArray(snippet.networks)
      ? Object.fromEntries(snippet.networks.map((network) => [network, {}]))
      : { ...snippet.networks };
    networks[EXTERNAL_PROXY_NETWORK_KEY] = {};
    snippet.networks = networks;
  }

  const volumes: Array<string | ComposeBindMount> = [];
  for (const v of m.volumes ?? []) {
    volumes.push(`${v.name}:${v.mountAt}${v.readOnly ? ":ro" : ""}`);
  }
  for (const cs of m.consumes ?? []) {
    const sourcePath = ctx.consumesPaths?.get(consumesKey(cs));
    if (sourcePath) {
      // Consumed data is shared through hardlinks with the platform's data
      // pipeline, so a community service always gets it read-only.
      const readOnly = cs.readOnly || !service.isBuiltIn;
      volumes.push(`${sourcePath}:${cs.mountAt}${readOnly ? ":ro" : ""}`);
    }
  }
  if (!service.isBuiltIn) volumes.push(...grantedHostPathMounts(service, ctx));
  const exists = ctx.existsSync ?? existsSync;
  for (const bm of m.bindMounts ?? []) {
    const resolved = resolveBindSource(
      bm,
      service,
      ctx.allServices ?? [service],
      ctx.composeOutDir,
      ctx.infraDir,
      ctx.serviceFileSource,
    );
    // `optional: true` + resolvable host path + path missing → skip the mount
    // and surface an advisory. If the host path can't be resolved (only true
    // for `$VAR` sources, which the manifest schema rejects with `optional`),
    // fall through to emitting the mount as a defensive no-op.
    if (bm.optional && resolved.absoluteHostPath && !exists(resolved.absoluteHostPath)) {
      ctx.warnings?.push(
        `service "${m.id}": skipping optional bind-mount: ${bm.source} → ${bm.target} (host source not present at ${resolved.absoluteHostPath})`,
      );
      continue;
    }
    // Outside a generation's service-file trees, a built-in mounts its files
    // from its directory. When that lacks one, Docker would create an empty
    // root-owned directory in its place.
    if (
      service.isBuiltIn &&
      !resolved.written &&
      resolved.absoluteHostPath &&
      !isAbsolute(bm.source) &&
      !bm.source.startsWith(INFRA_BIND_PREFIX) &&
      !SPECIAL_BIND_SOURCE_PATHS[bm.source] &&
      !exists(resolved.absoluteHostPath)
    ) {
      ctx.warnings?.push(
        `service "${m.id}": bind-mount source ${bm.source} is not present at ${resolved.absoluteHostPath}; update the checkout to the selected release`,
      );
    }
    // readOnly defaults to true for bind mounts (config files, docker socket)
    const readOnly = bm.readOnly !== false;
    volumes.push(`${resolved.src}:${bm.target}${readOnly ? ":ro" : ""}`);
    // An `@infra:data/...` source is a data dir the data-manager pipeline (or
    // the container itself) writes into, including one a service only reads.
    // Record it so the deploy step can pre-create it owned by the data UID
    // before compose up; otherwise docker auto-creates it as root and the
    // non-root writers can't write.
    if (
      resolved.absoluteHostPath &&
      !bm.writableCopy &&
      bm.source.startsWith(`${INFRA_BIND_PREFIX}data/`)
    ) {
      ctx.bindDirSink?.push(resolved.absoluteHostPath);
    }
  }
  if (volumes.length) snippet.volumes = volumes;

  // A non-root container that mounts the docker socket needs the socket's group
  // to use it (it's root:docker, mode 660). The gid is host-specific, so it
  // comes from DOCKER_GID in the env — required, because docker access is the
  // whole point of mounting the socket and a wrong/absent gid just yields a
  // "permission denied" at runtime that's painful to diagnose.
  if ((m.bindMounts ?? []).some((bm) => bm.source === "@docker-socket")) {
    snippet.group_add = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal docker-compose variable interpolation, not a JS template
      "${DOCKER_GID:?DOCKER_GID must be set to the host docker socket group id — find it with: stat -c %g /var/run/docker.sock}",
    ];
  }

  if (m.exposure?.proxy?.enabled) {
    snippet.labels = renderTraefikLabels(m, ctx);
  }

  if (c.restart) snippet.restart = c.restart;
  if (c.stopGracePeriod) snippet.stop_grace_period = c.stopGracePeriod;

  if (c.healthcheck) {
    snippet.healthcheck = renderHealthcheck(c.healthcheck, c);
  }

  if (c.dependsOn?.length) {
    snippet.depends_on = Object.fromEntries(
      c.dependsOn.map((d) => [d.service, { condition: d.condition ?? "service_started" }]),
    );
  }

  // A manifest's own block wins; a community one only renders once its
  // installation approved the `logging` grant.
  if (c.logging) snippet.logging = c.logging;
  else if (containerLoggingMode(ctx) === "local")
    snippet.logging = {
      driver: DEFAULT_CONTAINER_LOGGING.driver,
      options: { ...DEFAULT_CONTAINER_LOGGING.options },
    };
  // Images enter only through the one pull function, before any Compose
  // command that starts a container; Compose itself never pulls.
  snippet.pull_policy = "never";
  const limits = resolveServiceRuntimeResources(m, resolved ?? {});
  if (limits.memory || limits.cpus || c.gpu) {
    const resources: NonNullable<NonNullable<typeof snippet.deploy>["resources"]> = {};
    if (limits.memory || limits.cpus) resources.limits = limits;
    if (c.gpu) {
      resources.reservations = {
        devices: [{ driver: c.gpu.driver, count: c.gpu.count, capabilities: c.gpu.capabilities }],
      };
    }
    snippet.deploy = { resources };
  }

  if (!service.isBuiltIn) {
    // The memory ceiling comes from the manifest, which the sandbox check
    // requires; the process ceiling and privilege lock are the platform's own.
    // Compose refuses a service-level pids_limit beside deploy limits, so the
    // process ceiling joins the memory limit under deploy.resources.limits.
    const resources = snippet.deploy?.resources ?? {};
    resources.limits = { ...resources.limits, pids: COMMUNITY_PIDS_LIMIT };
    snippet.deploy = { ...snippet.deploy, resources };
    snippet.security_opt = ["no-new-privileges:true"];
    // Only the named cap_add entries checked by assertRenderSandbox are added back.
    snippet.cap_drop = ["ALL"];
    deepEscapeCommunitySnippet(snippet);
  } else if (!BUILT_IN_SERVICES_WITHOUT_PRIVILEGE_LOCK.has(m.id)) {
    snippet.security_opt = ["no-new-privileges:true"];
  }
  writeServiceConfigEnvReferences(snippet, m, ctx.serviceConfigEnvKeys?.get(m.id) ?? []);
  if (grantsOverpass) {
    // Both slots belong to the grant, including over SERVICE_* references.
    // An empty value would activate public defaults in existing images.
    snippet.environment = {
      ...snippet.environment,
      OPENMAPX_OSM_QUERY_ENGINE: osmEngine?.serviceId ?? "none",
      OVERPASS_URL: osmEngine?.url ?? "http://127.0.0.1:1",
    };
  }

  return snippet;
}

function renderHealthcheck(
  hc: NonNullable<ServiceManifest["container"]["healthcheck"]>,
  container: ServiceManifest["container"],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (hc.type === "http") {
    const port = hc.port ?? container.expose?.[0] ?? 80;
    const path = hc.path ?? "/";
    // Use `127.0.0.1`, not `localhost`: `localhost` resolves to `::1` first and
    // an IPv4-only server (e.g. MOTIS binds 0.0.0.0 = IPv4) refuses it. Fall back
    // to wget so images that ship no curl (again, MOTIS) still get a working
    // probe; if neither client exists the `|| exit 1` keeps it unhealthy.
    const url = `http://127.0.0.1:${port}${path}`;
    out.test = [
      "CMD-SHELL",
      `curl -fsS ${url} -o /dev/null 2>/dev/null || wget -q -O /dev/null ${url} 2>/dev/null || exit 1`,
    ];
  } else if (hc.type === "tcp") {
    const port = hc.port ?? container.expose?.[0] ?? 80;
    out.test = ["CMD-SHELL", `nc -z localhost ${port} || exit 1`];
  } else if (hc.type === "exec" && hc.command) {
    out.test = Array.isArray(hc.command) ? ["CMD", ...hc.command] : ["CMD-SHELL", hc.command];
  }
  if (hc.interval) out.interval = hc.interval;
  if (hc.timeout) out.timeout = hc.timeout;
  if (hc.retries !== undefined) out.retries = hc.retries;
  if (hc.startPeriod) out.start_period = hc.startPeriod;
  return out;
}

function isValidResolvedHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  return value
    .split(".")
    .every(
      (label) =>
        label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    );
}

/** Resolve a typed proxy hostname without accepting raw Traefik rule fragments. */
export function resolveProxyHost(m: ServiceManifest, ctx: RenderContext): string | undefined {
  const host = m.exposure?.proxy?.host;
  if (!host) return undefined;

  // An env reference reaches the container but not the labels: routing the
  // default host while the service answers another would fail silently.
  if (host.configKey && ctx.serviceConfigEnvKeys?.get(m.id)?.includes(host.configKey)) {
    throw new Error(
      `Service "${m.id}": proxy host config key "${host.configKey}" comes from the environment as a reference; its value must be resolved before rendering`,
    );
  }

  const configured = host.configKey
    ? ctx.resolvedServiceConfigs?.get(m.id)?.[host.configKey]
    : undefined;
  const selected =
    typeof configured === "string" && configured.length > 0 ? configured : host.default;
  const resolved = selected
    .replace("{domain}", ctx.domain ?? "localhost")
    .toLowerCase()
    .replace(/\.$/, "");
  if (!isValidResolvedHostname(resolved)) {
    throw new Error(`Invalid proxy hostname for service "${m.id}"`);
  }
  return resolved;
}

/**
 * Prefix of the router, service and middleware names the Docker labels
 * declare. Only an operator-run Traefik reads the labels, and it may route
 * other projects too: an unprefixed `api` or `web` router there would clash
 * with theirs. The bundled Traefik reads its own file, whose names stay bare.
 */
const PROXY_LABEL_NAME_PREFIX = "openmapx-";

function renderTraefikLabels(m: ServiceManifest, ctx: RenderContext): Record<string, string> {
  const proxy = m.exposure?.proxy;
  if (!proxy?.enabled) return {};

  const id = m.id;
  const name = `${PROXY_LABEL_NAME_PREFIX}${id}`;
  const customHost = resolveProxyHost(m, ctx);
  const domain = customHost ?? ctx.domain ?? "localhost";
  const pathPrefix = proxy.pathPrefix ?? (customHost ? undefined : `/${id}`);
  const targetPort = m.container.expose?.[0] ?? 80;

  const labels: Record<string, string> = {
    "traefik.enable": "true",
    [`traefik.http.routers.${name}.rule`]: pathPrefix
      ? `Host(\`${domain}\`) && PathPrefix(\`${pathPrefix}\`)`
      : `Host(\`${domain}\`)`,
    [`traefik.http.routers.${name}.entrypoints`]: PROXY_ENTRYPOINT_LABEL_VALUE,
    [`traefik.http.routers.${name}.tls.certresolver`]: PROXY_CERT_RESOLVER_LABEL_VALUE,
    [`traefik.http.services.${name}.loadbalancer.server.port`]: String(targetPort),
  };
  const proxyNetwork = externalProxyNetwork(ctx);
  if (proxyNetwork) labels["traefik.docker.network"] = proxyNetwork;

  // A manifest names its own middlewares as the file provider does (`martin-strip`);
  // the labels declare them under the prefixed name, so references follow it.
  const ownMiddlewares = new Map<string, string>();
  const middlewares: string[] = [];
  if (proxy.stripPrefix) {
    if (!pathPrefix) throw new Error(`stripPrefix requires a pathPrefix for service "${id}"`);
    labels[`traefik.http.middlewares.${name}-strip.stripprefix.prefixes`] = pathPrefix;
    ownMiddlewares.set(`${id}-strip`, `${name}-strip`);
    middlewares.push(`${name}-strip`);
  }
  const middlewareReference = (mw: string) => ownMiddlewares.get(mw) ?? mw;
  for (const mw of proxy.middleware ?? []) middlewares.push(middlewareReference(mw));
  if (middlewares.length) {
    labels[`traefik.http.routers.${name}.middlewares`] = middlewares.join(",");
  }

  if (typeof proxy.priority === "number") {
    labels[`traefik.http.routers.${name}.priority`] = String(proxy.priority);
  }

  // Additional routes — each emits a separate Traefik router but reuses the
  // same `traefik.http.services.${name}` backend so all routes hit the same
  // container port. Useful for a single API exposing both `/api/*` and `/health`.
  const additionalRoutes = proxy.additionalRoutes ?? [];
  for (let i = 0; i < additionalRoutes.length; i++) {
    const route = additionalRoutes[i];
    if (!route) continue;
    const routerName = `${name}-r${i + 1}`;
    const matcher = route.path ? `Path(\`${route.path}\`)` : `PathPrefix(\`${route.pathPrefix}\`)`;
    labels[`traefik.http.routers.${routerName}.rule`] = `Host(\`${domain}\`) && ${matcher}`;
    labels[`traefik.http.routers.${routerName}.entrypoints`] = PROXY_ENTRYPOINT_LABEL_VALUE;
    labels[`traefik.http.routers.${routerName}.tls.certresolver`] = PROXY_CERT_RESOLVER_LABEL_VALUE;
    labels[`traefik.http.routers.${routerName}.service`] = name;
    if (route.middleware?.length) {
      labels[`traefik.http.routers.${routerName}.middlewares`] = route.middleware
        .map(middlewareReference)
        .join(",");
    }
  }

  return labels;
}

function topologicalOrder(services: LoadedService[]): LoadedService[] {
  const adj = resolveConsumesDependencies(services);

  const visited = new Set<string>();
  const result: LoadedService[] = [];
  function visit(id: string) {
    if (visited.has(id)) return;
    visited.add(id);
    for (const dep of adj.get(id) ?? []) visit(dep);
    const found = services.find((s) => s.manifest.id === id);
    if (found) result.push(found);
  }
  for (const s of services) visit(s.manifest.id);
  return result;
}

export function renderCompose(services: LoadedService[], ctx: RenderContext): RenderResult {
  assertUniqueCommunityNetworkNames(services);
  assertUniquePeerNetworkNames(services);
  const cycle = detectConsumesCycle(services);
  if (cycle) {
    throw new Error(
      `Cycle detected in consumes/produces graph involving services: ${cycle.join(" → ")}`,
    );
  }

  // Build the producer index FIRST — it throws on duplicate
  // (type, instance) pairs, and we want that error to surface before any
  // other work. Topological order then runs against a registry we know is
  // structurally sound.
  const producerIndex = buildProducerIndex(services, { onDuplicate: "throw" });
  const sorted = topologicalOrder(services);

  // Hardlink plan: for each consumer entry, look up the matching producer
  // (instance-aware) and emit one entry. The target dir nests `<instance>`
  // when present so multi-region setups keep separate dirs on disk.
  const hardlinkPlan: HardlinkEntry[] = [];
  const resolvedConsumesPathsByService = new Map<string, Map<string, string>>();
  // Absolute host paths of each consumer's hardlink targets under the data
  // directory, which render creates like the other writable data directories.
  const consumerTargetsByService = new Map<string, string[]>();
  const infraBase = ctx.infraDir ?? ctx.composeOutDir;
  const dataRoot = infraBase ? resolve(infraBase, "data") : undefined;
  for (const s of services) {
    for (const c of s.manifest.consumes ?? []) {
      const producer = resolveProducer(c, s.manifest.id, producerIndex);
      if (!producer) continue;
      const target = hardlinkTargetDir(s.manifest.id, c);
      hardlinkPlan.push({
        source: producer.produces.sourceDir,
        target,
        consumerService: s.manifest.id,
        dataType: c.type,
        ...(producer.produces.instance ? { instance: producer.produces.instance } : {}),
        ...(c.targetFilename ? { targetFilename: c.targetFilename } : {}),
      });
      const paths = resolvedConsumesPathsByService.get(s.manifest.id) ?? new Map<string, string>();
      const absoluteTarget = resolve(ctx.infraDir ?? ctx.composeOutDir ?? "", target);
      paths.set(
        consumesKey(c),
        ctx.composeOutDir ? toComposePath(absoluteTarget, ctx.composeOutDir) : `./${target}`,
      );
      resolvedConsumesPathsByService.set(s.manifest.id, paths);
      if (dataRoot && absoluteTarget.startsWith(`${dataRoot}/`)) {
        const targets = consumerTargetsByService.get(s.manifest.id) ?? [];
        targets.push(absoluteTarget);
        consumerTargetsByService.set(s.manifest.id, targets);
      }
    }
  }

  // Single sink shared across every snippet render so `RenderResult.warnings`
  // surfaces every skipped optional bind-mount in one pass. Callers can also
  // pre-allocate `ctx.warnings` to capture into their own array.
  const warnings: string[] = ctx.warnings ?? [];
  const bindDirSink: string[] = ctx.bindDirSink ?? [];

  const composeServices: Record<string, ComposeServiceSnippet> = {};
  for (const s of sorted) {
    if (!s.enabled) continue;
    // Per-consumer mount-path map: only resolved producer-backed consumes
    // entries are mounted. Missing optional producers stay absent instead of
    // becoming empty local bind directories.
    const consumesPaths =
      resolvedConsumesPathsByService.get(s.manifest.id) ?? new Map<string, string>();
    // A consumer can start before its producer has data. Docker would then
    // create the mounted target as root, and data-manager, running as the
    // deployment's user, could not link into or prune it.
    bindDirSink.push(...(consumerTargetsByService.get(s.manifest.id) ?? []));
    composeServices[s.manifest.id] = renderServiceSnippet(s, {
      ...ctx,
      allServices: ctx.allServices ?? services,
      consumesPaths,
      warnings,
      bindDirSink,
    });
  }

  // A community volume names its extension, so removing the extension's data
  // finds it. Compose asks to recreate a volume whose labels change, which the
  // name claim rules out: an extension id never changes for its services.
  const namedVolumes: Record<string, { labels: Record<string, string> } | null> = {};
  for (const s of services) {
    const labels = !s.isBuiltIn && s.extension ? { [EXTENSION_LABEL]: s.extension.id } : undefined;
    for (const v of s.manifest.volumes ?? []) {
      namedVolumes[v.name] = labels ? { labels } : null;
    }
  }

  // Top-level `secrets:` block: one entry per (service, vault key) in the
  // caller-supplied map, each a file source the API's render step
  // materialises. Deliberately NOT limited to the services rendered in this
  // pass: the DB-free CLI's only durable record of vault key names is this
  // block, so a narrowed render (`--services`/`--preset`) must keep carrying
  // the entries of the services it excludes — dropping them here would make
  // the next full CLI render silently strip those credentials (real prod
  // incident: every keyed road-conditions feed ran uncredentialed). Top-level
  // secrets unreferenced by any rendered service are inert to docker compose.
  // The API's render path only ever passes keys for enabled services, so its
  // output is unchanged.
  const composeSecrets: Record<string, { file: string }> = {};
  for (const [serviceId, keys] of ctx.serviceSecretKeys ?? []) {
    for (const key of keys) {
      composeSecrets[serviceSecretName(serviceId, key)] = {
        file: serviceSecretFilePath(serviceId, key),
      };
    }
  }

  // Each network a rendered service joins: a community or peer network carries
  // the label of the extension that owns it.
  const extensionNetworks: Record<string, Record<string, unknown>> = {};
  for (const s of sorted) {
    const snippet = composeServices[s.manifest.id];
    if (!snippet?.networks || Array.isArray(snippet.networks)) continue;
    for (const network of Object.keys(snippet.networks)) {
      if (network === EXTENSIONS_NETWORK) {
        // A fixed IPv4-only subnet, so the API can tell a community container
        // from its real proxy by address and never trust its forwarding headers.
        extensionNetworks[network] = {
          driver: "bridge",
          enable_ipv6: false,
          ipam: {
            config: [
              {
                subnet: renderedExtensionsSubnet(ctx),
              },
            ],
          },
        };
      } else if (network.startsWith(platformServiceNetworkName(""))) {
        extensionNetworks[network] = { driver: "bridge" };
      } else if (
        !s.isBuiltIn &&
        (network === communityNetworkName(s.manifest.id) ||
          (s.extension && network === peerNetworkName(s.extension.id)))
      ) {
        extensionNetworks[network] = {
          driver: "bridge",
          ...(s.extension ? { labels: { [EXTENSION_LABEL]: s.extension.id } } : {}),
        };
      }
    }
  }
  const privateNetworks: Record<string, unknown> = {};
  const privateSubnetOwners = new Map<string, string>();
  for (const snippet of Object.values(composeServices)) {
    const joined = Array.isArray(snippet.networks)
      ? snippet.networks
      : Object.keys(snippet.networks ?? {});
    for (const network of joined) {
      if (!network.startsWith(PRIVATE_NETWORK_PREFIX) || network in privateNetworks) continue;
      const subnet = privateNetworkSubnet(network);
      const existing = privateSubnetOwners.get(subnet);
      if (existing) {
        throw new Error(
          `Private networks "${existing}" and "${network}" derive the same IPv6 subnet ${subnet}`,
        );
      }
      privateSubnetOwners.set(subnet, network);
      privateNetworks[network] = {
        driver: "bridge",
        enable_ipv6: true,
        ipam: { config: [{ subnet }] },
      };
    }
  }
  const proxyNetwork = externalProxyNetwork(ctx);
  const joinsProxyNetwork = Object.values(composeServices).some(
    (snippet) =>
      !Array.isArray(snippet.networks) &&
      snippet.networks !== undefined &&
      EXTERNAL_PROXY_NETWORK_KEY in snippet.networks,
  );
  const externalNetworks =
    proxyNetwork && joinsProxyNetwork
      ? { [EXTERNAL_PROXY_NETWORK_KEY]: { name: proxyNetwork, external: true } }
      : {};
  const composeDoc = {
    // The file names its project: it lives in a generation directory, which
    // Compose would otherwise name the project after.
    name: STACK_PROJECT,
    services: composeServices,
    networks: {
      openmapx: {
        driver: "bridge",
        // Dual-stack so containers get IPv6 addresses and published ports
        // (Traefik's 80/443) are reachable over IPv6 on the host. The explicit
        // ULA subnet avoids depending on the daemon's IPv6 default-address-pools
        // (not configured out of the box), which would otherwise fail network
        // creation on engines without the auto-ULA behaviour. Host-side IPv6
        // publishing additionally requires the daemon's `ip6tables` to be on
        // (default in Docker Engine 27+).
        enable_ipv6: true,
        ipam: { config: [{ subnet: "fd4d:5058::/64" }] },
      },
      ...privateNetworks,
      ...extensionNetworks,
      ...externalNetworks,
    },
    ...(Object.keys(namedVolumes).length ? { volumes: namedVolumes } : {}),
    ...(Object.keys(composeSecrets).length ? { secrets: composeSecrets } : {}),
  };

  const composeYaml = yamlDump(composeDoc, { lineWidth: 120, noRefs: true });

  const writableBindDirs = [...new Set(bindDirSink)];

  return {
    composeYaml,
    hardlinkPlan,
    ...(warnings.length ? { warnings } : {}),
    ...(writableBindDirs.length ? { writableBindDirs } : {}),
  };
}
