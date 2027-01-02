import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Redis from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRedisClient, openRedisClient } from "./redis";
import { createDisposableValkeyFixture } from "./services/__tests__/support/disposable-valkey-fixture";
import { CacheInvalidation } from "./services/cache-invalidation";

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "Valkey connections at API startup",
  () => {
    let fixture: Awaited<ReturnType<typeof createDisposableValkeyFixture>>;
    let directory: string;
    let passwordFile: string;
    const clients: Redis[] = [];

    /** The client production builds, options included. */
    async function productionClient(port: number): Promise<Redis> {
      const client = await createRedisClient({ url: `redis://127.0.0.1:${port}`, passwordFile });
      // A refused connection is expected below. ioredis prints it without a listener.
      client.on("error", () => {});
      clients.push(client);
      return client;
    }

    beforeAll(async () => {
      fixture = await createDisposableValkeyFixture();
      directory = await mkdtemp(join(tmpdir(), "openmapx-valkey-startup-"));
      passwordFile = join(directory, "password");
      const password = Buffer.alloc(32, 7).toString("base64url");
      await writeFile(passwordFile, password);
      await fixture.client.config("SET", "requirepass", password);
    }, 45_000);
    afterEach(() => {
      for (const client of clients.splice(0)) client.disconnect();
    });
    afterAll(async () => {
      await fixture?.stop();
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it("answers the first command once the client is open", async () => {
      const client = await productionClient(fixture.options.port);
      const unavailable = vi.fn();
      await openRedisClient(client, unavailable);
      expect(await client.ping()).toBe("PONG");
      expect(unavailable).not.toHaveBeenCalled();
    });

    it("subscribes to cache clears before the start returns", async () => {
      const client = await productionClient(fixture.options.port);
      await openRedisClient(client, vi.fn());
      const invalidation = new CacheInvalidation(client);
      const events: boolean[] = [];
      invalidation.subscribe("int:startup:", ({ available }) => events.push(available));
      try {
        await invalidation.start();
        expect(events.at(-1)).toBe(true);
      } finally {
        await invalidation.stop();
      }
    });

    it("lets the API start without the store and connects once it is back", async () => {
      const proxy = createServer((socket) => {
        const upstream = connect(fixture.options.port, "127.0.0.1");
        socket.pipe(upstream).pipe(socket);
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
      });
      const listen = (port: number) =>
        new Promise<void>((resolve) => proxy.listen(port, "127.0.0.1", resolve));
      await listen(0);
      const { port } = proxy.address() as AddressInfo;
      await new Promise((resolve) => proxy.close(resolve));

      const client = await productionClient(port);
      const unavailable = vi.fn();
      await openRedisClient(client, unavailable);
      expect(unavailable).toHaveBeenCalledOnce();
      await expect(client.ping()).rejects.toThrow();

      await listen(port);
      try {
        await vi.waitFor(async () => expect(await client.ping()).toBe("PONG"), { timeout: 5_000 });
      } finally {
        client.disconnect();
        await new Promise((resolve) => proxy.close(resolve));
      }
    });
  },
);
