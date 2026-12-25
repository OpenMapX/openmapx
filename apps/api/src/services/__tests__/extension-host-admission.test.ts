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
    installed: [] as { id: string }[],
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
  directInstallSource: () => null,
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

vi.mock("../extension-host-decision", () => ({ missingHostExtensionParents: async () => [] }));
const { admitHostExtension } = await import("../extension-host-admission");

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
  const inspections = { identity: "a".repeat(64), repositories: [], integrations: [] };
  it("resolves source and installed state before local inspection", async () => {
    expect(
      await admitHostExtension({ action: "resolve", target: { id: MANIFEST.id } }),
    ).toMatchObject({
      outcome: "resolved",
      manifest: MANIFEST,
      sourceTrust: "verified",
      installedVersion: null,
    });
    expect(ports.review).not.toHaveBeenCalled();
    nothingQueued();
  });
  it("answers the full review of the catalogue entry, with its own trust", async () => {
    const result = await admitHostExtension({
      action: "preview",
      inspections,
      target: { id: MANIFEST.id },
    });
    expect(result).toEqual({ outcome: "preview", preview: preview() });
    expect(ports.kill).toHaveBeenCalledWith({ maxAgeMs: 0 });
    expect(ports.review).toHaveBeenCalledWith(
      expect.objectContaining({ manifest: MANIFEST, sourceTrust: "verified" }),
      inspections,
    );
    expect(ports.transaction).not.toHaveBeenCalled();
    expect(ports.releaseStatus).not.toHaveBeenCalled();
    nothingQueued();
  });

  it("reviews a direct manifest as community, whatever the request claims", async () => {
    const result = await admitHostExtension({
      action: "preview",
      inspections,
      target: { manifestUrl: "https://example.test/extension.json" },
    });
    expect(result.outcome).toBe("preview");
    expect(ports.review).toHaveBeenCalledWith(
      expect.objectContaining({ manifest: MANIFEST, sourceTrust: "community" }),
      inspections,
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
    ["an actor", { action: "resolve", target: { id: MANIFEST.id }, actorId: "admin-1" }],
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
    expect(
      await admitHostExtension({ action: "preview", inspections, target: { id: MANIFEST.id } }),
    ).toEqual({
      outcome: "refused",
      reason,
    });
    nothingQueued();
  });

  it("answers an unexpected failure without its message", async () => {
    ports.review.mockRejectedValue(new Error(`agent said ${SECRET} at https://user:pw@host/`));
    const result = await admitHostExtension({
      action: "preview",
      inspections,
      target: { id: MANIFEST.id },
    });
    expect(result).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(ports.log).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", metadata: { errorClass: "Error" } }),
    );
    expect(JSON.stringify(ports.log.mock.calls)).not.toContain(SECRET);
  });
});

vi.mock("../extension-name-claims", () => ({ claimsOf: async () => [] }));
describe("host preflight", () => {
  it("checks erasures before admitting removal", async () => {
    ports.remove.mockResolvedValue({ body: { code: "EXTENSION_ERASURES_PENDING" } });
    expect(
      await admitHostExtension({
        action: "preflight",
        target: { operation: "remove", id: MANIFEST.id },
      }),
    ).toEqual({ outcome: "refused", reason: "erasures-pending" });
    expect(ports.remove).toHaveBeenCalledWith(MANIFEST.id, "keep");
    nothingQueued();
  });
  it("refuses a host mutation during an open update", async () => {
    ports.releaseStatus.mockResolvedValue({
      open: true,
      update: { updateId: JOB_ID, from: { releaseId: "old" }, to: { releaseId: "new" } },
    });
    expect(
      await admitHostExtension({
        action: "preflight",
        target: { operation: "disable", id: MANIFEST.id },
      }),
    ).toEqual({ outcome: "refused", reason: "update-open" });
    expect(ports.disable).not.toHaveBeenCalled();
  });
});
