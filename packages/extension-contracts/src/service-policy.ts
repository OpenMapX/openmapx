import { PLATFORM_ONLY_DATA_TYPES } from "./capabilities";
import { databaseRequestProblems } from "./database-requests";
import { hostPathProblems } from "./service-grants";
import type { ManifestProvenance, ServiceManifest } from "./service-types";

// Linux capabilities allowed for declaration. Restricted to a known set so
// community services can't smuggle arbitrary strings into docker compose.
export const ALLOWED_CAPS: ReadonlySet<string> = new Set([
  "AUDIT_WRITE",
  "CHOWN",
  "DAC_OVERRIDE",
  "DAC_READ_SEARCH",
  "FOWNER",
  "FSETID",
  "IPC_LOCK",
  "KILL",
  "MKNOD",
  "NET_ADMIN",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_ADMIN",
  "SYS_CHROOT",
  "SYS_PTRACE",
  "SYS_TIME",
]);

export function capAddProblem(caps: readonly string[]): string | undefined {
  if (caps.includes("ALL")) return "cap_add_all_forbidden: request individual Linux capabilities";
  if (caps.some((cap) => !ALLOWED_CAPS.has(cap))) {
    return "capAdd entries must be a known Linux capability (uppercase, e.g. NET_ADMIN)";
  }
  return undefined;
}

// Compose-variable references are resolved from the deployment environment when
// Docker Compose starts the stack, not when OpenMapX renders it.
const COMPOSE_VAR_REFERENCE_REGEX = /^\$(\{[^{}]+\}|[A-Za-z_][A-Za-z0-9_]*)/;

export function isComposeVarReference(value: string): boolean {
  return COMPOSE_VAR_REFERENCE_REGEX.test(value);
}

/**
 * Prefix of the name each service answers to on the stack's networks,
 * `openmapx-<service-id>`. Reach another service by that name, never by its
 * bare ID. No service ID or declared network alias may start with it.
 */
export const RESERVED_NETWORK_NAME_PREFIX = "openmapx-";

// A literal memory size the container runtime reads as a limit: a positive
// number with a k, m or g unit. A Compose variable reference is not accepted,
// because a community value is never interpolated from the host environment.
const COMMUNITY_MEMORY_LIMIT_REGEX = /^([0-9]+(?:\.[0-9]+)?)([kmg])b?$/i;
const MEMORY_UNIT_BYTES = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;
// Docker refuses a memory limit below 6 MiB, so a smaller value could never start.
const MIN_COMMUNITY_MEMORY_BYTES = 6 * 1024 ** 2;

function isCommunityMemoryLimit(value: string | undefined): boolean {
  const [, amount, unitText] = COMMUNITY_MEMORY_LIMIT_REGEX.exec(value ?? "") ?? [];
  if (amount === undefined || unitText === undefined) return false;
  const unit = unitText.toLowerCase() as keyof typeof MEMORY_UNIT_BYTES;
  return Number(amount) * MEMORY_UNIT_BYTES[unit] >= MIN_COMMUNITY_MEMORY_BYTES;
}

/**
 * Static, single-manifest sandbox rules. Returns error strings; an empty array
 * means the manifest is acceptable at its provenance level. Called by
 * `validateServiceManifest`, so it runs at registry load and at extension
 * clone-preview time.
 */
