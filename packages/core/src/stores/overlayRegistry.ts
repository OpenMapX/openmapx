import { coreLog } from "../diagnostics/coreLog";
import type { LoadedIntegrationMeta } from "../types/integrationMeta";
import {
  createPlaceholderOverlayStore,
  getRegisteredOverlayStore,
  notifyOverlayChangeListeners,
  type OverlayStoreBase,
  runInOverlayTransaction,
} from "./createOverlayStore";

export type OverlayId = string;

export interface OverlayEntry {
  id: OverlayId;
  serviceId?: string;
  getState: () => OverlayStoreBase;
  useActive: () => boolean;
  excludes: OverlayId[];
}

type StoreHook = {
  getState: () => OverlayStoreBase;
  <T>(selector: (s: OverlayStoreBase) => T): T;
};

/**
 * The overlay an integration's layer, legend, selector entry and store belong
 * to: the manifest's `frontend.overlay.id`, otherwise the integration id.
 * Providers that back one overlay (every street-level imagery source) declare
 * the same id.
 */
export function overlayIdOf(integration: {
  id: string;
  frontend?: { overlay?: { id?: string } };
}): string {
  return integration.frontend?.overlay?.id ?? integration.id;
}

/** True for an enabled integration that renders anything for its overlay. */
function claimsOverlay(integration: LoadedIntegrationMeta): boolean {
  const frontend = integration.frontend;
  return Boolean(
    integration.enabled &&
      frontend &&
      (frontend.mapLayer || frontend.legend || frontend.layerSelector || frontend.overlay),
  );
}

/** Built-ins first, each group in registry order. */
function builtInsFirst(integrations: LoadedIntegrationMeta[]): LoadedIntegrationMeta[] {
  return [
    ...integrations.filter((integration) => integration.isBuiltIn !== false),
    ...integrations.filter((integration) => integration.isBuiltIn === false),
  ];
}

export interface OverlayOwners {
  /** Overlay id → the integration that owns it. */
  owners: ReadonlyMap<string, LoadedIntegrationMeta>;
  /** Integration ids that lost their overlay id to an earlier claimant. */
  ignored: ReadonlySet<string>;
}

interface OverlayConflict {
  overlayId: string;
  owner: string;
  ignored: string;
}

function resolveOwners(integrations: LoadedIntegrationMeta[]): OverlayOwners & {
  conflicts: OverlayConflict[];
} {
  const owners = new Map<string, LoadedIntegrationMeta>();
  const ignored = new Set<string>();
  const conflicts: OverlayConflict[] = [];
  for (const integration of builtInsFirst(integrations)) {
    if (!claimsOverlay(integration)) continue;
    const overlayId = overlayIdOf(integration);
    const owner = owners.get(overlayId);
    if (!owner) {
      owners.set(overlayId, integration);
      continue;
    }
    // Sibling providers can intentionally mount one shared layer and legend.
    const shared = integration.frontend?.sharedMapLayer;
    if (shared && shared === owner.frontend?.sharedMapLayer) continue;
    ignored.add(integration.id);
    conflicts.push({ overlayId, owner: owner.id, ignored: integration.id });
  }
  return { owners, ignored, conflicts };
}

/**
 * Which integration owns each overlay id. A built-in keeps its id against any
 * installed claimant, otherwise the first claimant in registry order does; a
 * later claimant that shares the owner's `sharedMapLayer` is a sibling, any
 * other is ignored and mounts nothing.
 */
export function resolveOverlayOwners(integrations: LoadedIntegrationMeta[]): OverlayOwners {
  const { owners, ignored } = resolveOwners(integrations);
  return { owners, ignored };
}

/** The conflicts logged by the last initialisation, so a refresh does not repeat them. */
let loggedConflicts = new Set<string>();

const overlayEntries: OverlayEntry[] = [];

/** Read-only view of the registry. */
export const OVERLAY_REGISTRY: readonly OverlayEntry[] = overlayEntries;

let overlayRegistryInitialized = false;

/**
 * Whether the registry has been populated at least once. Until then a
 * synchronous read sees an empty list and cannot tell "this deployment has no
 * overlays" from "integration metadata is still loading" — anything acting on
 * overlay ids at startup (deep links, contextual automation) must wait for
 * this to flip instead of treating emptiness as an answer.
 */
export function isOverlayRegistryInitialized(): boolean {
  return overlayRegistryInitialized;
}

/** Register a new overlay entry at runtime (used by integration framework). */
export function registerOverlayEntry(entry: OverlayEntry): void {
  if (overlayEntries.some((e) => e.id === entry.id)) return;
  overlayEntries.push(entry);
  overlayRegistryInitialized = true;
  notifyOverlayChangeListeners();
}

/**
 * Initialize the overlay registry from integration manifest data.
 * Called by IntegrationProvider after fetching integration metadata.
 * Reads exclusion rules and serviceId from manifests, wires to store hooks
 * that have been dynamically registered via createOverlayStore({ overlayId }).
 */
