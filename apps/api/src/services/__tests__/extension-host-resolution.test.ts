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
import { services } from "@openmapx/core/server";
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
  hostRecord: vi.fn(),
  installedManifest: vi.fn(),
  activeJob: vi.fn(),
  remove: vi.fn(),
  releaseStatus: vi.fn(),
  enqueue: vi.fn(),
  audit: vi.fn(),
  log: vi.fn(),
  transaction: vi.fn(),
  cache: new Map<string, string>(),
  tx: {
    jobs: [] as { type: string; payload: unknown }[],
    installed: [] as { id: string }[],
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
    services: {
      ...actual.services,
      readExtensionRecord: (_infra: string, id: string) => ports.hostRecord(id),
    },
  };
});
vi.mock("../extension-preview", () => ({
  reviewExtensionInstallRequest: (...a: unknown[]) => ports.review(...a),
}));
vi.mock("../extension-host-decision", () => ({ missingHostExtensionParents: async () => [] }));
vi.mock("../extension-state", async (original) => ({
  ...(await original<typeof import("../extension-state")>()),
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
function review(input: Parameters<typeof services.extensionReviewFingerprint>[0]) {
  const reviewed = {
    code: { backend: true, web: false },
    integrations: [],
    services: [],
    databaseRoles: [],
    missingHostPaths: [],
    providedCapabilities: [],
    settings: [],
  };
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
      ...reviewed,
      changes: ports.tx.installed.length > 0 ? updateChanges : null,
      warnings: [],
      problems: [],
      confirmation: services.extensionReviewFingerprint(input, reviewed),
    },
    targets: { services: new Map(), integrations: new Map() },
  };
}

type Selector = { id: string } | { manifestUrl: string };
const preview = (target: Selector) =>
  admitHostExtension({
    action: "preview",
    target,
    inspections: { identity: "c".repeat(64), repositories: [], integrations: [] },
  });
const resolve = (target: Selector) => admitHostExtension({ action: "resolve", target });
const resolveUpdate = (id = manifest.id) => resolve({ id });
/** Marks the extension of `current` as installed in that version, so updates are admitted for it. */
function installed(current = manifest, enabled = true) {
  const { id, name, version } = current;
  ports.installedRecord.mockImplementation(async (asked: string) =>
    asked === id
      ? { id, name, installedVersion: version, enabled, manifest: current, components: [] }
      : null,
  );
  ports.installedManifest.mockImplementation(async (asked: string) =>
    asked === id ? current : null,
  );
  ports.tx.installed = [{ id }];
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
  ports.hostRecord.mockReturnValue(null);
  ports.installedManifest.mockResolvedValue(null);
  ports.activeJob.mockResolvedValue(null);
  ports.remove.mockResolvedValue(null);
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
    expect(await resolve({ id: manifest.id })).toMatchObject(identity);
    installed();
    expect(await resolveUpdate()).toMatchObject(identity);
    expect(fetched().filter((input) => input === url)).toHaveLength(3);
  });

  it("takes an inline entry's source from its catalogue for review and update", async () => {
    catalog({ manifest: undefined, minPlatform: manifest.platform });
    const identity = expect.objectContaining({
      sourceUrl: LATEST_CATALOG_URL,
      catalogUrl: LATEST_CATALOG_URL,
    });
    expect(await preview({ id: manifest.id })).toMatchObject({ outcome: "preview" });
    expect(ports.review).toHaveBeenLastCalledWith(identity, expect.anything());
    installed();
    expect(fetched()).not.toContain(url);
  });

  it("resolves a direct manifest by its own identity with community trust", async () => {
    expect(await preview({ manifestUrl: url })).toMatchObject({ outcome: "preview" });
    const direct = expect.objectContaining({ manifest, sourceUrl: url, sourceTrust: "community" });
    expect(ports.review).toHaveBeenLastCalledWith(direct, expect.anything());
  });

  it("canonicalizes a direct manifest locator before fetch and resolution", async () => {
    const supplied = "https://EXAMPLE.test:443/releases/../extension.json";
    expect(await resolve({ manifestUrl: supplied })).toMatchObject({
      outcome: "resolved",
      sourceUrl: url,
    });
    expect(fetched()[0]).toBe(url);
  });

  it("refuses two selectors as invalid before anything is read", async () => {
    for (const action of ["preview", "resolve"] as const) {
      expect(
        await admitHostExtension({
          action,
          target: { id: "missing", manifestUrl: url, confirmation: "b".repeat(64) },
        } as HostExtensionRequest),
      ).toEqual({ outcome: "refused", reason: "invalid" });
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(ports.provider).not.toHaveBeenCalled();
    expect(ports.installedRecord).not.toHaveBeenCalled();
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("admits a version newer than a critical entry's maxVersion", async () => {
    advisory = advisoryFeed({
      critical: [{ id: manifest.id, reason: "Fixed in 2.0.0", maxVersion: "1.9.9" }],
    });
    for (const selector of [{ id: manifest.id }, { manifestUrl: url }]) {
      expect(await preview(selector)).toMatchObject({ outcome: "preview" });
    }
    expect(await resolve({ manifestUrl: url })).toMatchObject({ outcome: "resolved" });
  });

  it.each([undefined, "2.0.0", "2.0.1-rc.1", "3.0.0", "10.0.0"])(
    "refuses a critical entry whose maxVersion %s covers the offered version",
    async (maxVersion) => {
      advisory = advisoryFeed({
        critical: [{ id: manifest.id, reason: sensitive, ...(maxVersion ? { maxVersion } : {}) }],
      });
      const results = [];
      for (const selector of [{ id: manifest.id }, { manifestUrl: url }]) {
        results.push(await preview(selector), await resolve(selector));
      }
      installed();
      results.push(await resolveUpdate());
      for (const result of results)
        expect(result).toEqual({ outcome: "refused", reason: "revoked" });
      expect(ports.review).not.toHaveBeenCalled();
      nothingQueued();
      expect(logged()).not.toMatch(/sentinel-/);

      advisory = advisoryFeed();
      expect(await resolveUpdate()).toMatchObject({ outcome: "resolved" });
    },
  );

  it("refuses a delisted extension by its resolved identity, whatever selects it", async () => {
    advisory = advisoryFeed({ removed: [{ id: manifest.id, reason: sensitive }] });
    expect(await resolve({ manifestUrl: url })).toEqual({ outcome: "refused", reason: "revoked" });
    expect(await preview({ id: manifest.id })).toEqual({ outcome: "refused", reason: "revoked" });
    installed();
    expect(await resolveUpdate()).toEqual({ outcome: "refused", reason: "revoked" });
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
    expect(await resolveUpdate()).toEqual({ outcome: "refused", reason: "revoked" });
    expect(await resolve({ manifestUrl: url })).toEqual({ outcome: "refused", reason: "revoked" });
    nothingQueued();
    await revocationStore.write({ removed: [], critical: [] }, 1);
    expect(await resolveUpdate()).toMatchObject({ outcome: "resolved" });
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
    expect(await resolve({ manifestUrl: url })).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
    installed();
    expect(await resolveUpdate()).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
    expect(logged()).not.toMatch(/sentinel-/);
  });
});

describe("an installed extension the catalogue does not offer", () => {
  const current = { ...manifest, id: "direct-extension" };
  const release = { ...current, version: "2.1.0" };
  /** The host's record of the install; from a manifest URL unless `next` says otherwise. */
  function recorded(next: Record<string, unknown> = {}) {
    const decision = {
      state: "enabled",
      manifest: current,
      sourceTrust: "community",
      sourceUrl: url,
      ...next,
    };
    if (decision.state !== "retained") installed(current, decision.state === "enabled");
    ports.hostRecord.mockImplementation((id: string) =>
      id === current.id ? { next: decision } : null,
    );
    serve(release);
  }
  async function confirmationOf(target: Selector) {
    const answer = await preview(target);
    return answer.outcome === "preview" ? answer.preview.confirmation : answer;
  }

  it.each(["enabled", "disabled"])(
    "reviews and resolves a direct install that is %s from its manifest URL",
    async (state) => {
      recorded({ state });
      expect(await resolve({ id: release.id })).toEqual({
        outcome: "resolved",
        manifest: release,
        sourceUrl: url,
        catalogUrl: undefined,
        sourceTrust: "community",
        installedVersion: "2.0.0",
      });
      expect(await preview({ id: release.id })).toMatchObject({
        outcome: "preview",
        preview: { extension: { id: release.id, version: "2.1.0" }, sourceUrl: url },
      });
    },
  );

  it("gives a review by the URL the confirmation of the update, until the manifest changes", async () => {
    recorded();
    const confirmation = await confirmationOf({ manifestUrl: url });
    expect(confirmation).toMatch(/^[a-f0-9]{64}$/);
    expect(await confirmationOf({ id: release.id })).toBe(confirmation);
    serve({ ...release, name: "Changed after the review" });
    expect(await confirmationOf({ id: release.id })).not.toBe(confirmation);
  });

  it("uses a catalogue's entry for the ID only when the catalogue offers it", async () => {
    recorded();
    catalog({ ...release, prerelease: true, manifest: url });
    expect(await resolveUpdate(release.id)).toMatchObject({ catalogUrl: undefined });
    catalog({ ...release, manifest: url });
    expect(await resolveUpdate(release.id)).toMatchObject({ catalogUrl: LATEST_CATALOG_URL });
  });

  it("applies every check of an install from that URL", async () => {
    recorded();
    advisory = advisoryFeed({ critical: [{ id: release.id, reason: sensitive }] });
    expect(await resolveUpdate(release.id)).toEqual({ outcome: "refused", reason: "revoked" });
    advisory = advisoryFeed();
    serve({ ...release, platform: "9999.0" });
    expect(await resolveUpdate(release.id)).toEqual({ outcome: "refused", reason: "incompatible" });
    vi.mocked(lookup).mockResolvedValue([{ address: "10.0.0.1", family: 4 }] as never);
    ports.provider.mockClear();
    expect(await resolveUpdate(release.id)).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(fetched()).not.toContain(url);
  });

  it("refuses the manifest of another extension at that URL", async () => {
    recorded();
    serve({ ...release, id: "other-extension" });
    expect(await resolveUpdate(release.id)).toEqual({ outcome: "refused", reason: "invalid" });
  });

  it.each([
    ["came from a catalogue", { catalogUrl: LATEST_CATALOG_URL }],
    ["was uninstalled", { state: "retained" }],
    ["has no recorded source", { sourceUrl: undefined }],
  ])("does not offer an extension that %s", async (_case, next) => {
    recorded(next);
    expect(await resolve({ id: release.id })).toEqual({
      outcome: "refused",
      reason: "not-offered",
    });
    expect(fetched()).not.toContain(url);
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
    expect(await resolve({ manifestUrl })).toEqual({ outcome: "refused", reason: "invalid" });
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
      expect(await resolve({ manifestUrl: url })).toEqual({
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
    expect(await resolve({ manifestUrl: url })).toEqual({ outcome: "refused", reason });
    if (kind === "private") expect(ports.provider).not.toHaveBeenCalled();
    if (kind === "redirect") expect(fetched()).not.toContain("http://169.254.169.254/metadata");
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses known missing and platform failures without dependency text", async () => {
    expect(await resolve({ id: "missing" })).toEqual({ outcome: "refused", reason: "not-offered" });
    ports.installedRecord.mockResolvedValue({ id: "missing" });
    ports.installedManifest.mockResolvedValue({ ...manifest, id: "missing" });
    expect(await resolveUpdate("missing")).toEqual({ outcome: "refused", reason: "not-offered" });
    catalog({ minPlatform: "9999.0" });
    installed();
    expect(await resolveUpdate()).toEqual({ outcome: "refused", reason: "incompatible" });
    serve({ ...manifest, platform: "9999.0" });
    ports.installedRecord.mockResolvedValue(null);
    expect(await resolve({ manifestUrl: url })).toEqual({
      outcome: "refused",
      reason: "incompatible",
    });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });
});

describe("catalogue binding and trust", () => {
  it.each([
    ["id", { id: "different-id" }, "different-id", "invalid"],
    ["version", { version: "2.0.1" }, manifest.id, "catalog-version"],
    ["digest", { manifestSha256: "b".repeat(64) }, manifest.id, "manifest-digest"],
    ["verified-without-digest", { trust: "verified" }, manifest.id, "invalid"],
  ])("refuses a manifest that breaks the entry's %s binding", async (_kind, entry, id, reason) => {
    catalog(entry);
    expect(await resolve({ id })).toEqual({ outcome: "refused", reason });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses a direct manifest that declares its own trust", async () => {
    serve({ ...manifest, trust: "verified" });
    expect(await resolve({ manifestUrl: url })).toEqual({ outcome: "refused", reason: "invalid" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("grants verified trust only through a digest-bound catalogue entry", async () => {
    expect(await resolve({ manifestUrl: url })).toMatchObject({ sourceTrust: "community" });
    catalog({
      trust: "verified",
      manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    });
    expect(await resolve({ id: manifest.id })).toMatchObject({ sourceTrust: "verified" });
  });
});

describe("a version published after the catalogue was cached", () => {
  /** The entry of an older version, as the store cached it from the same manifest URL. */
  const listed = { version: "1.9.0", minPlatform: "1.0", versionFromManifest: true };

  it("reviews and resolves the version the manifest has now", async () => {
    catalog(listed);
    installed();
    expect(await preview({ id: manifest.id })).toMatchObject({
      outcome: "preview",
      preview: { extension: { version: "2.0.0" } },
    });
    expect(await resolveUpdate()).toMatchObject({
      outcome: "resolved",
      manifest,
      sourceUrl: url,
      catalogUrl: LATEST_CATALOG_URL,
      sourceTrust: "community",
    });
  });

  it("checks the advisories and the protocol of that version, not of the cached one", async () => {
    catalog({ ...listed, minPlatform: "9999.0" });
    advisory = advisoryFeed({
      critical: [{ id: manifest.id, reason: "Fixed in 2.0.0", maxVersion: "1.9.9" }],
    });
    expect(await resolve({ id: manifest.id })).toMatchObject({ outcome: "resolved" });

    advisory = advisoryFeed({
      critical: [{ id: manifest.id, reason: "Fixed in 2.0.1", maxVersion: "2.0.0" }],
    });
    expect(await resolve({ id: manifest.id })).toEqual({ outcome: "refused", reason: "revoked" });

    advisory = advisoryFeed();
    catalog(listed);
    serve({ ...manifest, platform: "9999.0" });
    expect(await resolve({ id: manifest.id })).toEqual({
      outcome: "refused",
      reason: "incompatible",
    });
  });

  it("still refuses another extension's manifest and bytes other than the pinned ones", async () => {
    catalog({ ...listed, id: "different-id" });
    expect(await resolve({ id: "different-id" })).toEqual({
      outcome: "refused",
      reason: "invalid",
    });
    catalog({ ...listed, manifestSha256: "b".repeat(64) });
    expect(await resolve({ id: manifest.id })).toEqual({
      outcome: "refused",
      reason: "manifest-digest",
    });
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
      const results = [await preview({ id: manifest.id })];
      if (kind !== "review") results.push(await resolve({ id: manifest.id }));
      installed();
      if (kind !== "review") results.push(await resolveUpdate());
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
