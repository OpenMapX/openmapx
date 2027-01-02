import "../test/integration-http";
import { createNoopLogger } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../integration-clients";

const options = { maxBytes: 32, contentTypes: ["application/xml"] } as const;
const encode = (text: string) => new TextEncoder().encode(text);

function controlledResponse(headers: Record<string, string> = {}) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        start(value) {
          controller = value;
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    { headers: { "Content-Type": "application/xml", ...headers } },
  );
  return { response, controller, cancel };
}

afterEach(() => vi.unstubAllGlobals());

describe("integration host text and streaming transport", () => {
  it("rechecks the generation's destination policy before dispatching a redirect", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.redirect("https://hosted.test"))
      .mockResolvedValueOnce(
        new Response("ok", { headers: { "Content-Type": "application/xml" } }),
      );
    vi.stubGlobal("fetch", fetch);
    const client = createHttpClient(createNoopLogger(), {
      allowDestination: (url) => url.hostname === "local.test",
    });
    await expect(client.getText("https://local.test/xml", options)).rejects.toMatchObject({
      code: "HTTP_DESTINATION_REFUSED",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("discards a buffered body when access is revoked between headers and the last chunk", async () => {
    let allowed = true;
    const { response, controller } = controlledResponse();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const client = createHttpClient(createNoopLogger(), { allowDestination: () => allowed });
    const stream = await client.getStream("https://api.test/feed", options);
    const reader = stream.stream.getReader();
    const pending = reader.read();
    allowed = false;
    controller.enqueue(encode("private"));
    await expect(pending).rejects.toMatchObject({ code: "HTTP_DESTINATION_REFUSED" });
  });
  it("posts raw XML without JSON encoding and returns selected headers", async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(
        new Response("<reply>ä</reply>", {
          headers: { "Content-Type": "Application/XML; charset=utf-8", ETag: '"v1"' },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await createHttpClient(createNoopLogger()).postText(
      "https://api.test/xml",
      "<request/>",
      { ...options, headers: { "Content-Type": "application/xml" }, responseHeaders: ["ETAG"] },
    );
    expect(result).toEqual({ status: 200, headers: { etag: '"v1"' }, body: "<reply>ä</reply>" });
    expect(fetch.mock.calls[0]?.[1]?.body).toBe("<request/>");
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("content-type")).toBe(
      "application/xml",
    );
  });

  it("returns bounded non-success text even when it is HTML instead of the requested format", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response("<h1>Missing</h1>", { status: 404 })),
    );
    const result = await createHttpClient(createNoopLogger()).getText(
      "https://api.test/xml",
      options,
    );
    expect(result.status).toBe(404);
    expect(result.body).toBe("<h1>Missing</h1>");
  });

  it("uses a fallback only for an absent content type", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(encode("zip")))
      .mockResolvedValueOnce(new Response("<html/>"));
    vi.stubGlobal("fetch", fetch);
    const client = createHttpClient(createNoopLogger());
    const binaryOptions = {
      maxBytes: 3,
      contentTypes: ["application/zip"],
      fallbackContentType: "application/zip",
    };
    expect((await client.getBytes("https://api.test/archive", binaryOptions)).bytes).toEqual(
      encode("zip"),
    );
    await expect(client.getBytes("https://api.test/html", binaryOptions)).rejects.toThrow(
      /content type/i,
    );
  });

  it.each<Record<string, string>>([{ "Content-Type": "text/html" }, { "Content-Length": "100" }])(
    "cancels rejected stream responses before returning them: %s",
    async (headers) => {
      const source = controlledResponse(headers);
      vi.stubGlobal(
        "fetch",
        vi.fn(() => source.response),
      );
      await expect(
        createHttpClient(createNoopLogger()).getStream("https://api.test/feed", options),
      ).rejects.toThrow();
      expect(source.cancel).toHaveBeenCalledOnce();
    },
  );

  it("enforces streamed bytes rather than character counts and cancels overflow", async () => {
    const source = controlledResponse();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => source.response),
    );
    const work = createHttpClient(createNoopLogger()).getText("https://api.test/xml", {
      ...options,
      maxBytes: 3,
    });
    source.controller.enqueue(encode("ää"));
    await expect(work).rejects.toThrow(/too large/i);
    expect(source.cancel).toHaveBeenCalledOnce();
  });

  it("streams without eagerly draining the source and forwards consumer cancellation", async () => {
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(encode("x"));
    });
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response(source, { headers: { "Content-Type": "application/xml" } })),
    );
    const result = await createHttpClient(createNoopLogger()).getStream(
      "https://api.test/feed",
      options,
    );
    expect(pull).not.toHaveBeenCalled();
    const reader = result.stream.getReader();
    expect((await reader.read()).value).toEqual(encode("x"));
    expect(pull).toHaveBeenCalledOnce();
    await reader.cancel("download abandoned");
    expect(cancel).toHaveBeenCalledWith("download abandoned");
  });

  it.each(["caller", "timeout"] as const)(
    "cancels a body stalled after headers on %s cancellation",
    async (mode) => {
      const source = controlledResponse();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => source.response),
      );
      const caller = new AbortController();
      const result = await createHttpClient(createNoopLogger()).getStream("https://api.test/feed", {
        ...options,
        signal: caller.signal,
        timeoutMs: mode === "timeout" ? 20 : 10_000,
      });
      const read = result.stream.getReader().read();
      const assertion = expect(read).rejects.toThrow();
      if (mode === "caller") caller.abort(new Error("retired"));
      await assertion;
      expect(source.cancel).toHaveBeenCalledOnce();
    },
  );

  it("returns bounded non-success streams without enforcing the successful content type", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response("denied", { status: 403 })),
    );
    const result = await createHttpClient(createNoopLogger()).getStream(
      "https://api.test/feed",
      options,
    );
    expect(result.status).toBe(403);
    expect(await new Response(result.stream).text()).toBe("denied");
  });

  it("follows opt-in 203 redirects, strips credentials, and retains one deadline signal", async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response()));
    fetch.mockResolvedValueOnce(
      new Response(null, { status: 203, headers: { Location: "https://downloads.test/feed" } }),
    );
    fetch.mockResolvedValueOnce(
      new Response("<feed/>", { headers: { "Content-Type": "application/xml" } }),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await createHttpClient(createNoopLogger()).getText("https://api.test/feed", {
      ...options,
      headers: { Authorization: "Bearer private" },
      redirect: { allowedHosts: ["downloads.test"], follow203: true },
    });
    expect(result.body).toBe("<feed/>");
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.test/feed",
      "https://downloads.test/feed",
    ]);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).has("Authorization")).toBe(false);
    expect(fetch.mock.calls[1]?.[1]?.signal).toBe(fetch.mock.calls[0]?.[1]?.signal);
  });

  it("rejects untrusted redirects and cancels the intermediate body", async () => {
    const source = controlledResponse();
    const response = new Response(source.response.body, {
      status: 302,
      headers: { Location: "https://evil.test/data" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => response),
    );
    await expect(
      createHttpClient(createNoopLogger()).getText("https://api.test/feed", {
        ...options,
        redirect: { allowedHosts: ["downloads.test"] },
      }),
    ).rejects.toThrow(/not allowed/i);
    expect(source.cancel).toHaveBeenCalledOnce();
  });

  it("does not turn an empty redirect allowlist into unrestricted following", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () => new Response(null, { status: 302, headers: { Location: "https://evil.test/data" } }),
      ),
    );
    await expect(
      createHttpClient(createNoopLogger()).getText("https://api.test/feed", {
        ...options,
        redirect: { allowedHosts: [] },
      }),
    ).rejects.toThrow(/allowlist|not allowed/i);
  });

  it("supports the same redirect policy for bounded JSON and bytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { Location: "https://downloads.test/json" } }),
        )
        .mockResolvedValueOnce(
          new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } }),
        )
        .mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { Location: "https://downloads.test/zip" } }),
        )
        .mockResolvedValueOnce(
          new Response(encode("zip"), { headers: { "Content-Type": "application/zip" } }),
        ),
    );
    const client = createHttpClient(createNoopLogger());
    const redirect = { allowedHosts: ["downloads.test"] };
    expect(
      (
        await client.getResponse("https://api.test/json", {
          ...options,
          contentTypes: ["application/json"],
          redirect,
        })
      ).body,
    ).toEqual({ ok: true });
    expect(
      (
        await client.getBytes("https://api.test/zip", {
          ...options,
          contentTypes: ["application/zip"],
          redirect,
        })
      ).bytes,
    ).toEqual(encode("zip"));
  });

  it("retains the JSON format check even if a caller allowlists an unrelated media type", async () => {
    const source = controlledResponse({ "Content-Type": "text/html" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => source.response),
    );
    const work = createHttpClient(createNoopLogger()).postResponse(
      "https://api.test/json",
      {},
      {
        ...options,
        contentTypes: ["text/html"],
      },
    );
    source.controller.enqueue(encode('{"ok":true}'));
    source.controller.close();
    await expect(work).rejects.toThrow(/content type/i);
  });

  it("retains same-origin credentials and never restores them after crossing an origin", async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response()));
    for (const location of [
      "https://api.test/same",
      "https://downloads.test/feed",
      "https://api.test/again",
    ]) {
      fetch.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { Location: location } }),
      );
    }
    fetch.mockResolvedValueOnce(
      new Response("<feed/>", { headers: { "Content-Type": "application/xml" } }),
    );
    vi.stubGlobal("fetch", fetch);
    await createHttpClient(createNoopLogger()).getText("https://api.test/feed", {
      ...options,
      headers: {
        Authorization: "Bearer private",
        Cookie: "private=1",
        "Proxy-Authorization": "private",
      },
      redirect: { allowedHosts: ["api.test", "downloads.test"] },
    });
    for (const header of ["Authorization", "Cookie", "Proxy-Authorization"]) {
      expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).has(header))).toEqual([
        true,
        true,
        false,
        false,
      ]);
    }
  });

  it("honors 303 by replacing a raw text POST with a GET", async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response()));
    fetch.mockResolvedValueOnce(
      new Response(null, { status: 303, headers: { Location: "/answer" } }),
    );
    fetch.mockResolvedValueOnce(
      new Response("<answer/>", { headers: { "Content-Type": "application/xml" } }),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await createHttpClient(createNoopLogger()).postText(
      "https://api.test/xml",
      "<request/>",
      {
        ...options,
        redirect: { allowedHosts: ["api.test"] },
      },
    );
    expect(result.body).toBe("<answer/>");
    expect(fetch.mock.calls[1]?.[1]?.method).toBe("GET");
    expect(fetch.mock.calls[1]?.[1]?.body).toBeUndefined();
  });

  it("aborts unread streams and does not wait forever for a source cancellation hook", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response(body, { headers: { "Content-Type": "application/xml" } })),
    );
    const controller = new AbortController();
    const result = await createHttpClient(createNoopLogger()).getStream("https://api.test/feed", {
      ...options,
      signal: controller.signal,
    });
    controller.abort(new Error("retired before read"));
    await expect(result.stream.getReader().read()).rejects.toThrow("retired before read");
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });
});

