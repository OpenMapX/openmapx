const DEFAULT_MAX_ENTRIES = 256;

/**
 * Small bounded cache keyed by string and scoped to the active constructor
 * reference (e.g. `Intl.DateTimeFormat`) so tests that temporarily replace
 * `Intl.*` with a stub never observe stale instances from the real constructor.
 * Callers only store successfully constructed values — never cache errors.
 */
export interface BoundedIntlCache<T, Ctor> {
  get(ctor: Ctor, key: string): T | undefined;
  set(ctor: Ctor, key: string, value: T): void;
  size(): number;
}

export function createBoundedIntlCache<T, Ctor>(
  maxEntries: number = DEFAULT_MAX_ENTRIES,
): BoundedIntlCache<T, Ctor> {
  let activeCtor: Ctor | undefined;
  const entries = new Map<string, T>();

  return {
    get(ctor, key) {
      if (ctor !== activeCtor) {
        entries.clear();
        activeCtor = ctor;
        return undefined;
      }
      const value = entries.get(key);
      if (value !== undefined && entries.size >= maxEntries) {
        // Promote hits to MRU only once the cache is full so normal hits pay zero Map mutations.
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(ctor, key, value) {
      if (ctor !== activeCtor) {
        entries.clear();
        activeCtor = ctor;
      }
      if (entries.has(key)) {
        entries.delete(key);
      } else if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, value);
    },
    size() {
      return entries.size;
    },
  };
}
