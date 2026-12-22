import { getStorage, STORAGE_KEYS, useSettingsStore } from "@openmapx/core";
import { type CarDestination, carDestinationSchema } from "@openmapx/core/navigation";
import { create } from "zustand";

const STORAGE_KEY = STORAGE_KEYS.recentSearches.key;
const SETTING_KEY = STORAGE_KEYS.searchHistoryEnabled.key;
const DESTINATIONS_KEY = STORAGE_KEYS.recentDestinations.key;
const OWNER_KEY = STORAGE_KEYS.recentDestinationsAccount.key;
const MAX_ENTRIES = 10;

// A pending or offline lookup may use search, but cannot read or persist history.
let activeOwner: string | undefined;

function ownsHistory() {
  return activeOwner !== undefined && getStorage().getString(OWNER_KEY) === activeOwner;
}

function optedIn() {
  // Storage events can arrive after a selection or a car display update.
  return getStorage().getString(SETTING_KEY) === "true";
}

function removeHistory() {
  const storage = getStorage();
  storage.remove(STORAGE_KEY);
  storage.remove(DESTINATIONS_KEY);
  storage.remove(OWNER_KEY);
}

function mayRecord(history: RecentSearchState) {
  if (!useSettingsStore.getState().searchHistoryEnabled) return false;
  if (!optedIn()) {
    history.clear();
    return false;
  }
  if (activeOwner === undefined || ownsHistory()) return true;
  // Another tab cleared history or switched accounts before its storage event.
  // Drop both in-memory lists before appending anything to a new history.
  history.hydrate();
  return getStorage().getString(OWNER_KEY) === null;
}

/** Bind the owner only when recording history. Never claim another tab's data. */
function saveHistory(key: string, values: unknown[]) {
  if (activeOwner === undefined || !optedIn()) return;
  const storage = getStorage();
  try {
    if (storage.getString(OWNER_KEY) === null) {
      removeHistory();
      storage.setString(OWNER_KEY, activeOwner);
    }
    if (ownsHistory()) storage.setString(key, JSON.stringify(values));
  } catch {
    // Refused storage leaves this selection in memory only.
  }
}

function normalize(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const query = value.trim();
    const key = query.toLocaleLowerCase();
    if (!query || seen.has(key)) continue;
    seen.add(key);
    entries.push(query);
    if (entries.length === MAX_ENTRIES) break;
  }
  return entries;
}

function readEntries(): string[] {
  const raw = getStorage().getString(STORAGE_KEY);
  if (!raw) return [];
  try {
    return normalize(JSON.parse(raw));
  } catch {
    return [];
  }
}

interface RecentSearchState {
  entries: string[];
  destinations: CarDestination[];
  addDestination: (input: unknown) => void;
  add: (query: string) => void;
  clear: () => void;
  /** Re-read saved queries after the browser storage adapter is configured. */
  hydrate: () => void;
}

export const useRecentSearchStore = create<RecentSearchState>((set, get) => ({
  entries: [],
  destinations: [],
  addDestination: (input) => {
    if (!mayRecord(get())) return;
    const parsed = carDestinationSchema.safeParse(input);
    if (!parsed.success) return;
    const destinations = [
      parsed.data,
      ...get().destinations.filter((p) => p.id !== parsed.data.id),
    ].slice(0, 20);
    saveHistory(DESTINATIONS_KEY, destinations);
    set({ destinations });
  },
  add: (query) => {
    if (!mayRecord(get())) return;
    const entries = normalize([query, ...get().entries]);
    if (!entries.length) return;
    saveHistory(STORAGE_KEY, entries);
    set({ entries });
  },
  clear: () => {
    try {
      if (ownsHistory() || !optedIn()) removeHistory();
    } catch {
      // Clear visible history even if access to browser storage was revoked.
    }
    set({ entries: [], destinations: [] });
  },
  hydrate: () => {
    if (!optedIn()) {
      get().clear();
      return;
    }
    if (!useSettingsStore.getState().searchHistoryEnabled || !ownsHistory()) {
      set({ entries: [], destinations: [] });
      return;
    }
    let destinations: CarDestination[] = [];
    try {
      const parsed: unknown = JSON.parse(getStorage().getString(DESTINATIONS_KEY) ?? "[]");
      if (Array.isArray(parsed))
        destinations = parsed
          .flatMap((p) => {
            const result = carDestinationSchema.safeParse(p);
            return result.success ? [result.data] : [];
          })
          .slice(0, 20);
    } catch {}
    set({ entries: readEntries(), destinations });
  },
}));

useSettingsStore.subscribe((state, previous) => {
  if (!state.searchHistoryEnabled && previous.searchHistoryEnabled) {
    useRecentSearchStore.getState().clear();
  }
});

/** Keep an already-open tab in sync when another tab changes local history. */
export function subscribeRecentSearchStorage(): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key !== null &&
      ![
        SETTING_KEY,
        STORAGE_KEY,
        DESTINATIONS_KEY,
        OWNER_KEY,
        STORAGE_KEYS.rememberMapView.key,
      ].includes(event.key)
    )
      return;
    useSettingsStore.getState().hydrate();
    useRecentSearchStore.getState().hydrate();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** Bind text and coordinate history together before releasing the next view. */
export function scopeRecentHistory(account: string | null | undefined) {
  activeOwner = account === undefined ? undefined : JSON.stringify(account);
  if (activeOwner !== undefined && optedIn() && !ownsHistory()) {
    try {
      removeHistory();
    } catch {
      // A refused cleanup must never reassign the previous owner's records.
      activeOwner = undefined;
    }
  }
  useRecentSearchStore.getState().hydrate();
}

export function scopeRecentDestinations(account: string | null) {
  return optedIn() && activeOwner === JSON.stringify(account) && ownsHistory()
    ? useRecentSearchStore.getState().destinations
    : [];
}
