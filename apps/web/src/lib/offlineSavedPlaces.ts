"use client";

import { STORAGE_KEYS } from "@openmapx/core/storage-keys";
import { useSyncExternalStore } from "react";
import { localStorageAdapter } from "./storage";

const preferenceKey = STORAGE_KEYS.offlineSavedPlaces.key;
const changeEvent = "openmapx:offline-saved-places-change";

export function isOfflineSavedPlacesEnabled() {
  return localStorageAdapter.getString(preferenceKey) === "true";
}

export function setOfflineSavedPlacesEnabled(enabled: boolean) {
  if (enabled) localStorageAdapter.setString(preferenceKey, "true");
  else localStorageAdapter.remove(preferenceKey);
  window.dispatchEvent(new Event(changeEvent));
}

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === preferenceKey) listener();
  };
  window.addEventListener(changeEvent, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(changeEvent, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useOfflineSavedPlacesEnabled() {
  return useSyncExternalStore(subscribe, isOfflineSavedPlacesEnabled, () => false);
}
