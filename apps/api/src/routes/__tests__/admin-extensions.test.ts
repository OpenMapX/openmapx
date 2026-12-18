import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { mockAdminSession } from "../../test/auth.js";
import { callArg } from "../../test/mock-calls";

const fakeSession = mockAdminSession();
vi.mock("../../utils/require-admin.js", () => ({
  requireAdmin: vi.fn().mockResolvedValue(fakeSession),
  getAdminSession: vi.fn().mockReturnValue(fakeSession),
  tryAdminSession: vi.fn().mockResolvedValue(fakeSession),
}));

const mockWriteAuditLog = vi.fn().mockResolvedValue(undefined);
vi.mock("../../utils/audit-log.js", () => ({
  writeAuditLog: (...a: unknown[]) => mockWriteAuditLog(...a),
}));

const mockEnqueue = vi.fn().mockResolvedValue("job-ext-1");
const mockEnqueueMaintenance = vi.fn().mockResolvedValue("job-apply-1");
const mockFindActive = vi.fn(async (_type: string): Promise<{ id: string } | null> => null);
const closedRelease = { update: null, progress: null, open: false };
const mockReadReleaseStatus = vi.fn().mockResolvedValue(closedRelease);
vi.mock("../../services/release-status.js", () => ({
  readReleaseStatus: (...a: unknown[]) => mockReadReleaseStatus(...a),
}));
vi.mock("../../services/job-runner.js", () => ({
  jobRunner: {
    enqueue: (...a: unknown[]) => mockEnqueue(...a),
    enqueueMaintenance: (...a: unknown[]) => mockEnqueueMaintenance(...a),
    findActive: (type: string) => mockFindActive(type),
    wake: () => {},
  },
}));

vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
      readExtensionRecord: () => ({ next: { state: "enabled", manifest: currentManifest } }),
      computeServiceSecurityRating: vi.fn().mockReturnValue({
        score: 7,
        grants: [],
        hostPorts: 0,
        secretCount: 0,
        deploymentVariables: [],
        factors: ["Synthetic rating"],
      }),
      extensionComponentSummary: vi.fn().mockReturnValue([{ kind: "service", id: "oc-ingest" }]),
    },
  };
});

const mockRegistryGet = vi.fn().mockReturnValue(null);
vi.mock("../../services/service-registry.js", () => ({
  getServiceRegistry: () => ({
    get: (...a: unknown[]) => mockRegistryGet(...a),
    list: () => [mockRegistryGet("ingest")].filter(Boolean),
  }),
}));
const mockConfigRefusal = vi.fn().mockResolvedValue(null);
vi.mock("../../integration-host.js", () => ({
  integrationConfigRefusal: (...args: unknown[]) => mockConfigRefusal(...args),
  getAllIntegrations: () => [
    {
      id: "oc",
      manifest: {
        configSchema: {
          type: "object",
          properties: {
            region: { type: "string", enum: ["eu", "us"] },
            token: { type: "string", "x-openmapx-secret": true },
          },
        },
      },
    },
  ],
}));

const mockFindReload = vi.fn().mockResolvedValue(null);
const mockFindRecordedRequest = vi.fn().mockResolvedValue(false);
const settingsRequestEvents: string[] = [];
/** Stands for the lock's transaction, which every step of the request must use. */
const SETTINGS_TX = { transaction: "settings-request" };
const mockRequestLock = vi.fn(
  async (_actorId: string, _key: string, work: (tx: unknown) => Promise<unknown>) => {
    settingsRequestEvents.push("lock");
    try {
      return await work(SETTINGS_TX);
    } finally {
      settingsRequestEvents.push("unlock");
    }
  },
);
vi.mock("../../services/extension-settings-request.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-settings-request.js")>()),
  findExtensionSettingsReload: (...a: unknown[]) => mockFindReload(...a),
  findRecordedExtensionSettingsRequest: (...a: unknown[]) => mockFindRecordedRequest(...a),
  withExtensionSettingsRequestLock: (
    actorId: string,
    key: string,
    work: (tx: unknown) => Promise<unknown>,
  ) => mockRequestLock(actorId, key, work),
}));

