import { lookup } from "node:dns/promises";
import { createApiClient } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uniformErrorHandler } from "../../server-wiring";
import {
  resetCatalogSources,
  sourceStorage,
} from "../../services/__tests__/support/in-memory-catalog-sources";
import { revocationStore } from "../../services/__tests__/support/in-memory-revocation-store";
import {
  LATEST_CATALOG_URL,
  PINNED_CATALOG_URL,
  sourcesKey,
} from "../../services/extension-catalog-sources";
import { mockAdminSession } from "../../test/auth";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const ports = vi.hoisted(() => ({
  provider: vi.fn(),
  enqueue: vi.fn(),
  persist: vi.fn(),
  session: vi.fn(),
  audit: vi.fn(),
  logs: [] as string[],
  cache: new Map<string, string>(),
}));
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../redis", () => ({
  redis: {
    get: async (key: string) => ports.cache.get(key) ?? null,
    setex: async () => "OK",
    eval: (...args: unknown[]) => ports.persist(...args),
  },
}));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    safeFetchJson: <T>(url: string, options = {}) =>
      actual.safeFetchJson<T>(url, { ...options, fetchImplementation: ports.provider }),
    safeFetchText: (url: string, options = {}) =>
      actual.safeFetchText(url, { ...options, fetchImplementation: ports.provider }),
  };
});
vi.mock("../../auth", () => ({ auth: { api: { getSession: () => ports.session() } } }));
vi.mock("../../services/job-runner", () => ({
  jobRunner: { enqueue: (...a: unknown[]) => ports.enqueue(...a), findActive: async () => null },
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: (...a: unknown[]) => ports.audit(...a) }));
vi.mock("../../services/service-registry", () => ({ getServiceRegistry: () => null }));
vi.mock("../../services/extension-catalog-sources", async (original) =>
  (await import("../../services/__tests__/support/in-memory-catalog-sources")).withInMemorySources(
    await original(),
  ),
);
vi.mock("../../services/extension-policy", async () =>
  (
    await import("../../services/__tests__/support/in-memory-catalog-sources")
  ).inMemoryExtensionPolicy(),
);
vi.mock("../../services/extension-revocations", async (original) =>
  (
    await import("../../services/__tests__/support/in-memory-revocation-store")
  ).withMemoryRevocationStore(await original()),
);

const manifest = {
  id: "safe-extension",
  name: "Safe extension",
  version: "2.0.0",
  platform: "1.0",
  integrations: [
    { id: "safe-integration", artifact: "https://example.test/a.tar.gz", sha256: "a".repeat(64) },
  ],
};
const url = "https://example.test/extension.json";
const sensitive =
  "https://sentinel-user:sentinel-password@example.test/sentinel-path?token=sentinel-query /sentinel-local/file";
let app: FastifyInstance;
/** The revocation feed, with nothing revoked. */
const advisory = { schemaVersion: 1, removed: [], critical: [] };
/** The key of the default sources, the only ones these tests read. */
const defaultSourcesKey = sourcesKey(
  { mode: "latest", url: LATEST_CATALOG_URL, fallbackUrl: PINNED_CATALOG_URL },
  [],
);
/** A cached catalogue that lists the extension. */
function catalog(listed = {}) {
  ports.cache.set(
    "extstore:catalog",
    JSON.stringify({
      entries: [
        {
          ...manifest,
          catalogUrl: LATEST_CATALOG_URL,
          manifest: url,
          trust: "community",
          ...listed,
        },
      ],
      killSwitch: { removed: [], critical: [] },
      sourcesKey: defaultSourcesKey,
      defaultSourceRead: "latest",
    }),
  );
}
function options() {
  vi.stubGlobal("fetch", administrationSdkFetch(app, { remoteAddress: "198.51.100.31" }));
  return { client: createApiClient({ baseUrl: "https://app.test" }) };
}
beforeEach(async () => {
  vi.resetAllMocks();
  ports.logs.length = 0;
  ports.cache.clear();
  revocationStore.reset();
  resetCatalogSources();
  vi.mocked(lookup).mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
  ports.provider.mockImplementation(
    async (input: string) =>
      new Response(JSON.stringify(input === url ? manifest : advisory), {
        headers: { "content-type": "application/json" },
      }),
  );
  ports.enqueue.mockResolvedValue("synthetic-job");
  ports.session.mockResolvedValue(mockAdminSession());
  catalog();
  app = Fastify({
    logger: {
      stream: {
        write: (line: string) => {
          ports.logs.push(line);
        },
      },
    },
  });
  app.setErrorHandler(uniformErrorHandler);
  const { adminExtensionsRoute } = await import("../admin-extensions");
  await app.register(adminExtensionsRoute, { prefix: "/api" });
  await app.ready();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await app.close();
});