describe("redirect cleanup ownership", () => {
  it.each(["abort", "timeout"])(
    "honors %s while an intermediate cancel hook hangs",
    async (mode) => {
      vi.useFakeTimers();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const timer = new AbortController();
        setTimeout(() => timer.abort(new DOMException("Timed out", "TimeoutError")), ms);
        return timer.signal;
      });
      try {
        const cancel = vi.fn(() => new Promise<void>(() => {}));
        const fetch = vi.fn(
          () =>
            new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }), {
              status: 302,
              headers: { Location: "/next" },
            }),
        );
        vi.stubGlobal("fetch", fetch);
        const controller = new AbortController();
        const outcome = createHttpClient(createNoopLogger())
          .getText("https://api.test/start", {
            ...options,
            signal: controller.signal,
            timeoutMs: 20,
            redirect: { allowedHosts: ["api.test"] },
          })
          .then(
            () => "resolved",
            () => "rejected",
          );
        await vi.advanceTimersByTimeAsync(1);
        expect(cancel).toHaveBeenCalledOnce();
        if (mode === "abort") controller.abort(new Error("retired"));
        await vi.advanceTimersByTimeAsync(20);
        let settled = false;
        void outcome.then(() => {
          settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(true);
        expect(await outcome).toBe("rejected");
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        timeout.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});

