"use client";

import { resolveOverlayOwners } from "@openmapx/core";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import {
  type ComponentType,
  type LazyExoticComponent,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useOptionalEnv } from "@/integration-api/runtime/EnvProvider";
import { useIntegrationMessagesSettled } from "./IntegrationMessagesProvider";
import { loadInstalledModule, slotComponent } from "./installedModules";
import { integrationFilesBase } from "./integrationFiles";
import { holdIntegrationMapClickModes, rankIntegrationMapClickModes } from "./mapClickModeScope";
import { SlotErrorBoundary } from "./SlotErrorBoundary";
import { IntegrationSlotContext, type SlotName } from "./slotContext";
import { hasSlotFailed, slotKey } from "./slotFailures";

// biome-ignore lint/suspicious/noExplicitAny: a slot's props differ by slot; the host knows which it renders.
type AnyComponent = ComponentType<any>;

const Nothing: AnyComponent = () => null;

/**
 * True when the slot has code to mount: an installed web entry, or a built-in's
 * own module. An installed integration whose manifest declares a slot but which
 * ships no web entry mounts nothing.
 */
export function hasSlotCode(integration: IntegrationMetadata): boolean {
  return Boolean(integration.files?.webEntry) || integration.isBuiltIn !== false;
}

/**
 * Integrations that lost their overlay id to another owner. They mount no
 * layer, legend or panel and get no selector entry or command, so they can
 * neither draw over the owner nor replace its overlay store.
 */
export function useIgnoredOverlayOwners(): ReadonlySet<string> {
  const registry = useIntegrationRegistry();
  return useMemo(() => resolveOverlayOwners(registry.getAll()).ignored, [registry]);
}

/**
 * One lazy component per slot key for the page, so a metadata refresh that
 * hands the host new integration objects does not remount anything, while a
 * new digest is a new key and therefore a new mount.
 */
const lazySlots = new Map<string, LazyExoticComponent<AnyComponent>>();

type SlotLoad = () => Promise<{ default: AnyComponent }>;

/**
 * One load per slot key for the page, shared by the early start while the
 * slot waits for its messages and by the lazy component that renders it.
 */
const slotLoads = new Map<string, Promise<{ default: AnyComponent }>>();

function loadSlot(key: string, load: SlotLoad): Promise<{ default: AnyComponent }> {
  let pending = slotLoads.get(key);
  if (!pending) {
    pending = load();
    slotLoads.set(key, pending);
  }
  return pending;
}

function lazySlot(
  key: string,
  load: SlotLoad,
  isCurrent: () => boolean,
): LazyExoticComponent<AnyComponent> {
  let component = lazySlots.get(key);
  if (!component) {
    component = lazy(() =>
      loadSlot(key, load).catch((error: unknown) => {
        // The file route answers 404 for every digest but the current one. Once
        // the registry moved on, that is no crash: render nothing until the new
        // digest remounts the slot, and keep React from reporting it.
        if (isCurrent()) throw error;
        lazySlots.delete(key);
        slotLoads.delete(key);
        return { default: Nothing };
      }),
    );
    lazySlots.set(key, component);
  }
  return component;
}

/**
 * The slot is already a `lazy` component, and React refuses a lazy component
 * that resolves to another one, so an author's own `lazy` is rendered from a
 * plain function instead.
 */
function asLazyResult(component: AnyComponent): AnyComponent {
  if ((component as { $$typeof?: unknown }).$$typeof !== Symbol.for("react.lazy")) {
    return component;
  }
  const Inner = component;
  return (props) => <Inner {...props} />;
}

function builtInComponent(
  id: string,
  slot: SlotName,
  module: Record<string, unknown>,
): AnyComponent {
  // A built-in module may name its component instead of exporting it as default.
  const component =
    module.default ?? Object.values(module).find((value) => typeof value === "function");
  if (typeof component !== "function") throw new Error(`${id}: no ${slot} component`);
  return component as AnyComponent;
}

