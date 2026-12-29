import { type BrowserStorageKey, STORAGE_KEYS } from "@openmapx/core/storage-keys";
import type { MangroveSignerStorageKeys } from "@openmapx/mangrove-react";

/** The sessionStorage keys the Mangrove signer keeps its tab state under. */
export const MANGROVE_SIGNER_STORAGE_KEYS: MangroveSignerStorageKeys = {
  session: STORAGE_KEYS.mangroveSignerSession.key,
  pendingLogin: STORAGE_KEYS.mangrovePendingLogin.key,
  mode: STORAGE_KEYS.mangroveMode.key,
};

const SIGN_OUT_WEB_STORAGE_KEYS: readonly BrowserStorageKey[] = Object.values(STORAGE_KEYS).filter(
  (entry: BrowserStorageKey) => !entry.survivesSignOut && entry.storage !== "indexedDb",
);

function clearArea(area: "sessionStorage" | "localStorage"): void {
  if (typeof window === "undefined") return;
  for (const entry of SIGN_OUT_WEB_STORAGE_KEYS) {
    if (entry.storage !== area) continue;
    try {
      window[area].removeItem(entry.key);
    } catch {
      /* An unavailable storage area holds nothing to remove. */
    }
  }
}

/** Replacing or losing sight of a session invalidates this tab's signer and draft. */
export function clearSignOutSessionStorage(): void {
  clearArea("sessionStorage");
}

/** Only a confirmed sign-out should also stop offline saves in other tabs. */
export function clearSignOutWebStorage(): void {
  clearSignOutSessionStorage();
  clearArea("localStorage");
}
