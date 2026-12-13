import type { HostExtensionRequest } from "@openmapx/core/api-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminJob } from "../../db/admin-job-schema";
import { installedExtension } from "../../db/installed-extension-schema";
import { ExtensionPreflightError } from "../extension-errors";

const ports = vi.hoisted(() => ({
  kill: vi.fn(),
  entry: vi.fn(),
  resolveManifest: vi.fn(),
  resolveDirect: vi.fn(),
  review: vi.fn(),
  installedRecord: vi.fn(),
  installedManifest: vi.fn(),
  valueProblems: vi.fn(() => [] as { key: string; reason: string }[]),
  activeJob: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
  remove: vi.fn(),
  purge: vi.fn(),
  backupHolder: vi.fn(),
  releaseStatus: vi.fn(),
  enqueue: vi.fn(),
  wake: vi.fn(),
  initialize: vi.fn(),
  audit: vi.fn(),
  log: vi.fn(),
  transaction: vi.fn(),
  order: [] as string[],
  tx: {
    jobs: [] as { type: string; payload: unknown }[],
    installed: [] as { installationKind: string }[],
  },
}));

vi.mock("../../db", () => ({
  db: { transaction: (work: (tx: unknown) => Promise<unknown>) => ports.transaction(work) },
}));
vi.mock("../extension-store", () => ({
  getKillSwitch: (...a: unknown[]) => ports.kill(...a),
  getExtensionCatalogEntry: (...a: unknown[]) => ports.entry(...a),
  resolveExtensionManifest: (...a: unknown[]) => ports.resolveManifest(...a),
  resolveDirectExtensionManifest: (...a: unknown[]) => ports.resolveDirect(...a),
  isExtensionCompatible: (entry: { minPlatform?: string }) => entry.minPlatform !== "99.0",
  normalizeExtensionLocator: (url: string) => url,
}));
vi.mock("../extension-preview", () => ({
  reviewExtensionInstallRequest: async (...a: unknown[]) => {
    ports.order.push("review");
    return ports.review(...a);
  },
}));
vi.mock("../extension-state", () => ({
  installedExtensionRecord: (...a: unknown[]) => ports.installedRecord(...a),
}));
vi.mock("../extension-settings", () => ({
  installedExtensionManifest: (...a: unknown[]) => ports.installedManifest(...a),
  extensionSettingValueProblems: () => ports.valueProblems(),
  sealExtensionSettings: (
    manifest: { config?: { key: string; secret?: boolean }[] },
    values: Record<string, string>,
  ) =>
    Object.entries(values).map(([key, value]) =>
      manifest.config?.find((entry) => entry.key === key)?.secret
        ? { key, sealed: { ciphertext: "c2VhbGVk", iv: "aXY=", tag: "dGFn", keyVersion: 1 } }
        : { key, value },
    ),
}));
vi.mock("../extension-admin-state", () => ({
  admitEnable: ports.enable,
  admitDisable: ports.disable,
  admitRemove: ports.remove,
  admitPurge: ports.purge,
  activeJobRefusal: (...a: unknown[]) => ports.activeJob(...a),
}));
vi.mock("../backup-store-holder", () => ({
  backupStoreHolder: () => ports.backupHolder(),
}));
vi.mock("../release-status", () => ({
  readReleaseStatus: (...a: unknown[]) => {
    ports.order.push("update-guard");
    return ports.releaseStatus(...a);
  },
}));
vi.mock("../job-runner", () => ({
  jobRunner: {
    enqueue: (...a: unknown[]) => {
      ports.order.push("enqueue");
      return ports.enqueue(...a);
    },
    wake: () => ports.wake(),
    initialize: () => ports.initialize(),
  },
}));
vi.mock("../app-logger", () => ({ appLogger: { add: (...a: unknown[]) => ports.log(...a) } }));
vi.mock("../../utils/audit-log", () => ({
  writeAuditLog: (...a: unknown[]) => {
    ports.order.push("audit");
    return ports.audit(...a);
  },
}));

const { admitHostExtension, HOST_EXTENSION_ORIGIN } = await import("../extension-host-admission");

