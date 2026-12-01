import type { WebSdk } from "./contract";
import { WEB_SDK_EXPORTS } from "./shared";

const NOT_PROVIDED =
  "@openmapx/web-sdk is provided by the OpenMapX web app; in tests call provideWebSdkHost()";

const binders = new Set<(host: WebSdk) => void>();
let bound: WebSdk | undefined;

/** The host object the web app put into the shared-module registry, or the stand-in. */
export function resolveHost(): WebSdk {
  const registry = (globalThis as { __openmapxShared?: Readonly<Record<string, unknown>> })
    .__openmapxShared;
  const host = registry?.["@openmapx/web-sdk"];
  return host ? (host as WebSdk) : standInHost();
}

/** A host whose every member throws when it is called or rendered. */
export function standInHost(): WebSdk {
  const missing = () => {
    throw new Error(NOT_PROVIDED);
  };
  return Object.fromEntries(WEB_SDK_EXPORTS.map((name) => [name, missing])) as unknown as WebSdk;
}

/** Points every export of the package at `host`, including in modules that imported it earlier. */
export function bindHost(host: WebSdk): void {
  bound = host;
  for (const bind of binders) bind(host);
}

/**
 * Registers the function that assigns the package's exports and runs it once.
 * A host a test provided before the exports were first evaluated stays bound.
 */
export function registerBindings(bind: (host: WebSdk) => void): void {
  binders.add(bind);
  bindHost(bound ?? resolveHost());
}