describe("trusted redirect transport security", () => {
  it("refuses a public redirect into an exempt private host", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input) =>
        String(input).includes("api.test")
          ? Promise.resolve(
              new Response(null, {
                status: 302,
                headers: { Location: "https://own-engine/private" },
              }),
            )
          : Promise.resolve(
              new Response("<private/>", { headers: { "content-type": "application/xml" } }),
            ),
      ),
    );
    await expect(
      createHttpClient(createNoopLogger(), { allowPrivateHosts: ["own-engine"] }).getText(
        "https://api.test/start",
        options,
      ),
    ).rejects.toMatchObject({ name: "HttpDestinationError", reason: "policy" });
  });

  // The server behind an entered address may be a third party's.
  it.each([
    ["a service of the instance", "http://engine:8080/private"],
    ["another entered address", "https://192.168.1.10:8443/private"],
    ["another port of the same host", "https://feeds.partner.test:8443/private"],
  ])("refuses a redirect from one entered address to %s", async (_name, target) => {
    const fetch = vi.fn(async (input: unknown) =>
      String(input) === "https://feeds.partner.test/start"
        ? new Response(null, { status: 302, headers: { Location: target } })
        : new Response("<private/>", { headers: { "content-type": "application/xml" } }),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(
      createHttpClient(createNoopLogger(), {
        allowPrivateHosts: ["engine"],
        engineOrigins: [
          "https://feeds.partner.test",
          "https://feeds.partner.test:8443",
          "https://192.168.1.10:8443",
        ],
      }).getText("https://feeds.partner.test/start", options),
    ).rejects.toMatchObject({ name: "HttpDestinationError", reason: "policy" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps an endpoint's token when its server leads to another site", async () => {
    const fetch = vi.fn(async (input: unknown, _init?: RequestInit) =>
      String(input).startsWith("https://engine.test")
        ? Response.redirect("https://elsewhere.test/route")
        : new Response("<ok/>", { headers: { "content-type": "application/xml" } }),
    );
    vi.stubGlobal("fetch", fetch);
    await createHttpClient(createNoopLogger(), {
      engineOrigins: ["https://engine.test"],
      authorization: { origin: "https://engine.test", value: "Bearer secret" },
    }).getText("https://engine.test/route", options);
    const sent = fetch.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("authorization"),
    );
    expect(sent).toEqual(["Bearer secret", null]);
  });

  it("checks the address that serves the body, not the one that redirected to it", async () => {
    let hosted = true;
    const { response, controller } = controlledResponse();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.redirect("https://hosted.test/feed"))
        .mockResolvedValueOnce(response),
    );
    const client = createHttpClient(createNoopLogger(), {
      allowDestination: (url) => url.hostname === "local.test" || hosted,
    });
    const { stream } = await client.getStream("https://local.test/feed", options);
    const pending = stream.getReader().read();
    hosted = false;
    controller.enqueue(encode("hosted"));
    await expect(pending).rejects.toMatchObject({ code: "HTTP_DESTINATION_REFUSED" });
  });

  it("rejects URL credentials even for an exempt host", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("<private/>", { headers: { "content-type": "application/xml" } }),
        ),
    );
    await expect(
      createHttpClient(createNoopLogger(), { allowPrivateHosts: ["own-engine"] }).getText(
        "http://user:pass@own-engine/private",
        options,
      ),
    ).rejects.toMatchObject({ name: "HttpDestinationError", reason: "policy" });
  });
  it.each(["http://api.test/next", "https://user:password@api.test/next"])(
    "rejects unsafe target %s before sending a POST body",
    async (target) => {
      const cancel = vi.fn();
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }), {
            status: 307,
            headers: { Location: target },
          }),
        )
        .mockResolvedValueOnce(
          new Response("<ok/>", { headers: { "content-type": "application/xml" } }),
        );
      vi.stubGlobal("fetch", fetch);
      await expect(
        createHttpClient(createNoopLogger()).postText(
          "https://api.test/ojp",
          "<private-location/>",
          { ...options, redirect: { allowedHosts: ["api.test"] } },
        ),
      ).rejects.toThrow(/redirect/i);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );
});