const JOB_ID = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const CONFIRMATION = "b".repeat(64);
const SECRET = "sentinel-secret-value";
const MANIFEST = {
  id: "safe-extension",
  name: "Safe extension",
  version: "2.0.0",
  platform: "1.0",
  integrations: [
    { id: "safe-integration", artifact: "https://example.test/a.tar.gz", sha256: "a".repeat(64) },
  ],
  config: [
    { key: "instanceId", targets: [{ component: "integration:safe-integration", key: "id" }] },
    {
      key: "relayToken",
      secret: true,
      targets: [{ component: "integration:safe-integration", key: "token" }],
    },
    {
      key: "secretsKey",
      secret: true,
      generated: true,
      targets: [{ component: "integration:safe-integration", key: "key" }],
    },
  ],
};
const ENTRY = {
  id: MANIFEST.id,
  name: MANIFEST.name,
  version: MANIFEST.version,
  minPlatform: "1.0",
  trust: "verified",
  catalogUrl: "https://catalog.example.test/catalog.json",
  manifest: "https://catalog.example.test/private/extension.json",
};

function preview(overrides: Record<string, unknown> = {}) {
  return {
    extension: { id: MANIFEST.id, name: MANIFEST.name, version: MANIFEST.version },
    sourceTrust: "verified",
    sourceUrl: ENTRY.manifest,
    changelog: null,
    code: { backend: true, web: false },
    integrations: [],
    services: [{ id: "svc", grants: [{ id: "platform-service:postgis" }] }],
    databaseRoles: [],
    missingHostPaths: [],
    providedCapabilities: [],
    settings: [
      { key: "instanceId", secret: false, generated: false, required: true, hasValue: false },
      { key: "relayToken", secret: true, generated: false, required: false, hasValue: false },
    ],
    changes: null,
    warnings: [],
    problems: [] as string[],
    confirmation: CONFIRMATION,
    ...overrides,
  };
}
function review(overrides: Record<string, unknown> = {}) {
  return {
    preview: preview(overrides),
    targets: { services: new Map(), integrations: new Map() },
  };
}
function kill(overrides: Record<string, unknown> = {}) {
  return {
    removed: new Map(),
    critical: new Map(),
    stale: false,
    checkedAtMs: null,
    unverified: false,
    ...overrides,
  };
}
const installedCatalogRecord = {
  id: MANIFEST.id,
  name: MANIFEST.name,
  installationKind: "catalog",
  installedVersion: "1.0.0",
  enabled: true,
  manifest: MANIFEST,
  components: [],
};
const fakeTx = {
  execute: vi.fn(async (_query: unknown) => {
    ports.order.push("lock");
    return [];
  }),
  select: () => ({
    from: (table: unknown) => ({
      where: () => {
        const rows = table === adminJob ? ports.tx.jobs : ports.tx.installed;
        if (table !== adminJob && table !== installedExtension) throw new Error("unexpected table");
        return Object.assign(Promise.resolve(rows), { limit: async () => rows.slice(0, 1) });
      },
    }),
  }),
};

function install(target: Record<string, unknown> = {}): HostExtensionRequest {
  return {
    action: "install",
    target: {
      id: MANIFEST.id,
      confirmation: CONFIRMATION,
      settings: { instanceId: "maps.example.org", relayToken: SECRET },
      ...target,
    },
  } as HostExtensionRequest;
}
function update(target: Record<string, unknown> = {}): HostExtensionRequest {
  return {
    action: "update",
    target: { id: MANIFEST.id, confirmation: CONFIRMATION, ...target },
  } as HostExtensionRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  ports.order = [];
  ports.tx.jobs = [];
  ports.tx.installed = [];
  ports.kill.mockResolvedValue(kill());
  ports.entry.mockResolvedValue(ENTRY);
  ports.resolveManifest.mockResolvedValue(MANIFEST);
  ports.resolveDirect.mockResolvedValue(MANIFEST);
  ports.review.mockResolvedValue(review());
  ports.installedRecord.mockResolvedValue(null);
  ports.installedManifest.mockResolvedValue(null);
  ports.valueProblems.mockReturnValue([]);
  ports.activeJob.mockResolvedValue(null);
  ports.backupHolder.mockResolvedValue(null);
  ports.releaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
  ports.enqueue.mockResolvedValue(JOB_ID);
  ports.audit.mockResolvedValue(undefined);
  ports.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
    ports.order.push("transaction");
    return work(fakeTx);
  });
});

