"use client";

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { nlpCloudScopeInput, STORAGE_KEYS, sessionOwner, useSession } from "@openmapx/core";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useAiSearchDisclosure } from "@/lib/integrationDisclosuresContext";
import { localStorageAdapter } from "@/lib/storage";

const KEY = STORAGE_KEYS.nlpCloudConsent.key;
const CHANGE = "nlp-cloud-consent-change";
// When the browser refuses writes, remember the choice only in this tab.
let temporary: { scope: string; allowed: boolean } | null = null;

export function getNlpConsent(scope: string): boolean | null {
  if (temporary?.scope === scope) return temporary.allowed;
  try {
    const value = JSON.parse(localStorageAdapter.getString(KEY) ?? "null");
    return value?.scope === scope && typeof value.allowed === "boolean" ? value.allowed : null;
  } catch {
    return null;
  }
}

export function setNlpConsent(allowed: boolean, scope: string): void {
  const choice = { scope, allowed };
  try {
    localStorageAdapter.setString(KEY, JSON.stringify(choice));
    temporary = null;
  } catch {
    temporary = choice;
    // A failed withdrawal must not leave the previous grant on disk.
    try {
      localStorageAdapter.remove(KEY);
    } catch {
      // Storage is unavailable.
    }
  }
  window.dispatchEvent(new Event(CHANGE));
}

function subscribe(listener: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key !== KEY && event.key !== null) return;
    temporary = null;
    listener();
  }
  window.addEventListener(CHANGE, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Both the preference and search read the current, fully disclosed offer. */
export function useNlpConsent() {
  const disclosure = useAiSearchDisclosure();
  const session = useSession();
  const owner = session.isPending ? undefined : sessionOwner(session);
  const scope = useMemo(() => {
    if (
      owner === undefined ||
      !disclosure?.cloudAvailable ||
      !disclosure.cloudActive ||
      (!owner && (disclosure.cloudRequiresSignIn || disclosure.cloudConsentRequired)) ||
      disclosure.cloudProcessors.length === 0 ||
      disclosure.cloudProcessors.some((processor) => !processor.name.trim())
    )
      return null;
    return bytesToHex(sha256(new TextEncoder().encode(nlpCloudScopeInput(owner, disclosure))));
  }, [owner, disclosure]);
  const choice = useSyncExternalStore(
    subscribe,
    () => (scope ? getNlpConsent(scope) : null),
    () => null,
  );
  // An older dialog can outlive a policy refresh or a choice in another tab.
  const currentScope = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentScope.current = scope;
    return () => {
      currentScope.current = null;
    };
  }, [scope]);
  function save(allowed: boolean) {
    if (!scope || currentScope.current !== scope || getNlpConsent(scope) !== choice) return false;
    setNlpConsent(allowed, scope);
    return true;
  }
  return {
    scope,
    choice,
    save,
    providers: disclosure?.cloudProcessors.map((processor) => processor.name) ?? [],
    requiresConsent: disclosure?.cloudConsentRequired,
  };
}
