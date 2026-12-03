import { AsyncLocalStorage } from "node:async_hooks";

let changeQueue: Promise<unknown> = Promise.resolve();
const holdingChangeLock = new AsyncLocalStorage<symbol>();
let activeHolder: symbol | null = null;

/**
 * Run extension changes and their recovery one at a time. Recovery decides
 * from pending repository transactions, so it must never observe another
 * change's transaction before that change commits or rolls back. Work that
 * already holds the lock (a removal that runs a data removal as its last
 * step) runs at once instead of queueing behind itself; a timer a finished
 * holder left behind carries its context but no longer holds the lock.
 */
export function withExtensionChangeLock<T>(work: () => Promise<T>): Promise<T> {
  const held = holdingChangeLock.getStore();
  if (held !== undefined && held === activeHolder) return work();
  const locked = async () => {
    const holder = Symbol("extension change");
    activeHolder = holder;
    try {
      return await holdingChangeLock.run(holder, work);
    } finally {
      activeHolder = null;
    }
  };
  const run = changeQueue.then(locked, locked);
  changeQueue = run.catch(() => undefined);
  return run;
}