it("does not expose rejected Location credentials in errors", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Response(null, {
          status: 307,
          headers: { Location: "https://private-user:private-password@api.test/next" },
        }),
    ),
  );
  const error = await createHttpClient(createNoopLogger())
    .getText("https://api.test/start", { ...options, redirect: { allowedHosts: ["api.test"] } })
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain("private-user");
  expect(String(error)).not.toContain("private-password");
});

describe("redirect refusal messages", () => {
  // Provider keys often sit in the query string, and these errors reach logs and
  // an integration's load error, so they name neither the path nor the query.
  function redirectingFetch() {
    const fetch = vi.fn(
      (url: string) =>
        new Response(null, {
          status: 302,
          headers: { Location: `${new URL(url).pathname}?appid=secret-key&hop=next` },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  function expectNoTarget(error: unknown) {
    expect(error).toBeInstanceOf(Error);
    for (const text of [String(error), String((error as Error).cause ?? "")]) {
      expect(text).not.toContain("secret-key");
      expect(text).not.toContain("private-path");
      expect(text).not.toContain("api.test");
    }
  }

  it("refuses a redirect for a credential-bearing request with a fixed message", async () => {
    const fetch = redirectingFetch();
    const error = await createHttpClient(createNoopLogger())
      .get("https://api.test/private-path", {
        params: { appid: "secret-key" },
        headers: { "x-api-key": "secret-key" },
      })
      .catch((failure: unknown) => failure);
    expectNoTarget(error);
    expect(String(error)).toContain("integration HTTP redirect refused");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("refuses a redirect under an explicit error policy with a fixed message", async () => {
    redirectingFetch();
    const error = await createHttpClient(createNoopLogger())
      .getText("https://api.test/private-path?appid=secret-key", {
        ...options,
        redirect: "error",
      })
      .catch((failure: unknown) => failure);
    expectNoTarget(error);
    expect(String(error)).toContain("integration HTTP redirect refused");
  });

  it.each([
    ["an explicit limit", { allowedHosts: ["api.test"], maxRedirects: 2 }, 3],
    ["the default limit", undefined, 9],
  ] as const)("stops at %s with a fixed message", async (_name, redirect, requests) => {
    const fetch = redirectingFetch();
    const error = await createHttpClient(createNoopLogger())
      .getText("https://api.test/private-path?appid=secret-key", { ...options, redirect })
      .catch((failure: unknown) => failure);
    expectNoTarget(error);
    expect(String(error)).toContain("integration HTTP redirect limit exceeded");
    expect(fetch).toHaveBeenCalledTimes(requests);
  });
});

describe("explicit text/stream success statuses", () => {
  it.each(["getText", "postText", "getStream"] as const)(
    "preserves status and bounded bodies for %s outside its success set",
    async (method) => {
      for (const [status, body, media] of [
        [201, "created", "text/plain"],
        [204, null, undefined],
        [400, '{"detail":"invalid"}', "application/problem+json"],
        [429, "slow down", "text/plain"],
      ] as const) {
        vi.stubGlobal(
          "fetch",
          vi.fn(
            () => new Response(body, { status, headers: media ? { "Content-Type": media } : {} }),
          ),
        );
        const client = createHttpClient(createNoopLogger());
        const settings = {
          maxBytes: 32,
          contentTypes: ["application/json"],
          successStatuses: [200],
        };
        const result =
          method === "postText"
            ? await client.postText("https://api.test/json", "request", settings)
            : await client[method]("https://api.test/json", settings);
        expect(result.status).toBe(status);
        expect("stream" in result ? await new Response(result.stream).text() : result.body).toBe(
          body ?? "",
        );
      }
    },
  );
  it.each(["getText", "postText", "getStream"] as const)(
    "still enforces the declared success media type for %s",
    async (method) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () => new Response("wrong", { status: 200, headers: { "Content-Type": "text/plain" } }),
        ),
      );
      const client = createHttpClient(createNoopLogger());
      const settings = { maxBytes: 32, contentTypes: ["application/json"], successStatuses: [200] };
      await expect(
        method === "postText"
          ? client.postText("https://api.test/json", "request", settings)
          : client[method]("https://api.test/json", settings),
      ).rejects.toThrow(/content type/i);
    },
  );
  it.each([[], [199], [300], [200.5], [NaN]].map((successStatuses) => ({ successStatuses })))(
    "rejects invalid success status sets %j",
    async ({ successStatuses }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Response("{}", { headers: { "Content-Type": "application/json" } })),
      );
      await expect(
        createHttpClient(createNoopLogger()).getText("https://api.test/json", {
          maxBytes: 32,
          contentTypes: ["application/json"],
          successStatuses,
        }),
      ).rejects.toThrow(/success statuses/i);
    },
  );
  it("retains all-2xx default media validation and does not alter JSON/bytes semantics", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response("text", { status: 201, headers: { "Content-Type": "text/plain" } })),
    );
    const client = createHttpClient(createNoopLogger());
    const settings = { maxBytes: 32, contentTypes: ["application/json"] };
    await expect(client.getText("https://api.test/json", settings)).rejects.toThrow(
      /content type/i,
    );
    await expect(
      client.getBytes("https://api.test/json", { ...settings, successStatuses: [200] }),
    ).rejects.toThrow(/content type/i);
    await expect(
      client.getResponse("https://api.test/json", { ...settings, successStatuses: [200] }),
    ).rejects.toThrow(/content type/i);
  });
  it("keeps streamed byte ceilings and cancellation outside the success set", async () => {
    const source = controlledResponse();
    const response = new Response(source.response.body, {
      status: 201,
      headers: { "Content-Type": "text/plain" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => response),
    );
    const result = await createHttpClient(createNoopLogger()).getStream("https://api.test/json", {
      maxBytes: 3,
      contentTypes: ["application/json"],
      successStatuses: [200],
    });
    const read = new Response(result.stream).text();
    source.controller.enqueue(encode("ää"));
    await expect(read).rejects.toThrow(/too large/i);
    expect(source.cancel).toHaveBeenCalledOnce();
  });
  it("keeps the request deadline on stalled bodies outside the success set", async () => {
    const source = controlledResponse();
    const response = new Response(source.response.body, {
      status: 201,
      headers: { "Content-Type": "text/plain" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => response),
    );
    const result = await createHttpClient(createNoopLogger()).getStream("https://api.test/json", {
      maxBytes: 32,
      timeoutMs: 20,
      contentTypes: ["application/json"],
      successStatuses: [200],
    });
    await expect(result.stream.getReader().read()).rejects.toThrow();
    expect(source.cancel).toHaveBeenCalledOnce();
  });
});

it("checks serving state after an admission wait", async () => {
  const order: string[] = [];
  const fetch = vi.fn(
    async () => new Response("ok", { headers: { "Content-Type": "application/xml" } }),
  );
  vi.stubGlobal("fetch", fetch);
  const client = createHttpClient(createNoopLogger(), {
    allowDestination: () => true,
    admit: async () => {
      order.push("admit");
    },
  });
  await expect(
    client.postText("https://api.test/path", "data", {
      ...options,
      beforeDispatch: async (signal) => {
        signal.throwIfAborted();
        order.push("observe");
        throw Error("generation changed");
      },
    }),
  ).rejects.toThrow("generation changed");
  expect(order).toEqual(["admit", "observe"]);
  expect(fetch).not.toHaveBeenCalled();
});