export function checkManifestSandbox(m: ServiceManifest, provenance: ManifestProvenance): string[] {
  const errors: string[] = [];

  // Every service answers to `openmapx-<service-id>` on the stack's networks,
  // and services reach each other only by those names; its container has the
  // same name. A service ID or alias with that prefix could answer for another
  // service.
  if (m.id.toLowerCase().startsWith(RESERVED_NETWORK_NAME_PREFIX)) {
    errors.push(
      `reserved_network_name: service id "${m.id}" may not start with "${RESERVED_NETWORK_NAME_PREFIX}"`,
    );
  }
  for (const alias of m.container.networkAliases ?? []) {
    if (alias.toLowerCase().startsWith(RESERVED_NETWORK_NAME_PREFIX)) {
      errors.push(
        `reserved_network_name: network alias "${alias}" may not start with "${RESERVED_NETWORK_NAME_PREFIX}"`,
      );
    }
  }

  // The built-in tier and first-party provenance must agree. Enforcing both
  // directions means the tier is a pure function of where the manifest came
  // from, which is what lets the privilege gate below key on provenance alone.
  const declaresBuiltInTier = m.quality === "built-in";
  if (!provenance.firstParty && declaresBuiltInTier) {
    errors.push('quality: "built-in" is reserved for services shipped with the platform');
  }
  if (provenance.firstParty && !declaresBuiltInTier) {
    errors.push(`quality: a service under services/ must declare "built-in" (got "${m.quality}")`);
  }

  // Host-level privileges are an integrity decision, so only provenance answers
  // it. `quality` is a display label and never participates.
  const hostPrivilegesAllowed = provenance.firstParty;

  // A host-networked container shares the host's network stack, so it cannot
  // also be attached to the stack's networks that these requests stand for.
  const requests = m.requests;
  if (
    m.container.networkMode === "host" &&
    (requests?.platformServices?.length || requests?.reachableByPlatform || requests?.peerServices)
  ) {
    errors.push(
      "container.networkMode: 'host' cannot be combined with requests.platformServices, requests.reachableByPlatform or requests.peerServices",
    );
  }
  if (
    !hostPrivilegesAllowed &&
    (m.privateNetworks !== undefined || m.platformNetwork !== undefined)
  ) {
    errors.push(
      "private_network_forbidden: privateNetworks and platformNetwork are reserved for audited first-party services",
    );
  }
  if (m.platformNetwork === false && !m.privateNetworks?.length) {
    errors.push("platformNetwork: false requires at least one privateNetworks entry");
  }
  if (
    m.container.networkMode === "host" &&
    (m.privateNetworks !== undefined || m.platformNetwork !== undefined)
  ) {
    errors.push(
      "container.networkMode: 'host' cannot be combined with privateNetworks or platformNetwork",
    );
  }
  if (!hostPrivilegesAllowed) {
    const problem = capAddProblem(m.container.capAdd ?? []);
    if (problem) errors.push(`container.capAdd: ${problem}`);
    const properties = m.configSchema?.properties;
    if (
      properties &&
      typeof properties === "object" &&
      ["OPENMAPX_MEMORY_MIB", "OPENMAPX_CPU_LIMIT", "OPENMAPX_JAVA_HEAP_MIB"].some(
        (key) => key in properties,
      )
    )
      errors.push("Reserved platform resource settings are not allowed for community services");
    // A single host runs every service, so a community container without a
    // memory ceiling can take the others down with it.
    if (!isCommunityMemoryLimit(m.container.memory)) {
      errors.push(
        'community_memory_limit_required: container.memory must be a literal limit of at least 6m, such as "512m" or "1g", for community services',
      );
    }
    if (m.exposure?.proxy?.enabled) {
      errors.push(
        "community_proxy_forbidden: exposure.proxy.enabled is not allowed for community services",
      );
    }
    // No operator approval makes these reachable: they hand the service the
    // Docker daemon, the host's runtime state or its kernel.
    for (const path of m.requests?.hostPaths ?? []) {
      for (const problem of hostPathProblems(path.source)) {
        errors.push(`host_authority_path: ${path.source}: ${problem}`);
      }
    }
    errors.push(...databaseRequestProblems(m));
    // Consumed data is shared with the platform's data pipeline through
    // hardlinks, so a community service may read it but never write to it.
    for (const consumed of m.consumes ?? []) {
      if (PLATFORM_ONLY_DATA_TYPES.has(consumed.type)) {
        errors.push(
          `platform_only_data_type: consumes: "${consumed.type}" is not available to community services`,
        );
      }
      if (consumed.readOnly === false) {
        errors.push(
          `consumes: "${consumed.type}" cannot set readOnly: false for a community service; its data mounts are always read-only`,
        );
      }
    }
  }
  if (m.exposure?.proxy?.enabled && !m.container.expose?.length) {
    errors.push(
      "exposure.proxy.enabled requires container.expose to declare at least one port for the proxy to route to",
    );
  }

  if (!hostPrivilegesAllowed) {
    if (m.bindMounts?.length) {
      errors.push(
        "community_bind_mount_forbidden: bindMounts are not allowed for community services; request host directories with requests.hostPaths",
      );
    }

    // `sourceDir` names a directory of the platform's data root. A community
    // service has no mount to write one through, so an entry could only pass on
    // data that belongs to the platform, under a type of its own choosing.
    if (m.produces?.length) {
      errors.push(
        "community_produces_forbidden: produces is not allowed for community services; keep the service's own data in volumes and offer it over a network",
      );
    }

    if (m.container.envFile?.length) {
      errors.push(
        "container.envFile is not allowed for third-party services — it resolves against infra/docker/ and would expose the deployment environment file. Declare operator-supplied values in configSchema instead; secret fields are delivered as /run/secrets/<KEY> with <KEY>_FILE set",
      );
    }

    for (const v of m.volumes ?? []) {
      if (!v.name.startsWith(`openmapx-${m.id}-`)) {
        errors.push(
          `volumes: "${v.name}" must be named "openmapx-${m.id}-<suffix>" for a third-party service, so it cannot attach a volume owned by the platform or another extension`,
        );
      }
    }
  }

  return errors;
}
