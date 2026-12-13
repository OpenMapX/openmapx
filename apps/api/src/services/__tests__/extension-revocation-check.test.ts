import { beforeEach, describe, expect, it, vi } from "vitest";

type Critical = [string, { reason: string; maxVersion?: string }];
interface Installed {
  id: string;
  name: string;
  installedVersion: string;
  enabled: boolean;
  components?: Array<{ kind: string; componentId: string }>;
}

const settings = vi.hoisted(() => new Map<string, boolean>());
const policy = vi.hoisted(() => ({ failure: null as Error | null }));
const acks = vi.hoisted(() => new Map<string, Set<string>>());
const installedList = vi.hoisted(() => ({ value: [] as Installed[] }));
const readRevocations = vi.hoisted(() => vi.fn());
const activeExtensionJobIds = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn());
const raiseAttention = vi.hoisted(() => vi.fn());
const resolveAttention = vi.hoisted(() => vi.fn());
const reconcileExtensionState = vi.hoisted(() => vi.fn());
const getCatalogCached = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => vi.fn());
const registerPeriodicTask = vi.hoisted(() => vi.fn());

vi.mock("../extension-revocations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../extension-revocations")>();
  return { advisoryKey: actual.advisoryKey, advisoryText: actual.advisoryText, readRevocations };
});
vi.mock("../../integration-host", () => ({ getIntegration: () => ({ loadState: "loaded" }) }));
// The old switch and acknowledgements stay mocked so the tests can show the
// feed ignores them.
vi.mock("../extension-policy", () => ({
  readExtensionPolicy: async () => {
    if (policy.failure) throw policy.failure;
    return {
      catalogSource: "latest",
      revocationCheck: settings.get("extensions.revocationCheck") ?? true,
      remoteDisable: settings.get("extensions.remoteDisable") ?? true,
      prereleaseOptIn: [],
    };
  },
}));
vi.mock("../extension-state", () => ({
  acknowledgedAdvisoryKeys: async (id: string) => new Set(acks.get(id) ?? []),
  activeExtensionJobIds,
  serializeExtensionChecks: <T>(run: () => Promise<T>) => run(),
}));
// The catalogue is never read: only the feed acts on installed copies.
vi.mock("../extension-store", () => ({
  listInstalledExtensions: async () =>
    installedList.value.map((row) => ({ components: [], ...row })),
  getKillSwitch: getCatalogCached,
  getExtensionCatalog: getCatalogCached,
  getCatalogListing: getCatalogCached,
}));
vi.mock("../attention", () => ({ raiseAttention, resolveAttention }));
vi.mock("../job-runner", () => ({ jobRunner: { enqueue } }));
vi.mock("../extension-compatibility", () => ({ reconcileExtensionState }));
vi.mock("../app-logger.js", () => ({ appLogger: { add: logged } }));
vi.mock("../scheduler", () => ({ registerPeriodicTask }));

const { advisoryKey } = await import("../extension-revocations");
const {
  enforceRevocations,
  nextRevocationCheckDelayMs,
  registerExtensionRevocationCheck,
  revocationCheckDueAtMs,
  runRevocationCheck,
} = await import("../extension-revocation-check");

function installed(rows: Installed[]): void {
  installedList.value = rows;
}
function feed(
  document: { critical?: Critical[]; removed?: [string, string][] },
  read: {
    stale?: boolean;
    fetchedAtMs?: number | null;
    lastAttemptAtMs?: number | null;
    unverified?: boolean;
  } = {},
): void {
  readRevocations.mockResolvedValue({
    document: { removed: document.removed ?? [], critical: document.critical ?? [] },
    fetchedAtMs: read.fetchedAtMs === undefined ? 1 : read.fetchedAtMs,
    lastAttemptAtMs: read.lastAttemptAtMs ?? null,
    stale: read.stale ?? false,
    changed: false,
    unverified: read.unverified ?? false,
  });
}
function setting(key: string, value: boolean): void {
  settings.set(key, value);
}
function catalogBlock(_source: string, block: { critical?: Critical[] }): void {
  getCatalogCached.mockResolvedValue({
    removed: new Map(),
    critical: new Map(block.critical ?? []),
    stale: false,
    checkedAtMs: null,
  });
}

const advisory = { reason: "credential theft", maxVersion: "1.2.0" };
const key = advisoryKey("critical", "maps", advisory);

