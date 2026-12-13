/**
 * Host extension admission over the real resolver: the catalogue snapshot,
 * `extension-admission`, the extension store, canonicalization, the
 * revocation feed and its stored copy, and the safe fetches, with only DNS
 * and the HTTP implementation replaced. The review, the installed state, the
 * database transaction and the job queue are stand-ins; their own checks are
 * tested in `extension-host-admission.test.ts`.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { HostExtensionRequest } from "@openmapx/core/api-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminJob } from "../../db/admin-job-schema";
import { installedExtension } from "../../db/installed-extension-schema";
import { LATEST_CATALOG_URL, PINNED_CATALOG_URL, sourcesKey } from "../extension-catalog-sources";
import { resetCatalogSources } from "./support/in-memory-catalog-sources";
import { revocationStore } from "./support/in-memory-revocation-store";

const ports = vi.hoisted(() => ({
  provider: vi.fn(),
  review: vi.fn(),
  installedRecord: vi.fn(),
  installedManifest: vi.fn(),
  activeJob: vi.fn(),
  remove: vi.fn(),
  backupHolder: vi.fn(),
  releaseStatus: vi.fn(),
  enqueue: vi.fn(),
  audit: vi.fn(),
  log: vi.fn(),
  transaction: vi.fn(),
  cache: new Map<string, string>(),
  tx: {
    jobs: [] as { type: string; payload: unknown }[],
    installed: [] as { installationKind: string }[],
  },
}));

vi.mock("../../db", () => ({
  db: { transaction: (work: (tx: unknown) => Promise<unknown>) => ports.transaction(work) },
}));
vi.mock("../../redis", () => ({
  redis: {
    get: async (key: string) => ports.cache.get(key) ?? null,
    setex: async () => "OK",
    eval: async () => 0,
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
vi.mock("../extension-preview", () => ({
  reviewExtensionInstallRequest: (...a: unknown[]) => ports.review(...a),
}));
vi.mock("../extension-state", () => ({
  installedExtensionRecord: (...a: unknown[]) => ports.installedRecord(...a),
}));
vi.mock("../extension-settings", async (original) => ({
  ...(await original<typeof import("../extension-settings")>()),
  installedExtensionManifest: (...a: unknown[]) => ports.installedManifest(...a),
}));
vi.mock("../extension-admin-state", async (original) => ({
  ...(await original<typeof import("../extension-admin-state")>()),
  activeJobRefusal: (...a: unknown[]) => ports.activeJob(...a),
  admitRemove: (...a: unknown[]) => ports.remove(...a),
}));
vi.mock("../backup-store-holder", () => ({ backupStoreHolder: () => ports.backupHolder() }));
vi.mock("../release-status", () => ({
  readReleaseStatus: (...a: unknown[]) => ports.releaseStatus(...a),
}));
vi.mock("../job-runner", () => ({
  jobRunner: { enqueue: (...a: unknown[]) => ports.enqueue(...a) },
}));
vi.mock("../app-logger", async (original) => {
  const actual = await original<typeof import("../app-logger")>();
  const appLogger = Object.create(actual.appLogger) as typeof actual.appLogger;
  appLogger.add = (...a: Parameters<typeof appLogger.add>) => ports.log(...a);
  return { ...actual, appLogger };
});
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: (...a: unknown[]) => ports.audit(...a) }));
vi.mock("../extension-catalog-sources", async (original) =>
  (await import("./support/in-memory-catalog-sources")).withInMemorySources(await original()),
);
vi.mock("../extension-policy", async () =>
  (await import("./support/in-memory-catalog-sources")).inMemoryExtensionPolicy(),
);
vi.mock("../extension-revocations", async (original) =>
  (await import("./support/in-memory-revocation-store")).withMemoryRevocationStore(
    await original(),
  ),
);

const { admitHostExtension } = await import("../extension-host-admission");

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
const JOB_ID = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
/** The confirmation of the review every install and update here follows. */
const CONFIRMATION = "b".repeat(64);
const sensitive =
  "https://sentinel-user:sentinel-password@example.test/sentinel-path?token=sentinel-query /sentinel-local/file";
const SENSITIVE = /sentinel-|example\.test|\/file/;