function nothingQueued() {
  expect(ports.enqueue).not.toHaveBeenCalled();
  expect(ports.audit).not.toHaveBeenCalled();
  expect(ports.wake).not.toHaveBeenCalled();
  expect(ports.initialize).not.toHaveBeenCalled();
}

describe("admitHostExtension: preview", () => {
  it("answers the full review of the catalogue entry, with its own trust", async () => {
    const result = await admitHostExtension({ action: "preview", target: { id: MANIFEST.id } });
    expect(result).toEqual({ outcome: "preview", preview: preview() });
    expect(ports.kill).toHaveBeenCalledWith({ maxAgeMs: 0 });
    expect(ports.review).toHaveBeenCalledWith(
      expect.objectContaining({ manifest: MANIFEST, sourceTrust: "verified" }),
    );
    expect(ports.transaction).not.toHaveBeenCalled();
    expect(ports.releaseStatus).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("reviews a direct manifest as community, whatever the request claims", async () => {
    const result = await admitHostExtension({
      action: "preview",
      target: { manifestUrl: "https://example.test/extension.json" },
    });
    expect(result.outcome).toBe("preview");
    expect(ports.review).toHaveBeenCalledWith(
      expect.objectContaining({ manifest: MANIFEST, sourceTrust: "community" }),
    );
  });

  it.each([
    ["no selector", { action: "preview", target: {} }],
    [
      "both selectors",
      { action: "preview", target: { id: MANIFEST.id, manifestUrl: "https://example.test/x" } },
    ],
    [
      "a caller-supplied trust",
      { action: "preview", target: { id: MANIFEST.id, sourceTrust: "verified" } },
    ],
    ["a caller-supplied manifest", { action: "install", target: { manifest: MANIFEST } }],
    ["an actor", { ...update(), actorId: "admin-1" }],
    ["an unknown action", { action: "remove", target: { id: MANIFEST.id } }],
  ])("refuses %s as invalid before reading anything", async (_case, request) => {
    expect(await admitHostExtension(request as never)).toEqual({
      outcome: "refused",
      reason: "invalid",
    });
    expect(ports.kill).not.toHaveBeenCalled();
    expect(ports.entry).not.toHaveBeenCalled();
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it.each([
    [
      "delisted",
      () => ports.kill.mockResolvedValue(kill({ removed: new Map([[MANIFEST.id, "x"]]) })),
      "revoked",
    ],
    [
      "flagged critical",
      () =>
        ports.kill.mockResolvedValue(
          kill({ critical: new Map([[MANIFEST.id, { reason: "x", maxVersion: "9.0.0" }]]) }),
        ),
      "revoked",
    ],
    ["unverifiable", () => ports.kill.mockResolvedValue(kill({ unverified: true })), "unavailable"],
    [
      "for a newer platform",
      () => ports.entry.mockResolvedValue({ ...ENTRY, minPlatform: "99.0" }),
      "incompatible",
    ],
    ["not in the catalogue", () => ports.entry.mockResolvedValue(null), "not-offered"],
    [
      "without its catalogue source",
      () => ports.entry.mockResolvedValue({ ...ENTRY, catalogUrl: undefined }),
      "not-offered",
    ],
    [
      "owned by another extension",
      () =>
        ports.review.mockRejectedValue(
          new ExtensionPreflightError("Name taken", "EXTENSION_NAME_OWNED"),
        ),
      "review",
    ],
    [
      "for a newer platform, by the review",
      () =>
        ports.review.mockRejectedValue(
          new ExtensionPreflightError("Too new", "EXTENSION_PLATFORM_UNSUPPORTED"),
        ),
      "incompatible",
    ],
    [
      "revoked, by the review",
      () =>
        ports.review.mockRejectedValue(new ExtensionPreflightError("Revoked", "EXTENSION_REVOKED")),
      "revoked",
    ],
  ])("refuses an extension %s", async (_case, arrange, reason) => {
    arrange();
    expect(await admitHostExtension({ action: "preview", target: { id: MANIFEST.id } })).toEqual({
      outcome: "refused",
      reason,
    });
    nothingQueued();
  });

  it("answers an unexpected failure without its message", async () => {
    ports.review.mockRejectedValue(new Error(`agent said ${SECRET} at https://user:pw@host/`));
    const result = await admitHostExtension({ action: "preview", target: { id: MANIFEST.id } });
    expect(result).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(ports.log).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", metadata: { errorClass: "Error" } }),
    );
    expect(JSON.stringify(ports.log.mock.calls)).not.toContain(SECRET);
  });
});

describe("admitHostExtension: install", () => {
  it("queues one install with its audit row in one transaction, after the update guard", async () => {
    const result = await admitHostExtension(install());
    expect(result).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.order).toEqual([
      "review",
      "update-guard",
      "transaction",
      "lock",
      "lock",
      "enqueue",
      "audit",
    ]);
    const [type, payload, createdBy, tx] = ports.enqueue.mock.calls[0] ?? [];
    expect(type).toBe("extension.install");
    expect(createdBy).toBeNull();
    expect(tx).toBe(fakeTx);
    expect(payload).toEqual({
      manifest: MANIFEST,
      sourceUrl: ENTRY.manifest,
      catalogUrl: ENTRY.catalogUrl,
      sourceTrust: "verified",
      confirmation: CONFIRMATION,
      settings: [
        { key: "instanceId", value: "maps.example.org" },
        {
          key: "relayToken",
          sealed: { ciphertext: "c2VhbGVk", iv: "aXY=", tag: "dGFn", keyVersion: 1 },
        },
      ],
    });
    expect(payload).not.toHaveProperty("actorId");
    const [entry, auditTx] = ports.audit.mock.calls[0] ?? [];
    expect(auditTx).toBe(fakeTx);
    expect(entry).toEqual({
      actorId: null,
      action: "extension.install",
      targetId: MANIFEST.id,
      details: {
        origin: HOST_EXTENSION_ORIGIN,
        version: MANIFEST.version,
        sourceTrust: "verified",
        jobId: JOB_ID,
        grants: { svc: ["platform-service:postgis"] },
        settingKeys: ["instanceId", "relayToken"],
      },
    });
    const audited = JSON.stringify(entry);
    expect(audited).not.toContain(SECRET);
    expect(audited).not.toContain("maps.example.org");
    expect(audited).not.toContain("https://");
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    const lockQuery = JSON.stringify(fakeTx.execute.mock.calls[1]?.[0]);
    expect(lockQuery).toContain("pg_advisory_xact_lock");
    expect(lockQuery).toContain(`extension-admission:${MANIFEST.id}`);
    expect(ports.wake).not.toHaveBeenCalled();
    expect(ports.initialize).not.toHaveBeenCalled();
  });

  it("asks the update guard as a host request, never as the system", async () => {
    ports.releaseStatus.mockResolvedValue({
      update: {
        updateId: JOB_ID,
        from: { releaseId: "1.0.0" },
        to: { releaseId: "1.1.0" },
      },
      progress: null,
      open: true,
    });
    expect(await admitHostExtension(install())).toEqual({
      outcome: "refused",
      reason: "update-open",
    });
    expect(ports.transaction).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses when the agent cannot say whether an update is open", async () => {
    ports.releaseStatus.mockResolvedValue({ unavailable: true });
    expect(await admitHostExtension(install())).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
    expect(ports.transaction).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("never turns an install into an update of an installed extension", async () => {
    ports.installedRecord.mockResolvedValue(installedCatalogRecord);
    expect(await admitHostExtension(install())).toEqual({
      outcome: "refused",
      reason: "already-installed",
    });
    expect(ports.kill).not.toHaveBeenCalled();
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses a direct manifest whose extension is installed", async () => {
    ports.installedRecord.mockImplementation(async (id: string) =>
      id === MANIFEST.id ? installedCatalogRecord : null,
    );
    expect(
      await admitHostExtension(
        install({ id: undefined, manifestUrl: "https://example.test/extension.json" }),
      ),
    ).toEqual({ outcome: "refused", reason: "already-installed" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses a review made against an installed version", async () => {
    ports.review.mockResolvedValue(
      review({
        changes: {
          grants: [],
          addedHostPorts: [],
          addedRequiredSettings: [],
          addedIntegrations: [],
          addedCode: { backend: false, web: false },
          trustChange: null,
          reviewRequired: false,
        },
      }),
    );
    expect(await admitHostExtension(install())).toEqual({
      outcome: "refused",
      reason: "already-installed",
    });
    expect(ports.releaseStatus).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses an extension installed while it was being reviewed", async () => {
    ports.tx.installed = [{ installationKind: "catalog" }];
    expect(await admitHostExtension(install())).toEqual({
      outcome: "refused",
      reason: "already-installed",
    });
    nothingQueued();
  });

  it("refuses while another change of the extension is active", async () => {
    ports.activeJob.mockResolvedValue({ status: 409, body: { code: "EXTENSION_JOB_ACTIVE" } });
    expect(await admitHostExtension(install())).toEqual({ outcome: "refused", reason: "busy" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses a change of the extension queued while it was being reviewed", async () => {
    ports.tx.jobs = [
      { type: "extension.disable", payload: { id: "other-extension" } },
      { type: "extension.install", payload: { manifest: { id: MANIFEST.id } } },
    ];
    expect(await admitHostExtension(install())).toEqual({ outcome: "refused", reason: "busy" });
    nothingQueued();
  });

  it("is not refused by another extension's change", async () => {
    ports.tx.jobs = [
      { type: "extension.install", payload: { manifest: { id: "other-extension" } } },
      { type: "extension.remove", payload: { id: "another" } },
    ];
    expect(await admitHostExtension(install())).toEqual({ outcome: "queued", jobId: JOB_ID });
  });

  it("refuses busy when another admission holds the extension's lock too long", async () => {
    ports.transaction.mockRejectedValue(Object.assign(new Error("lock"), { code: "55P03" }));
    expect(await admitHostExtension(install())).toEqual({ outcome: "refused", reason: "busy" });
    nothingQueued();
  });

  it("refuses a confirmation of another review", async () => {
    expect(await admitHostExtension(install({ confirmation: "c".repeat(64) }))).toEqual({
      outcome: "refused",
      reason: "review",
    });
    nothingQueued();
  });

  it("refuses a review with problems", async () => {
    ports.review.mockResolvedValue(review({ problems: ["bad"], confirmation: null }));
    expect(await admitHostExtension(install())).toEqual({ outcome: "refused", reason: "review" });
    nothingQueued();
  });

  it.each([
    ["an undeclared setting", { settings: { instanceId: "x", unknown: "y" } }],
    ["a generated setting", { settings: { instanceId: "x", secretsKey: "y" } }],
    ["a missing required setting", { settings: { relayToken: SECRET } }],
    ["a required setting left empty", { settings: { instanceId: "" } }],
  ])("refuses %s", async (_case, target) => {
    expect(await admitHostExtension(install(target))).toEqual({
      outcome: "refused",
      reason: "settings",
    });
    nothingQueued();
  });

  it("refuses a value its target field refuses", async () => {
    ports.valueProblems.mockReturnValue([{ key: "instanceId", reason: "not a host" }]);
    expect(await admitHostExtension(install())).toEqual({ outcome: "refused", reason: "settings" });
    nothingQueued();
  });

  it("treats a lost commit reply as unconfirmed, never as a safe refusal", async () => {
    ports.transaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
      await work(fakeTx);
      throw new Error(SECRET);
    });
    await expect(admitHostExtension(install())).rejects.toThrow(/^Extension request unconfirmed$/);
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
    expect(ports.audit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ports.log.mock.calls)).not.toContain(SECRET);
  });

  it("answers a failed enqueue as unavailable, without its message", async () => {
    ports.enqueue.mockRejectedValue(new Error(SECRET));
    const result = await admitHostExtension(install());
    expect(result).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe("admitHostExtension: update", () => {
  beforeEach(() => {
    ports.installedRecord.mockResolvedValue(installedCatalogRecord);
    ports.installedManifest.mockResolvedValue(MANIFEST);
    ports.tx.installed = [{ installationKind: "catalog" }];
    ports.review.mockResolvedValue(
      review({
        changes: {
          grants: [],
          addedHostPorts: [],
          addedRequiredSettings: [],
          addedIntegrations: [],
          addedCode: { backend: false, web: false },
          trustChange: null,
          reviewRequired: false,
        },
        settings: [
          { key: "instanceId", secret: false, generated: false, required: true, hasValue: true },
        ],
      }),
    );
  });

  it("queues a confirmed update of the catalogue's version with a backup", async () => {
    expect(await admitHostExtension(update())).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports.entry).toHaveBeenCalledWith(MANIFEST.id);
    expect(ports.backupHolder).toHaveBeenCalled();
    const [type, payload, createdBy, tx] = ports.enqueue.mock.calls[0] ?? [];
    expect([type, createdBy, tx]).toEqual(["extension.install", null, fakeTx]);
    expect(payload).toEqual({
      manifest: MANIFEST,
      sourceUrl: ENTRY.manifest,
      catalogUrl: ENTRY.catalogUrl,
      sourceTrust: "verified",
      confirmation: CONFIRMATION,
      backup: true,
    });
    expect(ports.audit).toHaveBeenCalledWith(
      {
        actorId: null,
        action: "extension.update",
        targetId: MANIFEST.id,
        details: {
          origin: HOST_EXTENSION_ORIGIN,
          version: MANIFEST.version,
          jobId: JOB_ID,
          grants: { svc: ["platform-service:postgis"] },
          settingKeys: [],
          backup: true,
        },
      },
      fakeTx,
    );
    expect(ports.order.indexOf("update-guard")).toBeLessThan(ports.order.indexOf("transaction"));
  });

  it("needs a fresh confirmation even when nothing new is asked for", async () => {
    expect(await admitHostExtension(update({ confirmation: "c".repeat(64) }))).toEqual({
      outcome: "refused",
      reason: "review",
    });
    nothingQueued();
  });

  it("skips the backup store only when asked to update without a backup", async () => {
    ports.backupHolder.mockResolvedValue({ error: "busy", jobId: JOB_ID });
    expect(await admitHostExtension(update({ backup: false }))).toEqual({
      outcome: "queued",
      jobId: JOB_ID,
    });
    expect(ports.backupHolder).not.toHaveBeenCalled();
    expect(ports.enqueue.mock.calls[0]?.[1]).toMatchObject({ backup: false });
  });

  it("refuses while the backup store is held", async () => {
    ports.backupHolder.mockResolvedValue({ error: "busy", jobId: JOB_ID });
    expect(await admitHostExtension(update())).toEqual({ outcome: "refused", reason: "busy" });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses when the backup store is taken while the update was being reviewed", async () => {
    ports.backupHolder
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ error: "busy", jobId: JOB_ID });
    expect(await admitHostExtension(update())).toEqual({ outcome: "refused", reason: "busy" });
    expect(ports.transaction).not.toHaveBeenCalled();
    nothingQueued();
  });

  it.each([
    ["not installed", () => ports.installedRecord.mockResolvedValue(null)],
    [
      "a standalone integration",
      () =>
        ports.installedRecord.mockResolvedValue({
          ...installedCatalogRecord,
          installationKind: "standalone",
        }),
    ],
    ["without a readable manifest", () => ports.installedManifest.mockResolvedValue(null)],
  ])("refuses an extension %s before reading the catalogue", async (_case, arrange) => {
    arrange();
    expect(await admitHostExtension(update())).toEqual({
      outcome: "refused",
      reason: "not-installed",
    });
    expect(ports.entry).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("refuses an extension uninstalled while it was being reviewed", async () => {
    ports.tx.installed = [];
    expect(await admitHostExtension(update())).toEqual({
      outcome: "refused",
      reason: "not-installed",
    });
    nothingQueued();
  });

  it("refuses an extension the catalogue no longer offers", async () => {
    ports.entry.mockResolvedValue(null);
    expect(await admitHostExtension(update())).toEqual({
      outcome: "refused",
      reason: "not-offered",
    });
    nothingQueued();
  });

  it("refuses a catalogue manifest that names another extension", async () => {
    ports.resolveManifest.mockResolvedValue({ ...MANIFEST, id: "other-extension" });
    expect(await admitHostExtension(update())).toEqual({ outcome: "refused", reason: "invalid" });
    nothingQueued();
  });

  it("refuses a review that finds the extension not installed", async () => {
    ports.review.mockResolvedValue(review({ changes: null }));
    expect(await admitHostExtension(update())).toEqual({
      outcome: "refused",
      reason: "not-installed",
    });
    nothingQueued();
  });

  it("refuses while another change of the extension is active", async () => {
    ports.tx.jobs = [{ type: "extension.enable", payload: { id: MANIFEST.id } }];
    expect(await admitHostExtension(update())).toEqual({ outcome: "refused", reason: "busy" });
    nothingQueued();
  });

  it("refuses an open update before the transaction", async () => {
    ports.releaseStatus.mockResolvedValue({
      update: { updateId: JOB_ID, from: { releaseId: "1.0.0" }, to: { releaseId: "1.1.0" } },
      progress: null,
      open: true,
    });
    expect(await admitHostExtension(update())).toEqual({
      outcome: "refused",
      reason: "update-open",
    });
    expect(ports.transaction).not.toHaveBeenCalled();
  });
});

describe("operator lifecycle choices", () => {
  const id = MANIFEST.id;
  const cases = [
    { action: "enable", target: { id } },
    { action: "disable", target: { id } },
    { action: "remove", target: { id, data: "keep" } },
    { action: "remove", target: { id, data: "remove" } },
    { action: "purge", target: { id } },
  ] as const;
  beforeEach(() => {
    ports.enable.mockResolvedValue({});
    for (const fn of [ports.disable, ports.remove, ports.purge]) fn.mockResolvedValue(null);
    ports.tx.installed = [{ installationKind: "catalog" }];
  });
  it.each(cases)("queues and audits only the operator's $action choice", async (request) => {
    if (request.action === "purge") ports.tx.installed = [];
    expect(await admitHostExtension(request)).toEqual({ outcome: "queued", jobId: JOB_ID });
    expect(ports[request.action]).toHaveBeenCalledExactlyOnceWith(
      id,
      ...(request.action === "remove" ? [request.target.data] : []),
    );
    const type = `extension.${request.action}`;
    expect(ports.enqueue).toHaveBeenCalledExactlyOnceWith(
      type,
      expect.objectContaining({ ...request.target, actorId: null }),
      null,
      fakeTx,
    );
    expect(ports.audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        actorId: null,
        action: type,
        targetId: id,
        details: expect.objectContaining({
          origin: "host",
          jobId: JOB_ID,
          ...(request.action === "remove" ? { data: request.target.data } : {}),
        }),
      }),
      fakeTx,
    );
    expect(ports.order).toEqual([
      "update-guard",
      "transaction",
      "lock",
      "lock",
      "enqueue",
      "audit",
    ]);
    expect(ports.review).not.toHaveBeenCalled();
  });
  it.each(cases)("refuses $action while an update is open before any write", async (request) => {
    ports.releaseStatus.mockResolvedValue({
      open: true,
      update: { updateId: "u", from: { releaseId: "v1" }, to: { releaseId: "v2" } },
    });
    expect(await admitHostExtension(request)).toEqual({
      outcome: "refused",
      reason: "update-open",
    });
    nothingQueued();
  });
  it("refuses a critical advisory even when installed", async () => {
    ports.enable.mockResolvedValue({ refusal: { body: { code: "EXTENSION_REVOKED" } } });
    expect(await admitHostExtension(cases[0])).toEqual({ outcome: "refused", reason: "revoked" });
    nothingQueued();
  });
  it("will not keep data with erasures pending", async () => {
    ports.remove.mockResolvedValue({ body: { code: "EXTENSION_ERASURES_PENDING" } });
    expect(await admitHostExtension(cases[2])).toEqual({
      outcome: "refused",
      reason: "erasures-pending",
    });
    nothingQueued();
  });
  it("refuses purge after reinstallation, even if it passed the earlier check", async () => {
    expect(await admitHostExtension(cases[4])).toEqual({
      outcome: "refused",
      reason: "already-installed",
    });
    nothingQueued();
  });
  it("refuses a second operation admitted while the first check ran", async () => {
    ports.tx.jobs = [{ type: "extension.remove", payload: { id } }];
    expect(await admitHostExtension(cases[1])).toEqual({ outcome: "refused", reason: "busy" });
    nothingQueued();
  });
  it("requires a retained data set before purge", async () => {
    ports.tx.installed = [];
    ports.purge.mockResolvedValue({ body: { code: "EXTENSION_NOT_RETAINED" } });
    expect(await admitHostExtension(cases[4])).toEqual({
      outcome: "refused",
      reason: "not-retained",
    });
    nothingQueued();
  });
});
