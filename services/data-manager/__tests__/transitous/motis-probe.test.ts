import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout, probeHttp } from "../../src/jobs/transitous/motis-probe.js";

let server: Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
});

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  return new Promise((resolve) => {
    server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server?.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

describe("fetchWithTimeout (node:http, bypassing undici)", () => {
  it("refuses either public Overpass host before calling the classic client", async () => {
    const get = vi.spyOn(probeHttp, "get").mockResolvedValue(new Response());
    try {
      for (const url of ["http://OVERPASS-API.DE.:8080/health", "https://overpass.kumi.systems/"]) {
        await expect(fetchWithTimeout(url, 1000)).rejects.toThrow("Public Overpass is disabled");
      }
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });

  it("returns a standard Response for a 200 JSON body", async () => {
    const base = await listen((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true}');
    });
    const res = await fetchWithTimeout(`${base}/health`, 2000);
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers.get("content-type")).toContain("json");
    expect(await res.json()).toEqual({ ok: true });
  });

  it("retries a transient socket fault (server drops the connection) then succeeds", async () => {
    let n = 0;
    const base = await listen((_req, res) => {
      n++;
      if (n < 3) {
        res.socket?.destroy(); // abrupt close → ECONNRESET/socket hang up on the client
        return;
      }
      res.end("{}");
    });
    const res = await fetchWithTimeout(`${base}/plan`, 2000, { retries: 3 });
    expect(res.status).toBe(200);
    expect(n).toBe(3);
  });

  it("times out (and does not retry) when the server never responds", async () => {
    let requests = 0;
    const base = await listen(() => {
      requests++; // Intentionally never respond.
    });
    await expect(fetchWithTimeout(`${base}/plan`, 300, { retries: 3 })).rejects.toThrow(
      /timed out/,
    );
    expect(requests).toBe(1);
  });

  it("sends the given request headers", async () => {
    let authorization: string | undefined;
    const base = await listen((req, res) => {
      authorization = req.headers.authorization;
      res.end("{}");
    });
    await fetchWithTimeout(`${base}/segments/speed.csv`, 2000, {
      headers: { Authorization: "Bearer op-token" },
    });
    expect(authorization).toBe("Bearer op-token");
  });

  it("surfaces a non-2xx status without throwing", async () => {
    const base = await listen((_req, res) => {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    const res = await fetchWithTimeout(`${base}/health`, 2000);
    expect(res.status).toBe(400);
    expect(res.ok).toBe(false);
  });
});