describe("catalogue sources and refresh through extension routes and final SDK", () => {
  it.each([
    "http://example.test/catalog",
    "https://user:password@example.test/catalog",
    "https://example.test/catalog?token=secret",
    "https://example.test/catalog#secret",
    "https://127.0.0.1/catalog",
  ])("keeps source URL admission safe: %s", async (sourceUrl) => {
    expect(
      await sdk.addAdminExtensionSource({ url: sourceUrl, label: "Synthetic" }, options()),
    ).toMatchObject({
      status: 400,
      data: { error: "Catalog source must use a public HTTPS URL without credentials" },
    });
    expect(ports.persist).not.toHaveBeenCalled();
    expect(ports.audit).not.toHaveBeenCalled();
  });
  it("rejects an unsafe catalog manifest locator before fetch or cache publication", async () => {
    const unsafeManifest = "https://example.test/extension.json?token=secret";
    ports.provider.mockResolvedValue(
      new Response(
        JSON.stringify({
          extensions: [{ id: manifest.id, name: manifest.name, manifest: unsafeManifest }],
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );

    expect(await sdk.refreshAdminExtensionCatalog(undefined, options())).toMatchObject({
      status: 500,
      data: { error: "Internal Server Error" },
    });
    expect(ports.provider.mock.calls.some(([input]) => input === unsafeManifest)).toBe(false);
    expect(ports.persist).not.toHaveBeenCalled();
    expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it("describes the version whose components it lists, also when the cached one is older", async () => {
    catalog({ version: "1.9.0", minPlatform: "9999.0", versionFromManifest: true });
    ports.provider.mockImplementation(
      async (input: string) =>
        new Response(
          JSON.stringify(
            input === url
              ? manifest
              : { ...advisory, critical: [{ id: manifest.id, maxVersion: "1.9.9" }] },
          ),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const read = () => sdk.getAdminExtensionCatalogEntry(manifest.id, options());
    expect(await read()).toMatchObject({
      status: 200,
      data: {
        version: "2.0.0",
        minPlatform: "1.0",
        compatible: true,
        critical: null,
        componentList: [{ kind: "integration", id: "safe-integration" }],
      },
    });

    ports.provider.mockRejectedValue(new Error(sensitive));
    expect(await read()).toMatchObject({
      status: 200,
      data: { version: "1.9.0", compatible: false, critical: {}, componentList: [] },
    });
  });
  it.each(["provider", "JSON", "source storage"])(
    "bounds %s failures and logs without reflecting dependency data",
    async (kind) => {
      if (kind === "provider") ports.provider.mockRejectedValue(new Error(sensitive));
      if (kind === "JSON")
        ports.provider.mockImplementation(
          async (input: string) =>
            new Response(input === url ? sensitive : "{}", {
              headers: { "content-type": "application/json" },
            }),
        );
      if (kind === "source storage") sourceStorage.failure = new Error(sensitive);
      const opts = options();
      if (kind === "source storage") {
        const result = await sdk.addAdminExtensionSource({ url, label: "Synthetic" }, opts);
        expect(result.status).toBe(400);
        expect(JSON.stringify(result.data)).not.toMatch(/sentinel-|example\.test|\/file/);
        expect(ports.audit).not.toHaveBeenCalled();
      } else {
        expect(await sdk.getAdminExtensionCatalogEntry(manifest.id, opts)).toMatchObject({
          status: 200,
          data: { componentList: [] },
        });
      }
      expect(ports.logs.join("")).not.toMatch(/sentinel-|\/file/);
      expect(ports.logs.join("")).toContain("errorClass");
    },
  );
  it.each(["acquisition", "publication", "conflict"])(
    "failed catalog %s returns a safe SDK error without success audit",
    async (failure) => {
      const before = ports.cache.get("extstore:catalog");
      if (failure === "acquisition") ports.provider.mockRejectedValue(new Error(sensitive));
      else if (failure === "publication") ports.persist.mockRejectedValue(new Error(sensitive));
      else ports.persist.mockResolvedValue(0);
      const result = await sdk.refreshAdminExtensionCatalog(undefined, options());
      expect(result.status).toBe(500);
      expect(JSON.stringify(result.data)).not.toMatch(/sentinel-|example\.test|\/file/);
      expect(ports.cache.get("extstore:catalog")).toBe(before);
      expect(ports.audit).not.toHaveBeenCalled();
      expect(ports.persist).toHaveBeenCalledTimes(failure === "acquisition" ? 0 : 1);
    },
  );
  it.each([
    ["invalid JSON", "{"],
    ["scalar", "42"],
    ["null", "null"],
    ["wrong extensions", '{"extensions":"invalid"}'],
    ["false extensions", '{"extensions":false}'],
    ["null removed", '{"removed":null}'],
    ["empty critical", '{"critical":""}'],
    ["invalid control item", '{"critical":[{"id":"old","reason":42}]}'],
  ])(
    "malformed %s catalog cannot publish or audit refresh success through the final SDK",
    async (_name, body) => {
      // One address for the default catalogue, so each refresh reads one document.
      resetCatalogSources("pinned");
      const denied = JSON.stringify({
        entries: [{ id: "old", name: "Old" }],
        killSwitch: { removed: [["old", "delisted"]], critical: [["old", { reason: "security" }]] },
      });
      ports.provider.mockImplementation(
        async () => new Response(body, { headers: { "content-type": "application/json" } }),
      );
      // If malformed acquisition reaches the real helper's EVAL boundary, permit
      // publication so this regression fails on false success, not a fake error.
      ports.persist.mockImplementation(
        async (_script, _count, catalogKey, _catalogPresent, _catalogRaw, next) => {
          ports.cache.set(catalogKey, next);
          return 1;
        },
      );
      for (const cached of [true, false]) {
        if (cached) ports.cache.set("extstore:catalog", denied);
        else ports.cache.delete("extstore:catalog");
        const result = await sdk.refreshAdminExtensionCatalog(undefined, options());
        expect(result.status).toBe(500);
        expect(result.data).toEqual({ error: "Internal Server Error" });
        expect(ports.cache.get("extstore:catalog")).toBe(cached ? denied : undefined);
      }
      expect(ports.persist).not.toHaveBeenCalled();
      expect(ports.audit).not.toHaveBeenCalled();
      expect(ports.provider).toHaveBeenCalledTimes(2);
    },
  );
});
