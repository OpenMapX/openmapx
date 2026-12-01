import type { WebIntegrationModule } from "@openmapx/web-sdk";
import type { ComponentType } from "react";
import { importInstalledModule } from "./importInstalledModule";
import type { SlotName } from "./slotContext";

/** `<apiBase>/api/integration-files/<id>/<digest>`; an empty base stays same-origin. */
export function integrationFilesBase(apiBase: string, id: string, digest: string): string {
  return `${apiBase.replace(/\/+$/, "")}/api/integration-files/${id}/${digest}`;
}

/**
 * One promise per URL for the life of the page: a module is evaluated once,
 * so its module-level state is one instance however many slots read it. A
 * rejection stays cached too; a failed bundle is retried only under a new
 * URL (a new digest) or after a reload.
 */
const modules = new Map<string, Promise<WebIntegrationModule>>();

export function loadInstalledModule(entryUrl: string): Promise<WebIntegrationModule> {
  let module = modules.get(entryUrl);
  if (!module) {
    module = importInstalledModule(entryUrl).then((namespace) => {
      const slots = (namespace as { default?: unknown } | null)?.default;
      if (typeof slots !== "object" || slots === null) {
        throw new Error(`${entryUrl}: the default export is not a slot map`);
      }
      return slots as WebIntegrationModule;
    });
    modules.set(entryUrl, module);
  }
  return module;
}

// biome-ignore lint/suspicious/noExplicitAny: a slot's props differ by slot; the caller knows which it renders.
type SlotComponent = ComponentType<any>;

/** `memo`, `forwardRef` and `lazy` return objects that React renders like components. */
const WRAPPED_COMPONENT_TYPES: ReadonlySet<symbol> = new Set([
  Symbol.for("react.memo"),
  Symbol.for("react.forward_ref"),
  Symbol.for("react.lazy"),
]);

export function slotComponent(module: WebIntegrationModule, slot: SlotName): SlotComponent | null {
  const component: unknown = module[slot];
  if (typeof component === "function") return component as SlotComponent;
  if (typeof component === "object" && component !== null) {
    const type = (component as { $$typeof?: unknown }).$$typeof;
    if (typeof type === "symbol" && WRAPPED_COMPONENT_TYPES.has(type)) {
      return component as SlotComponent;
    }
  }
  return null;
}

export function slotKey(id: string, digest: string | undefined, slot: SlotName): string {
  return `${id}@${digest ?? "built-in"}:${slot}`;
}

/**
 * Slots that crashed or failed to load, kept for the session so neither the
 * slot nor the panel store mounts them again. A new digest is a new key.
 */
const failedSlots = new Set<string>();

export function recordSlotFailure(key: string): void {
  failedSlots.add(key);
}

export function hasSlotFailed(key: string): boolean {
  return failedSlots.has(key);
}
