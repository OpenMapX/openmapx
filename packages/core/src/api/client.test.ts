import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiClient,
  ApiClientError,
  ApiRequestAbortedError,
  apiClient,
  configureApiClient,
  createApiClient,
  isApiRequestAbortedError,
  proxyImageUrl,
} from "./client";

/** Records every fetch the client makes, so isolation can be asserted. */
interface RecordedCall {
  url: string;
  init: RequestInit;
}

let calls: RecordedCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return handler(String(url), init);
    }),
  );
}

beforeEach(() => {
  calls = [];
  configureApiClient({ baseUrl: "https://web.example/", credentials: "include" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("generated request boundary", () => {
  it.each([
    new Headers({ "X-Request": "headers" }),
    [["X-Request", "headers"]] as [string, string][],
  ])("preserves every HeadersInit form and interceptor precedence", async (headers) => {
    mockFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({
      baseUrl: "https://api.example/",
      headerInterceptor: () => ({ "x-auth": "interceptor" }),
    });
    await client.get("/headers", undefined, { headers });
    const sent = new Headers(calls[0]?.init.headers);
    expect(sent.get("x-request")).toBe("headers");
    expect(sent.get("x-auth")).toBe("interceptor");
    expect(sent.get("accept")).toBe("application/json");
  });
});

describe("instance isolation", () => {
  it("uses its own origin and credentials, not the singleton's", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    const config = { baseUrl: "https://api.example/", credentials: "omit" as const };
    const native = createApiClient(config);
    config.baseUrl = "https://evil.example/";
    configureApiClient({ baseUrl: "https://changed.example/", credentials: "include" });
    await native.get("/api/x");
    expect(calls[0]?.url).toBe("https://api.example/api/x");
    expect(calls[0]?.init.credentials).toBe("omit");
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
  });

  it("keeps two interleaved clients on their own configuration", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    const a = createApiClient({ baseUrl: "https://a.example/", credentials: "omit" });
    const b = createApiClient({ baseUrl: "https://b.example/", credentials: "include" });

    await Promise.all([a.get("/one"), b.get("/two"), a.get("/three")]);
    const byUrl = Object.fromEntries(calls.map((c) => [c.url, c.init.credentials]));
    expect(byUrl["https://a.example/one"]).toBe("omit");
    expect(byUrl["https://b.example/two"]).toBe("include");
    expect(byUrl["https://a.example/three"]).toBe("omit");
  });

  it("leaves the singleton following the global configuration", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    await apiClient.get("/api/y");
    expect(calls[0]?.url).toBe("https://web.example/api/y");
    expect(calls[0]?.init.credentials).toBe("include");
  });
});

describe("timeouts and aborts", () => {
  it("keeps the deadline active while a successful response body stalls", async () => {
    vi.useFakeTimers();
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let transportSignal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      transportSignal = init.signal as AbortSignal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            bodyController = controller;
            transportSignal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    const outcome = client
      .post("/slow-body", {}, { timeoutMs: 1_000 })
      .catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(1_001);
      expect(transportSignal?.aborted).toBe(true);
      await expect(outcome).resolves.toMatchObject({ code: "timeout" });
    } finally {
      if (!transportSignal?.aborted) bodyController?.error(new Error("test cleanup"));
      await outcome;
    }
  });

  it("propagates caller aborts after headers while reading the response body", async () => {
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let transportSignal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      transportSignal = init.signal as AbortSignal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            bodyController = controller;
            transportSignal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const caller = new AbortController();
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    const outcome = client
      .get("/slow-body", undefined, { signal: caller.signal })
      .catch((error: unknown) => error);
    try {
      await Promise.resolve();
      caller.abort();
      expect(transportSignal?.aborted).toBe(true);
      await expect(outcome).resolves.toMatchObject({ code: "aborted" });
    } finally {
      if (!transportSignal?.aborted) bodyController?.error(new Error("test cleanup"));
      await outcome;
    }
  });

  it.each([
    [
      "getOptional",
      (client: ApiClient) => client.getOptional("/slow-body", undefined, { timeoutMs: 1_000 }),
    ],
    ["patch", (client: ApiClient) => client.patch("/slow-body", {}, { timeoutMs: 1_000 })],
    ["put", (client: ApiClient) => client.put("/slow-body", {}, { timeoutMs: 1_000 })],
    ["delete", (client: ApiClient) => client.delete("/slow-body", { timeoutMs: 1_000 })],
  ])("bounds %s while its body stalls", async (_method, request) => {
    vi.useFakeTimers();
    let transportSignal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      transportSignal = init.signal as AbortSignal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            transportSignal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    const outcome = request(client).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(transportSignal?.aborted).toBe(true);
    await expect(outcome).resolves.toMatchObject({ code: "timeout" });
  });

  it("bounds parsing a stalled JSON error response", async () => {
    vi.useFakeTimers();
    let transportSignal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      transportSignal = init.signal as AbortSignal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            transportSignal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    });
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    const outcome = client
      .get("/slow-error", undefined, { timeoutMs: 1_000 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(transportSignal?.aborted).toBe(true);
    await expect(outcome).resolves.toMatchObject({ code: "timeout" });
  });

  it("aborts with a timeout code once the deadline passes", async () => {
    vi.useFakeTimers();
    mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    const pending = client.get("/slow", undefined, { timeoutMs: 1_000 });
    const assertion = expect(pending).rejects.toBeInstanceOf(ApiRequestAbortedError);
    await vi.advanceTimersByTimeAsync(1_001);
    await assertion;
  });

  it("distinguishes a caller abort from a timeout", async () => {
    const controller = new AbortController();
    mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    const pending = client.get("/slow", undefined, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("rejects immediately when the caller signal is already aborted", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    const controller = new AbortController();
    controller.abort();
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await expect(client.get("/x", undefined, { signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
    });
    expect(calls).toHaveLength(0);
  });

  it("clears its timer on success, so nothing keeps the loop alive", async () => {
    vi.useFakeTimers();
    mockFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await client.get("/x", undefined, { timeoutMs: 5_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timer when the request fails", async () => {
    vi.useFakeTimers();
    mockFetch(() => {
      throw new Error("network down");
    });
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await expect(client.get("/x", undefined, { timeoutMs: 5_000 })).rejects.toThrow("network down");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recognises its own abort error", () => {
    expect(isApiRequestAbortedError(new ApiRequestAbortedError("timeout"))).toBe(true);
    expect(isApiRequestAbortedError(new Error("nope"))).toBe(false);
  });
});

describe("error hygiene", () => {
  it("keeps the response body out of anything that gets logged", async () => {
    const secret = "user@example.com";
    mockFetch(() => jsonResponse({ email: secret }, 403));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });

    await client.get("/x").then(
      () => expect.unreachable("expected a rejection"),
      (error: ApiClientError) => {
        expect(error).toBeInstanceOf(ApiClientError);
        expect(error.status).toBe(403);
        expect(JSON.stringify(error)).not.toContain(secret);
        expect(error.message).not.toContain(secret);
      },
    );
  });

  it("keeps the request query out of the error message", async () => {
    mockFetch(() => jsonResponse({}, 500));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await client.get("/x", { lat: "50.1", lng: "8.6" }).then(
      () => expect.unreachable("expected a rejection"),
      (error: ApiClientError) => {
        expect(error.message).not.toContain("50.1");
        expect(error.message).not.toContain("8.6");
      },
    );
  });
});

describe("requests", () => {
  it("appends query parameters", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await client.get("/search", { q: "frankfurt hbf" });
    expect(calls[0]?.url).toContain("q=frankfurt+hbf");
  });

  it("returns null for a 204 from getOptional", async () => {
    mockFetch(() => jsonResponse(null, 204));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await expect(client.getOptional("/maybe")).resolves.toBeNull();
  });

  it("posts a JSON body", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await client.post("/thing", { a: 1 });
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe('{"a":1}');
  });

  it.each([
    ["get", (client: ApiClient) => client.get("/large")],
    ["post", (client: ApiClient) => client.post("/large", {})],
    ["delete", (client: ApiClient) => client.delete("/large")],
  ])("refuses a %s success body above the 8 MiB ceiling and releases it", async (_m, request) => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"value":"${"x".repeat(8 * 1024 * 1024)}"}`));
      },
      cancel() {
        canceled = true;
      },
    });
    mockFetch(() => new Response(body, { headers: { "content-type": "application/json" } }));
    const client = createApiClient({ baseUrl: "https://api.example/", credentials: "omit" });
    await expect(request(client)).rejects.toThrow(/too large/);
    expect(canceled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it("accepts a bare client that falls back to the global configuration", async () => {
    mockFetch(() => jsonResponse({ ok: true }));
    await new ApiClient().get("/fallback");
    expect(calls[0]?.url).toBe("https://web.example/fallback");
  });
});

describe("SDK response-consumer cancellation", () => {
  it.each(["init", "options"] as const)(
    "never dispatches a POST canceled through %s",
    async (source) => {
      mockFetch(() => jsonResponse({}));
      const init = new AbortController();
      const options = new AbortController();
      ({ init, options })[source].abort();
      await expect(
        apiClient.request("/write", { method: "POST", signal: init.signal }, async () => true, {
          signal: options.signal,
        }),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(calls).toHaveLength(0);
    },
  );

  it.each(["init", "options"] as const)(
    "discards a result canceled through %s during consumption",
    async (source) => {
      mockFetch(() => jsonResponse({}));
      const init = new AbortController();
      const options = new AbortController();
      await expect(
        apiClient.request(
          "/read",
          { signal: init.signal },
          async () => {
            ({ init, options })[source].abort();
            return "late";
          },
          { signal: options.signal },
        ),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(calls[0]?.init.signal?.aborted).toBe(true);
    },
  );

  it("detaches both caller signals after completion", async () => {
    mockFetch(() => jsonResponse({}));
    const init = new AbortController();
    const options = new AbortController();
    await apiClient.request("/read", { signal: init.signal }, async () => true, {
      signal: options.signal,
    });
    init.abort();
    options.abort();
    expect(calls[0]?.init.signal?.aborted).toBe(false);
  });

  it.each(["timeout", "aborted"] as const)(
    "passes its effective signal to bounded consumers for %s",
    async (mode) => {
      vi.useFakeTimers();
      let canceled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          canceled = true;
        },
      });
      mockFetch(() => new Response(body, { headers: { "content-type": "application/json" } }));
      const observer = new AbortController();
      const client = createApiClient({ baseUrl: "https://api.example", credentials: "include" });
      const outcome = client
        .request(
          "/api/control",
          {},
          async (response, signal) => {
            expect(signal).toBeInstanceOf(AbortSignal);
            const { readBoundedJsonResponse } = await import("../http/fetchJson");
            return readBoundedJsonResponse(response, { signal, maxBytes: 1024 });
          },
          { signal: observer.signal, ...(mode === "timeout" ? { timeoutMs: 10 } : {}) },
        )
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(11);
      else observer.abort();
      expect(await outcome).toMatchObject({ name: "ApiRequestAbortedError", code: mode });
      expect(canceled).toBe(true);
      expect(body.locked).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("browser-owned targets and byte requests", () => {
  const client = createApiClient({ baseUrl: "https://app.example", credentials: "include" });
  const downloadPath = "/api/admin/artifact-transfers/fixture/content";
  it("never returns configured URL credentials or accepts non-HTTP and authority-replacing targets", () => {
    for (const baseUrl of [
      "https://username:secret@app.example",
      "file:///tmp/app",
      "data:text/plain,secret",
    ]) {
      const scoped = createApiClient({ baseUrl, credentials: "include" });
      let error: unknown;
      try {
        scoped.connectionTarget("/api/admin/jobs/a/events");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("secret");
    }
    for (const path of [
      "https://evil.test/api/jobs",
      "//evil.test/api/jobs",
      "/\\evil.test/api/jobs",
    ])
      expect(() => client.connectionTarget(path)).toThrow();
  });
  it("refuses an interceptor's changed byte request media type before fetch", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const intercepted = createApiClient({
      baseUrl: "https://api.example",
      headerInterceptor: () => ({ "content-type": "application/json" }),
    });
    await expect(
      intercepted.request(
        downloadPath,
        { method: "PUT", body: new Blob([new Uint8Array([0, 255])]) },
        async (response) => response.status,
        {
          headers: { "content-type": "application/octet-stream" },
          expectedRequestMediaType: "application/octet-stream",
        },
      ),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("constructs only a same-origin browser-owned native target", () => {
    vi.stubGlobal("window", { location: { origin: "https://app.example" } });
    expect(client.downloadTarget(downloadPath)).toEqual({
      url: `https://app.example${downloadPath}`,
      ownership: "browser",
    });
    for (const cfg of [
      { baseUrl: "https://other.example", credentials: "include" as const },
      { baseUrl: "https://app.example", credentials: "omit" as const },
      {
        baseUrl: "https://app.example",
        credentials: "include" as const,
        headerInterceptor: () => ({}),
      },
    ])
      expect(() => createApiClient(cfg).downloadTarget(downloadPath)).toThrow();
    expect(() => client.downloadTarget("//foreign.example/file")).toThrow();
    expect(() => client.downloadTarget(`${downloadPath}#fragment`)).toThrow();
  });
});

