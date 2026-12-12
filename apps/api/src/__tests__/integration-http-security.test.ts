import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  enablePublicOverpassPolicy,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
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
  it("refuses direct and redirected requests on a warm pool after opt-out", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.host ?? "");
      if (req.url === "/redirect") {
        res.writeHead(302, { location: `http://overpass.kumi.systems:${port}/` }).end();
      } else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const client = createHttpClient(createNoopLogger(), {
      allowPrivateHosts: ["overpass.kumi.systems", "other.invalid"],
    });
    const target = `http://overpass.kumi.systems:${port}/`;
    enablePublicOverpassPolicy();
    const allow = (allowPublicOverpass: boolean) =>
      setOsmQueryEngineState({ engines: [], selectionVerified: true, allowPublicOverpass });
    try {
      allow(true);
      await client.get(target);
      await expect(client.get(`http://other.invalid:${port}/redirect`)).rejects.toMatchObject({
        code: "HTTP_DESTINATION_REFUSED",
      });
      allow(false);
      await expect(client.get(target)).rejects.toThrow("Public Overpass is disabled");
      await expect(client.get(`http://other.invalid:${port}/redirect`)).rejects.toThrow(
        "Public Overpass is disabled",
      );
      expect(seen).toEqual([
        `overpass.kumi.systems:${port}`,
        `other.invalid:${port}`,
        `other.invalid:${port}`,
      ]);
    } finally {
      setOsmQueryEngineState(null);
      await client.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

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
