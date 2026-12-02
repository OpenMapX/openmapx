import type { WebSdk } from "./contract";
import { defineWebIntegration } from "./define";
import { WEB_SDK_EXPORTS } from "./shared";

const binders = new Set<(host: WebSdk) => void>();
let bound: WebSdk | undefined;

function notProvided(name: string): Error {
  return new Error(
    `@openmapx/web-sdk is provided by the OpenMapX web app; in tests call provideWebSdkHost() with ${name}`,
  );
}

/** The host object the web app put into the shared-module registry, or the stand-in. */
export function resolveHost(): WebSdk {
  const registry = (globalThis as { __openmapxShared?: Readonly<Record<string, unknown>> })
    .__openmapxShared;
  const host = registry?.["@openmapx/web-sdk"];
  return host ? (host as WebSdk) : standInHost();
}

/**
 * Stands in for one member. Hooks, functions and components throw when called or
 * rendered; objects, lists and strings throw when a property is read or the value
 * is turned into a string, so `apiClient.get` or `${BRAND}` fail with the same
 * message instead of a confusing TypeError or a silent `undefined`.
 */
function missingMember(name: string): unknown {
  const fail = (): never => {
    throw notProvided(name);
  };
  return new Proxy(() => {}, {
    apply: fail,
    construct: fail,
    get: fail,
    has: fail,
    ownKeys: fail,
  });
}

/** A host whose every member fails loudly, naming itself, when it is used. */
export function standInHost(): WebSdk {
  const host = Object.fromEntries(WEB_SDK_EXPORTS.map((name) => [name, missingMember(name)]));
  return { ...host, defineWebIntegration } as unknown as WebSdk;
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
