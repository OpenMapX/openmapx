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

vi.mock("../../utils/rate-limit.js", () => ({
  extensionPreviewLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  storeInstallLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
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

const INSTALL_PREVIEW = {
  extension: { id: "openconditions", name: "OpenConditions", version: "1.0.0" },
  sourceTrust: "verified",
  sourceUrl: "https://extensions.example.test/private/extension.json",
  changelog: null,
  code: { backend: false, web: false },
  integrations: [],
  services: [
    {
      id: "oc-ingest",
      name: "OpenConditions ingest",
      version: "1.0.0",
      optional: false,
      repositoryCommit: "a".repeat(40),
      imageDigest: `sha256:${"c".repeat(64)}`,
      grants: [
        {
          id: "platform-service:postgis",
          kind: "platform-service",
          subject: "postgis",
          risk: "elevated",
        },
      ],
      hostPorts: [
        {
          host: 8080,
          container: 80,
          protocol: "tcp",
          bindAddress: "127.0.0.1",
        },
      ],
      securityRating: {
        score: 4,
        grants: [],
        hostPorts: 1,
        secretCount: 0,
        deploymentVariables: [],
        factors: ["-1 publishes 1 host port(s)"],
      },
    },
  ],
  databaseRoles: [],
  missingHostPaths: [],
  providedCapabilities: [],
  settings: [
    {
      key: "instanceId",
      secret: false,
      generated: false,
      required: true,
      hasValue: false,
      targets: [{ component: "service:oc-ingest", key: "OPENCONDITIONS_INSTANCE_ID" }],
    },
    {
      key: "relayToken",
      secret: true,
      generated: false,
      required: false,
      hasValue: false,
      targets: [{ component: "service:oc-ingest", key: "RELAY_TOKEN" }],
    },
  ],
  changes: null,
  warnings: [],
  problems: [] as string[],
  confirmation: "b".repeat(64) as string | null,
};
const mockPreviewExtensionInstall = vi.fn().mockResolvedValue(INSTALL_PREVIEW);
/** The inspected fields the review's settings go to; none unless a test gives some. */
const mockReviewTargets = vi.fn(() => ({ services: new Map(), integrations: new Map() }));
vi.mock("../../services/extension-preview.js", () => ({
  reviewExtensionInstallRequest: async (...a: unknown[]) => ({
    preview: await mockPreviewExtensionInstall(...a),
    targets: mockReviewTargets(),
  }),
}));

vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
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
  getServiceRegistry: () => ({ get: (...a: unknown[]) => mockRegistryGet(...a) }),
}));
vi.mock("../../integration-host.js", () => ({ getAllIntegrations: () => [] }));

const mockLookupMaintenance = vi.fn().mockResolvedValue(null);
vi.mock("../../services/retained-maintenance-job.js", async (original) => ({
  ...(await original<typeof import("../../services/retained-maintenance-job.js")>()),
  lookupMaintenanceJob: (...a: unknown[]) => mockLookupMaintenance(...a),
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
  resolveDirectExtensionManifest: (...a: unknown[]) => mockResolveManifest(...a),
  isExtensionCompatible: vi.fn().mockReturnValue(true),
  listExtensionSources: vi.fn().mockResolvedValue([]),
  listInstalledExtensions: (...a: unknown[]) => mockListInstalled(...a),
  addExtensionSource: vi.fn().mockResolvedValue(undefined),
  removeExtensionSource: vi.fn().mockResolvedValue(undefined),
  normalizeExtensionLocator: (url: string) => url,
  PLATFORM_VERSION: "1.0",
}));