let currentManifest: unknown;
vi.mock("../../services/extension-host-lock", () => ({
  lockExtension: async () => settingsRequestEvents.push("admission"),
}));
const mockInstalledManifest = vi.fn().mockResolvedValue(null);
const mockReadSettingRows = vi.fn().mockResolvedValue([]);
const mockSaveSettings = vi.fn().mockResolvedValue([]);
vi.mock("../../services/extension-settings.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-settings.js")>()),
  installedExtensionManifest: (...a: unknown[]) => mockInstalledManifest(...a),
  readExtensionSettingRows: (...a: unknown[]) => mockReadSettingRows(...a),
  saveExtensionSettings: (...a: unknown[]) => mockSaveSettings(...a),
}));

const ENTRY = {
  catalogUrl: "https://example.test/catalog.json",
  id: "openconditions",
  name: "OpenConditions",
  version: "1.0.0",
  trust: "verified" as const,
  prereleaseAvailable: false,
  minPlatform: "1.0",
  manifest: "https://extensions.example.test/private/extension.json",
  services: [{ repo: "https://github.com/openconditions/openconditions", service: "oc-ingest" }],
};
const MANIFEST = {
  id: "openconditions",
  name: "OpenConditions",
  version: "1.0.0",
  platform: "1.0",
  services: [{ repo: "https://github.com/openconditions/openconditions", service: "oc-ingest" }],
  config: [
    {
      key: "instanceId",
      targets: [{ component: "service:oc-ingest", key: "OPENCONDITIONS_INSTANCE_ID" }],
    },
    {
      key: "relayToken",
      secret: true,
      targets: [{ component: "service:oc-ingest", key: "RELAY_TOKEN" }],
    },
  ],
};

const mockGetCatalog = vi.fn().mockResolvedValue([ENTRY]);
const mockGetEntry = vi.fn().mockResolvedValue(ENTRY);
const mockResolveManifest = vi.fn().mockResolvedValue(MANIFEST);
const emptyKill = { removed: new Map(), critical: new Map(), stale: false };
const mockKillSwitch = vi.fn().mockResolvedValue(emptyKill);
const mockListInstalled = vi.fn().mockResolvedValue([]);
const mockCatalogStatus = vi.fn().mockResolvedValue({ mode: "latest", read: "latest" });

vi.mock("../../services/extension-store.js", () => ({
  getExtensionCatalog: (...a: unknown[]) => mockGetCatalog(...a),
  getExtensionCatalogEntry: (...a: unknown[]) => mockGetEntry(...a),
  getKillSwitch: (...a: unknown[]) => mockKillSwitch(...a),
  getCatalogStatus: (...a: unknown[]) => mockCatalogStatus(...a),
  getCatalogListing: async () => ({
    entries: await mockGetCatalog(),
    kill: await mockKillSwitch(),
    catalogSource: await mockCatalogStatus(),
  }),
  resolveExtensionManifest: (...a: unknown[]) => mockResolveManifest(...a),
  isExtensionCompatible: vi.fn().mockReturnValue(true),
  listExtensionSources: vi.fn().mockResolvedValue([]),
  listInstalledExtensions: (...a: unknown[]) => mockListInstalled(...a),
  addExtensionSource: vi.fn().mockResolvedValue(undefined),
  removeExtensionSource: vi.fn().mockResolvedValue(undefined),
  PLATFORM_VERSION: "1.0",
}));