describe("proxyImageUrl", () => {
  const proxied = (target: string) =>
    `https://web.example/api/image-proxy?url=${encodeURIComponent(target)}`;

  it.each([
    ["https://img.example/a.png", "https://img.example/a.png"],
    ["http://img.example/a.png", "http://img.example/a.png"],
    ["HTTPS://img.example/a.png", "https://img.example/a.png"],
    ["Http://IMG.example/a.png", "http://img.example/a.png"],
    ["//img.example/a.png", "https://img.example/a.png"],
    ["  https://img.example/a.png", "https://img.example/a.png"],
    ["https://img.example/a b.png?x=1&y=2", "https://img.example/a%20b.png?x=1&y=2"],
  ])("sends %j through the proxy", (input, target) => {
    configureApiClient({ baseUrl: "https://web.example", credentials: "include" });
    expect(proxyImageUrl(input)).toBe(proxied(target));
  });

  it.each([
    "/static/pin.png",
    "pin.png",
    "./pin.png",
    "../pin.png",
    "?size=2",
    "#fragment",
    "data:image/png;base64,iVBORw0KGgo=",
    "blob:https://web.example/1b2c3d",
    "javascript:alert(1)",
    "ftp://img.example/a.png",
    "",
  ])("returns %j unchanged", (input) => {
    configureApiClient({ baseUrl: "https://web.example", credentials: "include" });
    expect(proxyImageUrl(input)).toBe(input);
  });
});
