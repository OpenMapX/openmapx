import type { StorageAdapter } from "@openmapx/core";

export const localStorageAdapter: StorageAdapter = {
  getString: (key) => {
    try {
      return typeof window !== "undefined" ? window.localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  },
  // Durable writes must report refusal to the caller.
  setString: (key, value) => {
    if (typeof window !== "undefined") localStorage.setItem(key, value);
  },
  remove: (key) => {
    if (typeof window !== "undefined") localStorage.removeItem(key);
  },
};
