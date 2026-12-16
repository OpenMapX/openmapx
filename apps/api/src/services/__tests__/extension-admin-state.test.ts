/**
 * What the extension administration decides before it queues an enable or a
 * disable, and the state the installed list reports, against mocked stores.
 * The advisory comparison is the real one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  records: new Map<
    string,
    {
      installationKind: "catalog" | "standalone";
      enabled: boolean;
      installedVersion: string;
    }
  >(),
  requirements: new Map<string, Array<{ kind: string; id: string; platform: string }>>(),
  active: new Set<string>(),
  feed: {
    removed: [] as [string, string][],
    critical: [] as [string, { reason: string; maxVersion?: string }][],
    unverified: false,
  },
}));

vi.mock("../../db", () => ({ db: {} }));
const catalogAdvisory = vi.hoisted(() => vi.fn());
vi.mock("../extension-store", () => ({
  getKillSwitch: async (options: { maxAgeMs: number }) => {
    const { document, unverified } = await readRevocations(options);
    const critical = new Map(document.critical);
    const additional = catalogAdvisory();
    if (additional) critical.set("maps", additional);
    return { critical, removed: new Map(document.removed), unverified };
  },
}));
vi.mock("../extension-revocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../extension-revocations")>()),
  readRevocations: vi.fn(async () => ({
    document: structuredClone({ removed: state.feed.removed, critical: state.feed.critical }),
    fetchedAtMs: 1,
    lastAttemptAtMs: null,
    stale: false,
    changed: false,
    unverified: state.feed.unverified,
  })),
}));
vi.mock("../extension-rollback-retry", () => ({
  findExtensionJobPendingRecovery: vi.fn(async () => null),
}));
const acknowledgedAdvisoryKeys = vi.hoisted(() => vi.fn(async () => new Set<string>()));
vi.mock("../extension-state", () => ({
  acknowledgedAdvisoryKeys,
  activeExtensionJobIds: vi.fn(async () => new Set(state.active)),
  extensionPendingErasures: vi.fn(async () => 0),
  installedExtensionRecord: vi.fn(async (id: string) => {
    const record = state.records.get(id);
    return record ? { id, components: [], manifest: null, ...record } : null;
  }),
}));
vi.mock("../extension-compatibility", () => ({
  installedExtensionRequirements: vi.fn(
    async (ids: readonly string[]) =>
      new Map(ids.map((id) => [id, state.requirements.get(id) ?? []])),
  ),
}));

import { admitDisable, admitEnable, installedExtensionStates } from "../extension-admin-state";
import { advisoryKey, readRevocations } from "../extension-revocations";

beforeEach(() => {
  vi.clearAllMocks();
  state.records = new Map([
    ["maps", { installationKind: "catalog", enabled: false, installedVersion: "1.2.0" }],
    ["wx", { installationKind: "catalog", enabled: true, installedVersion: "2.0.0" }],
  ]);
  state.requirements.clear();
  state.active.clear();
  state.feed.removed = [];
  state.feed.critical = [];
  state.feed.unverified = false;
});

describe("admitEnable", () => {
  it("refuses a critical catalogue entry even with a clear advisory feed", async () => {
    catalogAdvisory.mockReturnValueOnce({ reason: "unsafe package" });
    await expect(admitEnable("maps")).resolves.toMatchObject({
      refusal: { body: { code: "EXTENSION_REVOKED" } },
    });
  });
  it("admits a disabled extension with an empty answer after asking the feed afresh", async () => {
    await expect(admitEnable("maps")).resolves.toEqual({});
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: 0 });
  });

  it("refuses an extension a current critical advisory covers, whatever was acknowledged", async () => {
    const advisory = { reason: "credential theft", maxVersion: "1.2.0" };
    const key = advisoryKey("critical", "maps", advisory);
    state.feed.critical = [["maps", advisory]];
    vi.mocked(acknowledgedAdvisoryKeys).mockResolvedValue(new Set([key]));
    await expect(admitEnable("maps")).resolves.toEqual({
      refusal: {
        status: 409,
        body: {
          code: "EXTENSION_REVOKED",
          error:
            "Extension is under a security advisory that covers its installed version; update it to a later version to enable it",
          advisory: { key, reason: "credential theft", maxVersion: "1.2.0" },
        },
      },
    });
    state.feed.critical = [["maps", { reason: "credential theft" }]];
    await expect(admitEnable("maps")).resolves.toMatchObject({
      refusal: {
        status: 409,
        body: {
          code: "EXTENSION_REVOKED",
          error:
            "Extension is under a security advisory that covers every version; it cannot be enabled",
          advisory: { maxVersion: null },
        },
      },
    });
    expect(acknowledgedAdvisoryKeys).not.toHaveBeenCalled();
  });

  it("refuses when neither the feed nor the stored copy can be read", async () => {
    state.feed.unverified = true;
    await expect(admitEnable("maps")).resolves.toMatchObject({
      refusal: { status: 409, body: { code: "EXTENSION_REVOCATION_UNVERIFIED" } },
    });
  });

  it("admits an installed version newer than the advisory covers, and one only withdrawn", async () => {
    state.feed.critical = [["maps", { reason: "credential theft", maxVersion: "1.1.9" }]];
    state.feed.removed = [["maps", "abandoned"]];
    await expect(admitEnable("maps")).resolves.toEqual({});
  });

  it("keeps the refusals of an extension that is not installed, enabled, incompatible or busy", async () => {
    await expect(admitEnable("missing")).resolves.toMatchObject({
      refusal: { status: 404, body: { code: "EXTENSION_NOT_INSTALLED" } },
    });
    await expect(admitEnable("wx")).resolves.toMatchObject({
      refusal: { status: 409, body: { code: "EXTENSION_ALREADY_ENABLED" } },
    });
    state.requirements.set("maps", [{ kind: "service", id: "maps-tiles", platform: "9.0" }]);
    await expect(admitEnable("maps")).resolves.toMatchObject({
      refusal: { status: 409, body: { code: "EXTENSION_PLATFORM_UNSUPPORTED" } },
    });
    state.requirements.clear();
    state.active.add("maps");
    await expect(admitEnable("maps")).resolves.toMatchObject({
      refusal: { status: 409, body: { code: "EXTENSION_JOB_ACTIVE" } },
    });
  });
});

describe("admitDisable", () => {
  it("lets the operator disable an extension a current critical advisory covers", async () => {
    state.feed.critical = [["wx", { reason: "credential theft" }]];
    await expect(admitDisable("wx")).resolves.toBeNull();
  });

  it("disables a disabled extension again, which finishes an unfinished teardown", async () => {
    await expect(admitDisable("maps")).resolves.toBeNull();
  });
});

describe("installedExtensionStates", () => {
  it("reports the advisory as data and never labels a disabled extension with it", async () => {
    const advisory = { reason: "credential theft" };
    state.feed.critical = [
      ["maps", advisory],
      ["wx", advisory],
    ];
    state.records.set("gps", {
      installationKind: "catalog",
      enabled: false,
      installedVersion: "1.0.0",
    });
    state.requirements.set("gps", [{ kind: "service", id: "gps-feed", platform: "9.0" }]);
    const states = await installedExtensionStates([
      { id: "maps", installedVersion: "1.2.0", enabled: false },
      { id: "wx", installedVersion: "2.0.0", enabled: true },
      { id: "gps", installedVersion: "1.0.0", enabled: false },
    ]);
    expect(states.get("maps")).toEqual({
      disabledReason: "admin",
      advisoryKey: advisoryKey("critical", "maps", advisory),
      pendingErasures: 0,
    });
    expect(states.get("wx")).toEqual({
      disabledReason: null,
      advisoryKey: advisoryKey("critical", "wx", advisory),
      pendingErasures: 0,
    });
    expect(states.get("gps")).toEqual({
      disabledReason: "incompatible",
      advisoryKey: null,
      pendingErasures: 0,
    });
    expect(acknowledgedAdvisoryKeys).not.toHaveBeenCalled();
  });
});