/** Installed extensions as the state module sees them. */
const lifecycle = vi.hoisted(() => ({
  pendingErasures: new Map<string, number>(),
  requirements: new Map<string, Array<{ kind: string; id: string; platform: string }>>(),
  feedCritical: [] as [string, { reason: string; maxVersion?: string }][],
  retained: [] as string[],
  revocationCheck: true,
  optIns: [] as string[],
}));
const extensionEnabled = vi.hoisted(() => vi.fn(async (_id: string) => true));
vi.mock("../../services/extension-state.js", () => ({
  extensionEnabled,
  extensionPendingErasures: async (id: string) => lifecycle.pendingErasures.get(id) ?? 0,
}));
vi.mock("../../services/extension-compatibility.js", () => ({
  installedExtensionRequirements: async (ids: string[]) =>
    new Map(ids.map((id) => [id, lifecycle.requirements.get(id) ?? []])),
}));
vi.mock("../../services/extension-revocations.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-revocations.js")>()),
  readRevocations: async () => ({
    document: { removed: [], critical: lifecycle.feedCritical },
    fetchedAtMs: Date.parse("2026-12-01T00:00:00Z"),
    lastAttemptAtMs: null,
    stale: false,
    changed: false,
    unverified: false,
  }),
}));
vi.mock("../../services/extension-admin-state.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-admin-state")>()),
  retainedExtensionIds: async () => lifecycle.retained,
}));
const mockSetPrereleaseOptIn = vi.fn().mockResolvedValue(undefined);
vi.mock("../../services/extension-catalog-select.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-catalog-select.js")>()),
  setPrereleaseOptIn: (...a: unknown[]) => mockSetPrereleaseOptIn(...a),
}));
vi.mock("../../services/extension-policy.js", () => ({
  readExtensionPolicy: async () => ({
    catalogSource: "latest",
    revocationCheck: lifecycle.revocationCheck,
    prereleaseOptIn: lifecycle.optIns,
  }),
}));

let app: FastifyInstance;
beforeAll(async () => {
  const { adminExtensionsRoute } = await import("../admin-extensions.js");
  app = Fastify({ logger: false });
  await app.register(adminExtensionsRoute);
  await app.ready();
});
afterAll(() => app?.close());
afterEach(() => {
  vi.clearAllMocks();
  lifecycle.pendingErasures.clear();
  lifecycle.requirements.clear();
  lifecycle.feedCritical = [];
  lifecycle.retained = [];
  lifecycle.revocationCheck = true;
  lifecycle.optIns = [];
});

describe("host-controlled extension changes", () => {
  const fetchSpy = vi.fn(async () => new Response(null, { status: 599 }));

  it.each([
    ["POST", "/admin/extensions/install-preview", { id: "openconditions" }],
    [
      "POST",
      "/admin/extensions/install",
      { id: "openconditions", confirmation: "b".repeat(64), settings: { instanceId: "inst-1" } },
    ],
    ["POST", "/admin/extensions/openconditions/update", { backup: false }],
    ["POST", "/admin/extensions/openconditions/enable", { acknowledgeAdvisory: "e".repeat(64) }],
    ["POST", "/admin/extensions/openconditions/disable", {}],
    ["DELETE", "/admin/extensions/openconditions", { data: "keep" }],
    ["POST", "/admin/extensions/openconditions/purge", {}],
  ] as const)(
    "does not serve %s %s, even to an authenticated administrator",
    async (method, url, payload) => {
      vi.stubGlobal("fetch", fetchSpy);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });

      expect(app.hasRoute({ method, url })).toBe(false);
      const response = await app.inject({ method, url, payload });

      expect(response.statusCode).toBe(404);
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockEnqueueMaintenance).not.toHaveBeenCalled();
      expect(mockFindActive).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
      expect(mockReadReleaseStatus).not.toHaveBeenCalled();
      expect(mockGetEntry).not.toHaveBeenCalled();
      expect(mockResolveManifest).not.toHaveBeenCalled();
      expect(mockInstalledManifest).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("still lists what is installed and kept to an administrator", async () => {
    mockListInstalled.mockResolvedValueOnce([
      {
        id: "openconditions",
        name: "OpenConditions",
        sourceTrust: "verified",
        installedVersion: "1.0.0",
        sourceUrl: null,
        installedAt: new Date("2026-11-01T00:00:00Z"),
        updatedAt: new Date("2026-11-01T00:00:00Z"),
        enabled: false,
        manifest: null,
        components: [],
      },
    ]);
    lifecycle.retained = ["gone"];

    const installed = await app.inject({ method: "GET", url: "/admin/extensions/installed" });
    const retained = await app.inject({ method: "GET", url: "/admin/extensions/retained" });

    expect(installed.statusCode).toBe(200);
    expect(installed.json().extensions[0]).toMatchObject({
      id: "openconditions",
      enabled: false,
      disabledReason: "admin",
      advisoryKey: null,
    });
    expect(installed.json().extensions[0]).not.toHaveProperty("advisoryAcknowledged");
    expect(retained.json()).toEqual({ retained: [{ extensionId: "gone" }] });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });
});