export function initOverlayRegistry(integrations: LoadedIntegrationMeta[]): void {
  // A conflict is reported, never thrown: this runs inside an effect, where a
  // throw would take the whole app down for one misdeclared extension.
  const { ignored, conflicts } = resolveOwners(integrations);
  const logged = new Set<string>();
  for (const conflict of conflicts) {
    const message = `[overlay] ${conflict.overlayId} is already owned by ${conflict.owner}; ${conflict.ignored} is ignored`;
    logged.add(message);
    if (!loggedConflicts.has(message)) coreLog.error(message);
  }
  loggedConflicts = logged;

  // Clear any existing entries to avoid duplicates on re-init
  overlayEntries.length = 0;
  const registeredOverlayIds = new Set<string>();

  for (const integration of builtInsFirst(integrations)) {
    if (!integration.enabled || ignored.has(integration.id)) continue;
    if (!integration.frontend?.overlay) continue;

    const overlayId = overlayIdOf(integration);
    // Keep the first enabled overlay's metadata, as the rendering hosts do.
    if (registeredOverlayIds.has(overlayId)) continue;
    registeredOverlayIds.add(overlayId);
    let storeHook = getRegisteredOverlayStore(overlayId) as StoreHook | undefined;

    // Stand in for integrations whose store hasn't been registered yet: simple
    // overlays with just a manifest never register one, and lazily loaded
    // modules register theirs later — at which point the real store adopts
    // whatever state the stand-in accumulated.
    if (!storeHook) {
      storeHook = createPlaceholderOverlayStore(overlayId) as unknown as StoreHook;
    }

    const overlay = integration.frontend.overlay as {
      excludes?: string[];
      minZoom?: number;
    };

    // Use dynamic lookup so that when the real store (from a lazy-loaded
    // map-layer.tsx) overwrites the auto-created store in the registry,
    // getState/useActive always reference the current store instance.
    const oid = overlayId;
    overlayEntries.push({
      id: oid,
      serviceId: integration.id,
      getState: () => {
        const current = getRegisteredOverlayStore(oid) as StoreHook | undefined;
        return current
          ? current.getState()
          : {
              panelOpen: false,
              layerVisible: false,
              userRevision: 0,
              openPanel: () => {},
              closePanel: () => {},
              setLayerVisible: () => {},
            };
      },
      useActive: () => {
        const current = getRegisteredOverlayStore(oid) as StoreHook | undefined;
        if (!current) return false;
        return current((s: OverlayStoreBase) => s.panelOpen && s.layerVisible);
      },
      excludes: overlay.excludes ?? [],
    });
  }

  overlayRegistryInitialized = true;
  notifyOverlayChangeListeners();
}

export function getOverlayEntry(id: OverlayId): OverlayEntry | undefined {
  return overlayEntries.find((entry) => entry.id === id);
}

export function closeExclusionPeers(overlayId: OverlayId): void {
  const entry = getOverlayEntry(overlayId);
  if (!entry) return;

  for (const peerId of entry.excludes) {
    const peer = getOverlayEntry(peerId);
    if (peer) {
      const state = peer.getState();
      if (state.panelOpen) state.closePanel();
    }
  }
}

export function isOverlayActive(overlayId: OverlayId): boolean {
  const entry = getOverlayEntry(overlayId);
  if (!entry) return false;
  const state = entry.getState();
  return state.panelOpen && state.layerVisible;
}

/**
 * Who made a change through runOverlayTransaction/toggleOverlay. Every
 * production call site must supply one, so it's always possible to tell
 * contextual automation's own writes apart from a change nothing but the
 * user (or an unrelated system transition) could have made — the distinction
 * restoreOverlaySnapshot depends on to know when a user choice must win.
 */
export type OverlayChangeOrigin =
  | { kind: "user" }
  | { kind: "automation"; owner: string }
  | { kind: "system"; reason: string };

export interface OverlaySnapshotEntry {
  id: OverlayId;
  panelOpen: boolean;
  layerVisible: boolean;
  userRevision: number;
}

export interface OverlayTransactionRecord {
  /** Monotonic across every transaction, regardless of which overlay(s) it touched. */
  revision: number;
  origin: OverlayChangeOrigin;
  targetId: OverlayId;
  before: OverlaySnapshotEntry[];
  after: OverlaySnapshotEntry[];
}

let overlayTransactionRevision = 0;

function snapshotOverlay(id: OverlayId): OverlaySnapshotEntry | undefined {
  const entry = getOverlayEntry(id);
  if (!entry) return undefined;
  const state = entry.getState();
  return {
    id,
    panelOpen: state.panelOpen,
    layerVisible: state.layerVisible,
    userRevision: state.userRevision,
  };
}

/**
 * The full set of overlays a transaction on `overlayId` can touch: the
 * overlay itself plus every overlay it excludes. Opening it closes those
 * peers, so any snapshot/restore around the change has to cover all of them,
 * not just the target — otherwise a displaced peer is captured incompletely
 * (or not at all) and can never be restored.
 */