/** Installed extensions as the state module sees them. */
const lifecycle = vi.hoisted(() => ({
  records: new Map<
    string,
    { installedVersion: string; enabled: boolean; installationKind?: "catalog" | "standalone" }
  >(),
  acks: new Map<string, Set<string>>(),
  pendingErasures: new Map<string, number>(),
  requirements: new Map<string, Array<{ kind: string; id: string; platform: string }>>(),
  feedCritical: [] as [string, { reason: string; maxVersion?: string }][],
  feedUnverified: false,
  stuck: null as { id: string; extensionId: string | null } | null,
  retained: [] as string[],
  activeJobs: new Set<string>(),
  revocationCheck: true,
  optIns: [] as string[],
}));
vi.mock("../../services/extension-state.js", () => ({
  installedExtensionRecord: async (id: string) => {
    const record = lifecycle.records.get(id);
    return record
      ? {
          id,
          name: id,
          installationKind: "catalog",
          manifest: null,
          components: [],
          ...record,
        }
      : null;
  },
  acknowledgedAdvisoryKeys: async (id: string) => new Set(lifecycle.acks.get(id) ?? []),
  extensionPendingErasures: async (id: string) => lifecycle.pendingErasures.get(id) ?? 0,
  activeExtensionJobIds: async () => new Set(lifecycle.activeJobs),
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
    unverified: lifecycle.feedUnverified,
  }),
}));
vi.mock("../../services/extension-rollback-retry.js", () => ({
  findExtensionJobPendingRecovery: async () => lifecycle.stuck,
}));
vi.mock("../../services/extension-lifecycle.js", () => ({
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
    remoteDisable: true,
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
  lifecycle.records.clear();
  lifecycle.acks.clear();
  lifecycle.pendingErasures.clear();
  lifecycle.requirements.clear();
  lifecycle.feedCritical = [];
  lifecycle.feedUnverified = false;
  lifecycle.stuck = null;
  lifecycle.retained = [];
  lifecycle.activeJobs.clear();
  lifecycle.revocationCheck = true;
  lifecycle.optIns = [];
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

describe("POST /admin/extensions/install", () => {
  it("gives the review the catalogue entry's changelog as the fallback for the manifest's", async () => {
    const changelog = "https://example.test/releases/1.0.0";
    mockGetEntry.mockResolvedValueOnce({ ...ENTRY, changelog });
    mockResolveManifest.mockResolvedValueOnce({
      ...MANIFEST,
      changelog: "https://example.test/manifest-changelog",
    });
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install-preview",
      payload: { id: "openconditions" },
    });
    expect(res.statusCode).toBe(200);
    expect(callArg(mockPreviewExtensionInstall, 0, 0)).toMatchObject({
      manifest: { changelog: "https://example.test/manifest-changelog" },
      catalogChangelog: changelog,
    });
  });

  it("previews the exact resolved extension before installation", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install-preview",
      payload: { id: "openconditions" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(INSTALL_PREVIEW);
    expect(mockPreviewExtensionInstall).toHaveBeenCalledWith({
      manifest: MANIFEST,
      sourceUrl: ENTRY.manifest,
      catalogUrl: ENTRY.catalogUrl,
      sourceTrust: "verified",
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("installs by catalog id and retains only a safe audit source summary", async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", "A".repeat(43));
    const secret = "relay-secret-value-that-must-not-leak";
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: {
        id: "openconditions",
        confirmation: "b".repeat(64),
        settings: { instanceId: "maps.example.org", relayToken: secret },
      },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().jobId).toBe("job-ext-1");
    expect(mockEnqueue).toHaveBeenCalledWith(
      "extension.install",
      expect.objectContaining({
        sourceTrust: "verified",
        manifest: MANIFEST,
        confirmation: "b".repeat(64),
        settings: [
          { key: "instanceId", value: "maps.example.org" },
          { key: "relayToken", sealed: expect.objectContaining({ keyVersion: 1 }) },
        ],
      }),
      fakeSession.user.id,
    );
    expect(JSON.stringify(callArg(mockEnqueue, 0, 1))).not.toContain(secret);
    expect(
      JSON.stringify((callArg(mockWriteAuditLog, 0, 0) as { details: unknown }).details),
    ).not.toContain(secret);
    const auditEntry = callArg(mockWriteAuditLog, 0, 0) as {
      action: string;
      details: Record<string, unknown>;
    };
    expect(auditEntry).toMatchObject({
      action: "extension.install",
      details: {
        version: "1.0.0",
        sourceTrust: "verified",
        sourceUrl: {
          host: "extensions.example.test",
          digest: "cf94dbe3b601505f26ac39027507e188",
        },
        jobId: "job-ext-1",
        grants: { "oc-ingest": ["platform-service:postgis"] },
        settingKeys: ["instanceId", "relayToken"],
      },
    });
    expect(JSON.stringify(auditEntry.details)).not.toMatch(/private\/extension/);
  });

  it("refuses an install without a confirmation through its schema", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: { id: "openconditions" },
    });
    expect(res.statusCode).toBe(400);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("refuses an install whose required setting is missing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: { id: "openconditions", confirmation: "b".repeat(64) },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Required settings are missing: instanceId" });
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("refuses an install whose confirmation is of another snapshot, or whose review lists problems", async () => {
    const stale = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: {
        id: "openconditions",
        confirmation: "f".repeat(64),
        settings: { instanceId: "x" },
      },
    });
    expect(stale.statusCode).toBe(400);
    expect(stale.json()).toEqual({
      code: "EXTENSION_REVIEW_STALE",
      error: "This extension needs a fresh review and explicit confirmation",
    });
    mockPreviewExtensionInstall.mockResolvedValueOnce({
      ...INSTALL_PREVIEW,
      problems: [
        'Service "oc-ingest" has 600 configuration fields; a service may have at most 512',
      ],
      confirmation: null,
    });
    const refused = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: {
        id: "openconditions",
        confirmation: "b".repeat(64),
        settings: { instanceId: "x" },
      },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().code).toBe("EXTENSION_REVIEW_PROBLEMS");
    expect(refused.json().error).toContain("at most 512");
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  describe("a refusal raised before the review", () => {
    it.each([
      ["EXTENSION_ID_RESERVED", 'Id "catalog" is reserved by OpenMapX'],
      [
        "EXTENSION_NAME_OWNED",
        "Component(s) already installed by another extension: service:oc-ingest",
      ],
      [
        "EXTENSION_REPOSITORY_REJECTED",
        "Service repository https://github.com/openconditions/openconditions was rejected: service.json: requests host path /var/run/docker.sock",
      ],
    ] as const)("tells the preview and the install why: %s", async (code, message) => {
      const { ExtensionPreflightError } = await import("../../services/extension-errors.js");
      mockPreviewExtensionInstall.mockRejectedValueOnce(new ExtensionPreflightError(message, code));
      const preview = await app.inject({
        method: "POST",
        url: "/admin/extensions/install-preview",
        payload: { id: "openconditions" },
      });
      expect(preview.statusCode).toBe(400);
      expect(preview.json()).toEqual({ code, error: message });
      mockPreviewExtensionInstall.mockRejectedValueOnce(new ExtensionPreflightError(message, code));
      const install = await app.inject({
        method: "POST",
        url: "/admin/extensions/install",
        payload: {
          id: "openconditions",
          confirmation: "b".repeat(64),
          settings: { instanceId: "x" },
        },
      });
      expect(install.statusCode).toBe(400);
      expect(install.json()).toEqual({ code, error: message });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it("names a component another extension installed, raised by the ownership check", async () => {
      const { ExtensionComponentOwnershipError } = await import(
        "../../services/extension-component-ownership.js"
      );
      mockPreviewExtensionInstall.mockRejectedValueOnce(
        new ExtensionComponentOwnershipError(
          "Component(s) already installed by another extension: service:oc-ingest",
        ),
      );
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/install-preview",
        payload: { id: "openconditions" },
      });
      expect(res.json()).toEqual({
        code: "EXTENSION_NAME_OWNED",
        error: "Component(s) already installed by another extension: service:oc-ingest",
      });
    });

    it("tells a confirmed update why", async () => {
      const { ExtensionPreflightError } = await import("../../services/extension-errors.js");
      mockInstalledManifest.mockResolvedValue(MANIFEST);
      onTestFinished(() => {
        mockInstalledManifest.mockResolvedValue(null);
      });
      mockPreviewExtensionInstall.mockRejectedValueOnce(
        new ExtensionPreflightError(
          'Extension "openconditions" is delisted: abandoned',
          "EXTENSION_REVOKED",
        ),
      );
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/openconditions/update",
        payload: { confirmation: "b".repeat(64) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        code: "EXTENSION_REVOKED",
        error: 'Extension "openconditions" is delisted: abandoned',
      });
    });

    it("keeps an unexpected failure generic", async () => {
      mockPreviewExtensionInstall.mockRejectedValueOnce(
        new Error("connect ECONNREFUSED /run/openmapx/ops-agent.sock token=fixture-secret"),
      );
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/install-preview",
        payload: { id: "openconditions" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "Unable to preview extension installation" });
    });

    it("says why a verified entry whose services are not pinned to commits cannot be installed", async () => {
      const { ExtensionStoreError } = await import("../../services/extension-store-error.js");
      mockResolveManifest.mockRejectedValueOnce(new ExtensionStoreError("unpinned_service_ref"));
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/install-preview",
        payload: { id: "openconditions" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        error: "Verified extension must pin every service to a full commit",
      });
    });

    it("gives the catalogue's own admission refusal a code too", async () => {
      mockKillSwitch.mockResolvedValueOnce({
        removed: new Map([["openconditions", "abandoned"]]),
        critical: new Map(),
        stale: false,
      });
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/install-preview",
        payload: { id: "openconditions" },
      });
      expect(res.json()).toEqual({ code: "EXTENSION_REVOKED", error: "Extension delisted" });
    });

    it("refuses for now when neither the stored revocation copy nor the feed could be read", async () => {
      mockKillSwitch.mockResolvedValueOnce({
        removed: new Map(),
        critical: new Map(),
        stale: true,
        checkedAtMs: null,
        unverified: true,
      });
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/install-preview",
        payload: { id: "openconditions" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        code: "EXTENSION_REVOCATION_UNVERIFIED",
        error:
          "The revocation list could not be checked: neither its stored copy nor the feed could be read. Try again in a few minutes.",
      });
    });
  });

  describe("a value its target field refuses", () => {
    const targets = () => ({
      services: new Map([
        [
          "oc-ingest",
          {
            configSchema: {
              type: "object",
              properties: {
                OPENCONDITIONS_INSTANCE_ID: { type: "string", pattern: "^[a-z.]+$" },
              },
            },
          },
        ],
      ]),
      integrations: new Map(),
    });
    const refusal = {
      code: "INVALID_EXTENSION_SETTING",
      error: expect.stringMatching(
        /^Setting "instanceId": service "oc-ingest" refuses it: "OPENCONDITIONS_INSTANCE_ID" /,
      ),
    };

    it("is refused by the install before anything is queued, as the settings route refuses it", async () => {
      mockReviewTargets.mockImplementationOnce(targets as never);
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/install",
        payload: {
          id: "openconditions",
          confirmation: "b".repeat(64),
          settings: { instanceId: "Not A Host 123" },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(refusal);
      expect(res.body).not.toContain("Not A Host 123");
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });

    it("is refused by an update, with or without a confirmation", async () => {
      mockInstalledManifest.mockResolvedValue(MANIFEST);
      onTestFinished(() => {
        mockInstalledManifest.mockResolvedValue(null);
      });
      for (const payload of [
        { confirmation: "b".repeat(64), settings: { instanceId: "Not A Host 123" } },
        { settings: { instanceId: "Not A Host 123" } },
      ]) {
        mockReviewTargets.mockImplementationOnce(targets as never);
        const res = await app.inject({
          method: "POST",
          url: "/admin/extensions/openconditions/update",
          payload,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual(refusal);
      }
      expect(mockEnqueue).not.toHaveBeenCalled();
    });
  });

  it("treats an empty optional value as not set, never storing an empty secret", async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", "A".repeat(43));
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: {
        id: "openconditions",
        confirmation: "b".repeat(64),
        settings: { instanceId: "maps.example.org", relayToken: "" },
      },
    });
    expect(res.statusCode).toBe(202);
    expect(callArg(mockEnqueue, 0, 1)).toMatchObject({
      settings: [{ key: "instanceId", value: "maps.example.org" }],
    });
    const required = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: { id: "openconditions", confirmation: "b".repeat(64), settings: { instanceId: "" } },
    });
    expect(required.statusCode).toBe(400);
    expect(required.json()).toEqual({ error: "Required settings are missing: instanceId" });
  });

  it("refuses to update an extension that is not installed", async () => {
    mockInstalledManifest.mockResolvedValueOnce(null);
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/openconditions/update",
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Extension is not installed" });
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("checks a confirmed update against its review and audits the grants it approves", async () => {
    mockInstalledManifest.mockResolvedValue(MANIFEST);
    try {
      const stale = await app.inject({
        method: "POST",
        url: "/admin/extensions/openconditions/update",
        payload: { confirmation: "f".repeat(64), settings: { instanceId: "x" } },
      });
      expect(stale.statusCode).toBe(400);
      expect(stale.json()).toEqual({
        code: "EXTENSION_REVIEW_STALE",
        error: "This extension needs a fresh review and explicit confirmation",
      });
      const res = await app.inject({
        method: "POST",
        url: "/admin/extensions/openconditions/update",
        payload: { confirmation: "b".repeat(64), settings: { instanceId: "x" } },
      });
      expect(res.statusCode).toBe(202);
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
      expect(callArg(mockWriteAuditLog, 0, 0)).toMatchObject({
        action: "extension.update",
        details: { grants: { "oc-ingest": ["platform-service:postgis"] } },
      });
    } finally {
      mockInstalledManifest.mockResolvedValue(null);
    }
  });

  it("enqueues an update without a review, and backup only when the body sets it", async () => {
    mockInstalledManifest.mockResolvedValue(MANIFEST);
    onTestFinished(() => {
      mockInstalledManifest.mockResolvedValue(null);
    });
    const first = await app.inject({
      method: "POST",
      url: "/admin/extensions/openconditions/update",
    });
    expect(first.statusCode).toBe(202);
    expect(mockPreviewExtensionInstall).not.toHaveBeenCalled();
    expect(callArg(mockEnqueue, 0, 1)).not.toHaveProperty("backup");
    const second = await app.inject({
      method: "POST",
      url: "/admin/extensions/openconditions/update",
      payload: { backup: false },
    });
    expect(second.statusCode).toBe(202);
    expect(callArg(mockEnqueue, 1, 1)).toMatchObject({ backup: false });
    const invalid = await app.inject({
      method: "POST",
      url: "/admin/extensions/openconditions/update",
      payload: { backup: "no" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(mockEnqueue).toHaveBeenCalledTimes(2);
  });

  it.each([{ holder: "backup.schedule.run", label: "A scheduled backup" }])(
    "refuses an update that takes a backup behind $holder with a 409 naming it",
    async ({ holder, label }) => {
      mockInstalledManifest.mockResolvedValue(MANIFEST);
      mockFindActive.mockImplementation(async (type) =>
        type === holder ? { id: "holder-job" } : null,
      );
      onTestFinished(() => {
        mockInstalledManifest.mockResolvedValue(null);
        mockFindActive.mockImplementation(async () => null);
      });
      const refused = await app.inject({
        method: "POST",
        url: "/admin/extensions/openconditions/update",
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({
        error: `${label} is running; try again when it has finished`,
        jobId: "holder-job",
      });
      expect(mockEnqueue).not.toHaveBeenCalled();
      const withoutBackup = await app.inject({
        method: "POST",
        url: "/admin/extensions/openconditions/update",
        payload: { backup: false },
      });
      expect(withoutBackup.statusCode).toBe(202);
    },
  );

  it("rejects a request with neither id nor manifestUrl", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/extensions/install",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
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

describe("enabling, disabling, removing and purging", () => {
  const ADMIN_ID = fakeSession.user.id;
  const disabled = (id: string, installedVersion = "1.0.0") =>
    lifecycle.records.set(id, { installedVersion, enabled: false });

  it("refuses to enable under an advisory until that advisory is acknowledged", async () => {
    disabled("bad-ext");
    lifecycle.feedCritical = [["bad-ext", { reason: "advisory" }]];
    const refused = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: {},
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("EXTENSION_ADVISORY_UNACKNOWLEDGED");
    expect(refused.json().error).toBe("Extension is under a security advisory");
    const { advisory } = refused.json();
    expect(advisory).toEqual({
      key: expect.stringMatching(/^[a-f0-9]{64}$/),
      reason: "advisory",
      maxVersion: null,
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
    const accepted = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: { acknowledgeAdvisory: advisory.key },
    });
    expect(accepted.statusCode).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "extension.enable",
      { id: "bad-ext", actorId: ADMIN_ID, acknowledgedAdvisoryKey: advisory.key },
      ADMIN_ID,
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "extension.enable",
        targetId: "bad-ext",
        details: { jobId: "job-ext-1", advisoryKey: advisory.key },
      }),
    );
  });

  it("refuses to enable when the revocation snapshot is unverified", async () => {
    disabled("bad-ext");
    lifecycle.feedUnverified = true;
    const response = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      code: "EXTENSION_REVOCATION_UNVERIFIED",
      error: "The stored revocation list could not be read. Try again in a few minutes.",
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("refuses an acknowledgement of another advisory than the current one", async () => {
    disabled("bad-ext");
    lifecycle.feedCritical = [["bad-ext", { reason: "advisory" }]];
    const response = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: { acknowledgeAdvisory: "0".repeat(64) },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().advisory.reason).toBe("advisory");
  });

  it("enables without asking again when the advisory was acknowledged before", async () => {
    disabled("bad-ext");
    lifecycle.feedCritical = [["bad-ext", { reason: "advisory" }]];
    const { advisoryKey } = await import("../../services/extension-revocations.js");
    lifecycle.acks.set(
      "bad-ext",
      new Set([advisoryKey("critical", "bad-ext", { reason: "advisory" })]),
    );
    const response = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: {},
    });
    expect(response.statusCode).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "extension.enable",
      { id: "bad-ext", actorId: ADMIN_ID },
      ADMIN_ID,
    );
  });

  it("does not count a stored acknowledgement of an earlier, narrower advisory", async () => {
    disabled("bad-ext");
    const { advisoryKey } = await import("../../services/extension-revocations.js");
    lifecycle.acks.set(
      "bad-ext",
      new Set([advisoryKey("critical", "bad-ext", { reason: "advisory", maxVersion: "0.9.0" })]),
    );
    lifecycle.feedCritical = [["bad-ext", { reason: "advisory", maxVersion: "1.0.0" }]];
    const response = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().advisory).toEqual({
      key: advisoryKey("critical", "bad-ext", { reason: "advisory", maxVersion: "1.0.0" }),
      reason: "advisory",
      maxVersion: "1.0.0",
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("answers with a bounded reason free of control characters, under the key of the feed's own text", async () => {
    disabled("bad-ext");
    const reason = `stolen\u0007 keys\u001b[31m\n${"x".repeat(5000)}`;
    lifecycle.feedCritical = [["bad-ext", { reason }]];
    const { advisoryKey } = await import("../../services/extension-revocations.js");
    const response = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    const { advisory } = response.json();
    expect(advisory.key).toBe(advisoryKey("critical", "bad-ext", { reason }));
    expect(advisory.reason.length).toBeLessThanOrEqual(500);
    expect(advisory.reason.startsWith("stolen keys [31m xxx")).toBe(true);
    expect(advisory.reason.endsWith("…")).toBe(true);
    const accepted = await app.inject({
      method: "POST",
      url: "/admin/extensions/bad-ext/enable",
      payload: { acknowledgeAdvisory: advisory.key },
    });
    expect(accepted.statusCode).toBe(202);
  });

  it("refuses a change of an extension while another change of it is queued or running", async () => {
    lifecycle.records.set("maps", { installedVersion: "1.0.0", enabled: true });
    disabled("off");
    lifecycle.retained = ["gone"];
    mockInstalledManifest.mockResolvedValue(MANIFEST);
    onTestFinished(() => {
      mockInstalledManifest.mockResolvedValue(null);
    });
    lifecycle.activeJobs = new Set(["maps", "off", "gone", "openconditions"]);
    const attempts = [
      { method: "POST", url: "/admin/extensions/maps/disable" },
      { method: "POST", url: "/admin/extensions/off/enable" },
      { method: "DELETE", url: "/admin/extensions/maps", payload: { data: "remove" } },
      { method: "POST", url: "/admin/extensions/gone/purge" },
      { method: "POST", url: "/admin/extensions/openconditions/update" },
      {
        method: "POST",
        url: "/admin/extensions/install",
        payload: {
          id: "openconditions",
          confirmation: "b".repeat(64),
          settings: { instanceId: "maps.example.org" },
        },
      },
    ] as const;
    for (const attempt of attempts) {
      const response = await app.inject(attempt);
      expect([attempt.url, response.statusCode]).toEqual([attempt.url, 409]);
      expect(response.json().code).toBe("EXTENSION_JOB_ACTIVE");
      expect(response.json().error).toMatch(
        /^Another change of extension "[a-z-]+" is queued or running; wait for it to finish \(see Activity\), then try again$/,
      );
    }
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("does not let a catalogue's own critical block stop an enable", async () => {
    disabled("maps");
    mockKillSwitch.mockResolvedValue({
      removed: new Map(),
      critical: new Map([["maps", { reason: "catalogue only" }]]),
      stale: false,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/extensions/maps/enable",
        payload: {},
      });
      expect(response.statusCode).toBe(202);
    } finally {
      mockKillSwitch.mockResolvedValue(emptyKill);
    }
  });

  it("names each refusal of an enable with its reason", async () => {
    const enable = (id: string) =>
      app.inject({ method: "POST", url: `/admin/extensions/${id}/enable` });
    expect((await enable("missing")).statusCode).toBe(404);
    lifecycle.records.set("on", { installedVersion: "1.0.0", enabled: true });
    expect((await enable("on")).json()).toEqual({
      code: "EXTENSION_ALREADY_ENABLED",
      error: "Extension is already enabled",
    });
    disabled("old");
    lifecycle.requirements.set("old", [{ kind: "extension", id: "old", platform: "9.0" }]);
    const incompatible = await enable("old");
    expect(incompatible.statusCode).toBe(409);
    expect(incompatible.json()).toEqual({
      code: "EXTENSION_PLATFORM_UNSUPPORTED",
      error: "This OpenMapX version cannot run the extension",
    });
    disabled("stuck");
    lifecycle.stuck = { id: "job-9", extensionId: "stuck" };
    const pending = await enable("stuck");
    expect(pending.statusCode).toBe(409);
    expect(pending.json()).toMatchObject({ code: "EXTENSION_RECOVERY_PENDING" });
    expect(pending.json().error).toContain("Job job-9 has not finished undoing");
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("disables an enabled extension by the administrator's hand, and refuses otherwise", async () => {
    lifecycle.records.set("maps", { installedVersion: "1.0.0", enabled: true });
    const accepted = await app.inject({ method: "POST", url: "/admin/extensions/maps/disable" });
    expect(accepted.statusCode).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: ADMIN_ID, reason: "admin" },
      ADMIN_ID,
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "extension.disable",
        targetId: "maps",
        details: { jobId: "job-ext-1", reason: "admin" },
      }),
    );
    disabled("off");
    const again = await app.inject({ method: "POST", url: "/admin/extensions/off/disable" });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({
      code: "EXTENSION_ALREADY_DISABLED",
      error: "Extension is already disabled",
    });
    expect(
      (await app.inject({ method: "POST", url: "/admin/extensions/missing/disable" })).statusCode,
    ).toBe(404);
  });

  it("requires the data choice on uninstall", async () => {
    lifecycle.records.set("maps", { installedVersion: "1.0.0", enabled: true });
    expect(
      (await app.inject({ method: "DELETE", url: "/admin/extensions/maps", payload: {} }))
        .statusCode,
    ).toBe(400);
    const kept = await app.inject({
      method: "DELETE",
      url: "/admin/extensions/maps",
      payload: { data: "keep" },
    });
    expect(kept.statusCode).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "extension.remove",
      { id: "maps", actorId: ADMIN_ID, data: "keep" },
      ADMIN_ID,
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "extension.remove",
        targetId: "maps",
        details: { jobId: "job-ext-1", data: "keep" },
      }),
    );
  });

  it("refuses keep-data while erasures are pending", async () => {
    lifecycle.records.set("maps", { installedVersion: "1.0.0", enabled: true });
    lifecycle.pendingErasures.set("maps", 3);
    const response = await app.inject({
      method: "DELETE",
      url: "/admin/extensions/maps",
      payload: { data: "keep" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      code: "EXTENSION_ERASURES_PENDING",
      error: "Erasure requests for this extension's data are pending",
      pendingErasures: 3,
    });
    const removed = await app.inject({
      method: "DELETE",
      url: "/admin/extensions/maps",
      payload: { data: "remove" },
    });
    expect(removed.statusCode).toBe(202);
  });

  it("purges the data of an uninstalled extension, never of an installed one", async () => {
    lifecycle.records.set("maps", { installedVersion: "1.0.0", enabled: false });
    const refused = await app.inject({ method: "POST", url: "/admin/extensions/maps/purge" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({
      code: "EXTENSION_INSTALLED",
      error: 'Extension "maps" is installed; uninstall it with its data instead',
    });
    const nothingKept = await app.inject({ method: "POST", url: "/admin/extensions/gone/purge" });
    expect(nothingKept.statusCode).toBe(404);
    expect(nothingKept.json()).toEqual({
      code: "EXTENSION_NOT_RETAINED",
      error: 'No data of extension "gone" is kept',
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
    lifecycle.retained = ["gone"];
    const accepted = await app.inject({ method: "POST", url: "/admin/extensions/gone/purge" });
    expect(accepted.statusCode).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "extension.purge",
      { id: "gone", actorId: ADMIN_ID },
      ADMIN_ID,
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "extension.purge",
        targetId: "gone",
        details: { jobId: "job-ext-1" },
      }),
    );
  });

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
    expect(byId.advised).toMatchObject({
      enabled: false,
      disabledReason: "advisory",
      advisoryKey: key,
      advisoryAcknowledged: false,
      hasSettings: true,
    });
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
    config: [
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

  it("lists every entry with the value of a non-secret one only", async () => {
    installed();
    mockReadSettingRows.mockResolvedValueOnce([
      { key: "instanceId", value: "maps.example.org", ciphertext: null },
      { key: "secretsKey", value: null, ciphertext: "c2VhbGVk" },
      { key: "logLevel", value: "trace", ciphertext: null },
    ]);
    const res = await app.inject({ method: "GET", url: "/admin/extensions/demo-ext/settings" });
    expect(res.statusCode).toBe(200);
    expect(res.json().settings).toEqual([
      {
        key: "secretsKey",
        secret: true,
        generated: true,
        required: false,
        hasValue: true,
        targets: SETTINGS_MANIFEST.config[0]?.targets,
      },
      {
        key: "instanceId",
        secret: false,
        generated: false,
        required: true,
        hasValue: true,
        value: "maps.example.org",
        targets: SETTINGS_MANIFEST.config[1]?.targets,
      },
      {
        key: "relayToken",
        secret: true,
        generated: false,
        required: false,
        hasValue: false,
        targets: SETTINGS_MANIFEST.config[2]?.targets,
      },
      {
        key: "logLevel",
        secret: false,
        generated: false,
        required: false,
        hasValue: true,
        value: "trace",
        attention: {
          code: "value-refused",
          message:
            'The stored value no longer reaches its targets; enter a new one. service "ingest" refuses it: "OPENCONDITIONS_LOG_LEVEL" must be one of: info, debug',
        },
        targets: SETTINGS_MANIFEST.config[3]?.targets,
      },
    ]);
  });

  it("refuses a value a target field refuses before storing anything, naming the key and the reason", async () => {
    installed();
    const res = await app.inject({
      method: "PUT",
      url: "/admin/extensions/demo-ext/settings",
      headers,
      payload: { values: { instanceId: "maps.example.org", logLevel: "trace" } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      code: "INVALID_EXTENSION_SETTING",
      error:
        'Setting "logLevel": service "ingest" refuses it: "OPENCONDITIONS_LOG_LEVEL" must be one of: info, debug',
    });
    expect(mockSaveSettings).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
    expect(mockEnqueueMaintenance).not.toHaveBeenCalled();
  });

  it("refuses an empty value for a required setting and clears an optional one", async () => {
    installed();
    const put = (values: Record<string, string>) =>
      app.inject({
        method: "PUT",
        url: "/admin/extensions/demo-ext/settings",
        headers,
        payload: { values },
      });
    const refused = await put({ instanceId: "" });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe('Setting "instanceId": a value is required');
    expect(mockSaveSettings).not.toHaveBeenCalled();
    expect((await put({ logLevel: "" })).statusCode).toBe(202);
    expect(mockSaveSettings).toHaveBeenCalledWith(SETTINGS_MANIFEST, [], ["logLevel"], SETTINGS_TX);
  });

  it("refuses a value too long for the configuration payload, an unknown key and a generated entry", async () => {
    installed();
    const put = (values: Record<string, string>) =>
      app.inject({
        method: "PUT",
        url: "/admin/extensions/demo-ext/settings",
        headers,
        payload: { values },
      });
    expect((await put({ instanceId: "x".repeat(8193) })).statusCode).toBe(400);
    expect((await put({ relayToken: "x".repeat(16384) })).statusCode).not.toBe(400);
    expect((await put({ relayToken: "x".repeat(16385) })).statusCode).toBe(400);
    expect((await put({ unknownKey: "x" })).statusCode).toBe(400);
    expect((await put({ secretsKey: "chosen-by-the-admin" })).statusCode).toBe(409);
    expect(mockSaveSettings).toHaveBeenCalledTimes(1);
  });

  it("stores a value, audits its key without the value and applies the service it reaches", async () => {
    installed();
    const res = await app.inject({
      method: "PUT",
      url: "/admin/extensions/demo-ext/settings",
      headers,
      payload: { values: { instanceId: "maps.example.org" } },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ jobIds: ["job-apply-1"] });
    expect(mockSaveSettings).toHaveBeenCalledWith(
      SETTINGS_MANIFEST,
      [{ key: "instanceId", value: "maps.example.org" }],
      [],
      SETTINGS_TX,
    );
    expect(mockEnqueueMaintenance).toHaveBeenCalledTimes(1);
    expect(mockEnqueueMaintenance).toHaveBeenCalledWith(
      "service.apply",
      { service: "ingest" },
      fakeSession.user.id,
      expect.stringMatching(/^extension-settings-[a-f0-9]{40}$/),
      { service: "ingest", request: expect.stringMatching(/^[a-f0-9]{64}$/) },
      SETTINGS_TX,
    );
    expect(callArg(mockWriteAuditLog, 0, 1)).toBe(SETTINGS_TX);
    expect(callArg(mockLookupMaintenance, 0, 4)).toBe(SETTINGS_TX);
    expect(mockEnqueue).not.toHaveBeenCalledWith(
      "integration.reload",
      expect.anything(),
      expect.anything(),
    );
    const audit = callArg(mockWriteAuditLog, 0, 0) as {
      action: string;
      targetId: string;
      details: unknown;
    };
    expect(audit).toMatchObject({
      action: "extension.settings.update",
      targetId: "demo-ext",
      details: { keys: ["instanceId"] },
    });
    expect(JSON.stringify(audit.details)).not.toContain("maps.example.org");
  });

  it("holds the request's lock from its deciding lookup until its jobs are queued", async () => {
    installed();
    settingsRequestEvents.length = 0;
    const record =
      (event: string, result: unknown) =>
      async (..._args: unknown[]) => {
        settingsRequestEvents.push(event);
        return result;
      };
    // The first lookup, before the lock, only decides whether to ask about an open update.
    mockFindRecordedRequest.mockImplementationOnce(record("recorded", false));
    mockFindRecordedRequest.mockImplementationOnce(record("recorded", false));
    mockLookupMaintenance.mockImplementationOnce(record("lookup", null));
    mockSaveSettings.mockImplementationOnce(record("save", []));
    mockWriteAuditLog.mockImplementationOnce(record("audit", undefined));
    mockEnqueueMaintenance.mockImplementationOnce(record("enqueue", "job-apply-1"));
    const res = await app.inject({
      method: "PUT",
      url: "/admin/extensions/demo-ext/settings",
      headers,
      payload: { values: { instanceId: "maps.example.org" } },
    });
    expect(res.statusCode).toBe(202);
    expect(settingsRequestEvents).toEqual([
      "recorded",
      "lock",
      "recorded",
      "lookup",
      "save",
      "audit",
      "enqueue",
      "unlock",
    ]);
    expect(mockRequestLock).toHaveBeenCalledWith(
      fakeSession.user.id,
      headers["idempotency-key"],
      expect.any(Function),
    );
  });

  describe("while an update is open", () => {
    const put = () =>
      app.inject({
        method: "PUT",
        url: "/admin/extensions/demo-ext/settings",
        headers,
        payload: { values: { instanceId: "maps.example.org" } },
      });
    afterEach(() => mockReadReleaseStatus.mockReset().mockResolvedValue(closedRelease));

    it.each([
      [
        "open",
        {
          update: {
            updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f",
            from: { releaseId: "1.0.0" },
            to: { releaseId: "1.1.0" },
          },
          progress: null,
          open: true,
        },
        "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
      ],
      [
        "unknown",
        { unavailable: true },
        "The operations agent did not report whether an update is open; try again.",
      ],
    ])(
      "refuses a new request with 409 before its transaction opens (%s)",
      async (_state, status, sentence) => {
        installed();
        mockReadReleaseStatus.mockResolvedValue(status);
        const res = await put();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: sentence });
        expect(mockRequestLock).not.toHaveBeenCalled();
        expect(mockSaveSettings).not.toHaveBeenCalled();
        expect(mockEnqueueMaintenance).not.toHaveBeenCalled();
      },
    );

    it("decides inside the lock when an earlier attempt is recorded while the request waits", async () => {
      installed();
      const { ExtensionSettingsRequestConflict } = await import(
        "../../services/extension-settings-request.js"
      );
      // Nothing is recorded before the lock; the attempt holding it records
      // other values, which the read inside the lock finds.
      mockFindRecordedRequest
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new ExtensionSettingsRequestConflict());
      const res = await put();
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(mockReadReleaseStatus).toHaveBeenCalledTimes(1);
      expect(mockRequestLock).toHaveBeenCalledTimes(1);
      expect(mockFindRecordedRequest).toHaveBeenLastCalledWith(
        fakeSession.user.id,
        headers["idempotency-key"],
        expect.stringMatching(/^[a-f0-9]{64}$/),
        SETTINGS_TX,
      );
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockEnqueueMaintenance).not.toHaveBeenCalled();
    });

    it("returns a recorded request's jobs on retry without asking whether an update is open", async () => {
      installed();
      mockReadReleaseStatus.mockResolvedValue({ unavailable: true });
      mockFindRecordedRequest.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      const res = await put();
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ jobIds: ["job-apply-1"] });
      expect(mockReadReleaseStatus).not.toHaveBeenCalled();
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockFindRecordedRequest).toHaveBeenNthCalledWith(
        1,
        fakeSession.user.id,
        headers["idempotency-key"],
        expect.stringMatching(/^[a-f0-9]{64}$/),
      );
    });
  });

  describe("a request that reaches no job", () => {
    const put = (values: Record<string, string>) =>
      app.inject({
        method: "PUT",
        url: "/admin/extensions/demo-ext/settings",
        headers,
        payload: { values },
      });
    function installedButDisabled() {
      installed();
      mockRegistryGet.mockImplementation((id: string) =>
        id === "ingest" ? { ...INGEST, enabled: false } : null,
      );
    }

    it("records its key and the keyed digest of its values in the audit row", async () => {
      installedButDisabled();
      const res = await put({ instanceId: "maps.example.org" });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ jobIds: [] });
      expect(mockEnqueueMaintenance).not.toHaveBeenCalled();
      const audit = callArg(mockWriteAuditLog, 0, 0) as { details: unknown };
      expect(audit.details).toEqual({
        keys: ["instanceId"],
        idempotency: {
          key: headers["idempotency-key"],
          digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      expect(mockFindRecordedRequest).toHaveBeenCalledWith(
        fakeSession.user.id,
        headers["idempotency-key"],
        (audit.details as { idempotency: { digest: string } }).idempotency.digest,
        SETTINGS_TX,
      );
    });

    it("stores and audits nothing again when the same values are replayed", async () => {
      installedButDisabled();
      mockFindRecordedRequest.mockResolvedValueOnce(true);
      const res = await put({ instanceId: "maps.example.org" });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ jobIds: [] });
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });

    it("refuses a replay with other values with 409", async () => {
      installedButDisabled();
      const { ExtensionSettingsRequestConflict } = await import(
        "../../services/extension-settings-request.js"
      );
      mockFindRecordedRequest.mockRejectedValueOnce(new ExtensionSettingsRequestConflict());
      const res = await put({ instanceId: "other.example.org" });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });
  });

  describe("a reused Idempotency-Key", () => {
    const put = (values: Record<string, string>) =>
      app.inject({
        method: "PUT",
        url: "/admin/extensions/demo-ext/settings",
        headers,
        payload: { values },
      });
    const requestDigest = (call: number) =>
      (callArg(mockEnqueueMaintenance, call, 4) as { request: string }).request;

    it("binds the key to a keyed digest of the values, never the values", async () => {
      installed();
      await put({ instanceId: "maps.example.org", relayToken: "s3cr$t-relay" });
      await put({ instanceId: "maps.example.org", relayToken: "s3cr$t-relay" });
      await put({ instanceId: "other.example.org", relayToken: "s3cr$t-relay" });
      expect(requestDigest(0)).toBe(requestDigest(1));
      expect(requestDigest(2)).not.toBe(requestDigest(0));
      const recorded = JSON.stringify([
        mockEnqueueMaintenance.mock.calls,
        mockLookupMaintenance.mock.calls,
      ]);
      expect(recorded).not.toContain("s3cr$t-relay");
      expect(recorded).not.toContain("maps.example.org");
      expect(callArg(mockLookupMaintenance, 0, 1)).toEqual({
        service: "ingest",
        request: requestDigest(0),
      });
    });

    it("answers the first attempt's jobs for the same values without storing or auditing again", async () => {
      installed();
      mockLookupMaintenance.mockResolvedValueOnce("job-apply-1");
      const res = await put({ instanceId: "maps.example.org" });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ jobIds: ["job-apply-1"] });
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });

    it("refuses other values with 409 and stores and audits nothing", async () => {
      installed();
      const { MaintenanceRequestConflict } = await import(
        "../../services/retained-maintenance-job.js"
      );
      mockLookupMaintenance.mockRejectedValueOnce(new MaintenanceRequestConflict("conflict"));
      const res = await put({ instanceId: "other.example.org" });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        code: "IDEMPOTENCY_KEY_REUSED",
        error: "Idempotency-Key belongs to a settings request with other values",
      });
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
      expect(mockEnqueueMaintenance).not.toHaveBeenCalled();
    });

    it("binds an integration reload the same way", async () => {
      mockInstalledManifest.mockResolvedValue({
        ...SETTINGS_MANIFEST,
        integrations: [
          { artifact: "https://example.test/oc.tgz", sha256: "a".repeat(64), id: "oc" },
        ],
        config: [{ key: "region", targets: [{ component: "integration:oc", key: "region" }] }],
      });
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
      payload: { values: { relayToken: "s3cr$t-relay" } },
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.stringify(mockSaveSettings.mock.calls)).not.toContain("s3cr$t-relay");
    const audit = callArg(mockWriteAuditLog, 0, 0) as { details: unknown };
    expect(audit.details).toEqual({
      keys: ["relayToken"],
      idempotency: { key: headers["idempotency-key"], digest: expect.any(String) },
    });
    expect(JSON.stringify(audit.details)).not.toContain("s3cr$t-relay");
  });
});
