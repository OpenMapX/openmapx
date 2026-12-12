import { resolve } from "node:path";

/**
 * The network that platform services which call extensions share with the
 * community services that granted `reachable-by-platform`.
 */
export const EXTENSIONS_NETWORK = "openmapx-extensions";

/** The setting that moves `EXTENSIONS_NETWORK` to another IPv4 subnet. */
export const EXTENSIONS_SUBNET_ENV = "OPENMAPX_EXTENSIONS_SUBNET";

/**
 * The fixed IPv4 subnet of `EXTENSIONS_NETWORK`. The API never trusts
 * forwarding headers from it, because community containers send from there.
 * It lies outside Docker's default address pools (172.17.0.0/16 to
 * 172.31.0.0/16 and 192.168.0.0/16), so the daemon never hands it to another
 * network first.
 */
export const DEFAULT_EXTENSIONS_SUBNET = "10.231.0.0/24";

const PRIVATE_IPV4_BLOCKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"] as const;

/** Docker's default bridge, which exists on every host. */
const DOCKER_DEFAULT_BRIDGE = "172.17.0.0/16";

export interface Ipv4Cidr {
  /** The network address as an unsigned 32-bit number. */
  network: number;
  prefix: number;
}

function ipv4Number(address: string): number | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

/** Parses `a.b.c.d/n` or a bare address (as `/32`), or undefined when it is neither. */
export function parseIpv4Cidr(value: string): Ipv4Cidr | undefined {
  const [address = "", prefixText, ...rest] = value.split("/");
  if (rest.length > 0) return undefined;
  const network = ipv4Number(address);
  if (network === undefined) return undefined;
  if (prefixText === undefined) return { network, prefix: 32 };
  if (!/^(0|[1-9][0-9]?)$/.test(prefixText)) return undefined;
  const prefix = Number(prefixText);
  if (prefix > 32) return undefined;
  return { network, prefix };
}

function blockSize(prefix: number): number {
  return 2 ** (32 - prefix);
}

/** Whether `inner` lies entirely inside `outer`. */
export function ipv4CidrWithin(inner: Ipv4Cidr, outer: Ipv4Cidr): boolean {
  if (inner.prefix < outer.prefix) return false;
  const innerStart = inner.network - (inner.network % blockSize(inner.prefix));
  const start = outer.network - (outer.network % blockSize(outer.prefix));
  return innerStart >= start && innerStart < start + blockSize(outer.prefix);
}

/** Two CIDR blocks either nest or are disjoint. */
export function ipv4CidrsOverlap(a: Ipv4Cidr, b: Ipv4Cidr): boolean {
  return ipv4CidrWithin(a, b) || ipv4CidrWithin(b, a);
}

/**
 * The subnet of `EXTENSIONS_NETWORK`: the setting when present, else the
 * default. The renderer reads it from `.env` and writes it into the network
 * and into the API's environment; the API reads that rendered value back
 * through this function. Throws on a value Docker would reject or that would
 * collide with a network every host has.
 */
export function readExtensionsSubnet(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): string {
  const value = env[EXTENSIONS_SUBNET_ENV]?.trim();
  if (!value) return DEFAULT_EXTENSIONS_SUBNET;
  const cidr = parseIpv4Cidr(value);
  if (!cidr || !value.includes("/")) {
    throw new Error(
      `${EXTENSIONS_SUBNET_ENV} must be an IPv4 subnet such as ${DEFAULT_EXTENSIONS_SUBNET}: "${value}"`,
    );
  }
  if (cidr.network % blockSize(cidr.prefix) !== 0) {
    throw new Error(
      `${EXTENSIONS_SUBNET_ENV} must name the subnet's first address, not a host inside it: "${value}"`,
    );
  }
  if (cidr.prefix < 16 || cidr.prefix > 28) {
    throw new Error(
      `${EXTENSIONS_SUBNET_ENV} must have a prefix length between /16 and /28: "${value}"`,
    );
  }
  if (
    !PRIVATE_IPV4_BLOCKS.some((block) => ipv4CidrWithin(cidr, parseIpv4Cidr(block) as Ipv4Cidr))
  ) {
    throw new Error(
      `${EXTENSIONS_SUBNET_ENV} must lie inside a private range (${PRIVATE_IPV4_BLOCKS.join(", ")}): "${value}"`,
    );
  }
  if (ipv4CidrsOverlap(cidr, parseIpv4Cidr(DOCKER_DEFAULT_BRIDGE) as Ipv4Cidr)) {
    throw new Error(
      `${EXTENSIONS_SUBNET_ENV} overlaps Docker's default bridge ${DOCKER_DEFAULT_BRIDGE}: "${value}"`,
    );
  }
  return value;
}

/**
 * Built-ins that refuse forwarding headers from `EXTENSIONS_NETWORK`. The
 * renderer writes the subnet it gives the network into their environment as
 * `EXTENSIONS_SUBNET_ENV`, so they exclude exactly the network's subnet.
 */
export const EXTENSIONS_SUBNET_READER_IDS = ["api"] as const;

/** Built-ins that always join `EXTENSIONS_NETWORK`, whatever is installed. */
export const EXTENSION_PLATFORM_MEMBER_IDS = ["api", "data-manager"] as const;

/**
 * How many community services can join `EXTENSIONS_NETWORK` with `subnet`:
 * its addresses less the network, broadcast and gateway addresses and the
 * platform's own members.
 */
export function extensionsSubnetCommunityCapacity(subnet: string): number {
  const cidr = parseIpv4Cidr(subnet);
  if (!cidr) throw new Error(`Not an IPv4 subnet: "${subnet}"`);
  return Math.max(0, blockSize(cidr.prefix) - 3 - EXTENSION_PLATFORM_MEMBER_IDS.length);
}

/**
 * Grant names stay stable. The Overpass protocol grant can reach either
 * built-in implementation, never another extension's engine.
 */
export const EXTENSION_REACHABLE_SERVICE_IDS = ["postgis", "overpass"] as const;

/** Each target always joins its own bridge, independent of installed grants. */
export const EXTENSION_NETWORK_TARGETS: ReadonlySet<string> = new Set([
  ...EXTENSION_REACHABLE_SERVICE_IDS,
  "regol-server",
]);

/** The Docker label naming the extension that owns a volume or network. */
export const EXTENSION_LABEL = "org.openmapx.extension";

/** The network a reachable platform service shares with the extensions granted it. */
export function platformServiceNetworkName(serviceId: string): string {
  return `openmapx-ext-${serviceId}`;
}

/**
 * The network the services of one extension share with each other. The id is
 * reduced to what Docker accepts, so two ids can meet in one name; the
 * renderer refuses that.
 */
export function peerNetworkName(extensionId: string): string {
  const normalized = extensionId
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) {
    throw new Error(`Extension "${extensionId}" does not produce a valid network name`);
  }
  const name = `openmapx-peers-${normalized}`;
  if (name.length > 255) {
    throw new Error(`Extension "${extensionId}" produces an overlong network name`);
  }
  return name;
}

function isWithin(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(ancestor === "/" ? "/" : `${ancestor}/`);
}

/**
 * Whether a host path is the OpenMapX checkout, lies inside it or contains it.
 * The checkout holds the secrets, the operations agent's state and the
 * deployment's environment, so no extension may mount any of it.
 */
export function hostPathTouchesCheckout(source: string, infraDir: string): boolean {
  const checkout = resolve(infraDir, "..", "..");
  const path = resolve(source);
  return isWithin(path, checkout) || isWithin(checkout, path);
}
