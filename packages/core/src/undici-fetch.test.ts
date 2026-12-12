import {
  getGlobalDispatcher,
  MockAgent,
  FormData as StandaloneFormData,
  Headers as StandaloneHeaders,
  Request as StandaloneRequest,
  Response as StandaloneResponse,
  setGlobalDispatcher,
  fetch as standaloneFetch,
} from "undici";
import { afterAll, describe, expect, it, vi } from "vitest";

const originalDispatcher = getGlobalDispatcher();
const originalFetchGlobals = {
  fetch: globalThis.fetch,
  FormData: globalThis.FormData,
  Headers: globalThis.Headers,
  Request: globalThis.Request,
  Response: globalThis.Response,
};

afterAll(() => {
  setGlobalDispatcher(originalDispatcher);
  Object.assign(globalThis, originalFetchGlobals);
});

describe("standalone Undici fetch runtime", () => {
  it("guards native redirect hops without changing unrelated destinations", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock
      .get("https://example.org")
      .intercept({ path: "/" })
      .reply(302, "", {
        headers: { location: "https://overpass.kumi.systems/status" },
      });
    mock
      .get("https://overpass.kumi.systems")
      .intercept({ path: "/status" })
      .reply(200, "unexpected");
    setGlobalDispatcher(mock);
    vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "false");
    try {
      vi.resetModules();
      await import("./undici-fetch");
      await expect(fetch("https://example.org/")).rejects.toMatchObject({
        cause: { message: "Public Overpass is disabled" },
      });
      expect(mock.pendingInterceptors().map((entry) => entry.origin)).toEqual([
        "https://overpass.kumi.systems",
      ]);
    } finally {
      setGlobalDispatcher(originalDispatcher);
      vi.unstubAllEnvs();
      await mock.close();
    }
  });

  it("installs one coherent Fetch API implementation", async () => {
    vi.resetModules();
    await import("./undici-fetch");

    expect(globalThis.fetch).toBe(standaloneFetch);
    expect(globalThis.FormData).toBe(StandaloneFormData);
    expect(globalThis.Headers).toBe(StandaloneHeaders);
    expect(globalThis.Request).toBe(StandaloneRequest);
    expect(globalThis.Response).toBe(StandaloneResponse);

    const response = await globalThis.fetch(
      new globalThis.Request("data:application/json,%7B%22ok%22%3Atrue%7D"),
    );
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});