function advisoryFeed(
  overrides: {
    removed?: { id: string; reason: string }[];
    critical?: { id: string; reason: string; maxVersion?: string }[];
  } = {},
) {
  return { schemaVersion: 1, removed: [], critical: [], ...overrides };
}
let advisory: ReturnType<typeof advisoryFeed>;

/** The key of the default sources, the only ones these tests read. */
const defaultSourcesKey = sourcesKey(
  { mode: "latest", url: LATEST_CATALOG_URL, fallbackUrl: PINNED_CATALOG_URL },
  [],
);
function catalog(overrides: Record<string, unknown> = {}) {
  ports.cache.set(
    "extstore:catalog",
    JSON.stringify({
      entries: [
        {
          ...manifest,
          catalogUrl: LATEST_CATALOG_URL,
          manifest: url,
          trust: "community",
          ...overrides,
        },
      ],
      killSwitch: { removed: [], critical: [] },
      sourcesKey: defaultSourcesKey,
      defaultSourceRead: "latest",
    }),
  );
}
function serve(document: unknown, feed: () => unknown = () => advisory) {
  ports.provider.mockImplementation(
    async (input: string) =>
      new Response(JSON.stringify(input === url ? document : feed()), {
        headers: { "content-type": "application/json" },
      }),
  );
}

const updateChanges = {
  grants: [],
  addedHostPorts: [],
  addedRequiredSettings: [],
  addedIntegrations: [],
  addedCode: { backend: false, web: false },
  trustChange: null,
  reviewRequired: false,
};
/** A review with nothing to enter, so resolution and admission alone decide. */
function review(input: { manifest: typeof manifest; sourceTrust: string; sourceUrl?: string }) {
  return {
    preview: {
      extension: {
        id: input.manifest.id,
        name: input.manifest.name,
        version: input.manifest.version,
      },
      sourceTrust: input.sourceTrust,
      sourceUrl: input.sourceUrl ?? null,
      changelog: null,
      code: { backend: true, web: false },
      integrations: [],
      services: [],
      databaseRoles: [],
      missingHostPaths: [],
      providedCapabilities: [],
      settings: [],
      changes: ports.tx.installed.length > 0 ? updateChanges : null,
      warnings: [],
      problems: [],
      confirmation: CONFIRMATION,
    },
    targets: { services: new Map(), integrations: new Map() },
  };
}

type Selector = { id: string } | { manifestUrl: string };
const preview = (target: Selector) => admitHostExtension({ action: "preview", target });
const install = (target: Selector, confirmation = CONFIRMATION) =>
  admitHostExtension({ action: "install", target: { ...target, confirmation } });
const update = (id = manifest.id, confirmation = CONFIRMATION) =>
  admitHostExtension({ action: "update", target: { id, confirmation } });

/** Marks the extension installed from the catalogue, so updates are admitted for it. */
function installed() {
  ports.installedRecord.mockResolvedValue({ id: manifest.id, installationKind: "catalog" });
  ports.installedManifest.mockResolvedValue(manifest);
  ports.tx.installed = [{ installationKind: "catalog" }];
}

const fakeTx = {
  execute: vi.fn(async () => []),
  select: () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table !== adminJob && table !== installedExtension) throw new Error("unexpected table");
        const rows = table === adminJob ? ports.tx.jobs : ports.tx.installed;
        return Object.assign(Promise.resolve(rows), { limit: async () => rows.slice(0, 1) });
      },
    }),
  }),
};

const logged = () => JSON.stringify(ports.log.mock.calls);
function nothingQueued() {
  expect(ports.transaction).not.toHaveBeenCalled();
  expect(ports.enqueue).not.toHaveBeenCalled();
  expect(ports.audit).not.toHaveBeenCalled();
}
const fetched = () => ports.provider.mock.calls.map(([input]) => String(input));

beforeEach(() => {
  vi.resetAllMocks();
  ports.cache.clear();
  ports.tx.jobs = [];
  ports.tx.installed = [];
  revocationStore.reset();
  resetCatalogSources();
  advisory = advisoryFeed();
  vi.mocked(lookup).mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
  serve(manifest);
  catalog();
  ports.review.mockImplementation(async (input) => review(input));
  ports.installedRecord.mockResolvedValue(null);
  ports.installedManifest.mockResolvedValue(null);
  ports.activeJob.mockResolvedValue(null);
  ports.remove.mockResolvedValue(null);
  ports.backupHolder.mockResolvedValue(null);
  ports.releaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
  ports.enqueue.mockResolvedValue(JOB_ID);
  ports.audit.mockResolvedValue(undefined);
  fakeTx.execute.mockResolvedValue([]);
  ports.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
    work(fakeTx),
  );
});

