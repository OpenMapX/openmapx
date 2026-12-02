"use client";

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import {
  type ComponentType,
  type LazyExoticComponent,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useOptionalEnv } from "@/integration-api/runtime/EnvProvider";
import { useIntegrationMessagesSettled } from "./IntegrationMessagesProvider";
import { integrationFilesBase, loadInstalledModule, slotComponent } from "./installedModules";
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
 * One lazy component per slot key for the page, so a metadata refresh that
 * hands the host new integration objects does not remount anything, while a
 * new digest is a new key and therefore a new mount.
 */
const lazySlots = new Map<string, LazyExoticComponent<AnyComponent>>();

function lazySlot(
  key: string,
  load: () => Promise<{ default: AnyComponent }>,
  isCurrent: () => boolean,
): LazyExoticComponent<AnyComponent> {
  let component = lazySlots.get(key);
  if (!component) {
    component = lazy(() =>
      load().catch((error: unknown) => {
        // The file route answers 404 for every digest but the current one. Once
        // the registry moved on, that is no crash: render nothing until the new
        // digest remounts the slot, and keep React from reporting it.
        if (isCurrent()) throw error;
        lazySlots.delete(key);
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

  const registryDigest = useIntegrationRegistry().get(id)?.files?.digest;
  const currentDigest = useRef(registryDigest);
  useLayoutEffect(() => {
    currentDigest.current = registryDigest;
  });
  const isCurrent = useCallback(() => currentDigest.current === digest, [digest]);

  const context = useMemo(() => ({ integrationId: id, slot, filesBase }), [id, slot, filesBase]);
  // A component never renders before its strings, so it never shows raw keys.
  const messagesSettled = useIntegrationMessagesSettled(id);

  if (!hasSlotCode(integration) || hasSlotFailed(key) || !messagesSettled) return null;

  const load =
    webEntry !== undefined && filesBase !== null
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
  const Slot = lazySlot(key, load, isCurrent);

  return (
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
}