export function overlayTransactionClosure(overlayId: OverlayId): OverlayId[] {
  const entry = getOverlayEntry(overlayId);
  if (!entry) return [overlayId];
  return [overlayId, ...entry.excludes];
}

/**
 * Applies a desired panelOpen/layerVisible state to `overlayId` through the
 * public store actions (openPanel/closePanel/setLayerVisible — the same ones
 * every direct caller uses), while recording a single before/after snapshot
 * of the full exclusion closure — including any peer it closes along the way,
 * which a caller applying the actions itself one at a time would never think
 * to capture together.
 *
 * Only an "automation" origin suppresses the userRevision bump (via
 * runInOverlayTransaction) on every write this touches. A "user" or "system"
 * origin applies the exact same writes WITHOUT suppression, so each one bumps
 * userRevision exactly like the direct call it's standing in for would —
 * critical for e.g. the layer selector's toggleOverlay: a user turning an
 * auto-enabled overlay off has to read as user intent (bumped revision) so a
 * later contextual restore knows not to turn it back on.
 */
export function runOverlayTransaction(
  overlayId: OverlayId,
  desired: { panelOpen: boolean; layerVisible?: boolean },
  origin: OverlayChangeOrigin,
): OverlayTransactionRecord | undefined {
  const entry = getOverlayEntry(overlayId);
  if (!entry) return undefined;

  const closureIds = overlayTransactionClosure(overlayId);
  const before = closureIds
    .map(snapshotOverlay)
    .filter((snap): snap is OverlaySnapshotEntry => Boolean(snap));

  const apply = () => {
    if (desired.panelOpen) {
      closeExclusionPeers(overlayId);
      entry.getState().openPanel();
      if (desired.layerVisible === false) entry.getState().setLayerVisible(false);
    } else {
      entry.getState().closePanel();
    }
  };

  if (origin.kind === "automation") {
    runInOverlayTransaction(apply);
  } else {
    apply();
  }

  const after = closureIds
    .map(snapshotOverlay)
    .filter((snap): snap is OverlaySnapshotEntry => Boolean(snap));

  overlayTransactionRevision += 1;
  return { revision: overlayTransactionRevision, origin, targetId: overlayId, before, after };
}

/**
 * Visibility-only counterpart to runOverlayTransaction, for controls (legend
 * checkboxes, Pegman, the street-level coverage switch) that must leave
 * panelOpen untouched — runOverlayTransaction's apply path always resolves to
 * either "open, closing exclusion peers" or "close", neither of which fits a
 * layer-visible flip with the panel left exactly as it was. It deliberately
 * does NOT call closeExclusionPeers: useOverlayExclusion already reacts to
 * layerVisible turning true and closes peers itself, so doing it here too
 * would double-handle the same peer closure. Records use the same
 * before/after closure shape as runOverlayTransaction purely for uniformity —
 * only the target's own entry actually changes.
 */
export function setOverlayLayerVisible(
  overlayId: OverlayId,
  visible: boolean,
  origin: OverlayChangeOrigin,
): OverlayTransactionRecord | undefined {
  const entry = getOverlayEntry(overlayId);
  if (!entry) return undefined;

  const closureIds = overlayTransactionClosure(overlayId);
  const before = closureIds
    .map(snapshotOverlay)
    .filter((snap): snap is OverlaySnapshotEntry => Boolean(snap));

  const apply = () => entry.getState().setLayerVisible(visible);

  if (origin.kind === "automation") {
    runInOverlayTransaction(apply);
  } else {
    apply();
  }

  const after = closureIds
    .map(snapshotOverlay)
    .filter((snap): snap is OverlaySnapshotEntry => Boolean(snap));

  overlayTransactionRevision += 1;
  return { revision: overlayTransactionRevision, origin, targetId: overlayId, before, after };
}

/**
 * Restores each captured entry's panelOpen/layerVisible through the public
 * store actions, but only for entries whose userRevision is still exactly
 * what it was when the snapshot was taken. A changed userRevision means a
 * direct (user/external) write landed on that overlay after the snapshot —
 * including one that happened to set the same value the snapshot already
 * had — and per the "a manual change always wins" rule, that write is never
 * overridden by an automation restore, so it's skipped rather than reapplied.
 */
export function restoreOverlaySnapshot(entries: OverlaySnapshotEntry[]): void {
  runInOverlayTransaction(() => {
    for (const snapshot of entries) {
      const entry = getOverlayEntry(snapshot.id);
      if (!entry) continue;
      const state = entry.getState();
      if (state.userRevision !== snapshot.userRevision) continue;
      if (snapshot.panelOpen) {
        state.openPanel();
        if (!snapshot.layerVisible) state.setLayerVisible(false);
      } else {
        state.closePanel();
      }
    }
  });
}

export function toggleOverlay(
  overlayId: OverlayId,
  origin: OverlayChangeOrigin,
): OverlayTransactionRecord | undefined {
  const entry = getOverlayEntry(overlayId);
  if (!entry) return undefined;
  const wasOpen = entry.getState().panelOpen;
  return runOverlayTransaction(overlayId, { panelOpen: !wasOpen }, origin);
}
