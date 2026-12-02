import { resolve } from "node:path";

/**
 * The network that platform services which call extensions share with the
 * community services that granted `reachable-by-platform`.
 */
export const EXTENSIONS_NETWORK = "openmapx-extensions";

/** Built-ins that always join `EXTENSIONS_NETWORK`, whatever is installed. */
export const EXTENSION_PLATFORM_MEMBER_IDS = ["api", "data-manager"] as const;

/**
 * Built-ins a community service may request with `platform-service:<id>`. Each
 * always joins its own network, whatever is installed, so installing an
 * extension never recreates it.
 */
export const EXTENSION_REACHABLE_SERVICE_IDS = ["postgis", "overpass"] as const;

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
