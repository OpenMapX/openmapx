import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sharedDatabase } from "./idbConnection";

const NAME = "connection-fixture";
const connect = () => sharedDatabase(NAME, 1, (database) => database.createObjectStore("store"));

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Whether the connection still accepts transactions. */
function usable(database: IDBDatabase): boolean {
  try {
    database.transaction("store").abort();
    return true;
  } catch {
    return false;
  }
}

function failNextOpen(): void {
  vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
    const request = { error: new DOMException("disk busy", "UnknownError") } as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror?.(new Event("error") as never));
    return request;
  });
}

describe("sharedDatabase", () => {
  it("opens the database once and shares the connection", async () => {
    const open = vi.spyOn(indexedDB, "open");
    const database = connect();
    const [first, second] = await Promise.all([database(), database()]);
    expect(second).toBe(first);
    expect([...first.objectStoreNames]).toEqual(["store"]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("tries again after an attempt that failed", async () => {
    const database = connect();
    failNextOpen();
    await expect(database()).rejects.toThrow("disk busy");
    expect(usable(await database())).toBe(true);
  });

  it("tries again after IndexedDB was unavailable", async () => {
    const factory = indexedDB;
    vi.stubGlobal("indexedDB", undefined);
    const database = connect();
    await expect(database()).rejects.toThrow("IndexedDB unavailable");
    vi.stubGlobal("indexedDB", factory);
    expect(usable(await database())).toBe(true);
  });

  it("opens a new connection when the browser closed the old one", async () => {
    const database = connect();
    const lost = await database();
    lost.close();
    lost.onclose?.(new Event("close"));
    const next = await database();
    expect(next).not.toBe(lost);
    expect(usable(next)).toBe(true);
  });

  it("makes way for another tab that deletes or upgrades the database", async () => {
    const database = connect();
    const first = await database();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("blocked by the open connection"));
    });
    expect(usable(first)).toBe(false);
    expect(usable(await database())).toBe(true);
  });
});
