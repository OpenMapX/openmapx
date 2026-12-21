import "fake-indexeddb/auto";
import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";
import { IDBFactory } from "fake-indexeddb";
import { CacheExpiration, CacheFirst } from "serwist";
import { afterEach, expect, it, vi } from "vitest";
import { clearPrivateDeviceData } from "./accountDeletionCleanup";
import { clearRecentMapDataCache } from "./recentMapDataCache";

const worker = vi.hoisted(() => ({
  routes: [] as {
    matcher: unknown;
    handler: (options: { request: Request }) => Promise<Response>;
  }[],
}));
vi.mock("@serwist/next/worker", () => ({ defaultCache: [] }));
vi.mock("serwist", async (original) => ({
  ...(await original<typeof import("serwist")>()),
  Serwist: class {
    constructor(options: { runtimeCaching: typeof worker.routes }) {
      worker.routes = options.runtimeCaching;
    }
    addEventListeners() {}
  },
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function abortAfterLastCursorResult() {
  const open = IDBIndex.prototype.openCursor;
  vi.spyOn(IDBIndex.prototype, "openCursor").mockImplementation(function (this: IDBIndex, ...args) {
    const request = open.apply(this, args);
    let sawEntry = false;
    request.addEventListener("success", () => {
      if (request.result) sawEntry = true;
      else if (sawEntry) this.objectStore.transaction.abort();
    });
    return request;
  });
}

it("leaves a missing expiration database for Serwist to create", async () => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  await clearRecentMapDataCache();
  expect(await factory.databases()).not.toContainEqual(
    expect.objectContaining({ name: "serwist-expiration" }),
  );
});

it.each(["clear", "delete account"])(
  "reports a late expiration abort without a worker on %s",
  async (action) => {
    const metadata = new CacheExpiration(CACHE_STORAGE_NAMES.apiGeodata, { maxAgeSeconds: 3600 });
    const url = "https://example.test/geocode?q=private";
    await metadata.updateTimestamp(url);
    abortAfterLastCursorResult();
    if (action === "clear") await expect(clearRecentMapDataCache()).rejects.toThrow();
    else {
      const result = await clearPrivateDeviceData({
        queryClient: { clear: vi.fn() },
        clearIdb: async () => {},
        clearOfflinePackages: async () => {},
        clearExtensionDatabases: async () => {},
      });
      expect(result.failures).toBe(1);
    }
    expect(await metadata.isURLExpired(url)).toBe(false);
  },
);

it.each([
  { enabled: true, abort: false },
  { enabled: false, abort: false },
  { enabled: false, abort: true },
])(
  "drains delayed revalidation and reports committed cleanup (enabled $enabled, abort $abort)",
  async ({ enabled, abort }) => {
    vi.stubGlobal("__SW_BUILD_ID__", "test");
    vi.stubGlobal("__MAPLIBRE_VERSION__", "test");
    const entries = new Set<string>([CACHE_STORAGE_NAMES.apiCategorySearch]);
    let resolveRead!: (response: Response) => void;
    const pendingRead = new Promise<Response>((resolve) => {
      resolveRead = resolve;
    });
    vi.stubGlobal("caches", {
      match: () => pendingRead,
      delete: async (name: string) => entries.delete(name),
      open: async () => ({ put: async () => {} }),
    });
    const listeners = vi.spyOn(self, "addEventListener").mockImplementation(() => {});
    vi.resetModules();
    const workerModule = "../sw";
    await import(workerModule);
    const message = listeners.mock.calls.find(([type]) => type === "message")?.[1] as unknown as (
      event: unknown,
    ) => void;
    const reply = vi.fn();
    function send(enabled: boolean, clear = false) {
      let result!: Promise<void>;
      message({
        data: { type: "SET_RECENT_MAP_DATA_CACHE_ENABLED", enabled, clear },
        ports: [{ postMessage: reply }],
        waitUntil: (work: Promise<void>) => {
          result = work;
        },
      });
      return result;
    }
    const route = worker.routes.find(
      ({ matcher }) =>
        String(matcher).includes("landmark-models") &&
        String(matcher).includes("cells") &&
        typeof matcher === "function",
    );
    const request = new Request("https://example.test/api/integrations/landmark-models/cells/1/1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("network")),
    );
    const metadata = new CacheExpiration(CACHE_STORAGE_NAMES.apiCategorySearch, {
      maxAgeSeconds: 3600,
    });
    const url = `${request.url}?q=private`;
    await metadata.updateTimestamp(url);
    expect(await metadata.isURLExpired(url)).toBe(false);
    const stale = route?.handler({ request });
    await send(true);
    resolveRead(new Response("false"));
    expect(await (await stale)?.text()).toBe("network");
    reply.mockClear();
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => {
      entries.add(CACHE_STORAGE_NAMES.apiGeodata);
    });
    vi.spyOn(CacheFirst.prototype, "handleAll").mockReturnValue([
      Promise.resolve(new Response("cached")),
      done,
    ]);
    expect(await (await route?.handler({ request }))?.text()).toBe("cached");
    if (abort) abortAfterLastCursorResult();
    const clearing = send(enabled, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reply).not.toHaveBeenCalled();
    release();
    await clearing;
    expect(await metadata.isURLExpired(url)).toBe(!abort);
    expect(entries.size).toBe(0);
    expect(reply).toHaveBeenCalledWith({ ok: !abort });
  },
);
