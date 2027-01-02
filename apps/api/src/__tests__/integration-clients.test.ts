import "../test/integration-http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { FetchJsonHttpError } from "@openmapx/core";
import { createNoopLogger } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../integration-clients";
import { callArg } from "../test/mock-calls";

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

  // Providers move their addresses, so a request without a credential follows.
  it("admits every hop of a redirect on its own", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.redirect("https://moved.test/weather"))
        .mockResolvedValueOnce(Response.json({ ok: true })),
    );
    const admitted: string[] = [];
    const client = createHttpClient(createNoopLogger(), {
      admit: async (url) => {
        admitted.push(url.hostname);
      },
    });
    await expect(
      client.get("https://api.test/weather", { headers: { "User-Agent": "OpenMapX/test" } }),
    ).resolves.toEqual({ ok: true });
    expect(admitted).toEqual(["api.test", "moved.test"]);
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

describe("createHttpClient send", () => {
  interface SeenRequest {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }
  const xml = { maxBytes: 1_024, contentTypes: ["application/xml"] } as const;
  const bytes = (length: number) => new Uint8Array(length).fill(7);
  const streamOf = (chunk: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  let server: { url: string; requests: SeenRequest[]; close(): Promise<void> } | undefined;

  async function listen(): Promise<NonNullable<typeof server>> {
    const requests: SeenRequest[] = [];
    const http = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        if (req.url === "/redirect") res.writeHead(307, { Location: "/obj" }).end();
        else
          res
            .writeHead(200, { "Content-Type": "application/xml", ETag: '"e1"', "X-Other": "x" })
            .end("<ok/>");
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    server = {
      url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      requests,
      close: () =>
        new Promise<void>((resolve) => {
          http.closeAllConnections();
          http.close(() => resolve());
        }),
    };
    return server;
  }

  const client = () => createHttpClient(createNoopLogger(), { allowPrivateHosts: ["127.0.0.1"] });

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("sends a streaming PUT with its length and keeps the redirect refusal", async () => {
    const target = await listen();
    const response = await client().send("PUT", `${target.url}/obj`, {
      ...xml,
      body: streamOf(bytes(10)),
      contentLength: 10,
      timeoutMs: "none",
      headers: { authorization: "x" },
      responseHeaders: ["etag"],
    });
    expect(target.requests.at(-1)).toMatchObject({
      method: "PUT",
      headers: { "content-length": "10", authorization: "x" },
    });
    expect(target.requests.at(-1)?.body).toEqual(Buffer.from(bytes(10)));
    expect(response.status).toBe(200);
    expect(response.headers).toEqual({ etag: '"e1"' });
    expect(new TextDecoder().decode(await new Response(response.stream).arrayBuffer())).toBe(
      "<ok/>",
    );
    await expect(
      client().send("PUT", `${target.url}/redirect`, {
        ...xml,
        body: "x",
        timeoutMs: 5_000,
        headers: { authorization: "x" },
      }),
    ).rejects.toThrow();
    expect(target.requests.map((request) => request.url)).toEqual(["/obj", "/redirect"]);
  });

  it("refuses every redirect of a streaming body, credentialed or not", async () => {
    const target = await listen();
    await expect(
      client().send("PUT", `${target.url}/redirect`, {
        ...xml,
        body: streamOf(bytes(3)),
        contentLength: 3,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow();
    expect(target.requests.map((request) => request.url)).toEqual(["/redirect"]);
  });

  it("sends a DELETE and a byte body and applies the response ceiling", async () => {
    const target = await listen();
    const deleted = await client().send("DELETE", `${target.url}/obj`, {
      ...xml,
      timeoutMs: 5_000,
    });
    expect(deleted.status).toBe(200);
    await deleted.stream.cancel();
    const posted = await client().send("POST", `${target.url}/obj?uploads`, {
      ...xml,
      body: bytes(4),
      timeoutMs: 5_000,
    });
    await posted.stream.cancel();
    expect(target.requests.map(({ method, body }) => [method, body.length])).toEqual([
      ["DELETE", 0],
      ["POST", 4],
    ]);
    await expect(
      client()
        .send("GET", `${target.url}/obj`, { ...xml, maxBytes: 2, timeoutMs: 5_000 })
        .then((response) => new Response(response.stream).arrayBuffer()),
    ).rejects.toThrow(/too large/);
  });

  it("answers a HEAD with its status and headers whatever length it declares", async () => {
    const target = await listen();
    const response = await client().send("HEAD", `${target.url}/obj`, {
      ...xml,
      maxBytes: 1,
      timeoutMs: 5_000,
      responseHeaders: ["etag", "content-length"],
    });
    expect(response).toMatchObject({ status: 200, headers: { etag: '"e1"' } });
    expect((await new Response(response.stream).arrayBuffer()).byteLength).toBe(0);
  });

  it("aborts an idle streaming request", async () => {
    const target = await listen();
    const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    await expect(
      client().send("PUT", `${target.url}/obj`, {
        ...xml,
        body: stalled,
        contentLength: 10,
        timeoutMs: "none",
        idleTimeoutMs: 50,
      }),
    ).rejects.toThrow(/idle/);
  });

  it("keeps a request whose body pauses for less than the idle timeout", async () => {
    const target = await listen();
    let sent = 0;
    const paced = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 5) {
          controller.close();
          return;
        }
        await sleep(30);
        sent += 1;
        controller.enqueue(bytes(2));
      },
    });
    const response = await client().send("PUT", `${target.url}/obj`, {
      ...xml,
      body: paced,
      contentLength: 10,
      timeoutMs: "none",
      idleTimeoutMs: 100,
    });
    expect(response.status).toBe(200);
    await response.stream.cancel();
    expect(target.requests.at(-1)?.body.length).toBe(10);
  });

  it.each([
    ["byte body", (size: number) => bytes(size)],
    ["stream of one large chunk", (size: number) => streamOf(bytes(size))],
  ])("keeps a large %s alive while a slow receiver takes it", async (_label, bodyOf) => {
    const received: number[] = [];
    const slow = createServer((req, res) => {
      let length = 0;
      req.on("data", (chunk: Buffer) => {
        length += chunk.length;
        req.pause();
        setTimeout(() => req.resume(), 1);
      });
      req.on("end", () => {
        received.push(length);
        res.writeHead(200, { "Content-Type": "application/xml" }).end("<ok/>");
      });
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    const started = Date.now();
    try {
      // Large enough that the transfer outlasts the idle limit several times
      // over, while the loopback buffers' tail drains well within it.
      const size = 32 * 1024 * 1024;
      const response = await client().send(
        "PUT",
        `http://127.0.0.1:${(slow.address() as AddressInfo).port}/obj`,
        { ...xml, body: bodyOf(size), contentLength: size, timeoutMs: "none", idleTimeoutMs: 200 },
      );
      expect(response.status).toBe(200);
      await response.stream.cancel();
      expect(received).toEqual([size]);
      expect(Date.now() - started).toBeGreaterThan(200);
    } finally {
      slow.closeAllConnections();
      await new Promise((resolve) => slow.close(resolve));
    }
  });

  it("applies a total deadline", async () => {
    const target = await listen();
    const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    await expect(
      client().send("PUT", `${target.url}/obj`, {
        ...xml,
        body: stalled,
        contentLength: 10,
        timeoutMs: 50,
      }),
    ).rejects.toThrow();
  });
});