describe("GET /admin/extensions/catalog", () => {
  it("returns entries with trust + compatibility", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(1);
    expect(body.entries[0]).toMatchObject({
      id: "openconditions",
      trust: "verified",
      installed: false,
      status: "verified",
    });
    expect(body.revocationDataStale).toBe(false);
  });

  it("reports a revoked entry as revoked whatever tier it came from", async () => {
    mockKillSwitch.mockResolvedValueOnce({
      removed: new Map([["openconditions", "delisted"]]),
      critical: new Map(),
      stale: false,
    });
    const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
    expect(res.json().entries[0]).toMatchObject({ status: "revoked", trust: "verified" });
  });

  it("distinguishes an unrefreshable revocation feed from nothing being revoked", async () => {
    mockKillSwitch.mockResolvedValueOnce({
      removed: new Map(),
      critical: new Map(),
      stale: true,
    });
    const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
    const body = res.json();
    expect(body.entries[0]).toMatchObject({ status: "stale-revocation-data" });
    expect(body.revocationDataStale).toBe(true);
  });

  it("says when the catalogue shown is the one at the commit this release records", async () => {
    mockCatalogStatus.mockResolvedValueOnce({ mode: "latest", read: "pinned-fallback" });
    const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
    expect(res.statusCode).toBe(200);
    expect(res.json().catalogSource).toEqual({ mode: "latest", read: "pinned-fallback" });
  });

  it("says when the feed was last read, whether the daily read is on, and each entry's release choice", async () => {
    mockKillSwitch.mockResolvedValueOnce({
      ...emptyKill,
      checkedAtMs: Date.parse("2026-12-01T00:00:00Z"),
    });
    mockGetCatalog.mockResolvedValueOnce([
      { ...ENTRY, prerelease: true, changelog: "https://example.test/notes" },
    ]);
    lifecycle.revocationCheck = false;
    lifecycle.optIns = ["openconditions"];
    const body = (await app.inject({ method: "GET", url: "/admin/extensions/catalog" })).json();
    expect(body.revocationCheckedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(body.revocationCheckEnabled).toBe(false);
    expect(body.entries[0]).toMatchObject({
      prerelease: true,
      showPrereleases: true,
      changelog: "https://example.test/notes",
    });
    lifecycle.optIns = [];
    const plain = (await app.inject({ method: "GET", url: "/admin/extensions/catalog" })).json();
    expect(plain.revocationCheckedAt).toBeNull();
    expect(plain.entries[0]).toMatchObject({
      prerelease: false,
      showPrereleases: false,
      changelog: null,
    });
  });

  it("says when no default catalogue could be read and only other sources are listed", async () => {
    mockCatalogStatus.mockResolvedValueOnce({ mode: "latest", read: "unavailable" });
    const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
    expect(res.statusCode).toBe(200);
    expect(res.json().catalogSource).toEqual({ mode: "latest", read: "unavailable" });
  });

  it("keeps a fault of the catalogue store a server error, not a client one", async () => {
    const { ExtensionStoreError } = await import("../../services/extension-store-error.js");
    mockGetCatalog.mockRejectedValueOnce(new ExtensionStoreError("invalid_catalog_snapshot"));
    const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
    expect(res.statusCode).toBe(500);
  });

  it("answers with an error when neither catalogue address can be read, while the installed list answers", async () => {
    const { ExtensionStoreError } = await import("../../services/extension-store-error.js");
    mockGetCatalog.mockRejectedValue(new ExtensionStoreError("catalog_acquisition_failed"));
    try {
      const catalog = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
      expect(catalog.statusCode).toBe(400);
      expect(catalog.json()).toEqual({
        code: "EXTENSION_CATALOG_UNAVAILABLE",
        error: "Catalog acquisition failed",
      });
      const installed = await app.inject({ method: "GET", url: "/admin/extensions/installed" });
      expect(installed.statusCode).toBe(200);
    } finally {
      mockGetCatalog.mockResolvedValue([ENTRY]);
    }
  });

  describe("an advisory that covers the installed version but not the offered one", () => {
    const fixedIn = { reason: "Fixed in 1.1.0", maxVersion: "1.0.5" };
    const installedRow = {
      id: "openconditions",
      name: "OpenConditions",
      sourceTrust: "verified",
      installedVersion: "1.0.0",
      sourceUrl: null,
      installedAt: new Date("2026-11-01T00:00:00Z"),
      updatedAt: new Date("2026-11-01T00:00:00Z"),
      enabled: true,
      manifest: null,
      components: [],
    };

    it("revokes the catalog entry and names the installed advisory", async () => {
      mockGetCatalog.mockResolvedValueOnce([{ ...ENTRY, version: "1.1.0" }]);
      mockListInstalled.mockResolvedValueOnce([installedRow]);
      mockKillSwitch.mockResolvedValueOnce({
        removed: new Map(),
        critical: new Map([["openconditions", fixedIn]]),
        stale: false,
      });

      const res = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });

      expect(res.statusCode).toBe(200);
      expect(res.json().entries[0]).toMatchObject({
        installedVersion: "1.0.0",
        version: "1.1.0",
        critical: null,
        installedCritical: fixedIn,
        hasUpdate: true,
        status: "revoked",
      });
    });

    it("reports the advisory on the installed list", async () => {
      mockGetCatalog.mockResolvedValueOnce([{ ...ENTRY, version: "1.1.0" }]);
      mockListInstalled.mockResolvedValueOnce([installedRow]);
      mockKillSwitch.mockResolvedValueOnce({
        removed: new Map(),
        critical: new Map([["openconditions", fixedIn]]),
        stale: false,
      });

      const res = await app.inject({ method: "GET", url: "/admin/extensions/installed" });

      expect(res.statusCode).toBe(200);
      expect(res.json().extensions[0]).toMatchObject({
        installedVersion: "1.0.0",
        latestVersion: "1.1.0",
        hasUpdate: true,
        critical: fixedIn,
      });
    });

    it("does not offer an older catalogue version as an update in either list", async () => {
      const newer = { ...installedRow, installedVersion: "2.0.0" };
      mockGetCatalog.mockResolvedValue([{ ...ENTRY, version: "1.9.0" }]);
      mockListInstalled.mockResolvedValue([newer]);
      try {
        const catalog = await app.inject({ method: "GET", url: "/admin/extensions/catalog" });
        expect(catalog.json().entries[0]).toMatchObject({
          installedVersion: "2.0.0",
          hasUpdate: false,
        });
        const installed = await app.inject({ method: "GET", url: "/admin/extensions/installed" });
        expect(installed.json().extensions[0]).toMatchObject({
          latestVersion: "1.9.0",
          hasUpdate: false,
        });
      } finally {
        mockGetCatalog.mockResolvedValue([ENTRY]);
        mockListInstalled.mockResolvedValue([]);
      }
    });

    it("keeps installed inventory available for a null catalog version", async () => {
      mockGetCatalog.mockResolvedValueOnce([{ ...ENTRY, version: null }]);
      mockListInstalled.mockResolvedValueOnce([installedRow]);
      const installed = await app.inject({ method: "GET", url: "/admin/extensions/installed" });
      expect(installed.statusCode).toBe(200);
      expect(installed.json().extensions[0]).toMatchObject({
        hasUpdate: null,
        latestVersion: null,
      });
    });

    it("answers an unknown comparison on the installed list when a version is not semantic", async () => {
      mockGetCatalog.mockResolvedValueOnce([{ ...ENTRY, version: "latest" }]);
      mockListInstalled.mockResolvedValueOnce([installedRow]);
      const installed = await app.inject({ method: "GET", url: "/admin/extensions/installed" });
      expect(installed.json().extensions[0]).toMatchObject({ hasUpdate: null });
    });

    it("leaves an installed version above the bound unflagged", async () => {
      mockListInstalled.mockResolvedValueOnce([{ ...installedRow, installedVersion: "1.1.0" }]);
      mockKillSwitch.mockResolvedValueOnce({
        removed: new Map(),
        critical: new Map([["openconditions", fixedIn]]),
        stale: false,
      });

      const res = await app.inject({ method: "GET", url: "/admin/extensions/installed" });

      expect(res.json().extensions[0].critical).toBeNull();
    });
  });
});

