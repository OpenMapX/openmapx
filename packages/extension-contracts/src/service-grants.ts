import { type GrantId, HOST_PATH_MAX_LENGTH, HOST_PATH_PATTERN, normalizeGrants } from "./grants";
import type { ServiceManifest } from "./service-types";

/**
 * Capabilities that neither escape a container nor touch the host kernel or
 * its devices. Each still needs a grant; one outside this set is a host grant.
 */
export const COMMUNITY_SAFE_CAPS = new Set([
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
]);

export type GrantKind =
  | "host-path"
  | "host-network"
  | "device"
  | "gpu"
  | "capability"
  | "privileged"
  | "logging"
  | "platform-service"
  | "platform-data"
  | "reachable-by-platform"
  | "peer-services"
  | "database-role";

/**
 * `host` grants reach past the container into the host itself; `elevated`
 * grants widen what the container may do without handing it the host.
 */
export type GrantRisk = "host" | "elevated";

export interface Grant {
  id: GrantId;
  kind: GrantKind;
  subject?: string;
  risk: GrantRisk;
}

/**
 * Paths through which a container controls the Docker daemon, the host's
 * services or its kernel and devices. Mounting one of them, a directory inside
 * one or a directory that contains one hands the service the host. The
 * platform's default Docker client configuration, which holds the registry
 * credentials, lives in `/root/.docker`; containerd's image store holds the
 * root filesystems of every container, the operations agent's included.
 */
const HOST_AUTHORITY_PATHS = [
  "/var/run",
  "/run",
  "/var/lib/docker",
  "/var/lib/containerd",
  "/root/.docker",
  "/etc/docker",
  "/proc",
  "/sys",
  "/dev",
] as const;

function isInside(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(ancestor === "/" ? "/" : `${ancestor}/`);
}

/**
 * What makes a requested host directory unacceptable whatever the operator
 * approves. The grammar is the grant grammar's; it is repeated here so the
 * rule also holds for a manifest that never went through the schema.
 */
export function hostPathProblems(source: string): string[] {
  const problems: string[] = [];
  if (!source.startsWith("/")) problems.push("must be an absolute path");
  const segments = source === "/" ? [] : source.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    problems.push("must be normalized, without '.' or '..' segments, '//' or a trailing '/'");
  }
  if (source.length > HOST_PATH_MAX_LENGTH || !HOST_PATH_PATTERN.test(source)) {
    problems.push(
      "may only hold letters, digits, '.', '_' and '-' between slashes, never ':', '$' or whitespace",
    );
  }
  if (segments.includes(".docker")) problems.push("holds Docker client credentials");
  if (source.endsWith("docker.sock")) problems.push("is a Docker socket");
  for (const authority of HOST_AUTHORITY_PATHS) {
    if (isInside(source, authority) || isInside(authority, source)) {
      problems.push(`overlaps ${authority}`);
    }
  }
  return problems;
}

function grantsOf(manifest: ServiceManifest): Grant[] {
  const { container, requests } = manifest;
  const grants: Grant[] = [];
  for (const path of requests?.hostPaths ?? []) {
    const mode = path.readOnly ? "ro" : "rw";
    grants.push({
      id: `host-path:${path.source}:${mode}`,
      kind: "host-path",
      subject: path.source,
      risk: path.readOnly ? "elevated" : "host",
    });
  }
  if (container.networkMode === "host") {
    grants.push({ id: "host-network", kind: "host-network", risk: "host" });
  }
  for (const device of container.devices ?? []) {
    grants.push({ id: `device:${device}`, kind: "device", subject: device, risk: "host" });
  }
  if (container.gpu) grants.push({ id: "gpu", kind: "gpu", risk: "elevated" });
  for (const capability of container.capAdd ?? []) {
    grants.push({
      id: `capability:${capability}`,
      kind: "capability",
      subject: capability,
      risk: COMMUNITY_SAFE_CAPS.has(capability) ? "elevated" : "host",
    });
  }
  if (container.privileged) grants.push({ id: "privileged", kind: "privileged", risk: "host" });
  if (container.logging) grants.push({ id: "logging", kind: "logging", risk: "elevated" });
  for (const service of requests?.platformServices ?? []) {
    grants.push({
      id: `platform-service:${service}`,
      kind: "platform-service",
      subject: service,
      risk: "elevated",
    });
  }
  // Only a built-in service produces data, so whatever a community service
  // consumes is the platform's.
  for (const consumed of manifest.consumes ?? []) {
    grants.push({
      id: `platform-data:${consumed.type}`,
      kind: "platform-data",
      subject: consumed.type,
      risk: "elevated",
    });
  }
  if (requests?.reachableByPlatform) {
    grants.push({ id: "reachable-by-platform", kind: "reachable-by-platform", risk: "elevated" });
  }
  if (requests?.peerServices) {
    grants.push({ id: "peer-services", kind: "peer-services", risk: "elevated" });
  }
  for (const role of requests?.database?.roles ?? []) {
    grants.push({
      id: `database-role:${role.name}`,
      kind: "database-role",
      subject: role.name,
      risk: "elevated",
    });
  }
  return grants;
}

/** Every grant a manifest needs beyond the default sandbox, once each, sorted by id. */
export function describeGrants(manifest: ServiceManifest): Grant[] {
  const byId = new Map<GrantId, Grant>();
  for (const grant of grantsOf(manifest)) if (!byId.has(grant.id)) byId.set(grant.id, grant);
  const ids = normalizeGrants([...byId.keys()]);
  return ids.map((id) => byId.get(id) as Grant);
}

/** The grant ids a manifest needs, in their stored form. */
export function deriveGrants(manifest: ServiceManifest): GrantId[] {
  return normalizeGrants(describeGrants(manifest).map((grant) => grant.id));
}

/** The grants a manifest needs that the approved list does not hold. */
export function missingGrants(manifest: ServiceManifest, approved: Iterable<string>): GrantId[] {
  const granted = new Set<string>(approved);
  return deriveGrants(manifest).filter((grant) => !granted.has(grant));
}
