"use client";

import { useMobileRuntimeContext } from "./MobileRuntimeProvider";

/**
 * The typed consumer hook.
 *
 * Deliberately exposes no `postMessage` and no client method that takes a raw
 * type string. A component that could send an arbitrary bridge command would be
 * a component that could be talked into sending one, and the point of the
 * protocol's closed vocabulary is that no such component exists.
 */
export function useMobileRuntime() {
  const runtime = useMobileRuntimeContext();

  return {
    /** True from the first render inside the shell, whatever the bridge did. */
    isInstalledShell: runtime.isInstalledShell,
    /** Which browser capabilities the installed shell removes. */
    features: runtime.features,
    state: runtime.state,
    /** What the shell says it can do; null until negotiation completes. */
    capabilities: runtime.handshake?.capabilities ?? null,
    permission: runtime.handshake?.permission ?? null,
    platform: runtime.handshake?.platform ?? null,
  } as const;
}