describe("extension source audit details", () => {
  it("summarizes both added and removed external source URLs", async () => {
    const sourceUrl =
      "https://fixture-user:fixture-pass@sources.example.test/private/catalog.json?token=fixture-source-token#fixture-fragment";

    const added = await app.inject({
      method: "POST",
      url: "/admin/extensions/sources",
      payload: { url: sourceUrl, label: "Fixture source" },
    });
    const removed = await app.inject({
      method: "DELETE",
      url: "/admin/extensions/sources",
      payload: { url: sourceUrl },
    });

    expect(added.statusCode).toBe(200);
    expect(removed.statusCode).toBe(200);
    const auditEntries = mockWriteAuditLog.mock.calls.map(([entry]) => {
      const typed = entry as { action: string; details: Record<string, unknown> };
      return { action: typed.action, details: typed.details };
    });
    expect(auditEntries).toEqual([
      expect.objectContaining({
        action: "extension.source.add",
        details: {
          sourceUrl: {
            host: "sources.example.test",
            digest: "f72cb5b0d7040d04b3425f715f653830",
          },
          label: "Fixture source",
        },
      }),
      expect.objectContaining({
        action: "extension.source.remove",
        details: {
          sourceUrl: {
            host: "sources.example.test",
            digest: "f72cb5b0d7040d04b3425f715f653830",
          },
        },
      }),
    ]);
    expect(JSON.stringify(auditEntries)).not.toMatch(
      /fixture-user|fixture-pass|private\/catalog|fixture-source-token|fixture-fragment/,
    );
  });
});

