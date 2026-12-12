import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";
import { StaleWhileRevalidate } from "serwist";
import { afterEach, expect, it, vi } from "vitest";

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
it.each([true, false])(
  "drains delayed revalidation before clearing (enabled %s)",
  async (enabled) => {
    vi.stubGlobal("__SW_BUILD_ID__", "test");
    vi.stubGlobal("__MAPLIBRE_VERSION__", "test");
    const entries = new Set<string>();
    vi.stubGlobal("caches", {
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
    await send(true);
    reply.mockClear();
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => {
      entries.add(CACHE_STORAGE_NAMES.apiGeodata);
    });
    vi.spyOn(StaleWhileRevalidate.prototype, "handleAll").mockReturnValue([
      Promise.resolve(new Response("cached")),
      done,
    ]);
    const route = worker.routes.find(
      ({ matcher }) => String(matcher).includes("geocode") && typeof matcher === "function",
    );
    expect(
      await (
        await route?.handler({
          request: new Request("https://example.test/api/integrations/geocoding/geocode"),
        })
      )?.text(),
    ).toBe("cached");
    const clearing = send(enabled, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reply).not.toHaveBeenCalled();
    release();
    await clearing;
    expect(entries.size).toBe(0);
    expect(reply).toHaveBeenCalledWith({ ok: true });
  },
);
