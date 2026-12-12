import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  getGlobalDispatcher,
  MockAgent,
  FormData as StandaloneFormData,
  Headers as StandaloneHeaders,
  Request as StandaloneRequest,
  Response as StandaloneResponse,
  setGlobalDispatcher,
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
  it("denies both public hosts in a fresh service even with an enabling environment", () => {
    const output = execFileSync(
      process.execPath,
      [
        "--import",
        createRequire(import.meta.url).resolve("tsx/esm"),
        "--input-type=module",
        "-e",
        `
        import { fetchWithRedirects } from "./http/fetchWithRedirects.ts";
        const fetchImplementation = async () => new Response("sent");
        for (const url of ["https://overpass-api.de", "http://OVERPASS.KUMI.SYSTEMS.:8888", "https://example.org"]) {
          try {
            console.log(await (await fetchWithRedirects(url, { fetchImplementation })).text());
          } catch (error) {
            console.log(error.message);
          }
        }
      `,
      ],
      {
        cwd: import.meta.dirname,
        encoding: "utf8",
        env: { ...process.env, OSM_QUERY_ALLOW_PUBLIC_OVERPASS: "true" },
      },
    );
    expect(output.trim().split("\n")).toEqual([
      "Public Overpass is disabled",
      "Public Overpass is disabled",
      "sent",
    ]);
  });

  it("cannot grant public access just by seeding engines outside the API", async () => {
    const { setOsmQueryEngineState, assertPublicOverpassAllowed } = await import(
      "./utils/osm-query-state"
    );
    setOsmQueryEngineState({ engines: [], selectionVerified: true, allowPublicOverpass: true });
    try {
      expect(() => assertPublicOverpassAllowed("https://overpass-api.de")).toThrow(
        "Public Overpass is disabled",
      );
    } finally {
      setOsmQueryEngineState(null);
    }
  });

  it.each([
    "packages/cli/src/index.ts",
    "apps/ops-agent/src/index.ts",
    "apps/web/src/instrumentation.ts",
  ])("installs the dispatch guard in %s", (entry) => {
    const source = readFileSync(new URL(`../../../${entry}`, import.meta.url), "utf8");
    expect(source).toMatch(/^\s*installServerDispatchGuard\(\);/m);
  });

  it("guards Node fetch redirects without replacing the host framework fetch", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock
      .get("https://example.org")
      .intercept({ path: "/" })
      .reply(302, "", {
        headers: { location: "https://overpass-api.de/probe" },
      });
    mock.get("https://overpass-api.de").intercept({ path: "/probe" }).reply(200, "unexpected");
    setGlobalDispatcher(mock);
    try {
      const { installServerDispatchGuard } = await import("./http/server-dispatch");
      installServerDispatchGuard();
      await expect(originalFetchGlobals.fetch("https://example.org/")).rejects.toMatchObject({
        cause: { message: "Public Overpass is disabled" },
      });
      expect(mock.pendingInterceptors().map((entry) => entry.origin)).toEqual([
        "https://overpass-api.de",
      ]);
    } finally {
      setGlobalDispatcher(originalDispatcher);
      await mock.close();
    }
  });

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

  it.each([
    ["https://provider.test", "https://overpass.kumi.systems", 302, "GET"],
    ["https://overpass.kumi.systems", "https://provider.test", 307, "POST"],
    ["https://provider.test", "https://overpass-api.de", 307, "POST"],
    ["https://overpass-api.de", "https://overpass-api.de", 302, "GET"],
  ] as const)(
    "refuses automatic redirects from %s to %s (%i %s) with permission on",
    async (from, to, status, method) => {
      const mock = new MockAgent();
      mock.disableNetConnect();
      mock
        .get(from)
        .intercept({ path: "/start", method })
        .reply(status, "", {
          headers: { location: `${to}/target` },
        });
      mock.get(to).intercept({ path: "/target", method }).reply(200, { leaked: true });
      mock.get(to).intercept({ path: "/direct" }).reply(200, { direct: true });
      mock
        .get("https://provider.test")
        .intercept({ path: "/ordinary" })
        .reply(302, "", {
          headers: { location: "https://cdn.test/data" },
        });
      mock.get("https://cdn.test").intercept({ path: "/data" }).reply(200, { followed: true });

      vi.resetModules();
      setGlobalDispatcher(mock);
      // Keep the real dispatch guard, substituting only its socket-owning agent.
      vi.doMock("./http/pinned-fetch", async (importActual) => ({
        ...(await importActual<typeof import("./http/pinned-fetch")>()),
        createPinnedDispatcher: () => mock,
      }));
      try {
        await import("./undici-fetch");
        const { enablePublicOverpassPolicy, setOsmQueryEngineState } = await import(
          "./utils/osm-query-state"
        );
        enablePublicOverpassPolicy();
        setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
        const { fetchJson } = await import("./http/fetchJson");
        const init = { method, body: method === "POST" ? "private query" : undefined };
        await expect(fetchJson(`${to}/direct`)).resolves.toEqual({ direct: true });
        await expect(fetchJson("https://provider.test/ordinary")).resolves.toEqual({
          followed: true,
        });
        await expect(fetchJson(`${from}/start`, { init })).rejects.toMatchObject({
          cause: { message: "Public Overpass redirect refused" },
        });
        expect(mock.pendingInterceptors().map((entry) => entry.path)).toEqual(["/target"]);
      } finally {
        vi.doUnmock("./http/pinned-fetch");
        vi.resetModules();
        setGlobalDispatcher(originalDispatcher);
        Object.assign(globalThis, originalFetchGlobals);
        await mock.close();
      }
    },
  );

  it("installs one coherent Fetch API implementation", async () => {
    vi.resetModules();
    await import("./undici-fetch");

    expect(globalThis.FormData).toBe(StandaloneFormData);
    expect(globalThis.Headers).toBe(StandaloneHeaders);
    expect(globalThis.Request).toBe(StandaloneRequest);
    expect(globalThis.Response).toBe(StandaloneResponse);

    const response = await globalThis.fetch(
      new globalThis.Request("data:application/json,%7B%22ok%22%3Atrue%7D"),
    );
    expect(response).toBeInstanceOf(StandaloneResponse);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});
