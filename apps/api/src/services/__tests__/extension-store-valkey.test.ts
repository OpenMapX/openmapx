import type Redis from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publishExtensionCatalog, readExtensionSnapshot } from "../extension-store-cache";

import { createDisposableValkeyFixture as createFixture } from "./support/disposable-valkey-fixture";

const ports = vi.hoisted(() => ({ client: null as Redis | null, fetch: vi.fn() }));
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../redis", () => ({
  get redis() {
    return ports.client;
  },
}));
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  safeFetchJson: (...args: unknown[]) => ports.fetch(...args),
}));
vi.mock("../app-logger", () => ({ appLogger: { add: vi.fn() } }));
vi.mock("../extension-catalog-sources", async (original) =>
  (await import("./support/in-memory-catalog-sources")).withInMemorySources(await original()),
);
vi.mock("../extension-policy", async () =>
  (await import("./support/in-memory-catalog-sources")).inMemoryExtensionPolicy(),
);

import { addExtensionSource, getExtensionCatalog, removeExtensionSource } from "../extension-store";
import { resetCatalogSources } from "./support/in-memory-catalog-sources";

const feedDocument = (extensions: unknown[] = []) => ({
  schemaVersion: 1,
  extensions,
  removed: [],
  critical: [],
});

// Positive mode fails if Docker or the exact cached image is unavailable. No
// application URL/password/ACL/envfile is consulted, and no image may be pulled.
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "extension cache on pinned Valkey",
  () => {
    let fixture: Awaited<ReturnType<typeof createFixture>>;
    const catalog = "catalog";
    const empty = '{"entries":[],"killSwitch":{"removed":[],"critical":[]}}';
    beforeAll(async () => {
      fixture = await createFixture();
      ports.client = fixture.client;
    }, 60_000);
    afterAll(async () => {
      try {
        ports.client = null;
      } finally {
        await fixture?.stop();
      }
    }, 30_000);
    beforeEach(async () => {
      await fixture.client.del(catalog, "extstore:catalog");
      ports.fetch.mockReset().mockResolvedValue(feedDocument());
      resetCatalogSources("pinned");
    });

    it("builds and rereads the catalogue from separate cold host commands", async () => {
      // Each host invocation gets a fresh lazy client with offline queuing disabled.
      for (const action of ["preview", "install"]) {
        const client = fixture.client.duplicate();
        ports.client = client;
        try {
          expect(client.status, action).toBe("wait");
          expect(client.options.enableOfflineQueue).toBe(false);
          await expect(getExtensionCatalog()).resolves.toEqual([]);
          expect(client.status).toBe("ready");
          expect(await fixture.client.get("extstore:catalog")).not.toBeNull();
          expect(ports.fetch).toHaveBeenCalledOnce();
        } finally {
          client.disconnect();
          ports.client = fixture.client;
        }
      }
    });

    it("runs the production-pinned runtime and publishes atomically with the original payload", async () => {
      expect(await fixture.client.info("server")).toMatch(/valkey_version:9\.2\.2\r?\n/);
      await publishExtensionCatalog(fixture.client, catalog, null, empty, 86400);
      expect(await fixture.client.get(catalog)).toBe(empty);
      expect(await fixture.client.ttl(catalog)).toBeGreaterThan(0);
      expect(await fixture.client.ttl(catalog)).toBeLessThanOrEqual(86400);
    });

    it("compares exact bytes and distinguishes absence from empty bytes", async () => {
      await fixture.client.set(catalog, "");
      await expect(
        publishExtensionCatalog(fixture.client, catalog, null, empty, 60),
      ).rejects.toMatchObject({ category: "catalog_conflict" });
      expect(await fixture.client.get(catalog)).toBe("");
      await publishExtensionCatalog(fixture.client, catalog, "", empty, 60);
      expect(await fixture.client.get(catalog)).toBe(empty);
    });

    it("fences an obsolete publication over a newer one", async () => {
      await publishExtensionCatalog(fixture.client, catalog, null, empty, 60);
      await expect(
        publishExtensionCatalog(fixture.client, catalog, null, "obsolete", 60),
      ).rejects.toMatchObject({ category: "catalog_conflict" });
      expect(await fixture.client.get(catalog)).toBe(empty);
    });

    it("rejects wrong-type catalog reads and publication", async () => {
      await fixture.client.lpush(catalog, "synthetic");
      await expect(readExtensionSnapshot(fixture.client, catalog)).rejects.toMatchObject({
        category: "source_storage_unavailable",
      });
      await expect(
        publishExtensionCatalog(fixture.client, catalog, null, empty, 60),
      ).rejects.toMatchObject({ category: "source_storage_unavailable" });
      expect(await fixture.client.lrange(catalog, 0, -1)).toEqual(["synthetic"]);
    });

    it("retains catalog bytes on a real publication command error", async () => {
      await fixture.client.set(catalog, "old");
      await expect(
        publishExtensionCatalog(fixture.client, catalog, "old", empty, 0),
      ).rejects.toMatchObject({ category: "source_storage_unavailable" });
      expect(await fixture.client.get(catalog)).toBe("old");
    });

    it("exercises real store add/remove, successful empty and failed empty with synthetic providers", async () => {
      const extra = "https://extra.example.test/catalog.json";
      ports.fetch.mockImplementation(async (url) =>
        url === extra ? feedDocument([{ id: "extra", name: "Extra" }]) : feedDocument(),
      );
      await addExtensionSource(extra, "Extra");
      expect(await getExtensionCatalog()).toEqual([
        {
          id: "extra",
          name: "Extra",
          trust: "community",
          prereleaseAvailable: false,
          catalogUrl: extra,
        },
      ]);
      await removeExtensionSource(extra);
      expect(await getExtensionCatalog()).toEqual([]);
      ports.fetch.mockResolvedValue({
        ...feedDocument(),
        removed: [{ id: "old", reason: "delisted" }],
        critical: [{ id: "old", reason: "unsafe", maxVersion: "1.0.0" }],
      });
      await getExtensionCatalog(true);
      const denied = await fixture.client.get("extstore:catalog");
      expect(JSON.parse(denied ?? "null")).toMatchObject({
        killSwitch: { removed: [["old", "delisted"]] },
      });
      ports.fetch.mockRejectedValue(new Error("synthetic acquisition failure"));
      await expect(getExtensionCatalog(true)).rejects.toMatchObject({
        category: "catalog_acquisition_failed",
      });
      expect(await fixture.client.get("extstore:catalog")).toBe(denied);
      for (const malformed of [42, { extensions: "invalid" }, { critical: null }]) {
        ports.fetch.mockResolvedValue(malformed);
        await expect(getExtensionCatalog(true)).rejects.toMatchObject({
          category: "catalog_acquisition_failed",
        });
        expect(await fixture.client.get("extstore:catalog")).toBe(denied);
        await fixture.client.del("extstore:catalog");
        await expect(getExtensionCatalog(true)).rejects.toMatchObject({
          category: "catalog_acquisition_failed",
        });
        expect(await fixture.client.get("extstore:catalog")).toBeNull();
        if (denied !== null) await fixture.client.set("extstore:catalog", denied);
      }
      ports.fetch.mockResolvedValue(feedDocument());
      expect(await getExtensionCatalog(true)).toEqual([]);
      expect(await getExtensionCatalog()).toEqual([]);
    });
  },
);
