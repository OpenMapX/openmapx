import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPhotonService } from "@integrations/geocoding-photon/provider";
import { createOsrmService } from "@integrations/routing-osrm/provider";
import { createNoopLogger } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../integration-clients";
import { integrationHttpPolicy, isBackupDestination } from "../utils/integration-http-policy";
import { assertIntegrationHttpDestination } from "../utils/integration-http-transport";
import { createIntegrationLogger } from "../utils/integration-logger";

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

  it("opens a real connection for the configured backup bucket and refuses other paths", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://storage.invalid:${(server.address() as AddressInfo).port}`;
    const integration = {
      id: "backup-target-s3",
      isBuiltIn: true,
      config: { endpoint, bucket: "backups", pathStyle: true },
    };
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const client = createHttpClient(createNoopLogger(), {
      allowPrivateHosts: ["storage.invalid"],
      allowDestination: (url) => isBackupDestination(integration, url),
    });
    try {
      await client.get(`${endpoint}/backups?list-type=2`);
      await client.get(`${endpoint}/backups/archive`);
      for (const path of ["/", "/backups-other/archive"]) {
        await expect(client.get(endpoint + path)).rejects.toMatchObject({
          code: "HTTP_DESTINATION_REFUSED",
        });
      }
      expect(paths).toEqual(["/backups?list-type=2", "/backups/archive"]);
    } finally {
      await client.dispose();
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
      config: {
        endpoint,
        controlledEndpoint: endpoint,
        endpointAuthorization: token,
        unrelated: "http://10.1.1.1",
      },
    },
    new Map(),
    {},
  );
  const logger = createNoopLogger();
  const warn = vi.spyOn(logger, "warn");
  const client = createHttpClient(logger, policy);
  try {
    await client.get(endpoint);
    for (const url of [otherOrigin, `${endpoint}/start`])
      await expect(client.get(url)).rejects.toMatchObject({ code: "HTTP_DESTINATION_REFUSED" });
    expect(received).toEqual([token, token]);
    // Even when the second origin is independently allowed, it gets no secret.
    const allowed = createHttpClient(logger, { ...policy, engineOrigins: [endpoint, otherOrigin] });
    try {
      await allowed.get(otherOrigin);
      await allowed.get(`${endpoint}/start`);
      expect(received).toEqual([token, token, undefined, token, undefined]);
    } finally {
      await allowed.dispose();
    }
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

it.each([
  "169.254.169.254",
  "169.254.1.1",
  "fe80::1",
  "fd00:ec2::254",
  "::ffff:169.254.169.254",
  "100.100.100.200",
  "168.63.129.16",
])("rejects engine DNS answers containing %s", async (address) => {
  lookup.mockResolvedValue([
    { address: "192.168.10.1", family: 4 },
    { address, family: address.includes(":") ? 6 : 4 },
  ]);
  const origin = "https://engine.test";
  await expect(
    assertIntegrationHttpDestination(origin, { engineOrigins: [origin] }),
  ).rejects.toMatchObject({ code: "HTTP_DESTINATION_REFUSED" });
});

it("keeps status, retry delay and size limits without logging echoed endpoint credentials", async () => {
  const token = "Custom fixture-secret";
  let status = 200;
  const server = createServer((req, res) => {
    res
      .writeHead(status, {
        "content-type": status === 200 ? "application/json" : "text/html",
        "retry-after": "12",
      })
      .end(status === 200 ? req.headers.authorization : "<html>error</html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createHttpClient(createNoopLogger(), {
    engineOrigins: [origin],
    authorization: { origin, value: token },
  });
  const osrm = createOsrmService(client, origin);
  const photon = createPhotonService(client, () => [
    { url: origin, source: "setting", sourceId: "photon", rejectRedirects: true },
  ]);
  const route = () =>
    osrm.getRoute(
      [
        [6, 50],
        [6.1, 50.1],
      ],
      "driving",
    );
  const search = () => photon.geocode("Aachen", "de");
  const warn = vi.fn();
  const logger = createIntegrationLogger("routing", { log: { warn } } as never);
  try {
    await route().catch((error) => logger.warn("routing provider failed", error));
    const logged = warn.mock.calls[0]?.[0].err;
    expect(logged.message).toBe("invalid response payload");
    expect(logged.stack).not.toContain(token);
    expect(logged.cause).toBeUndefined();
    await expect(client.get(origin)).rejects.toThrow(/^invalid response payload$/);
    for (status of [401, 429]) {
      for (const call of [route, search])
        await expect(call()).rejects.toMatchObject({ status, retryAfterMs: 12000 });
    }
    status = 200;
    vi.stubEnv("OPENMAPX_FETCH_JSON_MAX_BYTES", "5");
    for (const call of [route, search, () => client.get(origin)])
      await expect(call()).rejects.toThrow(/too large/);
  } finally {
    await client.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("requires every address of a reviewed HTTPS origin to stay within its exact private set", async () => {
  const url = "https://reports.internal:8443/sources";
  const authenticated = () => ({
    origin: new URL(url).origin,
    privateAddresses: ["10.2.3.4", "fd10::2"],
    lifetime: new AbortController().signal,
    credential: async () => "unused",
    report: vi.fn(),
  });
  const policy = { authenticated, allowDestination: () => true };
  const valid = { family: 4, address: "10.2.3.4" };
  lookup.mockResolvedValueOnce([valid, { family: 6, address: "fd10::2" }]);
  expect(await assertIntegrationHttpDestination(url, policy)).toHaveLength(2);
  for (const [family, address] of [
    [4, "10.2.3.5"],
    [4, "169.254.169.254"],
    [4, "1.1.1.1"],
    [4, "127.0.0.1"],
    [6, "fd00:ec2::254"],
    [6, "::ffff:10.2.3.5"],
  ]) {
    lookup.mockResolvedValueOnce([valid, { family, address }]);
    await expect(assertIntegrationHttpDestination(url, policy)).rejects.toThrow();
  }
  lookup.mockResolvedValue([valid]);
  await expect(
    assertIntegrationHttpDestination("https://reports.internal/sources", policy),
  ).rejects.toThrow();
});

it("rejects platform metadata in mixed authenticated public answers", async () => {
  const url = "https://reports.test/sources";
  const authenticated = () => ({
    origin: new URL(url).origin,
    privateAddresses: [],
    lifetime: new AbortController().signal,
    credential: async () => "unused",
    report: vi.fn(),
  });
  for (const address of ["168.63.129.16", "::ffff:168.63.129.16"]) {
    lookup.mockResolvedValueOnce([
      { address: "1.1.1.1", family: 4 },
      { address, family: address.includes(":") ? 6 : 4 },
    ]);
    await expect(
      assertIntegrationHttpDestination(url, { authenticated, allowDestination: () => true }),
    ).rejects.toThrow();
  }
});
