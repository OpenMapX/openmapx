import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createPinnedFetchTransport } from "../http/pinned-fetch.js";
import { HttpDestinationError } from "../http/safe-fetch-error.js";

const publicAddress = [{ address: "93.184.216.34", family: 4 as const }];

describe("createPinnedFetchTransport", () => {
  it("reuses checked sockets until the policy transport is disposed", async () => {
    let connections = 0;
    const server = createServer((_req, res) => res.end("ok"));
    server.on("connection", () => {
      connections++;
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const resolveConnectionAddresses = vi.fn(async () => [
      { address: "127.0.0.1", family: 4 as const },
    ]);
    const transport = createPinnedFetchTransport({ resolveConnectionAddresses });
    try {
      const url = `http://pool.invalid:${(server.address() as AddressInfo).port}/`;
      for (let i = 0; i < 6; i++) {
        const response = await transport.fetch(url, [{ address: "127.0.0.1", family: 4 }], {});
        expect(await response.text()).toBe("ok");
        await transport.releaseResponse(response);
      }
      expect(connections).toBeLessThanOrEqual(2);
      expect(resolveConnectionAddresses.mock.calls.length).toBe(connections);
      await transport.dispose({ force: true });
      await expect(transport.fetch(url, [{ address: "127.0.0.1", family: 4 }], {})).rejects.toThrow(
        /disposed/,
      );
    } finally {
      await transport.dispose({ force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("leaves no resolution deadline pending once a socket is connected", async () => {
    const server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const transport = createPinnedFetchTransport({
      resolveConnectionAddresses: async () => [{ address: "127.0.0.1", family: 4 as const }],
    });
    const deadlines = new Set<unknown>();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      const url = `http://pool.invalid:${(server.address() as AddressInfo).port}/`;
      const response = await transport.fetch(url, [{ address: "127.0.0.1", family: 4 }], {});
      expect(await response.text()).toBe("ok");
      await transport.releaseResponse(response);
      setTimeoutSpy.mock.calls.forEach(([, delay], index) => {
        if (delay === 10_000) deadlines.add(setTimeoutSpy.mock.results[index]?.value);
      });
      const cleared = new Set(clearTimeoutSpy.mock.calls.map(([timer]) => timer));
      expect(deadlines.size).toBe(1);
      expect([...deadlines].every((timer) => cleared.has(timer as NodeJS.Timeout))).toBe(true);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      await transport.dispose({ force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("resolves and checks again for every replacement socket", async () => {
    const server = createServer((_req, res) =>
      res.writeHead(200, { Connection: "close" }).end("ok"),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const resolveConnectionAddresses = vi
      .fn()
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }])
      .mockRejectedValue(new HttpDestinationError());
    const transport = createPinnedFetchTransport({ resolveConnectionAddresses });
    const url = `http://rebind.invalid:${(server.address() as AddressInfo).port}/`;
    try {
      const response = await transport.fetch(url, [{ address: "127.0.0.1", family: 4 }], {});
      await response.text();
      await transport.releaseResponse(response);
      await expect(
        transport.fetch(url, [{ address: "127.0.0.1", family: 4 }], {}),
      ).rejects.toMatchObject({
        cause: { name: "HttpDestinationError", reason: "policy" },
      });
    } finally {
      await transport.dispose({ force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("closes a pinned dispatcher after its successful response is released", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const createDispatcher = vi.fn(() => ({ close, destroy: vi.fn() }));
    const transport = createPinnedFetchTransport({
      createDispatcher,
      fetchImplementation: vi.fn().mockResolvedValue(new Response('{"ok":true}')),
    });

    const response = await transport.fetch("https://public.test/data", publicAddress, {});
    await transport.releaseResponse(response);

    expect(createDispatcher).toHaveBeenCalledWith(publicAddress);
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes a pinned dispatcher when connecting fails before a response exists", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const transport = createPinnedFetchTransport({
      createDispatcher: () => ({ close, destroy: vi.fn() }),
      fetchImplementation: vi.fn().mockRejectedValue(new Error("connection aborted")),
    });

    await expect(transport.fetch("https://public.test/data", publicAddress, {})).rejects.toThrow(
      "connection aborted",
    );
    expect(close).toHaveBeenCalledOnce();
  });
});
