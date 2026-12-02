import {
  configureMapClickModeOrder,
  registerMapClickMode,
} from "@/integration-api/map/mapClickOwnership";

type MapClickMode = Parameters<typeof registerMapClickMode>[1];

/** `ext:<integration id>:<name>`, the integration's map id prefix plus a name. */
const INSTALLED_MODE_ID = /^ext:([^:]+):./;

/** Removers of the modes each installed integration registered and still holds. */
const removersByIntegration = new Map<string, Set<() => void>>();
/** Mounted slots per integration; the last one to go takes its modes along. */
const mountedSlots = new Map<string, number>();
/** Each integration's position in the registry, which orders its modes. */
const registryPositions = new Map<string, number>();

// Host modes come first, in the order they were registered; installed
// integrations' modes follow in registry order, whichever bundle loaded first.
configureMapClickModeOrder((id) => {
  const integrationId = INSTALLED_MODE_ID.exec(id)?.[1];
  if (!integrationId) return -1;
  return registryPositions.get(integrationId) ?? Number.MAX_SAFE_INTEGER;
});

/**
 * The SDK's `registerMapClickMode`. The id carries the integration's map id
 * prefix, so the host can remove the integration's modes when its slots
 * unmount, crash, or its code is disabled or replaced, even when the author
 * never calls the remover. A mode is accepted only while a slot of the named
 * integration is mounted, so that removal always has a slot to follow: one
 * registered at module scope, after the last slot went, or under the prefix
 * of an integration with nothing mounted is refused.
 */
export function registerInstalledMapClickMode(id: string, mode: MapClickMode): () => void {
  const integrationId = INSTALLED_MODE_ID.exec(id)?.[1];
  if (!integrationId) {
    throw new Error(`click mode "${id}" must start with "ext:<integration id>:"`);
  }
  if (!mountedSlots.has(integrationId)) {
    throw new Error(`click mode "${id}" registered while no slot of ${integrationId} is mounted`);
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

/** Records the integration's position in the registry for the order of its modes. */
export function rankIntegrationMapClickModes(integrationId: string, position: number): void {
  registryPositions.set(integrationId, position);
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