describe("host admission over the real resolver", () => {
  it("keeps the catalogue identity of a linked manifest for preview, install and update", async () => {
    const identity = expect.objectContaining({
      manifest,
      sourceUrl: url,
      catalogUrl: LATEST_CATALOG_URL,
      sourceTrust: "community",
    });
    expect(await preview({ id: manifest.id })).toMatchObject({ outcome: "preview" });
    expect(ports.review).toHaveBeenLastCalledWith(identity);
    expect(await install({ id: manifest.id })).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.enqueue).toHaveBeenLastCalledWith("extension.install", identity, null, fakeTx);
    installed();
    expect(await update()).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.enqueue).toHaveBeenLastCalledWith(
      "extension.install",
      expect.objectContaining({
        manifest,
        sourceUrl: url,
        catalogUrl: LATEST_CATALOG_URL,
        confirmation: CONFIRMATION,
        backup: true,
      }),
      null,
      fakeTx,
    );
    expect(fetched().filter((input) => input === url)).toHaveLength(3);
  });

  it("takes an inline entry's source from its catalogue for review and update", async () => {
    catalog({ manifest: undefined, minPlatform: manifest.platform });
    const identity = expect.objectContaining({
      sourceUrl: LATEST_CATALOG_URL,
      catalogUrl: LATEST_CATALOG_URL,
    });
    expect(await preview({ id: manifest.id })).toMatchObject({ outcome: "preview" });
    expect(ports.review).toHaveBeenLastCalledWith(identity);
    installed();
    expect(await update()).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.enqueue).toHaveBeenCalledWith("extension.install", identity, null, fakeTx);
    expect(fetched()).not.toContain(url);
  });

  it("resolves a direct manifest by its own identity with community trust", async () => {
    expect(await preview({ manifestUrl: url })).toMatchObject({ outcome: "preview" });
    const direct = expect.objectContaining({ manifest, sourceUrl: url, sourceTrust: "community" });
    expect(ports.review).toHaveBeenLastCalledWith(direct);
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.enqueue).toHaveBeenCalledWith("extension.install", direct, null, fakeTx);
    expect(ports.enqueue.mock.calls[0]?.[1]).not.toHaveProperty("catalogUrl");
    expect(ports.installedRecord).toHaveBeenCalledWith(manifest.id);
    expect(ports.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: manifest.id,
        details: expect.objectContaining({ sourceTrust: "community" }),
      }),
      fakeTx,
    );
  });

  it("canonicalizes a direct manifest locator before fetch and enqueue", async () => {
    const supplied = "https://EXAMPLE.test:443/releases/../extension.json";
    expect(await install({ manifestUrl: supplied })).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(fetched()[0]).toBe(url);
    expect(ports.enqueue).toHaveBeenCalledWith(
      "extension.install",
      expect.objectContaining({ sourceUrl: url }),
      null,
      fakeTx,
    );
  });

  it("refuses two selectors as invalid before anything is read", async () => {
    for (const action of ["preview", "install"] as const) {
      expect(
        await admitHostExtension({
          action,
          target: { id: "missing", manifestUrl: url, confirmation: CONFIRMATION },
        } as HostExtensionRequest),
      ).toEqual({ outcome: "refused", reason: "invalid" });
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(ports.provider).not.toHaveBeenCalled();
    expect(ports.installedRecord).not.toHaveBeenCalled();
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it.each([
    ["install", () => install({ id: manifest.id })],
    ["update", () => update()],
  ])("needs the confirmation of the current review for %s", async (action, admit) => {
    if (action === "update") installed();
    expect(await admit()).toMatchObject({ outcome: "queued" });
    vi.mocked(ports.enqueue).mockClear();
    vi.mocked(ports.audit).mockClear();
    vi.mocked(ports.transaction).mockClear();
    const stale =
      action === "install"
        ? await install({ id: manifest.id }, "c".repeat(64))
        : await update(manifest.id, "c".repeat(64));
    expect(stale).toEqual({ outcome: "refused", reason: "review" });
    expect(
      await admitHostExtension({ action, target: { id: manifest.id } } as HostExtensionRequest),
    ).toEqual({ outcome: "refused", reason: "invalid" });
    nothingQueued();
  });
});

describe("revocation through the real feed", () => {
  it("admits a version newer than a critical entry's maxVersion", async () => {
    advisory = advisoryFeed({
      critical: [{ id: manifest.id, reason: "Fixed in 2.0.0", maxVersion: "1.9.9" }],
    });
    for (const selector of [{ id: manifest.id }, { manifestUrl: url }]) {
      expect(await preview(selector)).toMatchObject({ outcome: "preview" });
    }
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "queued", jobId: JOB_ID });
  });

  it.each([undefined, "2.0.0", "2.0.1-rc.1", "3.0.0", "10.0.0"])(
    "refuses a critical entry whose maxVersion %s covers the offered version",
    async (maxVersion) => {
      advisory = advisoryFeed({
        critical: [{ id: manifest.id, reason: sensitive, ...(maxVersion ? { maxVersion } : {}) }],
      });
      const results = [];
      for (const selector of [{ id: manifest.id }, { manifestUrl: url }]) {
        results.push(await preview(selector), await install(selector));
      }
      installed();
      results.push(await update());
      for (const result of results)
        expect(result).toEqual({ outcome: "refused", reason: "revoked" });
      expect(ports.review).not.toHaveBeenCalled();
      nothingQueued();
      expect(logged()).not.toMatch(/sentinel-/);

      // An uninstall is never refused by the feed; its own checks are the lifecycle's.
      expect(
        await admitHostExtension({ action: "remove", target: { id: manifest.id, data: "remove" } }),
      ).toEqual({ outcome: "queued", jobId: JOB_ID });
      advisory = advisoryFeed();
      expect(await update()).toEqual({ outcome: "queued", jobId: JOB_ID });
    },
  );

  it("refuses a delisted extension by its resolved identity, whatever selects it", async () => {
    advisory = advisoryFeed({ removed: [{ id: manifest.id, reason: sensitive }] });
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "refused", reason: "revoked" });
    expect(await preview({ id: manifest.id })).toEqual({ outcome: "refused", reason: "revoked" });
    installed();
    expect(await update()).toEqual({ outcome: "refused", reason: "revoked" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
    expect(logged()).not.toMatch(/sentinel-/);
  });

  it("keeps a stored denial while the feed is unreadable and admits a known clear stale copy", async () => {
    await revocationStore.write(
      {
        removed: [],
        critical: [[manifest.id, { reason: "Synthetic stored advisory", maxVersion: "2.0.0" }]],
      },
      1,
    );
    ports.provider.mockImplementation(async (input: string) => {
      if (input !== url) throw new Error(sensitive);
      return new Response(JSON.stringify(manifest), {
        headers: { "content-type": "application/json" },
      });
    });
    installed();
    expect(await update()).toEqual({ outcome: "refused", reason: "revoked" });
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "refused", reason: "revoked" });
    nothingQueued();
    await revocationStore.write({ removed: [], critical: [] }, 1);
    expect(await update()).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(logged()).not.toMatch(/sentinel-/);
  });

  it("refuses as unavailable when neither the feed nor its stored copy can be read", async () => {
    revocationStore.failure = new Error(sensitive);
    ports.provider.mockImplementation(async (input: string) => {
      if (input !== url) throw new Error(sensitive);
      return new Response(JSON.stringify(manifest), {
        headers: { "content-type": "application/json" },
      });
    });
    expect(await preview({ id: manifest.id })).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
    expect(await install({ manifestUrl: url })).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
    installed();
    expect(await update()).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
    expect(logged()).not.toMatch(/sentinel-/);
  });
});

