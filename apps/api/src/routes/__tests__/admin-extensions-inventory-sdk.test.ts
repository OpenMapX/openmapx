import { createApiClient } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { installedExtension } from "../../db/schema";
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
import { addExtensionSource, getKillSwitch } from "../../services/extension-store";
import { PUBLISH_EXTENSION_CATALOG } from "../../services/extension-store-cache";
import { mockAdminSession } from "../../test/auth";
import { extensionPreviewLimit, storeInstallLimit } from "../../utils/rate-limit";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";
import { extensionInstalledFixture as installed } from "./helpers/extension-admin-fixtures";

const ports = vi.hoisted(() => ({
  values: new Map<string, string>(),
  get: vi.fn(),
  eval: vi.fn(),
  fetch: vi.fn(),
  from: vi.fn(),
  audit: vi.fn(),
  enqueue: vi.fn(),
  log: vi.fn(),
  warning: vi.fn(),
  service: vi.fn(),
  available: true,
}));
vi.mock("../../db", () => ({ db: { select: () => ({ from: ports.from }) } }));
vi.mock("../../redis", () => ({
  get redis() {
    return ports.available ? { get: ports.get, eval: ports.eval } : null;
  },
}));
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  safeFetchJson: (...args: unknown[]) => ports.fetch(...args),
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: async () => mockAdminSession() } } }));
vi.mock("../../services/extension-preview", () => ({ reviewExtensionInstallRequest: vi.fn() }));
// The settings routes are not exercised here.
vi.mock("../../services/extension-settings", () => ({
  describeExtensionSettings: vi.fn(),
  installedExtensionManifest: vi.fn(),
  readExtensionSettingRows: vi.fn(),
  saveExtensionSettings: vi.fn(),
  sealExtensionSettings: vi.fn(),
}));
vi.mock("../../services/service-registry", () => ({
  getServiceRegistry: () => ({ get: (id: string) => ports.service(id) }),
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => ports.enqueue(...args),
    findActive: async () => null,
  },
}));
vi.mock("../../utils/audit-log", () => ({
  writeAuditLog: (...args: unknown[]) => ports.audit(...args),
}));
vi.mock("../../services/app-logger", () => ({
  appLogger: { add: (...args: unknown[]) => ports.log(...args) },
}));
// The lifecycle state of installed extensions is tested with the routes.
vi.mock("../../services/extension-admin-state", () => ({
  admitRemove: async () => null,
  activeJobRefusal: async () => null,
  installedExtensionStates: async (rows: { id: string }[]) =>
    new Map(
      rows.map(({ id }) => [
        id,
        {
          disabledReason: null,
          advisoryKey: null,
          advisoryAcknowledged: false,
          pendingErasures: 0,
        },
      ]),
    ),
}));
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
const catalogKey = "extstore:catalog";
/** The key of the default sources, the only ones these tests read unless one adds a source. */
const defaultSourcesKey = sourcesKey(
  { mode: "latest", url: LATEST_CATALOG_URL, fallbackUrl: PINNED_CATALOG_URL },
  [],
);
const old = JSON.stringify({
  entries: [{ id: installed.id, name: "Catalog", version: "2.0" }],
  killSwitch: {
    removed: [["removed", "delisted"]],
    critical: [[installed.id, { reason: "blocked" }]],
  },
  sourcesKey: defaultSourcesKey,
  defaultSourceRead: "latest",
});
let app: FastifyInstance;
let options: { client: ReturnType<typeof createApiClient> };
beforeEach(async () => {
  vi.resetAllMocks();
  ports.values.clear();
  revocationStore.reset();
  resetCatalogSources();
  ports.available = true;
  ports.from.mockImplementation(async (table) =>
    table === installedExtension
      ? [installed]
      : installed.components.map((c) => ({ ...c, extensionId: installed.id })),
  );
  ports.get.mockImplementation(async (key: string) => ports.values.get(key) ?? null);
  // Synthetic atomic storage port; actual cache helpers choose scripts/keys/arguments.
  ports.eval.mockImplementation(async (script: string, count: number, ...args: string[]) => {
    expect(script).toBe(PUBLISH_EXTENSION_CATALOG);
    expect(count).toBe(1);
    const [catalog, present, observed, next] = args;
    assert(catalog !== undefined && present !== undefined && observed !== undefined, "the key");
    assert(next !== undefined, "the new catalogue");
    const matches =
      present === "0" ? !ports.values.has(catalog) : ports.values.get(catalog) === observed;
    if (!matches) return 0;
    ports.values.set(catalog, next);
    return 1;
  });
  ports.fetch.mockResolvedValue({
    schemaVersion: 1,
    extensions: [{ id: installed.id, name: "Catalog", version: "2.0" }],
  });
  ports.enqueue.mockResolvedValue("synthetic-remove-job");
  extensionPreviewLimit.reset();
  storeInstallLimit.reset();
  app = Fastify();
  app.setErrorHandler(uniformErrorHandler);
  app.addHook("onRequest", async (request) => {
    request.log.warn = ports.warning;
  });
  const { adminExtensionsRoute } = await import("../admin-extensions");
  await app.register(adminExtensionsRoute, { prefix: "/api" });
  await app.ready();
  vi.stubGlobal("fetch", administrationSdkFetch(app, { remoteAddress: "198.51.100.12" }));
  options = { client: createApiClient({ baseUrl: "https://app.test" }) };
});
afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  extensionPreviewLimit.reset();
  storeInstallLimit.reset();
});
async function expectInventory(hasUpdate: boolean | null, latestVersion: string | null) {
  const result = await sdk.listAdminInstalledExtensions(options);
  expect(result.status).toBe(200);
  if (result.status !== 200) throw Error("inventory failed");
  expect(result.data.extensions).toHaveLength(1);
  expect(result.data.extensions[0]).toMatchObject({
    id: installed.id,
    installedVersion: installed.installedVersion,
    sourceTrust: installed.sourceTrust,
    components: installed.components,
    hasUpdate,
    latestVersion,
  });
  expect(result.data.extensions[0]).not.toHaveProperty("manifest");
}
describe("authoritative inventory through real store, route and generated SDK", () => {
  it.each(["cold", "sources-changed"])(
    "retains local inventory after %s cache provider failure without publication",
    async (state) => {
      if (state === "sources-changed") {
        ports.values.set(catalogKey, old);
        await addExtensionSource("https://extra.test/catalog.json", "Extra");
        ports.eval.mockClear();
      }
      ports.fetch.mockRejectedValue({ name: "SECRET_SENTINEL", message: "SECRET_SENTINEL" });
      await expectInventory(null, null);
      // A catalogue cached for other sources is not used, nor replaced.
      expect(ports.values.get(catalogKey)).toBe(state === "cold" ? undefined : old);
      expect(ports.eval).not.toHaveBeenCalled();
      expect(ports.audit).not.toHaveBeenCalled();
      expect(JSON.stringify(ports.log.mock.calls)).not.toContain("SECRET_SENTINEL");
      expect(ports.warning).toHaveBeenCalledWith(
        { errorClass: "Error" },
        "Installed extension update comparison unavailable",
      );
      expect(await sdk.refreshAdminExtensionCatalog(undefined, options)).toMatchObject({
        status: 500,
      });
      expect(ports.audit).not.toHaveBeenCalled();
      expect(ports.eval).not.toHaveBeenCalled();
      expect(await sdk.removeAdminExtension(installed.id, { data: "keep" }, options)).toMatchObject(
        {
          status: 202,
        },
      );
    },
  );
  it.each(["unavailable", "source-read", "catalog-read", "publication", "conflict"])(
    "retains inventory across optional %s failure",
    async (failure) => {
      if (failure === "unavailable") {
        ports.available = false;
        ports.fetch.mockRejectedValue(Error("SECRET_SENTINEL"));
      }
      if (failure === "source-read") sourceStorage.failure = Error("SECRET_SENTINEL");
      if (failure === "catalog-read")
        ports.get.mockImplementation(async (key) => {
          if (key === catalogKey) throw { name: "SECRET_SENTINEL" };
          return null;
        });
      if (failure === "publication") ports.eval.mockRejectedValue({ name: "SECRET_SENTINEL" });
      if (failure === "conflict") ports.eval.mockResolvedValue(0);
      await expectInventory(null, null);
      expect(ports.values.has(catalogKey)).toBe(false);
      expect(ports.audit).not.toHaveBeenCalled();
      expect(await sdk.refreshAdminExtensionCatalog(undefined, options)).toMatchObject({
        status: 500,
      });
      expect(ports.values.has(catalogKey)).toBe(false);
      expect(ports.audit).not.toHaveBeenCalled();
      expect(JSON.stringify(ports.warning.mock.calls)).not.toContain("SECRET_SENTINEL");
      expect(await sdk.removeAdminExtension(installed.id, { data: "keep" }, options)).toMatchObject(
        {
          status: 202,
        },
      );
    },
  );
  it.each([
    ["2.0.0", true],
    ["1.0.0", false],
    ["0.9.0", false],
    ["2.0", null],
    [undefined, null],
  ] as const)("compares matching version %s truthfully", async (version, expected) => {
    ports.fetch.mockResolvedValue({
      schemaVersion: 1,
      extensions: [{ id: installed.id, name: "Catalog", ...(version ? { version } : {}) }],
    });
    await expectInventory(expected, version ?? null);
  });
  it("rates an installed service from its approved grants, not from every grant it asks for", async () => {
    ports.service.mockImplementation((id: string) =>
      id === "synthetic"
        ? {
            manifest: {
              id: "synthetic",
              name: "Synthetic service",
              version: "1.0.0",
              quality: "community",
              container: {
                image: "ghcr.io/example/synthetic",
                tag: "1",
                privileged: true,
                gpu: { driver: "nvidia", count: 1, capabilities: ["gpu"] },
              },
            },
            directory: "/synthetic",
            isBuiltIn: false,
            enabled: true,
            extension: { id: installed.id, approvedGrants: ["gpu"] },
          }
        : undefined,
    );
    const result = await sdk.listAdminInstalledExtensions(options);
    expect(result.status).toBe(200);
    if (result.status !== 200) throw Error("inventory failed");
    const service = result.data.extensions[0]?.components.find((c) => c.kind === "service");
    expect(service?.securityRating?.grants).toEqual(["gpu"]);
    expect(service?.securityRating?.score).toBe(5);
  });
  it("uses unknown when no matching catalog entry exists", async () => {
    ports.fetch.mockResolvedValue({ schemaVersion: 1, extensions: [] });
    await expectInventory(null, null);
    expect(JSON.parse(ports.values.get(catalogKey) ?? "null")).toEqual({
      entries: [],
      killSwitch: { removed: [], critical: [] },
      sourcesKey: defaultSourcesKey,
      defaultSourceRead: "latest",
    });
  });
  it("answers the catalogue with an error and still lists what is installed when neither address can be read", async () => {
    ports.fetch.mockImplementation(async (url: string) => {
      if (url === LATEST_CATALOG_URL || url === PINNED_CATALOG_URL) throw Error("offline");
      return { schemaVersion: 1 };
    });
    expect(await sdk.listAdminExtensionCatalog(undefined, options)).toMatchObject({
      status: 400,
      data: { error: "Catalog acquisition failed" },
    });
    await expectInventory(null, null);
  });
  it("shows the catalogue at the recorded commit, and says so, when main serves a document this host refuses", async () => {
    ports.fetch.mockImplementation(async (url: string) => {
      if (url === LATEST_CATALOG_URL) return { schemaVersion: 2, extensions: [] };
      if (url === PINNED_CATALOG_URL)
        return {
          schemaVersion: 1,
          extensions: [{ id: installed.id, name: "Catalog", version: "2.0" }],
        };
      return { schemaVersion: 1 };
    });
    const result = await sdk.listAdminExtensionCatalog(undefined, options);
    expect(result).toMatchObject({
      status: 200,
      data: { catalogSource: { mode: "latest", read: "pinned-fallback" } },
    });
    if (result.status !== 200) throw Error("catalog failed");
    expect(result.data.entries.map((entry) => entry.id)).toEqual([installed.id]);
  });
  it("keeps failed forced refresh fail-closed without changing cached entries or denials", async () => {
    ports.values.set(catalogKey, old);
    ports.fetch.mockRejectedValue(Error("SECRET_SENTINEL"));
    expect(await sdk.refreshAdminExtensionCatalog(undefined, options)).toMatchObject({
      status: 500,
    });
    expect(ports.values.get(catalogKey)).toBe(old);
    expect(ports.eval).not.toHaveBeenCalled();
    expect(ports.audit).not.toHaveBeenCalled();
    const denial = await getKillSwitch();
    expect(denial.critical.has(installed.id)).toBe(true);
    expect(denial.removed.has("removed")).toBe(true);
  });
  it.each(["inventory", "components"])(
    "does not swallow authoritative DB %s failure",
    async (failure) => {
      ports.from.mockImplementation(async (table) => {
        if ((table === installedExtension) === (failure === "inventory"))
          throw Error("SECRET_SENTINEL");
        return [installed];
      });
      expect(await sdk.listAdminInstalledExtensions(options)).toMatchObject({ status: 500 });
      expect(ports.fetch).not.toHaveBeenCalled();
    },
  );
  it.each([42, null, ["2.0.0"]])("ignores malformed cached version %j", async (version) => {
    ports.values.set(
      catalogKey,
      JSON.stringify({
        entries: [{ id: installed.id, name: "Catalog", version }],
        killSwitch: { removed: [], critical: [] },
        sourcesKey: defaultSourcesKey,
        defaultSourceRead: "latest",
      }),
    );
    await expectInventory(null, null);
  });
  it("does not treat malformed local response output as optional enrichment failure", async () => {
    ports.from.mockResolvedValueOnce([{ ...installed, installedVersion: 42 }]);
    expect(await sdk.listAdminInstalledExtensions(options)).toMatchObject({ status: 500 });
  });
});
