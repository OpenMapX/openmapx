import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { FetchJsonHttpError } from "@openmapx/core";
import { createNoopLogger } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../integration-clients";
import { callArg } from "../test/mock-calls";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "1.1.1.1", family: 4 }] }));
vi.mock("@openmapx/core/http/safe-download", async (original) => {
  const actual = await original<typeof import("@openmapx/core/http/safe-download")>();
  return {
    ...actual,
    createPinnedFetchTransport: () =>
      actual.createPinnedFetchTransport({
        createDispatcher: () => ({ close: async () => {}, destroy: async () => {} }),
        fetchImplementation: (input, { dispatcher: _dispatcher, ...init }) =>
          globalThis.fetch(input, init),
      }),
  };
});

function jsonResponse(
  body: unknown,
  status = 200,
  statusText = "OK",
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createHttpClient", () => {
  it("returns bounded JSON status and only allowlisted normalized headers", async () => {
    const fn = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ error: "quota" }, 429, "Too Many Requests", {
        "Retry-After": "60",
        "X-RateLimit-Remaining": "0",
        "X-Upstream-Secret": "do-not-forward",
      }),
    );
    vi.stubGlobal("fetch", fn);

    const response = await createHttpClient(createNoopLogger()).getResponse<{ error: string }>(
      "https://x.test/data",
      {
        maxBytes: 1_024,
        contentTypes: ["application/json"],
        responseHeaders: ["RETRY-AFTER", "x-ratelimit-remaining"],
        redirect: "error",
      },
    );

    expect(response).toEqual({
      status: 429,
      headers: { "retry-after": "60", "x-ratelimit-remaining": "0" },
      body: { error: "quota" },
    });
    expect(fn.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("rejects response content types outside the explicit allowlist", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response("<html/>", { headers: { "Content-Type": "text/html" } })),
    );

    await expect(
      createHttpClient(createNoopLogger()).getResponse("https://x.test/data", {
        maxBytes: 1_024,
        contentTypes: ["application/json"],
      }),
    ).rejects.toThrow(/content type/i);
  });

  it("posts JSON and passes a non-2xx status through with its bounded body", async () => {
    const fn = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ error: "token quota exhausted" }, 429, "Too Many Requests"),
    );
    vi.stubGlobal("fetch", fn);

    const response = await createHttpClient(createNoopLogger()).postResponse<{ error: string }>(
      "https://x.test/contrib/tokens",
      { blindedRequest: "abc" },
      { maxBytes: 1_024, contentTypes: ["application/json"], redirect: "error" },
    );

    expect(response).toEqual({
      status: 429,
      headers: {},
      body: { error: "token quota exhausted" },
    });
    const init = fn.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ blindedRequest: "abc" }));
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses a POST answer outside the content-type allowlist", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Response("bad gateway", { status: 502, headers: { "Content-Type": "text/plain" } }),
      ),
    );

    await expect(
      createHttpClient(createNoopLogger()).postResponse(
        "https://x.test/data",
        {},
        {
          maxBytes: 1_024,
          contentTypes: ["application/json"],
        },
      ),
    ).rejects.toThrow(/content type/i);
  });

  it("rejects declared and streamed POST answers over maxBytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response("{}", {
            status: 400,
            headers: { "Content-Type": "application/json", "Content-Length": "100" },
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ error: "x".repeat(100) }, 422)),
    );
    const client = createHttpClient(createNoopLogger());
    const options = { maxBytes: 10, contentTypes: ["application/json"] } as const;

    await expect(client.postResponse("https://x.test/declared", {}, options)).rejects.toThrow(
      /too large/i,
    );
    await expect(client.postResponse("https://x.test/streamed", {}, options)).rejects.toThrow(
      /too large/i,
    );
  });

  it("returns bounded binary bytes with status and allowlisted headers", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Response(png, {
            status: 206,
            headers: {
              "Content-Type": "image/png",
              ETag: '"abc"',
              "Content-Length": String(png.byteLength),
            },
          }),
      ),
    );

    const response = await createHttpClient(createNoopLogger()).getBytes("https://x.test/tile", {
      maxBytes: 8,
      contentTypes: ["image/png"],
      responseHeaders: ["etag"],
    });

    expect(response.status).toBe(206);
    expect(response.headers).toEqual({ etag: '"abc"' });
    expect([...response.bytes]).toEqual([...png]);
  });

  it("rejects declared and streamed binary bodies over maxBytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1]), {
            headers: { "Content-Type": "image/png", "Content-Length": "100" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "Content-Type": "image/png" },
          }),
        ),
    );
    const client = createHttpClient(createNoopLogger());
    const options = { maxBytes: 2, contentTypes: ["image/png"] } as const;

    await expect(client.getBytes("https://x.test/declared", options)).rejects.toThrow(/too large/i);
    await expect(client.getBytes("https://x.test/streamed", options)).rejects.toThrow(/too large/i);
  });

  it("rejects a hung GET within the given timeoutMs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason ?? new Error("aborted")),
            );
          }),
      ),
    );
    const client = createHttpClient(createNoopLogger());
    await expect(client.get("https://x.test/slow", { timeoutMs: 25 })).rejects.toThrow();
  });

  it("rejects a hung POST within the given timeoutMs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason ?? new Error("aborted")),
            );
          }),
      ),
    );
    const client = createHttpClient(createNoopLogger());
    await expect(client.post("https://x.test/slow", { a: 1 }, { timeoutMs: 25 })).rejects.toThrow();
  });

  it("combines caller cancellation with the ordinary client deadline", async () => {
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            fetchSignal = init?.signal ?? undefined;
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const controller = new AbortController();
    const work = createHttpClient(createNoopLogger()).get("https://x.test/slow", {
      signal: controller.signal,
      timeoutMs: 10_000,
    });

    await vi.waitFor(() => expect(fetchSignal).toBeDefined());
    controller.abort();

    await expect(work).rejects.toThrow();
    expect(fetchSignal?.aborted).toBe(true);
  });

  it("GET returns parsed JSON with a default abort signal", async () => {
    const fn = vi.fn((_url: string, _init?: RequestInit) => jsonResponse({ ok: true, n: 42 }));
    vi.stubGlobal("fetch", fn);
    const client = createHttpClient(createNoopLogger());
    const data = await client.get("https://x.test/data");
    expect(data).toEqual({ ok: true, n: 42 });
    const init = callArg(fn, 0, 1) as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects declared and streamed JSON bodies above the operation limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response("{}", {
            headers: { "Content-Type": "application/json", "Content-Length": "100" },
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ value: "x".repeat(100) })),
    );
    const client = createHttpClient(createNoopLogger());

    await expect(client.get("https://x.test/declared", { maxResponseBytes: 10 })).rejects.toThrow(
      /too large/i,
    );
    await expect(
      client.post("https://x.test/streamed", undefined, { maxResponseBytes: 10 }),
    ).rejects.toThrow(/too large/i);
  });

  it("rejects a successful non-JSON response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () => new Response("<html>not json</html>", { headers: { "Content-Type": "text/html" } }),
      ),
    );
    const client = createHttpClient(createNoopLogger());
    await expect(client.get("https://x.test/data")).rejects.toThrow(/content type/i);
  });

  it("POST returns parsed JSON with a default abort signal", async () => {
    const fn = vi.fn((_url: string, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fn);
    const client = createHttpClient(createNoopLogger());
    const data = await client.post("https://x.test/data", { a: 1 });
    expect(data).toEqual({ ok: true });
    const init = callArg(fn, 0, 1) as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("GET rejects a non-2xx answer with its status and Retry-After but without the URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({}, 429, "Too Many Requests", { "Retry-After": "120" })),
    );
    const client = createHttpClient(createNoopLogger());

    const error = await client
      .get("https://x.test/data", { params: { appid: "secret-key" } })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(FetchJsonHttpError);
    expect(error).toMatchObject({
      message: "HTTP 429 Too Many Requests",
      status: 429,
      retryAfterMs: 120_000,
    });
    expect((error as Error).message).not.toContain("secret-key");
    expect((error as Error).message).not.toContain("x.test");
  });

  it("POST rejects a non-2xx answer with its status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({}, 500, "Internal Server Error")),
    );
    const client = createHttpClient(createNoopLogger());
    await expect(client.post("https://x.test/data", { a: 1 })).rejects.toMatchObject({
      name: "FetchJsonHttpError",
      message: "HTTP 500 Internal Server Error",
      status: 500,
    });
  });

  it("POST appends params to the request URL", async () => {
    const fn = vi.fn((_url: string, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fn);

    await createHttpClient(createNoopLogger()).post(
      "https://x.test/data?fixed=1",
      { a: 1 },
      { params: { key: "k", skipped: undefined, limit: 5 } },
    );

    expect(fn.mock.calls[0]?.[0]).toBe("https://x.test/data?fixed=1&key=k&limit=5");
  });

  it("refuses redirects for GET and POST when a header may carry a credential", async () => {
    const fn = vi.fn((_url: string, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fn);
    const client = createHttpClient(createNoopLogger());

    await client.get("https://x.test/a", { headers: { "x-api-key": "secret" } });
    await client.post("https://x.test/b", {}, { headers: { Authorization: "Bearer secret" } });
    await client.get("https://x.test/c", { headers: { Accept: "application/json" } });
    await client.post("https://x.test/d", {});
    await client.get("https://x.test/e", { headers: { "User-Agent": "OpenMapX/test" } });

    expect(fn.mock.calls.map((call) => call[1]?.redirect)).toEqual([
      "manual",
      "manual",
      "manual",
      "manual",
      "manual",
    ]);
  });

  it("does not forward a key header to another origin through a real redirect", async () => {
    const seen: string[] = [];
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { server, port: (server.address() as AddressInfo).port };
    };
    const other = await listen((req, res) => {
      seen.push(`other ${req.headers["x-api-key"] ?? "-"}`);
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
    const origin = await listen((req, res) => {
      seen.push(`origin ${req.headers["x-api-key"] ?? "-"}`);
      res.writeHead(302, { Location: `http://127.0.0.1:${other.port}/elsewhere` }).end();
    });
    try {
      await expect(
        createHttpClient(createNoopLogger(), { allowPrivateHosts: ["127.0.0.1"] }).get(
          `http://127.0.0.1:${origin.port}/start`,
          {
            headers: { "x-api-key": "secret" },
          },
        ),
      ).rejects.toThrow();
      expect(seen).toEqual(["origin secret"]);
    } finally {
      for (const { server } of [origin, other]) {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });

  it("refuses an unconfigured redirect on the response methods when a header may carry a credential", async () => {
    const fn = vi.fn((_url: string, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fn);
    const client = createHttpClient(createNoopLogger());
    const options = { maxBytes: 1_024, contentTypes: ["application/json"] } as const;

    await client.getResponse("https://x.test/a", { ...options, headers: { "x-api-key": "k" } });
    await client.getResponse("https://x.test/b", options);

    expect(fn.mock.calls.map((call) => call[1]?.redirect)).toEqual(["manual", "manual"]);
  });
});