describe("safe acquisition and validation", () => {
  it.each([
    "https://user@example.test/extension.json",
    "https://user:password@example.test/extension.json",
    "https://example.test/extension.json?token=secret",
    "https://example.test/extension.json#secret",
    "http://example.test/extension.json",
  ])("refuses a non-portable direct manifest locator before fetching: %s", async (manifestUrl) => {
    expect(await preview({ manifestUrl })).toEqual({ outcome: "refused", reason: "invalid" });
    expect(await install({ manifestUrl })).toEqual({ outcome: "refused", reason: "invalid" });
    expect(lookup).not.toHaveBeenCalled();
    expect(ports.provider).not.toHaveBeenCalled();
    nothingQueued();
  });

  it.each(["https://evil.example.test/org/repo.git", "https://github.com:8443/org/repo.git"])(
    "refuses a service repository outside the Git allowlist: %s",
    async (repo) => {
      serve({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        services: [{ repo, service: "safe-service" }],
      });
      expect(await install({ manifestUrl: url })).toEqual({
        outcome: "refused",
        reason: "invalid",
      });
      expect(ports.review).not.toHaveBeenCalled();
      nothingQueued();
    },
  );

  it.each([
    ["private", "unavailable"],
    ["redirect", "unavailable"],
    ["oversize", "unavailable"],
    ["invalid-manifest", "invalid"],
  ])("refuses a direct manifest on %s acquisition", async (kind, reason) => {
    if (kind === "private")
      vi.mocked(lookup).mockResolvedValue([{ address: "10.0.0.1", family: 4 }] as never);
    if (kind === "redirect")
      ports.provider.mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/metadata" },
        }),
      );
    if (kind === "oversize")
      ports.provider.mockResolvedValue(
        new Response("{}", {
          headers: { "content-length": "10000000000", "content-type": "application/json" },
        }),
      );
    if (kind === "invalid-manifest") serve({ ...manifest, id: "_direct" });
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "refused", reason });
    if (kind === "private") expect(ports.provider).not.toHaveBeenCalled();
    if (kind === "redirect") expect(fetched()).not.toContain("http://169.254.169.254/metadata");
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses known missing and platform failures without dependency text", async () => {
    expect(await install({ id: "missing" })).toEqual({ outcome: "refused", reason: "not-offered" });
    ports.installedRecord.mockResolvedValue({ id: "missing", installationKind: "catalog" });
    ports.installedManifest.mockResolvedValue({ ...manifest, id: "missing" });
    expect(await update("missing")).toEqual({ outcome: "refused", reason: "not-offered" });
    catalog({ minPlatform: "9999.0" });
    installed();
    expect(await update()).toEqual({ outcome: "refused", reason: "incompatible" });
    serve({ ...manifest, platform: "9999.0" });
    ports.installedRecord.mockResolvedValue(null);
    expect(await install({ manifestUrl: url })).toEqual({
      outcome: "refused",
      reason: "incompatible",
    });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });
});