beforeEach(() => {
  settings.clear();
  policy.failure = null;
  acks.clear();
  for (const mock of [
    readRevocations,
    activeExtensionJobIds,
    enqueue,
    raiseAttention,
    resolveAttention,
    reconcileExtensionState,
    getCatalogCached,
    logged,
    registerPeriodicTask,
  ])
    mock.mockReset();
  installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: true }]);
  feed({ critical: [["maps", advisory]] });
  activeExtensionJobIds.mockResolvedValue(new Set<string>());
  enqueue.mockResolvedValue("job-1");
  raiseAttention.mockResolvedValue("inserted");
  resolveAttention.mockResolvedValue(undefined);
  reconcileExtensionState.mockResolvedValue({ disabled: [], resumed: [], retry: false });
});

const running =
  "credential theft Affects version 1.2.0 and earlier. It is still running. Ask the host operator to disable it or update it to a safe version.";
const stopped =
  "credential theft Affects version 1.2.0 and earlier. The extension is disabled. Ask the host operator to update it to a safe version before it is enabled again.";

describe("applying the revocation feed to installed copies", () => {
  it("raises a critical notice for the host operator and queues no disable", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: true }]);
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith({
      key: "extension-advisory:maps",
      source: "extensions",
      code: "extension-advisory",
      params: { name: "Maps" },
      severity: "critical",
      title: "Security advisory for Maps",
      detail: running,
      action: { label: "Open extensions", href: "/admin/extensions" },
      occurrenceRef: key,
    });
  });

  it.each([
    ["remote disable on, nothing acknowledged", true, false],
    ["remote disable off, nothing acknowledged", false, false],
    ["remote disable on, the advisory acknowledged", true, true],
    ["remote disable off, the advisory acknowledged", false, true],
  ])("queues no disable and raises the same notice with %s", async (_name, remote, acked) => {
    setting("extensions.remoteDisable", remote);
    if (acked) acks.set("maps", new Set([key]));
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledTimes(1);
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ severity: "critical", detail: running, occurrenceRef: key }),
    );
  });

  it("applies the feed when the extension policy cannot be read", async () => {
    policy.failure = new Error("settings unavailable");
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-advisory:maps", occurrenceRef: key }),
    );
  });

  it("asks only which extensions an uninstall is removing, never which jobs hold them", async () => {
    await enforceRevocations({ exceptJobId: "job-9" });
    expect(activeExtensionJobIds.mock.calls).toEqual([
      [{ types: ["extension.remove"], exceptJobId: "job-9" }],
    ]);
  });

  it("asks to disable until a safe version exists when every version is affected", async () => {
    acks.set("maps", new Set([key]));
    feed({ critical: [["maps", { reason: "credential theft" }]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        detail:
          "credential theft Affects every version. It is still running. Ask the host operator to disable it until a safe version is available.",
        occurrenceRef: advisoryKey("critical", "maps", { reason: "credential theft" }),
      }),
    );
  });

  it("gives an edited advisory its own occurrence and still queues no disable", async () => {
    const edited = { ...advisory, reason: "credential theft and more" };
    feed({ critical: [["maps", edited]] });
    await enforceRevocations();
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ occurrenceRef: advisoryKey("critical", "maps", edited) }),
    );
    expect(advisoryKey("critical", "maps", edited)).not.toBe(key);
  });

  it("warns when disabled code still serves during a pending teardown", async () => {
    installed([
      {
        id: "maps",
        name: "Maps",
        installedVersion: "1.2.0",
        enabled: false,
        components: [{ kind: "integration", componentId: "layer" }],
      },
    ]);
    await enforceRevocations();
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        detail:
          "credential theft Affects version 1.2.0 and earlier. Disable is pending. Integration code is still loaded. Ask the host operator to update it to a safe version before it is enabled again.",
        occurrenceRef: key,
      }),
    );
  });

  it.each([
    ["remote disable on", true, false],
    ["remote disable off", false, false],
    ["an earlier acknowledgement", true, true],
  ])("says an extension is disabled, whatever %s", async (_name, remote, acked) => {
    setting("extensions.remoteDisable", remote);
    if (acked) acks.set("maps", new Set([key]));
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: false }]);
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "extension-advisory:maps",
        severity: "critical",
        detail: stopped,
        occurrenceRef: key,
      }),
    );
  });

  it("never mentions an administrator, re-enabling or automatic disabling", async () => {
    for (const enabled of [true, false]) {
      for (const acked of [false, true]) {
        for (const remote of [true, false]) {
          raiseAttention.mockClear();
          acks.clear();
          if (acked) acks.set("maps", new Set([key]));
          setting("extensions.remoteDisable", remote);
          installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled }]);
          await enforceRevocations();
          const [item] = raiseAttention.mock.calls.at(-1) ?? [];
          expect(item.detail).toMatch(/Ask the host operator/);
          expect(item.detail).not.toMatch(
            /administrator|Re-enabled|Automatic disabling|remoteDisable/,
          );
          expect(item.occurrenceRef).toBe(key);
        }
      }
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("shows a bounded reason without control characters and keeps the key of the feed's own text", async () => {
    const reason = `stolen\u0007 keys\u001b[31m\n${"x".repeat(5000)}`;
    feed({ critical: [["maps", { reason }]], removed: [["maps", reason]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    const details = raiseAttention.mock.calls.map(([item]) => item as Record<string, string>);
    expect(details.map((item) => item.occurrenceRef)).toEqual([
      advisoryKey("removed", "maps", { reason }),
      advisoryKey("critical", "maps", { reason }),
    ]);
    for (const item of details) {
      expect(item.detail?.startsWith("stolen keys [31m xxx")).toBe(true);
      // the 500-character reason, the bound and the guidance
      expect(item.detail?.length).toBeLessThanOrEqual(650);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the test is about control characters
      expect(item.detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });

  it("leaves a version above the bound alone and clears its items", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.1", enabled: true }]);
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: [], cleared: ["maps"] });
    expect(resolveAttention).toHaveBeenCalledWith("extension-advisory:maps");
    expect(resolveAttention).toHaveBeenCalledWith("extension-withdrawn:maps");
  });

  it("clears the notice once the feed lifts the advisory", async () => {
    await enforceRevocations();
    expect(raiseAttention).toHaveBeenCalledTimes(1);
    feed({});
    await expect(enforceRevocations()).resolves.toEqual({ flagged: [], cleared: ["maps"] });
    expect(resolveAttention).toHaveBeenCalledWith("extension-advisory:maps");
    expect(raiseAttention).toHaveBeenCalledTimes(1);
  });

  it("raises an item for a withdrawn extension and changes nothing else", async () => {
    feed({ removed: [["maps", "abandoned"]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith({
      key: "extension-withdrawn:maps",
      code: "extension-withdrawn",
      params: { name: "Maps" },
      severity: "warning",
      source: "extensions",
      title: "Maps was withdrawn from the catalogue",
      detail: "abandoned",
      action: { label: "Open extensions", href: "/admin/extensions" },
      occurrenceRef: advisoryKey("removed", "maps", { reason: "abandoned" }),
    });
    expect(resolveAttention).toHaveBeenCalledWith("extension-advisory:maps");
  });

  it("ignores a critical entry that only a catalogue carries, the default catalogue included", async () => {
    feed({});
    catalogBlock("default", { critical: [["maps", { reason: "catalogue only" }]] });
    catalogBlock("custom", { critical: [["maps", { reason: "not yours to deny" }]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: [], cleared: ["maps"] });
    expect(getCatalogCached).not.toHaveBeenCalled();
  });

  it("counts an installed version that is not a semantic version as covered", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "nightly", enabled: true }]);
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["extension.install", "extension.enable", "extension.purge", "extension.disable"])(
    "raises its items and queues nothing while an %s job of the extension is active",
    async (type) => {
      activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
        options?.types?.includes(type) ? new Set(["maps"]) : new Set(),
      );
      await expect(enforceRevocations()).resolves.toEqual({ flagged: ["maps"], cleared: [] });
      expect(enqueue).not.toHaveBeenCalled();
      expect(raiseAttention).toHaveBeenCalledWith(
        expect.objectContaining({ key: "extension-advisory:maps", occurrenceRef: key }),
      );
    },
  );

  it("skips raising items while an uninstall of the extension is active", async () => {
    activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
      options?.types?.includes("extension.remove") ? new Set(["maps"]) : new Set(),
    );
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: [], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(resolveAttention).not.toHaveBeenCalled();
  });

  it("changes nothing and clears no attention items when the revocation snapshot is unverified", async () => {
    feed({}, { unverified: true, stale: true, fetchedAtMs: null });
    await expect(enforceRevocations()).resolves.toEqual({ flagged: [], cleared: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(resolveAttention).not.toHaveBeenCalled();
  });

  it("keeps earlier advisories in force while the feed cannot be read", async () => {
    feed({ critical: [["maps", advisory]] }, { stale: true });
    await expect(enforceRevocations({ maxAgeMs: 0 })).resolves.toEqual({
      flagged: ["maps"],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ severity: "critical", detail: running, occurrenceRef: key }),
    );
  });

  it("at start it reads the stored copy and makes no request", async () => {
    await enforceRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: Number.POSITIVE_INFINITY });
  });

  it("checks one extension against a fresh read after its install", async () => {
    installed([
      { id: "maps", name: "Maps", installedVersion: "1.2.1", enabled: true },
      { id: "wx", name: "Wx", installedVersion: "1.0.0", enabled: true },
    ]);
    feed({
      critical: [
        ["maps", advisory],
        ["wx", { reason: "other" }],
      ],
    });
    await expect(enforceRevocations({ only: "maps", maxAgeMs: 0 })).resolves.toEqual({
      flagged: [],
      cleared: ["maps"],
    });
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: 0 });
  });

  it("does not take the uninstall job that asks for one removing the extension", async () => {
    activeExtensionJobIds.mockImplementation(async (options?: { exceptJobId?: string }) =>
      options?.exceptJobId === "remove-1" ? new Set() : new Set(["maps"]),
    );
    await expect(enforceRevocations({ only: "maps", exceptJobId: "remove-1" })).resolves.toEqual({
      flagged: ["maps"],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("the daily revocation check", () => {
  const registered = () =>
    registerPeriodicTask.mock.calls.at(-1)?.[0] as
      | {
          name: string;
          intervalMs: number;
          run: (context: { signal: AbortSignal }) => Promise<void>;
        }
      | undefined;
  const signal = new AbortController().signal;
  const runCheck = vi.fn(async () => undefined);

  beforeEach(() => {
    runCheck.mockReset();
    runCheck.mockResolvedValue(undefined);
  });

  it("makes no request when the check is turned off, and still enforces and reconciles", async () => {
    setting("extensions.revocationCheck", false);
    await runRevocationCheck();
    expect(readRevocations).not.toHaveBeenCalledWith({ maxAgeMs: 0 });
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: Number.POSITIVE_INFINITY });
    expect(reconcileExtensionState).toHaveBeenCalledTimes(1);
  });

  it("reads the feed, then enforces and reconciles, each on its own", async () => {
    reconcileExtensionState.mockRejectedValue(new Error("down"));
    readRevocations.mockRejectedValueOnce(new Error("unexpected"));
    await expect(runRevocationCheck()).resolves.toBeUndefined();
    expect(readRevocations).toHaveBeenNthCalledWith(1, { maxAgeMs: 0 });
    expect(readRevocations).toHaveBeenNthCalledWith(2, { maxAgeMs: Number.POSITIVE_INFINITY });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-advisory:maps", occurrenceRef: key }),
    );
    expect(reconcileExtensionState).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ source: "extension-store" }));
  });

  it("spreads the first read, keeps a day between attempts, and backs off while the feed is down", () => {
    expect(nextRevocationCheckDelayMs({ nowMs: 0, lastAttemptAtMs: null, random: () => 0 })).toBe(
      30_000,
    );
    expect(nextRevocationCheckDelayMs({ nowMs: 0, lastAttemptAtMs: null, random: () => 1 })).toBe(
      630_000,
    );
    expect(
      nextRevocationCheckDelayMs({ nowMs: 3_600_000, lastAttemptAtMs: 0, random: () => 0.5 }),
    ).toBe(82_800_000 + 1_800_000);
    expect(
      nextRevocationCheckDelayMs({ nowMs: 90_000_000, lastAttemptAtMs: 0, random: () => 0 }),
    ).toBe(30_000);
    // ten minutes after an attempt that failed: a day, not minutes
    expect(
      nextRevocationCheckDelayMs({ nowMs: 600_000, lastAttemptAtMs: 0, random: () => 0 }),
    ).toBe(85_800_000);
  });

  it("never waits more than a day and an hour, even after a time the clock has not reached", () => {
    expect(
      nextRevocationCheckDelayMs({ nowMs: 0, lastAttemptAtMs: 10 * 86_400_000, random: () => 1 }),
    ).toBe(86_400_000 + 3_600_000);
  });

  it("registers the read as a five-minute periodic task", () => {
    registerExtensionRevocationCheck({ runCheck });
    expect(registerPeriodicTask).toHaveBeenCalledWith({
      name: "extensions-revocation-check",
      intervalMs: 300_000,
      run: expect.any(Function),
    });
  });

  it("anchors the due time at the process start", () => {
    expect(
      revocationCheckDueAtMs({ startedAtMs: 1_000_000, lastAttemptAtMs: null, random: () => 0.5 }),
    ).toBe(1_330_000);
    expect(
      revocationCheckDueAtMs({ startedAtMs: 90_000_000, lastAttemptAtMs: 0, random: () => 0 }),
    ).toBe(90_030_000);
    expect(
      revocationCheckDueAtMs({ startedAtMs: 3_600_000, lastAttemptAtMs: 0, random: () => 0.5 }),
    ).toBe(88_200_000);
    expect(
      revocationCheckDueAtMs({ startedAtMs: 0, lastAttemptAtMs: 600_000, random: () => 0 }),
    ).toBe(87_000_000);
  });

  it("checks at the first tick at or after the due time, then a day later", async () => {
    let now = 0;
    feed({}, { fetchedAtMs: null, lastAttemptAtMs: null });
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0, runCheck });
    const task = registered();
    now = 29_999;
    await task?.run({ signal });
    expect(runCheck).not.toHaveBeenCalled();
    now = 30_000;
    await task?.run({ signal });
    now = 330_000;
    await task?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(1);
    now = 30_000 + 86_400_000;
    await task?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(2);
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: Number.POSITIVE_INFINITY });
  });

  it("does not run again on a tick five minutes after the second run", async () => {
    let now = 0;
    feed({}, { fetchedAtMs: null, lastAttemptAtMs: null });
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0, runCheck });
    const task = registered();
    now = 30_000;
    await task?.run({ signal });
    now = 30_000 + 86_400_000;
    await task?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(2);
    now = 30_000 + 86_400_000 + 300_000;
    await task?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(2);
  });

  it("applies browsed snapshots to installed extensions without network reads and queues no disable", async () => {
    setting("extensions.revocationCheck", false);
    let now = 0;
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0 });
    for (let browse = 1; browse <= 3; browse++) {
      now += 43_200_000;
      feed(browse === 3 ? { critical: [["maps", advisory]] } : {}, { fetchedAtMs: now });
      if (browse === 3) activeExtensionJobIds.mockResolvedValue(new Set(["maps"]));
      await registered()?.run({ signal });
    }
    activeExtensionJobIds.mockResolvedValue(new Set());
    now += 300_000;
    await registered()?.run({ signal });
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-advisory:maps", detail: running }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(readRevocations).not.toHaveBeenCalledWith({ maxAgeMs: 0 });
  });

  it("draws its jitter once per process", async () => {
    const random = vi.fn(() => 0.25);
    registerExtensionRevocationCheck({ nowMs: () => 0, random, runCheck });
    for (let tick = 0; tick < 5; tick++) {
      await registered()?.run({ signal });
    }
    expect(random).toHaveBeenCalledTimes(1);
  });

  it("does not read again after a restart while the stored copy is less than a day old", async () => {
    feed({}, { fetchedAtMs: -3_600_000, lastAttemptAtMs: null });
    let now = 0;
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0, runCheck });
    now = 30_000;
    await registered()?.run({ signal });
    expect(runCheck).not.toHaveBeenCalled();
    now = 82_800_000;
    await registered()?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(1);
  });

  it("still runs when the time of the last read cannot be determined", async () => {
    let now = 0;
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0, runCheck });
    readRevocations.mockRejectedValue(new Error("store unreadable"));
    now = 86_400_000;
    await registered()?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(1);
  });

  it("counts a failed check as a run, so the next try is a day later", async () => {
    feed({}, { fetchedAtMs: null });
    runCheck.mockRejectedValueOnce(new Error("feed down"));
    let now = 0;
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0, runCheck });
    now = 30_000;
    await expect(registered()?.run({ signal })).rejects.toThrow("feed down");
    now = 330_000;
    await registered()?.run({ signal });
    expect(runCheck).toHaveBeenCalledTimes(1);
  });

  it("asks the feed at most once a day across two days of five-minute ticks, whatever the feed answers", async () => {
    feed({}, { fetchedAtMs: null });
    const start = 1_000_000_000_000;
    let now = start;
    registerExtensionRevocationCheck({ nowMs: () => now, random: () => 0.5 });
    const task = registered();
    const runTimes: number[] = [];
    for (let elapsed = 30_000; elapsed <= 2 * 86_400_000; elapsed += 300_000) {
      const before = readRevocations.mock.calls.filter(
        ([options]) => options.maxAgeMs === 0,
      ).length;
      now = start + elapsed;
      await task?.run({ signal });
      const after = readRevocations.mock.calls.filter(([options]) => options.maxAgeMs === 0).length;
      if (after > before) runTimes.push(now);
    }
    expect(runTimes).toHaveLength(2);
    const [firstRun, secondRun] = runTimes;
    expect((secondRun ?? 0) - (firstRun ?? 0)).toBeGreaterThanOrEqual(86_400_000);
    expect(reconcileExtensionState).toHaveBeenCalledTimes(576);
  });
});
