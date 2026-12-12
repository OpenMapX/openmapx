import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const undiciLifecycle = vi.hoisted(() => ({
  close: vi.fn().mockResolvedValue(undefined),
  destroy: vi.fn().mockResolvedValue(undefined),
}));
const fileLifecycle = vi.hoisted(() => ({
  actualRename: undefined as typeof import("node:fs/promises")["rename"] | undefined,
  actualRm: undefined as typeof import("node:fs/promises")["rm"] | undefined,
  rename: vi.fn(),
  rm: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fileLifecycle.actualRename = actual.rename;
  fileLifecycle.actualRm = actual.rm;
  fileLifecycle.rename.mockImplementation(actual.rename);
  fileLifecycle.rm.mockImplementation(actual.rm);
  return { ...actual, rename: fileLifecycle.rename, rm: fileLifecycle.rm };
});

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(),
}));

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    Agent: vi.fn(function PinnedAgent() {
      return { close: undiciLifecycle.close, destroy: undiciLifecycle.destroy };
    }),
    fetch: vi.fn(),
  };
});

// Import AFTER vi.mock so the mocked lookup is captured. We re-import the
// mocked module to drive the mock.
import { lookup as dnsLookup } from "node:dns/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { createPinnedFetchTransport } from "../http/pinned-fetch";
import {
  assertResolvesToPublicIp,
  resolvePublicConnectionAddresses,
  SafeFetchHttpError,
  SafePostError,
  safeDownload,
  safeFetchJson,
  safeFetchJsonResponse,
  safeFetchStatus,
  safeFetchText,
  safePostJson,
} from "../http/safe-download";
import { mobilityHttpTransport } from "../mobility-http-transport";
import { enablePublicOverpassPolicy, setOsmQueryEngineState } from "../utils/osm-query-state";

// dnsLookup has overloads that confuse vi.mocked; cast to a simple mock.
const lookupMock = dnsLookup as unknown as ReturnType<typeof vi.fn>;
const undiciFetchMock = undiciFetch as unknown as ReturnType<typeof vi.fn>;
const renameMock = fileLifecycle.rename;
const rmMock = fileLifecycle.rm;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function settlesWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

afterEach(() => {
  vi.useRealTimers();
  lookupMock.mockReset();
  undiciFetchMock.mockReset();
  undiciLifecycle.close.mockReset();
  undiciLifecycle.close.mockResolvedValue(undefined);
  undiciLifecycle.destroy.mockReset();
  undiciLifecycle.destroy.mockResolvedValue(undefined);
  const actualRename = fileLifecycle.actualRename;
  const actualRm = fileLifecycle.actualRm;
  if (!actualRename || !actualRm) throw new Error("safe-download filesystem fixtures unavailable");
  renameMock.mockReset();
  renameMock.mockImplementation(actualRename);
  rmMock.mockReset();
  rmMock.mockImplementation(actualRm);
});

describe("createPinnedFetchTransport cleanup deadlines", () => {
  it("forces a separately bounded destroy when graceful close never settles", async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => await new Promise<void>(() => {}));
    const destroy = vi.fn().mockResolvedValue(undefined);
    const response = makeResponse({ bodyText: "archive" });
    const transport = createPinnedFetchTransport({
      createDispatcher: () => ({ close, destroy }),
      fetchImplementation: async () => response,
    });
    await transport.fetch(
      "https://origin.test/feed.zip",
      [{ address: "93.184.216.34", family: 4 }],
      {},
    );

    let outcome = "pending";
    const release = transport.releaseResponse(response).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(outcome).toBe("resolved");
    expect(destroy).toHaveBeenCalled();
    await release;
  });

  it("returns within its total budget and retains retry ownership when destroy never settles", async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => await new Promise<void>(() => {}));
    const destroy = vi.fn(async () => await new Promise<void>(() => {}));
    const response = makeResponse({ bodyText: "archive" });
    const transport = createPinnedFetchTransport({
      createDispatcher: () => ({ close, destroy }),
      fetchImplementation: async () => response,
    });
    await transport.fetch(
      "https://origin.test/feed.zip",
      [{ address: "93.184.216.34", family: 4 }],
      {},
    );

    let outcome = "pending";
    const release = transport.releaseResponse(response).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(outcome).toBe("rejected");
    close.mockResolvedValue(undefined);
    destroy.mockResolvedValue(undefined);
    const recovered = transport.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(recovered).resolves.toBeUndefined();
    await release;
  });
});