export function IntegrationSlot({
  integration,
  slot,
  loadBuiltIn,
  componentProps,
  onFailed,
}: {
  integration: IntegrationMetadata;
  slot: SlotName;
  loadBuiltIn: () => Promise<{ default: AnyComponent }>;
  componentProps?: Record<string, unknown>;
  /** Called once when this slot is removed after a failure. */
  onFailed?: () => void;
}): ReactNode {
  const { id, files } = integration;
  const digest = files?.digest;
  const webEntry = files?.webEntry;
  const key = slotKey(id, digest, slot);

  const apiBase = useOptionalEnv()?.apiUrl ?? "";
  const filesBase = digest === undefined ? null : integrationFilesBase(apiBase, id, digest);

  const registry = useIntegrationRegistry();
  const registryDigest = registry.get(id)?.files?.digest;
  const registryPosition = registry.getAll().findIndex((known) => known.id === id);
  useLayoutEffect(() => {
    rankIntegrationMapClickModes(id, registryPosition);
  }, [id, registryPosition]);
  const currentDigest = useRef(registryDigest);
  useLayoutEffect(() => {
    currentDigest.current = registryDigest;
  });
  const isCurrent = useCallback(() => currentDigest.current === digest, [digest]);

  const context = useMemo(() => ({ integrationId: id, slot, filesBase }), [id, slot, filesBase]);
  // A component waits for its message requests to settle; after a failure it
  // renders, and its strings arrive when a retry succeeds.
  const messagesSettled = useIntegrationMessagesSettled(id);

  const installedCode = webEntry !== undefined && filesBase !== null;
  const load: SlotLoad = installedCode
    ? () =>
        loadInstalledModule(`${filesBase}/${webEntry}`).then((module) => {
          const component = slotComponent(module, slot);
          if (!component) throw new Error(`${id}: no ${slot} component`);
          return { default: asLazyResult(component) };
        })
    : () =>
        loadBuiltIn().then((module) => ({
          default: builtInComponent(id, slot, module as Record<string, unknown>),
        }));
  const canMount = hasSlotCode(integration) && !hasSlotFailed(key);
  const loadRef = useRef(load);
  useLayoutEffect(() => {
    loadRef.current = load;
  });

  // The code loads while the messages do, rather than after them. A failure
  // is reported once the slot renders and the lazy component reads it.
  useEffect(() => {
    if (canMount && !messagesSettled) loadSlot(key, loadRef.current).catch(() => {});
  }, [canMount, messagesSettled, key]);

  if (!canMount) return null;

  const Slot = messagesSettled ? lazySlot(key, load, isCurrent) : null;

  const content = Slot && (
    <IntegrationSlotContext.Provider value={context}>
      <SlotErrorBoundary
        key={key}
        integrationId={id}
        slot={slot}
        failureKey={key}
        isCurrent={isCurrent}
        onFailed={onFailed}
      >
        <Suspense fallback={null}>
          <Slot {...componentProps} />
        </Suspense>
      </SlotErrorBoundary>
    </IntegrationSlotContext.Provider>
  );

  // Built-in code registers its click modes through the host's own function,
  // which needs no mounted slot, so it mounts without waiting for a hold.
  if (!installedCode) return content;

  return (
    <ClickModeHold key={key} integrationId={id}>
      {content}
    </ClickModeHold>
  );
}

/**
 * Click modes installed code registered go with its integration's last mounted
 * slot, also when a new digest replaces it: keyed by the slot key, the old
 * hold releases before the new code mounts. The content renders only once the
 * hold is in place, so a component whose code was already loaded may register
 * during render or in a layout effect, not only in a passive effect. The state
 * update in the layout effect is applied before the browser paints.
 */
function ClickModeHold({
  integrationId,
  children,
}: {
  integrationId: string;
  children: ReactNode;
}): ReactNode {
  const [held, setHeld] = useState(false);
  useLayoutEffect(() => {
    const release = holdIntegrationMapClickModes(integrationId);
    setHeld(true);
    return release;
  }, [integrationId]);
  return held ? children : null;
}
