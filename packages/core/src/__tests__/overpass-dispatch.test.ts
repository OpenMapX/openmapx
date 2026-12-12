import { getGlobalDispatcher, setGlobalDispatcher, request as undiciRequest } from "undici";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithRedirects } from "../http/fetchWithRedirects";
import { createPinnedFetchTransport } from "../http/pinned-fetch";
import { safeFetchStatus } from "../http/safe-download";
import { enablePublicOverpassPolicy, setOsmQueryEngineState } from "../utils/platform-endpoints";

const addresses = [
  { address: "1.1.1.1", family: 4 as const },
  { address: "1.0.0.1", family: 4 as const },
];
const url = "https://overpass-api.de/api/status";
const connect = vi.hoisted(() => vi.fn());
vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  buildConnector: () => connect,
}));
vi.mock("node:dns/promises", () => ({ lookup: async () => addresses }));

const originalDispatcher = getGlobalDispatcher();
const originalGlobals = { fetch, Headers, Request, Response, FormData };
afterAll(() => {
  setGlobalDispatcher(originalDispatcher);
  Object.assign(globalThis, originalGlobals);
});

function permission(allowPublicOverpass: boolean) {
  enablePublicOverpassPolicy();
  setOsmQueryEngineState({ engines: [], selectionVerified: true, allowPublicOverpass });
}

afterEach(() => {
  connect.mockReset();
  setOsmQueryEngineState(null);
});

describe("live public Overpass dispatch policy", () => {
  it("rechecks the status policy after async cleanup before opening the first socket", async () => {
    permission(true);
    let allowed = true;
    connect.mockImplementation((_options, cb) => cb(new Error("unexpected connection"), null));
    const request = safeFetchStatus(url, {
      allowDispatch() {
        queueMicrotask(() => {
          allowed = false;
        });
        return allowed;
      },
    });
    await expect(request).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it("runs the additional status policy again at each connector invocation", async () => {
    permission(true);
    let allowed = true;
    connect.mockImplementation((_options, cb) => {
      allowed = false;
      cb(new Error("first address failed"), null);
    });
    await expect(safeFetchStatus(url, { allowDispatch: () => allowed })).rejects.toMatchObject({
      cause: { message: "Request blocked by destination policy" },
    });
    expect(connect).toHaveBeenCalledOnce();
  });

  it.each([false, true])("stops address retries after opt-out (pooled %s)", async (pooled) => {
    permission(true);
    connect.mockImplementation((_options, cb) => {
      permission(false);
      cb(new Error("first address failed"), null);
    });
    const transport = createPinnedFetchTransport(
      pooled ? { resolveConnectionAddresses: async () => addresses } : {},
    );
    try {
      await expect(transport.fetch(url, addresses, {})).rejects.toMatchObject({
        cause: { message: "Public Overpass is disabled" },
      });
      expect(connect).toHaveBeenCalledOnce();
    } finally {
      await transport.dispose({ force: true });
    }
  });

  it.each(["single", "pooled", "global", "request"])(
    "does not retry after request abort (%s)",
    async (mode) => {
      permission(true);
      const controller = new AbortController();
      const transport = createPinnedFetchTransport(
        mode === "pooled" ? { resolveConnectionAddresses: async () => addresses } : {},
      );
      connect.mockImplementation((_options, cb) => {
        queueMicrotask(() => {
          controller.abort();
          cb(new Error("first address failed"), null);
        });
      });
      try {
        const init = { signal: controller.signal };
        if (mode === "global" || mode === "request") await import("../undici-fetch");
        const request =
          mode === "request"
            ? undiciRequest(url, init)
            : mode === "global"
              ? fetch(new Request(url, init))
              : transport.fetch(url, addresses, init);
        await expect(request).rejects.toMatchObject({ name: "AbortError" });
        expect(connect).toHaveBeenCalledOnce();
      } finally {
        await transport.dispose({ force: true });
      }
    },
  );

  it("tries IPv4 promptly while the first IPv6 connection is stalled", async () => {
    permission(true);
    const transport = createPinnedFetchTransport();
    const dualStack = [{ address: "2606:4700:4700::1111", family: 6 as const }, ...addresses];
    const controller = new AbortController();
    const attempts: string[] = [];
    connect.mockImplementation(({ hostname }, cb) => {
      attempts.push(controller.signal.aborted ? "late" : hostname);
      controller.signal.addEventListener("abort", () => cb(new Error("closed"), null));
      if (attempts.length === 2) controller.abort();
    });
    try {
      const request = transport.fetch(url, dualStack, { signal: controller.signal });
      const timeout = setTimeout(() => controller.abort(), 1500);
      await expect(request).rejects.toMatchObject({ name: "AbortError" });
      clearTimeout(timeout);
      expect(attempts).toEqual(["2606:4700:4700::1111", "1.1.1.1"]);
    } finally {
      controller.abort();
      await transport.dispose({ force: true });
    }
  });

  it("rechecks a pooled fetch after scavenging even without a new socket", async () => {
    permission(true);
    const send = vi.fn(async () => new Response());
    const transport = createPinnedFetchTransport({
      resolveConnectionAddresses: async () => addresses,
      fetchImplementation: send,
    });
    try {
      await transport.releaseResponse(await transport.fetch(url, addresses, {}));
      const next = transport.fetch(url, addresses, {});
      permission(false);
      await expect(next).rejects.toThrow("Public Overpass is disabled");
      expect(send).toHaveBeenCalledOnce();
    } finally {
      await transport.dispose({ force: true });
    }
  });

  it("blocks a disabled redirect hop even on an injected unpinned fetch", async () => {
    permission(false);
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.redirect(url))
      .mockResolvedValue(new Response());
    await expect(
      fetchWithRedirects("https://example.org", { fetchImplementation: send }),
    ).rejects.toThrow("Public Overpass is disabled");
    expect(send).toHaveBeenCalledOnce();
  });
});
