import { registerMapClickMode } from "@/integration-api/map/mapClickOwnership";

type MapClickMode = Parameters<typeof registerMapClickMode>[1];

/** `ext:<integration id>:<name>`, the integration's map id prefix plus a name. */
const INSTALLED_MODE_ID = /^ext:([^:]+):./;

/** Removers of the modes each installed integration registered and still holds. */
const removersByIntegration = new Map<string, Set<() => void>>();
/** Mounted slots per integration; the last one to go takes its modes along. */
const mountedSlots = new Map<string, number>();

/**
 * The SDK's `registerMapClickMode`. The id carries the integration's map id
 * prefix, so the host can remove the integration's modes when its slots
 * unmount, crash, or its code is disabled or replaced, even when the author
 * never calls the remover.
 */
export function registerInstalledMapClickMode(id: string, mode: MapClickMode): () => void {
  const integrationId = INSTALLED_MODE_ID.exec(id)?.[1];
  if (!integrationId) {
    throw new Error(`click mode "${id}" must start with "ext:<integration id>:"`);
  }
  const remove = registerMapClickMode(id, mode);
  let removers = removersByIntegration.get(integrationId);
  if (!removers) {
    removers = new Set();
    removersByIntegration.set(integrationId, removers);
  }
  const held = removers;
  const release = () => {
    held.delete(release);
    remove();
  };
  held.add(release);
  return release;
}

/** Removes every click mode the integration registered through the SDK. */
export function removeIntegrationMapClickModes(integrationId: string): void {
  const removers = removersByIntegration.get(integrationId);
  if (!removers) return;
  removersByIntegration.delete(integrationId);
  for (const release of removers) release();
}

/**
 * Called by each mounted slot. The returned function releases it; when the
 * integration's last slot is released, its click modes are removed. A slot
 * whose code changes releases before the new code mounts, so the new code's
 * modes are kept.
 */
export function holdIntegrationMapClickModes(integrationId: string): () => void {
  mountedSlots.set(integrationId, (mountedSlots.get(integrationId) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const remaining = (mountedSlots.get(integrationId) ?? 1) - 1;
    if (remaining > 0) {
      mountedSlots.set(integrationId, remaining);
      return;
    }
    mountedSlots.delete(integrationId);
    removeIntegrationMapClickModes(integrationId);
  };
}
