import type { SlotName } from "./slotContext";

export function slotKey(id: string, digest: string | undefined, slot: SlotName): string {
  return `${id}@${digest ?? "built-in"}:${slot}`;
}

/**
 * Slots that crashed or failed to load, kept for the session so neither the
 * slot nor the panel store mounts them again. A new digest is a new key. Kept
 * apart from the module loader so the SDK's panel controls can read it without
 * reaching the shared-module registry.
 */
const failedSlots = new Set<string>();

export function recordSlotFailure(key: string): void {
  failedSlots.add(key);
}

export function hasSlotFailed(key: string): boolean {
  return failedSlots.has(key);
}
