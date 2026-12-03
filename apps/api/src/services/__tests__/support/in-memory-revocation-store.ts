/**
 * For tests without a database: the revocation snapshot in memory, with every
 * write recorded, in place of the table the real store keeps it in.
 */
import type * as Revocations from "../../extension-revocations";

type Snapshot = { document: Revocations.RevocationDocument; fetchedAtMs: number };

export interface MemoryRevocationStore extends Revocations.RevocationStore {
  writes: Snapshot[];
  /** When set, reads and writes fail with it, as the database would. */
  failure: Error | null;
  reset(): void;
}

export function memoryRevocationStore(): MemoryRevocationStore {
  let current: Snapshot | null = null;
  const store: MemoryRevocationStore = {
    writes: [],
    failure: null,
    async read() {
      if (store.failure) throw store.failure;
      return current ? structuredClone(current) : null;
    },
    async write(document, fetchedAtMs) {
      if (store.failure) throw store.failure;
      current = structuredClone({ document, fetchedAtMs });
      store.writes.push(structuredClone(current));
    },
    reset() {
      current = null;
      store.writes = [];
      store.failure = null;
    },
  };
  return store;
}

/** The store every mocked read uses unless a test passes its own. */
export const revocationStore = memoryRevocationStore();

/** `vi.mock` factory body for `extension-revocations`: the real module over `revocationStore`. */
export function withMemoryRevocationStore(actual: typeof Revocations): typeof Revocations {
  return {
    ...actual,
    databaseRevocationStore: revocationStore,
    readRevocations: (options) => actual.readRevocations({ store: revocationStore, ...options }),
  };
}
