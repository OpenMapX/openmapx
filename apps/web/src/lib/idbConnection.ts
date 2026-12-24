/**
 * One shared connection to an IndexedDB database, opened on first use.
 *
 * A connection can fail to open and can be lost later: the browser closes it
 * when it clears site data or loses its storage process, and another tab asks
 * for it to be closed before it deletes or upgrades the database. Neither may
 * decide for the rest of the page's life, so the next use opens a new one.
 */
export function sharedDatabase(
  name: string,
  version: number,
  upgrade: (database: IDBDatabase) => void,
): () => Promise<IDBDatabase> {
  let shared: Promise<IDBDatabase> | undefined;

  return () => {
    if (shared) return shared;
    const forget = () => {
      if (shared === opening) shared = undefined;
    };
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const request = indexedDB.open(name, version);
      let blocked = false;
      request.onupgradeneeded = () => upgrade(request.result);
      request.onsuccess = () => {
        const database = request.result;
        // Opened after all, but the caller was already told that it did not.
        if (blocked) return database.close();
        database.onclose = forget;
        database.onversionchange = () => {
          database.close();
          forget();
        };
        resolve(database);
      };
      request.onerror = () => reject(request.error ?? new Error(`Opening ${name} failed`));
      request.onblocked = () => {
        blocked = true;
        reject(new Error(`Opening ${name} is blocked by another tab`));
      };
    });
    shared = opening;
    opening.catch(forget);
    return opening;
  };
}