describe("kept data, pre-releases and installed state", () => {
  const ADMIN_ID = fakeSession.user.id;

  it("lists the extensions whose data an uninstall kept", async () => {
    lifecycle.retained = ["gone", "left"];
    const response = await app.inject({ method: "GET", url: "/admin/extensions/retained" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      retained: [{ extensionId: "gone" }, { extensionId: "left" }],
    });
  });

  it("sets the pre-release choice for any extension id, installed or not", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/admin/extensions/not-installed/prereleases",
      payload: { show: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(mockSetPrereleaseOptIn).toHaveBeenCalledWith("not-installed", true, ADMIN_ID);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "extension.prereleases.set",
        targetId: "not-installed",
        details: { show: true },
      }),
    );
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/admin/extensions/x/prereleases",
          payload: { show: "yes" },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("reports why an extension is disabled", async () => {
    const row = (id: string, enabled: boolean) => ({
      id,
      name: id,
      sourceTrust: "verified",
      installedVersion: "1.0.0",
      sourceUrl: null,
      installedAt: new Date("2026-11-01T00:00:00Z"),
      updatedAt: new Date("2026-11-01T00:00:00Z"),
      enabled,
      manifest: id === "advised" ? { config: [{ key: "token", targets: [] }] } : null,
      components: [],
    });
    mockListInstalled.mockResolvedValueOnce([
      row("old", false),
      row("advised", false),
      row("handoff", false),
      row("running", true),
    ]);
    lifecycle.requirements.set("old", [{ kind: "extension", id: "old", platform: "9.0" }]);
    lifecycle.feedCritical = [["advised", { reason: "credential theft", maxVersion: "1.0.0" }]];
    lifecycle.pendingErasures.set("handoff", 2);
    lifecycle.optIns = ["running"];
    const { advisoryKey } = await import("../../services/extension-revocations.js");
    const key = advisoryKey("critical", "advised", {
      reason: "credential theft",
      maxVersion: "1.0.0",
    });
    const response = await app.inject({ method: "GET", url: "/admin/extensions/installed" });
    expect(response.statusCode).toBe(200);
    const byId = Object.fromEntries(
      response.json().extensions.map((extension: { id: string }) => [extension.id, extension]),
    );
    expect(byId.old).toMatchObject({ enabled: false, disabledReason: "incompatible" });
    // The feed never disables anything: a disabled extension under an
    // advisory was disabled by an operator, and the advisory is reported beside it.
    expect(byId.advised).toMatchObject({
      enabled: false,
      disabledReason: "admin",
      advisoryKey: key,
      hasSettings: true,
    });
    expect(byId.advised).not.toHaveProperty("advisoryAcknowledged");
    expect(byId.handoff).toMatchObject({
      disabledReason: "admin",
      advisoryKey: null,
      pendingErasures: 2,
      hasSettings: false,
    });
    expect(byId.running).toMatchObject({
      enabled: true,
      disabledReason: null,
      showPrereleases: true,
      prereleaseAvailable: false,
      changelog: null,
    });
  });
});