describe("assertResolvesToPublicIp", () => {
  it("rejects when DNS returns loopback IPv4", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    await expect(assertResolvesToPublicIp("sneaky.test")).rejects.toMatchObject({
      reason: "policy",
    });
  });

  it("rejects when DNS returns a private RFC1918 IPv4", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(assertResolvesToPublicIp("sneaky.test")).rejects.toMatchObject({
      reason: "policy",
    });
  });

  it("rejects when ANY returned record is private (dual-stack rebinding guard)", async () => {
    lookupMock.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(assertResolvesToPublicIp("sneaky.test")).rejects.toMatchObject({
      reason: "policy",
    });
  });

  it("rejects when DNS returns no records", async () => {
    lookupMock.mockResolvedValueOnce([]);
    await expect(assertResolvesToPublicIp("unknown.test")).rejects.toMatchObject({
      reason: "resolution",
    });
  });

  it.each([
    { address: "0.0.0.0", family: 4, label: "IPv4 this-network start" },
    { address: "0.255.255.255", family: 4, label: "IPv4 this-network end" },
    { address: "10.0.0.0", family: 4, label: "IPv4 private start" },
    { address: "10.255.255.255", family: 4, label: "IPv4 private end" },
    { address: "100.64.0.0", family: 4, label: "IPv4 CGNAT start" },
    { address: "100.127.255.255", family: 4, label: "IPv4 CGNAT end" },
    { address: "127.255.255.255", family: 4, label: "IPv4 loopback end" },
    { address: "169.254.0.0", family: 4, label: "IPv4 link-local start" },
    { address: "169.254.255.255", family: 4, label: "IPv4 link-local end" },
    { address: "172.16.0.0", family: 4, label: "IPv4 private /12 start" },
    { address: "172.31.255.255", family: 4, label: "IPv4 private /12 end" },
    { address: "192.0.0.0", family: 4, label: "IPv4 protocol assignments start" },
    { address: "192.0.0.255", family: 4, label: "IPv4 protocol assignments end" },
    { address: "192.0.2.0", family: 4, label: "IPv4 TEST-NET-1 start" },
    { address: "192.0.2.255", family: 4, label: "IPv4 TEST-NET-1 end" },
    { address: "192.88.99.0", family: 4, label: "IPv4 deprecated 6to4 relay start" },
    { address: "192.88.99.255", family: 4, label: "IPv4 deprecated 6to4 relay end" },
    { address: "192.168.0.0", family: 4, label: "IPv4 private /16 start" },
    { address: "192.168.255.255", family: 4, label: "IPv4 private /16 end" },
    { address: "198.18.0.0", family: 4, label: "IPv4 benchmark start" },
    { address: "198.19.255.255", family: 4, label: "IPv4 benchmark end" },
    { address: "198.51.100.0", family: 4, label: "IPv4 TEST-NET-2 start" },
    { address: "198.51.100.255", family: 4, label: "IPv4 TEST-NET-2 end" },
    { address: "203.0.113.0", family: 4, label: "IPv4 TEST-NET-3 start" },
    { address: "203.0.113.255", family: 4, label: "IPv4 TEST-NET-3 end" },
    { address: "224.0.0.0", family: 4, label: "IPv4 multicast start" },
    { address: "239.255.255.255", family: 4, label: "IPv4 multicast end" },
    { address: "240.0.0.0", family: 4, label: "IPv4 reserved start" },
    { address: "255.255.255.255", family: 4, label: "IPv4 limited broadcast" },
    { address: "::", family: 6, label: "IPv6 unspecified" },
    { address: "::1", family: 6, label: "IPv6 loopback" },
    { address: "64:ff9b::a00:1", family: 6, label: "IPv6 translation of private IPv4" },
    { address: "100::1", family: 6, label: "IPv6 discard-only" },
    { address: "2001::1", family: 6, label: "IPv6 special-purpose assignments" },
    {
      address: "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
      family: 6,
      label: "IPv6 special-purpose assignments end",
    },
    { address: "2001:2::1", family: 6, label: "IPv6 benchmarking" },
    { address: "2001:db8::1", family: 6, label: "IPv6 documentation" },
    {
      address: "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
      family: 6,
      label: "IPv6 documentation end",
    },
    { address: "2002::", family: 6, label: "IPv6 deprecated 6to4 start" },
    {
      address: "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      family: 6,
      label: "IPv6 deprecated 6to4 end",
    },
    { address: "3ffe::1", family: 6, label: "IPv6 former 6bone" },
    { address: "3fff::1", family: 6, label: "IPv6 documentation prefix" },
    {
      address: "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
      family: 6,
      label: "IPv6 documentation prefix end",
    },
    { address: "fc00::1", family: 6, label: "IPv6 ULA start" },
    { address: "fdff:ffff::1", family: 6, label: "IPv6 ULA end" },
    { address: "fe80::1", family: 6, label: "IPv6 link-local start" },
    { address: "fea0::1", family: 6, label: "IPv6 link-local interior" },
    { address: "febf:ffff::1", family: 6, label: "IPv6 link-local end" },
    { address: "fec0::1", family: 6, label: "IPv6 deprecated site-local" },
    { address: "ff02::1", family: 6, label: "IPv6 multicast" },
    { address: "::ffff:127.0.0.1", family: 6, label: "IPv4-mapped dotted loopback" },
    { address: "::ffff:7f00:1", family: 6, label: "IPv4-mapped hexadecimal loopback" },
    {
      address: "0000:0000:0000:0000:0000:ffff:0a00:0001",
      family: 6,
      label: "IPv4-mapped expanded private address",
    },
    { address: "::ffff:6440:1", family: 6, label: "IPv4-mapped hexadecimal CGNAT" },
    { address: "::ffff:c000:201", family: 6, label: "IPv4-mapped TEST-NET" },
  ])("rejects the non-public DNS answer: $label", async ({ address, family }) => {
    lookupMock.mockResolvedValueOnce([{ address, family }]);

    await expect(assertResolvesToPublicIp("fixture.test")).rejects.toThrow(/non-public|private/i);
  });

  it.each([
    { address: "1.0.0.0", family: 4 },
    { address: "100.63.255.255", family: 4 },
    { address: "100.128.0.0", family: 4 },
    { address: "172.15.255.255", family: 4 },
    { address: "172.32.0.0", family: 4 },
    { address: "192.0.1.255", family: 4 },
    { address: "192.0.3.0", family: 4 },
    { address: "198.17.255.255", family: 4 },
    { address: "198.20.0.0", family: 4 },
    { address: "223.255.255.255", family: 4 },
    { address: "2001:200::", family: 6 },
    { address: "3fff:1000::", family: 6 },
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "2a00:1450:4001:801::200e", family: 6 },
    { address: "::ffff:93.184.216.34", family: 6 },
    { address: "::ffff:5db8:d822", family: 6 },
  ])("accepts a representative globally routable DNS answer: $address", async (answer) => {
    lookupMock.mockResolvedValueOnce([answer]);

    await expect(assertResolvesToPublicIp("fixture.test")).resolves.toBeUndefined();
  });

  it("does not disclose a rejected internal address in its error", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.23.45.67", family: 4 }]);

    let error: Error | undefined;
    try {
      await assertResolvesToPublicIp("fixture.test");
    } catch (caught) {
      error = caught as Error;
    }

    expect(error).toBeInstanceOf(Error);
    if (!error) throw new Error("expected a rejected internal address");
    expect(error.message).toMatch(/non-public|private/i);
    expect(error.message).not.toContain("10.23.45.67");
  });

  it("bounds public-address resolution with the caller signal", async () => {
    lookupMock.mockImplementation(async () => await new Promise(() => {}));
    const controller = new AbortController();
    const resolution = resolvePublicConnectionAddresses(
      new URL("https://fixture.test"),
      controller.signal,
    );

    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
    const result = await Promise.race([
      resolution.catch((error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve("still pending"), 50)),
    ]);

    expect(result).toMatchObject({ name: "TimeoutError" });
  });

  it("does not start DNS resolution for an already-aborted caller", async () => {
    lookupMock.mockRejectedValue(new Error("late DNS failure"));
    const controller = new AbortController();
    controller.abort(new Error("caller already aborted"));

    await expect(
      resolvePublicConnectionAddresses(new URL("https://fixture.test"), controller.signal),
    ).rejects.toThrow("caller already aborted");
    expect(lookupMock).not.toHaveBeenCalled();
  });
});

function makeResponse(opts: {
  status?: number;
  headers?: Record<string, string>;
  bodyText?: string;
  url?: string;
}): Response {
  const status = opts.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    url: opts.url ?? "",
    headers: new Headers(opts.headers ?? {}),
    body: new Response(opts.bodyText ?? "").body,
  } as unknown as Response;
}

function stubFetchSequence(...responses: Response[]): ReturnType<typeof vi.fn> {
  for (const response of responses) undiciFetchMock.mockResolvedValueOnce(response);
  return undiciFetchMock;
}

