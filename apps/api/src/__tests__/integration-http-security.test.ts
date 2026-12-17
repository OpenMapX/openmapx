import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNoopLogger } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../integration-clients";
import { integrationHttpPolicy } from "../utils/integration-http-policy";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("integration HTTP destinations", () => {
  it("reuses service connections and revokes the client on disposal", async () => {
    let connections = 0;
    const server = createServer((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end("{}"),
    );
    server.on("connection", () => {
      connections++;
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const client = createHttpClient(createNoopLogger(), { allowPrivateHosts: ["engine.invalid"] });
    const url = `http://engine.invalid:${(server.address() as AddressInfo).port}/`;
    try {
      for (let i = 0; i < 6; i++) await client.get(url);
      expect(connections).toBeLessThanOrEqual(2);
      await client.dispose();
      await expect(client.get(url)).rejects.toThrow(/disposed/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses rebinding between the request preflight and the socket connect", async () => {
    lookup
      .mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const client = createHttpClient(createNoopLogger());
    try {
      await expect(client.get("http://rebind.invalid:65530/")).rejects.toMatchObject({
        name: "HttpDestinationError",
        reason: "policy",
      });
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      if ("dispose" in client && typeof client.dispose === "function") await client.dispose();
    }
  });
  it("distinguishes resolver failure from policy refusal without exposing addresses", async () => {
    lookup.mockRejectedValue(
      Object.assign(new Error("temporary DNS failure for secret-host"), { code: "EAI_AGAIN" }),
    );
    const error = await createHttpClient(createNoopLogger())
      .get("https://secret-host/?token=secret")
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ name: "HttpDestinationError", reason: "resolution" });
    expect(String(error)).not.toContain("secret");
  });

  it("identifies a resolved private address as a policy refusal", async () => {
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    await expect(
      createHttpClient(createNoopLogger()).get("https://private.test/"),
    ).rejects.toMatchObject({ name: "HttpDestinationError", reason: "policy" });
  });
  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "224.0.0.1",
    "0.0.0.0",
    "[::1]",
    "[fc00::1]",
    "[fe80::1]",
    "[ff02::1]",
    "[::]",
    "[::ffff:7f00:1]",
  ])("refuses non-public literal %s with a typed, redacted error", async (host) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    await expect(
      createHttpClient(createNoopLogger()).get(`http://${host}/?token=secret`),
    ).rejects.toMatchObject({ name: "HttpDestinationError", code: "HTTP_DESTINATION_REFUSED" });
  });

  it("rejects a hostname with even one non-public DNS answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    lookup.mockResolvedValue([
      { address: "1.1.1.1", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    await expect(
      createHttpClient(createNoopLogger()).post("https://mixed.test/?token=secret", {}),
    ).rejects.toMatchObject({ name: "HttpDestinationError", code: "HTTP_DESTINATION_REFUSED" });
  });

  it("uses the checked DNS answer for the actual service socket", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.host ?? "");
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    try {
      const client = createHttpClient(createNoopLogger(), {
        allowPrivateHosts: ["own-engine.invalid"],
      });
      await expect(client.get(`http://own-engine.invalid:${port}/`)).resolves.toEqual({});
      expect(seen).toEqual([`own-engine.invalid:${port}`]);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    ["example-provider", "example-ingest"],
    ["example-reports", "example-reports-api"],
  ])(
    "lets the built-in %s reach the private %s service the registry resolved, and nothing else",
    async (id, serviceId) => {
      const server = createServer((_req, res) =>
        res.writeHead(200, { "Content-Type": "application/json" }).end("{}"),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
      const host = `openmapx-${serviceId}.invalid`;
      const client = createHttpClient(
        createNoopLogger(),
        integrationHttpPolicy(
          { id, isBuiltIn: true, config: {} },
          new Map([[serviceId, { serviceId, enabled: true, url: `http://${host}:${port}` }]]),
          {},
        ),
      );
      try {
        await expect(client.get(`http://${host}:${port}/sources`)).resolves.toEqual({});
        await expect(client.get(`http://other-private.invalid:${port}/`)).rejects.toMatchObject({
          name: "HttpDestinationError",
          reason: "policy",
        });
      } finally {
        if ("dispose" in client && typeof client.dispose === "function") await client.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("guards all response forms and cache-hit requests", async () => {
    const client = createHttpClient(createNoopLogger());
    const url = "http://127.0.0.1/?token=secret";
    const options = { maxBytes: 32, contentTypes: ["application/json"] };
    for (const work of [
      () => client.get(url, { cache: { ttl: 30 } }),
      () => client.getResponse(url, options),
      () => client.postResponse(url, {}, options),
      () => client.getBytes(url, options),
      () => client.getText(url, options),
      () => client.postText(url, "{}", options),
      () => client.getStream(url, options),
    ]) {
      await expect(work()).rejects.toMatchObject({
        name: "HttpDestinationError",
        code: "HTTP_DESTINATION_REFUSED",
      });
    }
  });

  it("allows an explicitly authorized service host and rechecks redirect destinations", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" }).end();
      } else res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    try {
      const client = createHttpClient(createNoopLogger(), { allowPrivateHosts: ["127.0.0.1"] });
      await expect(client.get(base)).resolves.toEqual({ ok: true });
      await expect(client.get(`${base}/start`)).rejects.toMatchObject({
        name: "HttpDestinationError",
        code: "HTTP_DESTINATION_REFUSED",
      });
      await expect(client.get("http://unrelated.test/")).rejects.toMatchObject({
        name: "HttpDestinationError",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});

it("sends engine authorization only to its configured origin and drops it across redirects", async () => {
  const token = "Bearer fixture-private";
  const received: (string | undefined)[] = [];
  const other = createServer((req, res) => {
    received.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const engine = createServer((req, res) => {
    received.push(req.headers.authorization);
    if (req.url === "/start") res.writeHead(302, { location: otherOrigin }).end();
    else if (req.url === "/failed") res.writeHead(401, token).end(token);
    else res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => engine.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
  const policy = integrationHttpPolicy(
    {
      id: "routing-osrm",
      isBuiltIn: true,
      manifest: { endpointConfigKeys: { osrm: "endpoint" } },
      config: { endpoint, endpointAuthorization: token, unrelated: "http://10.1.1.1" },
    },
    new Map(),
    {},
  );
  const logger = createNoopLogger();
  const warn = vi.spyOn(logger, "warn");
  const client = createHttpClient(logger, policy);
  try {
    await client.get(endpoint);
    await client.get(otherOrigin);
    await client.get(`${endpoint}/start`);
    expect(received).toEqual([token, undefined, token, undefined]);
    await expect(client.get("http://10.1.1.1")).rejects.toMatchObject({
      code: "HTTP_DESTINATION_REFUSED",
    });
    await expect(client.get(`${endpoint}/failed`)).rejects.toThrow(/^HTTP 401$/);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
  } finally {
    await client.dispose();
    for (const server of [engine, other]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