describe("extension settings", () => {
  const SETTINGS_MANIFEST = {
    id: "demo-ext",
    name: "Demo",
    version: "1.0.0",
    platform: "1.0",
    services: [{ repo: "https://github.com/example/demo", service: "ingest" }],
    integrations: [
      { id: "oc", artifact: "https://example.test/oc.tar.gz", sha256: "a".repeat(64) },
    ],
    config: [
      { key: "region", targets: [{ component: "integration:oc", key: "region" }] },
      { key: "token", secret: true, targets: [{ component: "integration:oc", key: "token" }] },
      {
        key: "secretsKey",
        secret: true,
        generated: true,
        targets: [{ component: "service:ingest", key: "OPENCONDITIONS_SECRETS_KEY" }],
      },
      {
        key: "instanceId",
        targets: [{ component: "service:ingest", key: "OPENCONDITIONS_INSTANCE_ID" }],
      },
      {
        key: "relayToken",
        secret: true,
        targets: [{ component: "service:ingest", key: "OPENCONDITIONS_RELAY_TOKEN" }],
      },
      {
        key: "logLevel",
        targets: [{ component: "service:ingest", key: "OPENCONDITIONS_LOG_LEVEL" }],
      },
    ],
  };
  const INGEST = {
    manifest: {
      id: "ingest",
      name: "ingest",
      version: "1.0.0",
      quality: "community",
      container: { image: "ghcr.io/example/ingest", tag: "1.0.0" },
      configSchema: {
        type: "object",
        required: ["OPENCONDITIONS_INSTANCE_ID"],
        properties: {
          OPENCONDITIONS_SECRETS_KEY: { type: "string", "x-openmapx-secret": true },
          OPENCONDITIONS_INSTANCE_ID: { type: "string" },
          OPENCONDITIONS_RELAY_TOKEN: { type: "string", "x-openmapx-secret": true },
          OPENCONDITIONS_LOG_LEVEL: { type: "string", enum: ["info", "debug"] },
        },
      },
    },
    enabled: true,
    isBuiltIn: false,
  };
  const headers = { "idempotency-key": "extension-settings-fixture-0001" };

  beforeAll(() => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", "A".repeat(43));
  });
  afterAll(() => vi.unstubAllEnvs());

  function installed() {
    currentManifest = SETTINGS_MANIFEST;
    mockInstalledManifest.mockResolvedValue(SETTINGS_MANIFEST);
    mockRegistryGet.mockImplementation((id: string) => (id === "ingest" ? INGEST : null));
  }
  afterEach(() => {
    mockInstalledManifest.mockResolvedValue(null);
    mockRegistryGet.mockReturnValue(null);
  });

  it("answers 404 for an extension that is not installed", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/extensions/demo-ext/settings" });
    expect(res.statusCode).toBe(404);
  });

  function put(values: Record<string, string>) {
    return app.inject({
      method: "PUT",
      url: "/admin/extensions/demo-ext/settings",
      headers,
      payload: { values },
    });
  }
  it("shows host targets without disclosing their values even if SQL has a stale copy", async () => {
    installed();
    mockReadSettingRows.mockResolvedValueOnce([
      { key: "instanceId", value: "private-host", ciphertext: null },
      { key: "region", value: "eu", ciphertext: null },
    ]);
    const result = await app.inject({ method: "GET", url: "/admin/extensions/demo-ext/settings" });
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain("private-host");
    expect(result.json().settings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "region", value: "eu", hasValue: true }),
        expect.objectContaining({
          key: "instanceId",
          targets: [{ component: "service:ingest", key: "OPENCONDITIONS_INSTANCE_ID" }],
        }),
      ]),
    );
  });
  it.each(["instanceId", "relayToken", "secretsKey"])(
    "rejects the whole write when it includes host setting %s",
    async (key) => {
      installed();
      const response = await put({ region: "us", [key]: "refused" });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain("openmapx ext settings demo-ext");
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    },
  );
  it.each<Record<string, string>>([
    { region: "unknown" },
    { region: "x".repeat(8193) },
    { missing: "us" },
  ])("checks keys, sizes and target constraints before writing", async (values) => {
    installed();
    expect((await put(values)).statusCode).toBe(400);
    expect(mockSaveSettings).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });
  it("checks the recipient’s fields before saving shared settings", async () => {
    installed();
    mockConfigRefusal.mockResolvedValueOnce("The installed integration refused these settings");
    expect((await put({ region: "us", token: "new-token" })).statusCode).toBe(400);
    expect(mockConfigRefusal).toHaveBeenCalledWith(
      expect.objectContaining({ id: "oc" }),
      { region: "us", token: "new-token" },
      "demo-ext",
    );
    expect(mockSaveSettings).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });
  it("holds admission while reading the manifest, saving, auditing and queuing the reload", async () => {
    installed();
    settingsRequestEvents.length = 0;
    mockInstalledManifest.mockImplementationOnce(async () => {
      settingsRequestEvents.push("manifest");
      return SETTINGS_MANIFEST;
    });
    expect((await put({ region: "us" })).statusCode).toBe(202);
    expect(settingsRequestEvents).toEqual(["lock", "admission", "manifest", "unlock"]);
    expect(mockInstalledManifest).toHaveBeenCalledWith("demo-ext", SETTINGS_TX);
    expect(mockSaveSettings).toHaveBeenCalledWith(
      SETTINGS_MANIFEST,
      [{ key: "region", value: "us" }],
      [],
      SETTINGS_TX,
    );
    expect(callArg(mockWriteAuditLog, 0, 1)).toBe(SETTINGS_TX);
    expect(callArg(mockEnqueue, 0, 3)).toBe(SETTINGS_TX);
  });
  describe("a reused Idempotency-Key", () => {
    it("binds the reload to a keyed digest of the values", async () => {
      installed();
      const first = await put({ region: "eu" });
      expect(first.json()).toEqual({ jobIds: ["job-ext-1"] });
      expect(mockEnqueue).toHaveBeenCalledWith(
        "integration.reload",
        {
          extensionSettingsRequest: {
            actorId: fakeSession.user.id,
            key: headers["idempotency-key"],
            digest: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        },
        fakeSession.user.id,
        SETTINGS_TX,
      );
      expect(mockSaveSettings).toHaveBeenCalledTimes(1);
      mockFindReload.mockResolvedValueOnce("job-reload-1");
      const retry = await put({ region: "eu" });
      expect(retry.json()).toEqual({ jobIds: ["job-reload-1"] });
      expect(mockSaveSettings).toHaveBeenCalledTimes(1);
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
      const { ExtensionSettingsRequestConflict } = await import(
        "../../services/extension-settings-request.js"
      );
      mockFindReload.mockRejectedValueOnce(new ExtensionSettingsRequestConflict());
      expect((await put({ region: "us" })).statusCode).toBe(409);
      expect(mockSaveSettings).toHaveBeenCalledTimes(1);
    });
  });

  it("never puts a secret value into the store call in clear text", async () => {
    installed();
    const res = await app.inject({
      method: "PUT",
      url: "/admin/extensions/demo-ext/settings",
      headers,
      payload: { values: { token: "s3cr$t-relay" } },
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.stringify(mockSaveSettings.mock.calls)).not.toContain("s3cr$t-relay");
    const audit = callArg(mockWriteAuditLog, 0, 0) as { details: unknown };
    expect(audit.details).toEqual({
      keys: ["token"],
      idempotency: { key: headers["idempotency-key"], digest: expect.any(String) },
    });
    expect(JSON.stringify(audit.details)).not.toContain("s3cr$t-relay");
  });
});