describe("safeFetchStatus", () => {
  it("returns successful response metadata without buffering the body", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({
        status: 204,
        url: "https://status.test/health",
        headers: { "x-request-id": "status-fixture" },
      }),
      body: { cancel },
    } as unknown as Response);

    const result = await safeFetchStatus("https://status.test/health");

    expect(result).toMatchObject({ status: 204, finalUrl: "https://status.test/health" });
    expect(result.headers.get("x-request-id")).toBe("status-fixture");
    expect(cancel).toHaveBeenCalledOnce();
    expect(undiciLifecycle.close).toHaveBeenCalledOnce();
    expect(undiciLifecycle.destroy).not.toHaveBeenCalled();
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(
      undiciLifecycle.close.mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY,
    );
  });

  it("returns non-success status metadata instead of throwing", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({ status: 503, url: "https://status.test/health" }),
      body: { cancel },
    } as unknown as Response);

    await expect(safeFetchStatus("https://status.test/health")).resolves.toMatchObject({
      status: 503,
      finalUrl: "https://status.test/health",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("follows a same-origin redirect and reports the final response", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 302,
        headers: { location: "https://status.test/ready" },
      }),
      makeResponse({ status: 200, url: "https://status.test/ready" }),
    );

    await expect(
      safeFetchStatus("https://status.test/health", {
        allowedRedirectOrigin: "https://status.test",
      }),
    ).resolves.toMatchObject({ status: 200, finalUrl: "https://status.test/ready" });
    expect(undiciFetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a redirect to a private destination", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({ status: 302, headers: { location: "http://127.0.0.1/internal" } }),
    );

    await expect(safeFetchStatus("https://status.test/health")).rejects.toThrow(/not allowed/i);
    expect(undiciFetchMock).toHaveBeenCalledOnce();
  });

  it("reports only the host after exhausting redirects with an encoded query key", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 302,
        headers: { location: "https://status.test/health?appid=fixture'secret" },
      }),
      makeResponse({
        status: 302,
        headers: { location: "https://status.test/health?appid=fixture'secret" },
      }),
    );

    await expect(
      safeFetchStatus("https://status.test/health?appid=fixture'secret", {
        maxRedirects: 1,
      }),
    ).rejects.toThrow(/^Too many redirects while fetching from status\.test$/);
  });

  it("blocks DNS rebinding before the connection opens", async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence();

    await expect(safeFetchStatus("https://rebind.test/health")).rejects.toMatchObject({
      reason: "policy",
    });
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses caller abort to stop a pending connection-time lookup", async () => {
    const lookupStarted = deferred();
    const controller = new AbortController();
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockImplementationOnce(async () => {
        lookupStarted.resolve();
        return await new Promise<never>(() => {});
      });
    const fetchMock = stubFetchSequence();
    const operation = safeFetchStatus("https://status.test/health", {
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    await lookupStarted.promise;

    controller.abort(new Error("fixture abort"));

    await expect(operation).rejects.toThrow(/fixture abort/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("safePostJson", () => {
  // These cases talk to real local servers, so the real Undici transport is restored.
  const agentMock = vi.mocked(Agent);
  const fakeAgent = agentMock.getMockImplementation();
  const servers: Server[] = [];

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("undici")>("undici");
    agentMock.mockImplementation(function RealAgent(
      options?: ConstructorParameters<typeof Agent>[0],
    ) {
      return new actual.Agent(options);
    } as unknown as NonNullable<typeof fakeAgent>);
    undiciFetchMock.mockImplementation(actual.fetch);
  });
  afterEach(async () => {
    if (fakeAgent) agentMock.mockImplementation(fakeAgent);
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function listen(
    handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
  ): Promise<{ url: string }> {
    const server = createServer((request, response) => void handler(request, response));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/hook` };
  }
  async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  it("posts JSON and never follows a redirect", async () => {
    let secondHits = 0;
    const bodies: string[] = [];
    const types: (string | undefined)[] = [];
    const methods: (string | undefined)[] = [];
    const second = await listen((_, response) => {
      secondHits += 1;
      response.end();
    });
    const first = await listen(async (request, response) => {
      methods.push(request.method);
      types.push(request.headers["content-type"]);
      bodies.push(await readBody(request));
      response.writeHead(302, { location: second.url });
      response.end();
    });

    await expect(
      safePostJson(
        first.url,
        { a: 1 },
        { allowPrivateHosts: ["127.0.0.1"], maxRedirects: 0, timeoutMs: 2_000 },
      ),
    ).resolves.toEqual({ status: 302 });
    expect(bodies).toEqual(['{"a":1}']);
    expect(methods).toEqual(["POST"]);
    expect(types).toEqual(["application/json"]);
    expect(secondHits).toBe(0);
  });

  it("returns any status without reading the response body", async () => {
    const receiver = await listen((_, response) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("receiver detail with secret-topic");
    });
    await expect(
      safePostJson(
        receiver.url,
        {},
        { allowPrivateHosts: ["127.0.0.1"], maxRedirects: 0, timeoutMs: 2_000 },
      ),
    ).resolves.toEqual({ status: 500 });
  });

  it("refuses a private host it was not given and reports errors without the URL", async () => {
    const error = await safePostJson(
      "http://127.0.0.1:9/secret-topic",
      {},
      { allowPrivateHosts: [], maxRedirects: 0, timeoutMs: 2_000 },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafePostError);
    expect(error).toMatchObject({ code: "refused", message: "Webhook request failed: refused" });
    expect(String((error as Error).message)).not.toContain("secret-topic");

    const slow = await listen(() => {});
    const timeout = await safePostJson(
      `${slow.url}?token=secret-topic`,
      {},
      { allowPrivateHosts: ["127.0.0.1"], maxRedirects: 0, timeoutMs: 200 },
    ).catch((caught: unknown) => caught);
    expect(timeout).toBeInstanceOf(SafePostError);
    expect(timeout).toMatchObject({ code: "timeout", message: "Webhook request failed: timeout" });
    expect(JSON.stringify(timeout)).not.toContain("secret-topic");
  });

  it("reports a refused connection and an unresolvable host by code only", async () => {
    const closed = await listen(() => {});
    const port = new URL(closed.url).port;
    await new Promise<void>((resolve) => servers.pop()?.close(() => resolve()));
    await expect(
      safePostJson(
        `http://127.0.0.1:${port}/secret-topic`,
        {},
        { allowPrivateHosts: ["127.0.0.1"], maxRedirects: 0, timeoutMs: 2_000 },
      ),
    ).rejects.toMatchObject({ code: "refused", message: "Webhook request failed: refused" });

    lookupMock.mockRejectedValue(
      Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
    );
    await expect(
      safePostJson(
        "https://missing.example/secret-topic",
        {},
        { allowPrivateHosts: [], maxRedirects: 0, timeoutMs: 2_000 },
      ),
    ).rejects.toMatchObject({ code: "dns", message: "Webhook request failed: dns" });
  });
});

describe("safeFetchJson", () => {
  it("forwards a bounded JSON request method and body", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyText: JSON.stringify({ ok: true }),
      }),
    );

    await safeFetchJson("https://ex.test/query", {
      method: "POST",
      body: '{"query":"value"}',
      headers: { "Content-Type": "application/json" },
      allowedRedirectOrigin: "https://ex.test",
    });

    const [url, init] = undiciFetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://ex.test/query");
    expect(init).toMatchObject({ method: "POST", body: '{"query":"value"}' });
    expect(new Headers((init as RequestInit).headers).get("content-type")).toBe("application/json");
  });

  it("resolves parsed JSON on the happy path and closes its pinned transport afterward", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyText: JSON.stringify({ version: "1.2.3" }),
      }),
    );
    await expect(safeFetchJson("https://ex.test/x.json")).resolves.toEqual({ version: "1.2.3" });
    expect(undiciLifecycle.close).toHaveBeenCalledOnce();
  });

  it("exposes successful status, headers, and final URL without changing parsed data", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 201,
        url: "https://ex.test/final.json",
        headers: { "content-type": "application/json; charset=utf-8", "x-request-id": "test-id" },
        bodyText: JSON.stringify({ ok: true }),
      }),
    );

    const response = await safeFetchJsonResponse("https://ex.test/initial.json");
    expect(response).toMatchObject({
      data: { ok: true },
      status: 201,
      finalUrl: "https://ex.test/final.json",
    });
    expect(response.headers.get("x-request-id")).toBe("test-id");
  });

  it("accepts configured GeoJSON media types after stripping parameters", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        headers: { "content-type": "application/geo+json; charset=utf-8" },
        bodyText: JSON.stringify({ type: "FeatureCollection", features: [] }),
      }),
    );

    await expect(
      safeFetchJsonResponse("https://ex.test/tracks", {
        acceptedContentTypes: ["application/json", "application/geo+json"],
      }),
    ).resolves.toMatchObject({ data: { type: "FeatureCollection" } });
  });

  it.each(["text/xml", "application/html", "text/markdown"])(
    "accepts the configured content-type substring for %s",
    async (contentType) => {
      lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      stubFetchSequence(
        makeResponse({ headers: { "content-type": contentType }, bodyText: "document" }),
      );

      await expect(
        safeFetchText("https://ex.test/document", {
          acceptedContentTypes: ["application/json"],
          acceptedContentTypeSubstrings: ["html", "text"],
        }),
      ).resolves.toBe("document");
    },
  );

  it("reports only the host for an empty response body", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(new Response(null));
    await expect(safeFetchJsonResponse("https://ex.test/error?key=fixture")).rejects.toThrow(
      /^Empty response body from ex\.test$/,
    );
  });

  it("rejects an unexpected HTML content type before buffering it", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({ headers: { "content-type": "text/html" }, bodyText: "<html></html>" }),
    );

    await expect(
      safeFetchJsonResponse("https://ex.test/error", {
        acceptedContentTypes: ["application/json"],
      }),
    ).rejects.toThrow(/^Unexpected response content type from ex\.test$/);
    expect(undiciLifecycle.close).toHaveBeenCalledOnce();
  });

  it("forces dispatcher destruction when rejecting a response whose cancellation fails", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cancel failed"));
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({ headers: { "content-type": "text/html" } }),
      body: { cancel },
    } as unknown as Response);

    await expect(
      safeFetchJsonResponse("https://ex.test/error", {
        acceptedContentTypes: ["application/json"],
      }),
    ).rejects.toThrow(/content type/i);

    expect(cancel).toHaveBeenCalledOnce();
    expect(undiciLifecycle.destroy).toHaveBeenCalledOnce();
    expect(undiciLifecycle.close).not.toHaveBeenCalled();
  });

  it("reports a 401 without retaining the upstream response body", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({ status: 401, bodyText: "upstream diagnostic that must not leak" }),
    );

    let caught: Error | undefined;
    try {
      await safeFetchJsonResponse("https://ex.test/me?key=fixture");
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toMatchObject({
      name: "SafeFetchHttpError",
      status: 401,
      retryAfterSeconds: null,
      finalUrl: "https://ex.test/me",
    });
    expect(caught?.message).not.toMatch(/upstream diagnostic|fixture|\/me/i);
  });

  it("reports a 429 retry delay as a typed safe HTTP error", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ status: 429, headers: { "retry-after": "17" } }));

    try {
      await safeFetchJsonResponse("https://ex.test/rate-limited");
      throw new Error("expected request to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(SafeFetchHttpError);
      expect(error).toMatchObject({ status: 429, retryAfterSeconds: 17 });
    }
  });

  it("reads a Retry-After HTTP date as the seconds until it", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const at = new Date(Math.ceil(Date.now() / 1000) * 1000 + 120_000).toUTCString();
    stubFetchSequence(makeResponse({ status: 429, headers: { "retry-after": at } }));

    const caught = await safeFetchJsonResponse("https://ex.test/rate-limited").catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(SafeFetchHttpError);
    const seconds = (caught as SafeFetchHttpError).retryAfterSeconds ?? 0;
    expect(seconds).toBeGreaterThan(110);
    expect(seconds).toBeLessThanOrEqual(121);
  });

  it.each(["9000000000000000", "9007199254740992"])(
    "drops unsafe or overly long Retry-After value %s",
    async (retryAfter) => {
      lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      stubFetchSequence(makeResponse({ status: 429, headers: { "retry-after": retryAfter } }));

      try {
        await safeFetchJsonResponse("https://ex.test/rate-limited");
        throw new Error("expected request to reject");
      } catch (error) {
        expect(error).toMatchObject({ status: 429, retryAfterSeconds: null });
      }
    },
  );

  it("rejects a private-resolving host before any network request", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence();
    await expect(safeFetchJson("https://sneaky.test/x.json")).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks DNS rebinding when the connection-time lookup turns private", async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence(
      makeResponse({
        headers: { "content-type": "application/json" },
        bodyText: JSON.stringify({ ok: true }),
      }),
    );

    await expect(safeFetchJson("https://rebind.test/feed.json")).rejects.toMatchObject({
      reason: "policy",
    });
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-checks every redirect host immediately before its pinned connection", async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    const fetchMock = stubFetchSequence(
      makeResponse({
        status: 302,
        headers: { location: "https://rebound-redirect.test/feed.json" },
      }),
      makeResponse({
        headers: { "content-type": "application/json" },
        bodyText: JSON.stringify({ ok: true }),
      }),
    );

    await expect(safeFetchJson("https://ex.test/feed.json")).rejects.toMatchObject({
      reason: "policy",
    });
    expect(lookupMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never echoes the resolved IP in the rejection message", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    stubFetchSequence();
    let caught: Error | undefined;
    try {
      await safeFetchJson("https://sneaky.test/x.json");
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toMatchObject({ reason: "policy" });
    expect(caught?.message).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });

  it.each([
    ["https://ex.test/x.json", "https://overpass.kumi.systems/status"],
    ["https://overpass-api.de/api/status", "https://ex.test/x.json"],
  ])("blocks redirects from %s to %s even with public permission", async (start, location) => {
    enablePublicOverpassPolicy();
    setOsmQueryEngineState({ engines: [], selectionVerified: true, allowPublicOverpass: true });
    try {
      lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      const transport = stubFetchSequence(
        makeResponse({ status: 302, headers: { location } }),
        makeResponse({ bodyText: "{}" }),
      );
      await expect(safeFetchJson(start)).rejects.toThrow("Public Overpass redirect refused");
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      setOsmQueryEngineState(null);
    }
  });

  it("rejects a redirect to a private target", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({ status: 302, headers: { location: "http://127.0.0.1/internal" } }),
    );
    await expect(safeFetchJson("https://ex.test/x.json")).rejects.toThrow();
  });

  it("blocks a credential-bearing redirect to another host", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({ status: 302, headers: { location: "https://other.test/collect" } }),
    );
    await expect(
      safeFetchJsonResponse("https://ex.test/me", {
        headers: { authorization: "Bearer fixture-token" },
        allowedRedirectHosts: ["ex.test"],
      }),
    ).rejects.toThrow(/redirect target not allowed/i);
  });

  it("rejects an oversized declared Content-Length", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 200,
        headers: { "content-length": "10000000000", "content-type": "application/json" },
        bodyText: "{}",
      }),
    );
    await expect(safeFetchJson("https://ex.test/x.json")).rejects.toThrow(/too large/i);
  });

  it("rejects an oversized streamed body when Content-Length is absent", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ status: 200, bodyText: "x".repeat(5000) }));
    await expect(safeFetchJson("https://ex.test/x.json", { maxBytes: 100 })).rejects.toThrow(
      /too large/i,
    );
  });

  it("truncates text at the byte limit and cancels the remaining body", async () => {
    const reader = {
      read: vi.fn().mockResolvedValueOnce({
        done: false,
        value: new TextEncoder().encode("abcdef"),
      }),
      cancel: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn(),
    };
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({
        status: 200,
        headers: { "content-type": "text/html", "content-length": "100" },
      }),
      body: { getReader: () => reader },
    } as unknown as Response);

    await expect(
      safeFetchText("https://ex.test/page", { maxBytes: 4, truncate: true }),
    ).resolves.toBe("abcd");
    expect(reader.cancel).toHaveBeenCalledOnce();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
    expect(undiciLifecycle.close).toHaveBeenCalledOnce();
  });

  it("bounds a never-settling JSON reader cancellation and still settles the transport", async () => {
    vi.useFakeTimers();
    const cancellationStarted = deferred();
    const reader = {
      read: vi.fn().mockResolvedValue({ done: false, value: new Uint8Array([1, 2]) }),
      cancel: vi.fn(() => {
        cancellationStarted.resolve();
        return new Promise<void>(() => {});
      }),
      releaseLock: vi.fn(),
    };
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({ status: 200, headers: { "content-type": "application/json" } }),
      body: { getReader: () => reader },
    } as unknown as Response);
    undiciLifecycle.destroy.mockImplementation(async () => await new Promise<void>(() => {}));

    let caught: Error | undefined;
    const operation = safeFetchJsonResponse("https://ex.test/oversized.json", {
      maxBytes: 1,
      timeoutMs: 30,
    }).catch((error) => {
      caught = error as Error;
    });
    await cancellationStarted.promise;
    const destroyCallsBeforeCleanup = undiciLifecycle.destroy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    await operation;

    expect(caught?.message).toMatch(/too large/i);
    expect(reader.read).toHaveBeenCalledOnce();
    expect(reader.cancel).toHaveBeenCalledOnce();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
    expect(undiciLifecycle.destroy.mock.calls.length).toBeGreaterThan(destroyCallsBeforeCleanup);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a JSON reader and cancellation that both ignore the request deadline", async () => {
    vi.useFakeTimers();
    const cancellationStarted = deferred();
    const reader = {
      read: vi.fn(async () => await new Promise<never>(() => {})),
      cancel: vi.fn(async () => {
        cancellationStarted.resolve();
        return await new Promise<void>(() => {});
      }),
      releaseLock: vi.fn(),
    };
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({ status: 200, headers: { "content-type": "application/json" } }),
      body: { getReader: () => reader },
    } as unknown as Response);

    let outcome = "pending";
    const operation = safeFetchJsonResponse("https://ex.test/stalled.json", {
      timeoutMs: 30,
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );
    await vi.advanceTimersByTimeAsync(30);
    await cancellationStarted.promise;
    const destroyCallsBeforeCleanup = undiciLifecycle.destroy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    await operation;

    expect(outcome).toBe("rejected");
    expect(reader.read).toHaveBeenCalledOnce();
    expect(reader.cancel).toHaveBeenCalledOnce();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
    expect(undiciLifecycle.destroy.mock.calls.length).toBeGreaterThan(destroyCallsBeforeCleanup);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the repeated connection-time DNS lookup with the total request timeout", async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockImplementationOnce(async () => await new Promise<never>(() => {}));
    const fetchMock = stubFetchSequence();
    let outcome = "pending";
    const operation = safeFetchJsonResponse("https://ex.test/stalled-dns.json", {
      timeoutMs: 30,
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );

    const settled = await settlesWithin(operation, 100);

    expect(settled).toBe(true);
    expect(outcome).toBe("rejected");
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    await operation;
  });

  it("bounds a never-settling redirect-hop DNS lookup after releasing the redirect", async () => {
    const redirectCancel = vi.fn().mockResolvedValue(undefined);
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockImplementationOnce(async () => await new Promise<never>(() => {}));
    const fetchMock = stubFetchSequence({
      ...makeResponse({
        status: 302,
        headers: { location: "https://redirect.test/final.json" },
      }),
      body: { cancel: redirectCancel },
    } as unknown as Response);
    let outcome = "pending";
    const operation = safeFetchJsonResponse("https://ex.test/redirect.json", {
      timeoutMs: 30,
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );

    const settled = await settlesWithin(operation, 100);

    expect(settled).toBe(true);
    expect(outcome).toBe("rejected");
    expect(lookupMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(redirectCancel).toHaveBeenCalledOnce();
    expect(undiciLifecycle.close).toHaveBeenCalledOnce();
    await operation;
  });

  it("bounds final-host DNS revalidation and cleans up the acquired response", async () => {
    const bodyCancel = vi.fn().mockResolvedValue(undefined);
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockImplementationOnce(async () => await new Promise<never>(() => {}));
    stubFetchSequence({
      ...makeResponse({ status: 200, url: "https://final.test/data.json" }),
      body: { cancel: bodyCancel },
    } as unknown as Response);
    let outcome = "pending";
    const operation = safeFetchJsonResponse("https://ex.test/data.json", {
      timeoutMs: 30,
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );

    const settled = await settlesWithin(operation, 100);

    expect(settled).toBe(true);
    expect(outcome).toBe("rejected");
    expect(lookupMock).toHaveBeenCalledTimes(3);
    expect(bodyCancel).toHaveBeenCalledOnce();
    expect(undiciLifecycle.close).toHaveBeenCalledOnce();
    await operation;
  });

  it("uses caller abort to stop a never-settling connection-time DNS lookup", async () => {
    const secondLookupStarted = deferred();
    const controller = new AbortController();
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockImplementationOnce(async () => {
        secondLookupStarted.resolve();
        return await new Promise<never>(() => {});
      });
    const fetchMock = stubFetchSequence();
    let outcome = "pending";
    const operation = safeFetchJsonResponse("https://ex.test/aborted-dns.json", {
      timeoutMs: 10_000,
      signal: controller.signal,
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );
    await secondLookupStarted.promise;

    controller.abort(new Error("fixture abort"));
    const settled = await settlesWithin(operation, 100);

    expect(settled).toBe(true);
    expect(outcome).toBe("rejected");
    expect(fetchMock).not.toHaveBeenCalled();
    await operation;
  });

  it("does not start initial DNS validation after caller abort", async () => {
    const controller = new AbortController();
    controller.abort(new Error("fixture abort"));
    const fetchMock = stubFetchSequence();

    await expect(
      safeFetchJsonResponse("https://ex.test/aborted-before-dns.json", {
        signal: controller.signal,
      }),
    ).rejects.toThrow(/fixture abort/i);
    expect(lookupMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows a declared private feed host", async () => {
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyText: JSON.stringify({ ok: true }),
      }),
    );
    await expect(
      safeFetchJson("https://mirror.lan/x.json", { allowPrivateHosts: ["mirror.lan"] }),
    ).resolves.toEqual({ ok: true });
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
  });

  it("never allows a non-HTTP scheme through the private-host escape hatch", async () => {
    await expect(safeFetchJson("file:///etc/passwd", { allowPrivateHosts: ["*"] })).rejects.toThrow(
      /HTTP\(S\)/,
    );
  });

  describe("operator feed mirror allowlist", () => {
    afterEach(() => vi.unstubAllEnvs());

    const MIRROR = "https://feeds.example.test/x.json";

    it("is not applied when the caller names no private hosts", async () => {
      vi.stubEnv("OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS", "feeds.example.test");
      lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
      const fetchMock = stubFetchSequence();

      await expect(safeFetchJson(MIRROR)).rejects.toMatchObject({ reason: "policy" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("still applies to mobility feed downloads", async () => {
      vi.stubEnv("OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS", "feeds.example.test");
      lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
      stubFetchSequence(
        makeResponse({
          status: 200,
          headers: { "content-type": "application/json" },
          bodyText: JSON.stringify({ ok: true }),
        }),
      );

      await expect(mobilityHttpTransport.fetchJson(MIRROR)).resolves.toEqual({ ok: true });
      expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    });

    it("lets a mobility caller replace the feed list with its own", async () => {
      vi.stubEnv("OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS", "feeds.example.test");
      lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
      const fetchMock = stubFetchSequence();

      await expect(
        mobilityHttpTransport.fetchJson(MIRROR, { allowPrivateHosts: [] }),
      ).rejects.toMatchObject({ reason: "policy" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("safeDownload", () => {
  it("refuses public Overpass archive and feed URLs before preflight DNS in a service", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    await expect(
      safeDownload({
        url: new URL("https://overpass-api.de/integration.zip"),
        destination: join(tmpdir(), "unused-integration.zip"),
        timeoutMs: 1000,
        maxBytes: 1024,
        allowedContentTypes: [],
        credentialPolicy: "none",
      }),
    ).rejects.toThrow("Public Overpass is disabled");
    await expect(safeFetchJson("https://overpass.kumi.systems/gbfs.json")).rejects.toThrow(
      "Public Overpass is disabled",
    );
    expect(lookupMock).not.toHaveBeenCalled();
    expect(undiciFetchMock).not.toHaveBeenCalled();
  });

  it("streams a successful response before closing its pinned transport", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destPath = join(directory, "fixture.json");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        headers: { "content-type": "application/json" },
        bodyText: '{"ok":true}',
      }),
    );

    try {
      await expect(
        safeDownload({
          url: new URL("https://ex.test/fixture.json"),
          destination: destPath,
          timeoutMs: 5 * 60_000,
          maxBytes: 2 * 1024 * 1024 * 1024,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).resolves.toEqual({
        bytesWritten: 11,
        contentType: "application/json",
        finalUrl: new URL("https://ex.test/fixture.json"),
      });
      await expect(readFile(destPath, "utf8")).resolves.toBe('{"ok":true}');
      expect(undiciLifecycle.close).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("forces dispatcher destruction when an HTTP-error body cannot be canceled", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cancel failed"));
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({ status: 503 }),
      body: { cancel },
    } as unknown as Response);

    await expect(
      safeDownload({
        url: new URL("https://ex.test/unavailable"),
        destination: "/tmp/unused-download.json",
        timeoutMs: 5 * 60_000,
        maxBytes: 2 * 1024 * 1024 * 1024,
        allowedContentTypes: [],
        credentialPolicy: "none",
      }),
    ).rejects.toThrow(/download failed/i);

    expect(cancel).toHaveBeenCalledOnce();
    expect(undiciLifecycle.destroy).toHaveBeenCalledOnce();
    expect(undiciLifecycle.close).not.toHaveBeenCalled();
  });

  it("revalidates and pins a valid public redirect before atomically publishing it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 302,
        headers: { location: "https://cdn.test/feed.zip" },
        url: "https://origin.test/feed.zip",
      }),
      makeResponse({
        headers: { "content-type": "application/zip" },
        bodyText: "archive",
        url: "https://cdn.test/feed.zip",
      }),
    );

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: ["application/zip"],
          credentialPolicy: "none",
        }),
      ).resolves.toEqual({
        bytesWritten: 7,
        contentType: "application/zip",
        finalUrl: new URL("https://cdn.test/feed.zip"),
      });
      await expect(readFile(destination, "utf8")).resolves.toBe("archive");
      await expect(readdir(directory)).resolves.toEqual(["feed.zip"]);
      expect(lookupMock).toHaveBeenCalledTimes(3);
      expect(undiciFetchMock).toHaveBeenCalledTimes(2);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("bounds a never-settling redirect-body cancellation before forcing the hop closed", async () => {
    vi.useFakeTimers();
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const cancelStarted = deferred();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      {
        ...makeResponse({
          status: 302,
          headers: { location: "https://origin.test/final.zip" },
          url: "https://origin.test/feed.zip",
        }),
        body: {
          cancel: vi.fn(() => {
            cancelStarted.resolve();
            return new Promise<void>(() => {});
          }),
        },
      } as unknown as Response,
      makeResponse({
        bodyText: "archive",
        url: "https://origin.test/final.zip",
      }),
    );

    try {
      const operation = safeDownload({
        url: new URL("https://origin.test/feed.zip"),
        destination,
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: [],
        credentialPolicy: "none",
      });
      await cancelStarted.promise;
      await vi.advanceTimersByTimeAsync(500);
      await expect(operation).resolves.toMatchObject({ bytesWritten: 7 });
      expect(undiciLifecycle.destroy).toHaveBeenCalled();
      await expect(readFile(destination, "utf8")).resolves.toBe("archive");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it.each(["http://127.0.0.1/internal", "http://169.254.169.254/latest/meta-data"])(
    "rejects a redirect to a special address before connecting: %s",
    async (location) => {
      const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
      const destination = join(directory, "feed.zip");
      lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      stubFetchSequence(makeResponse({ status: 302, headers: { location } }));

      try {
        await expect(
          safeDownload({
            url: new URL("https://origin.test/feed.zip"),
            destination,
            timeoutMs: 1_000,
            maxBytes: 32,
            allowedContentTypes: [],
            credentialPolicy: "none",
          }),
        ).rejects.toThrow(/private|internal/i);
        await expect(readdir(directory)).resolves.toEqual([]);
        expect(undiciFetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await rm(directory, { force: true, recursive: true });
      }
    },
  );

  it("rejects mixed public/private DNS answers before opening a connection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);

    try {
      await expect(
        safeDownload({
          url: new URL("https://mixed.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toMatchObject({ reason: "policy", code: "HTTP_DESTINATION_REFUSED" });
      expect(undiciFetchMock).not.toHaveBeenCalled();
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("fails closed when connection-time DNS differs from validation-time DNS", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);

    try {
      await expect(
        safeDownload({
          url: new URL("https://rebind.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/private|internal/i);
      expect(undiciFetchMock).not.toHaveBeenCalled();
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("rejects a credential-bearing cross-origin redirect before forwarding headers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        status: 302,
        headers: { location: "https://cdn.test/feed.zip" },
        url: "https://origin.test/feed.zip",
      }),
    );

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          headers: { authorization: "Bearer fixture-credential" },
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "same-origin",
        }),
      ).rejects.toThrow(/origin not allowed/i);
      expect(undiciFetchMock).toHaveBeenCalledTimes(1);
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("strips URL credentials and credential headers under the none policy", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({
        headers: { "content-type": "application/zip" },
        bodyText: "archive",
        url: "https://origin.test/feed.zip",
      }),
    );

    try {
      await safeDownload({
        url: new URL("https://user:fixture-password@origin.test/feed.zip"),
        destination,
        headers: {
          authorization: "Bearer fixture-credential",
          cookie: "session=fixture",
          "user-agent": "OpenMapX test",
        },
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: ["application/zip"],
        credentialPolicy: "none",
      });

      const [requestedUrl, init] = undiciFetchMock.mock.calls[0] as [string, RequestInit];
      expect(requestedUrl).toBe("https://origin.test/feed.zip");
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("cookie")).toBeNull();
      expect(headers.get("user-agent")).toBe("OpenMapX test");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("rejects an oversized stream and removes every partial file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "x".repeat(64) }));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 16,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/max size|too large/i);
      await expect(readdir(directory)).resolves.toEqual([]);
      expect(undiciLifecycle.destroy).toHaveBeenCalled();
      expect(undiciLifecycle.close).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("settles the dispatcher when opening the destination writer fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "missing", "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "archive" }));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/ENOENT|no such file|missing/i);
      expect(undiciLifecycle.destroy).toHaveBeenCalledOnce();
      expect(undiciLifecycle.close).not.toHaveBeenCalled();
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("rejects unsupported response content types before publishing a file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(
      makeResponse({ headers: { "content-type": "text/html" }, bodyText: "not an archive" }),
    );

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: ["application/zip"],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/content type/i);
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("honors caller abort and leaves no partial file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const controller = new AbortController();
    controller.abort(new Error("operator canceled"));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
          signal: controller.signal,
        }),
      ).rejects.toThrow(/operator canceled|abort/i);
      expect(lookupMock).not.toHaveBeenCalled();
      expect(undiciFetchMock).not.toHaveBeenCalled();
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("applies one total timeout and removes every partial file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    undiciFetchMock.mockImplementation(
      async (_input: string, init: RequestInit): Promise<Response> =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 5,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/timeout|abort/i);
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("applies the total timeout while the initial DNS resolution is pending", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockImplementation(async () => await new Promise(() => {}));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 5,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/timeout|abort/i);
      expect(undiciFetchMock).not.toHaveBeenCalled();
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  }, 250);

  it("preserves a socket-setup error when dispatcher cleanup also fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const recoveredDestination = join(directory, "recovered.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    undiciFetchMock.mockRejectedValueOnce(new Error("socket setup failed"));
    undiciLifecycle.close.mockRejectedValue(new Error("close denied"));
    undiciLifecycle.destroy.mockRejectedValue(new Error("destroy denied"));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow("socket setup failed");
      await expect(readdir(directory)).resolves.toEqual([]);

      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      stubFetchSequence(makeResponse({ bodyText: "recovered" }));
      await safeDownload({
        url: new URL("https://origin.test/recovered.zip"),
        destination: recoveredDestination,
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: [],
        credentialPolicy: "none",
      });
      await expect(readFile(recoveredDestination, "utf8")).resolves.toBe("recovered");
    } finally {
      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("does not publish a destination when dispatcher settlement fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const recoveredDestination = join(directory, "recovered.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "archive" }));
    undiciLifecycle.close.mockRejectedValue(new Error("close denied"));
    undiciLifecycle.destroy.mockRejectedValue(new Error("destroy denied"));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/cleanup|dispatcher|close|destroy/i);
      await expect(readdir(directory)).resolves.toEqual([]);

      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      stubFetchSequence(makeResponse({ bodyText: "recovered" }));
      await safeDownload({
        url: new URL("https://origin.test/recovered.zip"),
        destination: recoveredDestination,
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: [],
        credentialPolicy: "none",
      });
      await expect(readFile(recoveredDestination, "utf8")).resolves.toBe("recovered");
    } finally {
      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("attempts temp cleanup despite a body error and dispatcher cleanup errors", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "x".repeat(64) }));
    undiciLifecycle.close.mockRejectedValue(new Error("close denied"));
    undiciLifecycle.destroy.mockRejectedValue(new Error("destroy denied"));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 8,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/max size|too large/i);
      await expect(readdir(directory)).resolves.toEqual([]);
      expect(undiciLifecycle.destroy).toHaveBeenCalled();
      expect(undiciLifecycle.close).not.toHaveBeenCalled();
    } finally {
      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("preserves a rename error while still attempting every cleanup resource", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const actualRm = fileLifecycle.actualRm;
    if (!actualRm) throw new Error("real rm fixture is unavailable");
    let partialAttempts = 0;
    rmMock.mockImplementation(async (path, options) => {
      if (String(path).includes(".part-") && partialAttempts < 3) {
        partialAttempts += 1;
        throw new Error("rm denied");
      }
      return actualRm(path, options);
    });
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "archive" }));
    renameMock.mockRejectedValueOnce(new Error("rename denied"));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow("rename denied");
      expect(partialAttempts).toBe(3);
      expect(await readdir(directory)).toHaveLength(1);

      const controller = new AbortController();
      controller.abort(new Error("fixture canceled"));
      await expect(
        safeDownload({
          url: new URL("https://origin.test/second.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 32,
          allowedContentTypes: [],
          credentialPolicy: "none",
          signal: controller.signal,
        }),
      ).rejects.toThrow(/fixture canceled/);
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      rmMock.mockImplementation(actualRm);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("retains ownership after bounded rm failures and scavenges the partial on the next call", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const actualRm = fileLifecycle.actualRm;
    if (!actualRm) throw new Error("real rm fixture is unavailable");
    let partialAttempts = 0;
    rmMock.mockImplementation(async (path, options) => {
      if (String(path).includes(".part-") && partialAttempts < 3) {
        partialAttempts += 1;
        throw new Error("rm denied");
      }
      return actualRm(path, options);
    });
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "x".repeat(64) }));

    try {
      await expect(
        safeDownload({
          url: new URL("https://origin.test/feed.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 8,
          allowedContentTypes: [],
          credentialPolicy: "none",
        }),
      ).rejects.toThrow(/max size|too large/i);
      expect(partialAttempts).toBe(3);
      expect(await readdir(directory)).toHaveLength(1);

      const controller = new AbortController();
      controller.abort(new Error("fixture canceled"));
      await expect(
        safeDownload({
          url: new URL("https://origin.test/second.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 8,
          allowedContentTypes: [],
          credentialPolicy: "none",
          signal: controller.signal,
        }),
      ).rejects.toThrow(/fixture canceled/);
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      rmMock.mockImplementation(actualRm);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("bounds a never-settling body cancellation and still destroys the dispatcher", async () => {
    vi.useFakeTimers();
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const cancelStarted = deferred();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence({
      ...makeResponse({ headers: { "content-type": "text/html" } }),
      body: {
        cancel: vi.fn(() => {
          cancelStarted.resolve();
          return new Promise<void>(() => {});
        }),
      },
    } as unknown as Response);

    try {
      let caught: Error | undefined;
      const operation = safeDownload({
        url: new URL("https://origin.test/feed.zip"),
        destination,
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: ["application/zip"],
        credentialPolicy: "none",
      }).catch((error) => {
        caught = error as Error;
      });
      await cancelStarted.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await operation;

      expect(caught?.message).toMatch(/content type/i);
      expect(undiciLifecycle.destroy).toHaveBeenCalled();
      expect(existsSync(destination)).toBe(false);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("does not publish when dispatcher release never settles and still removes the partial", async () => {
    vi.useFakeTimers();
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const recoveredDestination = join(directory, "recovered.zip");
    const cleanupStarted = deferred();
    const partialRemovalStarted = deferred();
    const actualRm = fileLifecycle.actualRm;
    if (!actualRm) throw new Error("real rm fixture is unavailable");
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "archive" }));
    undiciLifecycle.close.mockImplementation(async () => {
      cleanupStarted.resolve();
      return await new Promise<void>(() => {});
    });
    undiciLifecycle.destroy.mockImplementation(async () => await new Promise<void>(() => {}));
    rmMock.mockImplementation(async (path, options) => {
      if (String(path).includes(".part-")) {
        partialRemovalStarted.resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      return actualRm(path, options);
    });

    try {
      let outcome = "pending";
      let caught: Error | undefined;
      const operation = safeDownload({
        url: new URL("https://origin.test/feed.zip"),
        destination,
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: [],
        credentialPolicy: "none",
      }).catch((error) => {
        caught = error as Error;
        outcome = "rejected";
      });
      await cleanupStarted.promise;
      await vi.advanceTimersByTimeAsync(1_500);
      await partialRemovalStarted.promise;
      await Promise.resolve();
      expect(outcome).toBe("pending");

      await vi.advanceTimersByTimeAsync(10_000);
      await operation;

      expect(caught?.message).toMatch(/cleanup|deadline|dispatcher/i);
      expect(existsSync(destination)).toBe(false);

      vi.useRealTimers();
      // The fake clock can pass the cleanup deadline before the real rm I/O
      // lands, so the removal may still be finishing in the background.
      await vi.waitFor(async () => expect(await readdir(directory)).toHaveLength(0));
      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      stubFetchSequence(makeResponse({ bodyText: "recovered" }));
      const recovery = safeDownload({
        url: new URL("https://origin.test/recovered.zip"),
        destination: recoveredDestination,
        timeoutMs: 1_000,
        maxBytes: 32,
        allowedContentTypes: [],
        credentialPolicy: "none",
      });
      await expect(recovery).resolves.toMatchObject({ bytesWritten: 9 });
      await expect(readdir(directory)).resolves.toEqual(["recovered.zip"]);
    } finally {
      undiciLifecycle.close.mockReset().mockResolvedValue(undefined);
      undiciLifecycle.destroy.mockReset().mockResolvedValue(undefined);
      rmMock.mockImplementation(actualRm);
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("returns the primary error when partial deletion never settles and scavenges later", async () => {
    vi.useFakeTimers();
    const directory = await mkdtemp(join(tmpdir(), "openmapx-safe-download-"));
    const destination = join(directory, "feed.zip");
    const actualRm = fileLifecycle.actualRm;
    if (!actualRm) throw new Error("real rm fixture is unavailable");
    const cleanupStarted = deferred();
    rmMock.mockImplementation(async (path, options) => {
      if (String(path).includes(".part-")) {
        cleanupStarted.resolve();
        return await new Promise<void>(() => {});
      }
      return actualRm(path, options);
    });
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    stubFetchSequence(makeResponse({ bodyText: "x".repeat(64) }));

    try {
      let caught: Error | undefined;
      const operation = safeDownload({
        url: new URL("https://origin.test/feed.zip"),
        destination,
        timeoutMs: 1_000,
        maxBytes: 8,
        allowedContentTypes: [],
        credentialPolicy: "none",
      }).catch((error) => {
        caught = error as Error;
      });
      await cleanupStarted.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await operation;

      expect(caught?.message).toMatch(/max size|too large/i);
      expect(caught?.cause).toBeInstanceOf(AggregateError);
      expect(await readdir(directory)).toHaveLength(1);

      vi.useRealTimers();
      rmMock.mockImplementation(actualRm);
      const controller = new AbortController();
      controller.abort(new Error("fixture canceled"));
      await expect(
        safeDownload({
          url: new URL("https://origin.test/retry.zip"),
          destination,
          timeoutMs: 1_000,
          maxBytes: 8,
          allowedContentTypes: [],
          credentialPolicy: "none",
          signal: controller.signal,
        }),
      ).rejects.toThrow(/fixture canceled/);
      await expect(readdir(directory)).resolves.toEqual([]);
    } finally {
      rmMock.mockImplementation(actualRm);
      await rm(directory, { force: true, recursive: true });
    }
  });
});