describe("catalogue binding and trust", () => {
  it.each([
    ["id", { id: "different-id" }, "different-id"],
    ["version", { version: "2.0.1" }, manifest.id],
    ["digest", { manifestSha256: "b".repeat(64) }, manifest.id],
    ["verified-without-digest", { trust: "verified" }, manifest.id],
  ])("refuses a manifest that breaks the entry's %s binding", async (_kind, entry, id) => {
    catalog(entry);
    expect(await install({ id })).toEqual({ outcome: "refused", reason: "invalid" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses a direct manifest that declares its own trust", async () => {
    serve({ ...manifest, trust: "verified" });
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "refused", reason: "invalid" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("grants verified trust only through a digest-bound catalogue entry", async () => {
    expect(await install({ manifestUrl: url })).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.enqueue.mock.calls[0]?.[1].sourceTrust).toBe("community");
    catalog({
      trust: "verified",
      manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    });
    expect(await install({ id: manifest.id })).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.enqueue.mock.calls[1]?.[1].sourceTrust).toBe("verified");
    expect(ports.review).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceTrust: "verified" }),
    );
  });
});

describe("bounded failures", () => {
  it.each(["provider", "JSON", "review"])(
    "answers a %s failure without reflecting dependency data",
    async (kind) => {
      if (kind === "provider") ports.provider.mockRejectedValue(new Error(sensitive));
      if (kind === "JSON")
        ports.provider.mockImplementation(
          async (input: string) =>
            new Response(input === url ? sensitive : JSON.stringify(advisory), {
              headers: { "content-type": "application/json" },
            }),
        );
      if (kind === "review") ports.review.mockRejectedValue(new Error(sensitive));
      const results = [await preview({ id: manifest.id }), await install({ id: manifest.id })];
      installed();
      results.push(await update());
      for (const result of results) {
        expect(result.outcome).toBe("refused");
        expect(JSON.stringify(result)).not.toMatch(SENSITIVE);
      }
      nothingQueued();
      expect(logged()).not.toMatch(/sentinel-|\/file/);
      expect(logged()).toContain("errorClass");
    },
  );
});
