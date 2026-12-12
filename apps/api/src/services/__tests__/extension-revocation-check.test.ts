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
vi.mock("../extension-policy", () => ({
  readExtensionPolicy: async () => ({
    catalogSource: "latest",
    revocationCheck: settings.get("extensions.revocationCheck") ?? true,
    remoteDisable: settings.get("extensions.remoteDisable") ?? true,
    prereleaseOptIn: [],
  }),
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

describe("enforcing the revocation feed on installed copies", () => {
  it("disables an installed extension the feed marks critical", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: true }]);
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: ["maps"],
      flagged: ["maps"],
      cleared: [],
    });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, reason: "advisory", advisoryKey: key },
      null,
    );
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "extension-advisory:maps",
        code: "extension-advisory",
        params: { name: "Maps" },
        severity: "critical",
        title: "Security advisory for Maps",
        detail: "credential theft Affects version 1.2.0 and earlier; update to a later version.",
        occurrenceRef: key,
      }),
    );
  });

  it("only reports it when remote disable is turned off", async () => {
    setting("extensions.remoteDisable", false);
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: [], flagged: ["maps"] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "extension-advisory:maps",
        severity: "critical",
        detail: expect.stringContaining("Automatic disabling is turned off"),
        occurrenceRef: key,
      }),
    );
  });

  it("does not disable again after the administrator re-enabled it", async () => {
    acks.set("maps", new Set([key]));
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "extension-advisory:maps",
        severity: "warning",
        detail: expect.stringMatching(/ Re-enabled by an administrator\.$/),
        occurrenceRef: `reenabled:${key}`,
      }),
    );
  });

  it("disables again when the advisory is widened after the acknowledgement", async () => {
    acks.set("maps", new Set([key]));
    feed({ critical: [["maps", { reason: "credential theft" }]] });
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: ["maps"] });
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        detail: "credential theft Affects every version.",
        occurrenceRef: advisoryKey("critical", "maps", { reason: "credential theft" }),
      }),
    );
  });

  it("disables again when the advisory's reason is edited after the acknowledgement", async () => {
    acks.set("maps", new Set([key]));
    feed({ critical: [["maps", { ...advisory, reason: "credential theft and more" }]] });
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: ["maps"] });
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
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringMatching(/still loaded/),
      }),
    );
  });

  it("raises the item but queues no job for an extension that is already disabled", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: false }]);
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: ["maps"],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "extension-advisory:maps",
        severity: "critical",
        detail:
          "credential theft Affects version 1.2.0 and earlier; update to a later version. The extension is disabled.",
        occurrenceRef: key,
      }),
    );
  });

  it("does not say a disabled extension keeps running when remote disable is turned off", async () => {
    setting("extensions.remoteDisable", false);
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: false }]);
    await enforceRevocations();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        detail:
          "credential theft Affects version 1.2.0 and earlier; update to a later version. The extension is disabled.",
        occurrenceRef: key,
      }),
    );
  });

  it("says an acknowledged advisory's extension is disabled once an administrator disabled it again", async () => {
    acks.set("maps", new Set([key]));
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.0", enabled: false }]);
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "extension-advisory:maps",
        severity: "warning",
        detail:
          "credential theft Affects version 1.2.0 and earlier; update to a later version. An administrator acknowledged this advisory; the extension is disabled.",
        occurrenceRef: `reenabled:${key}`,
      }),
    );
  });

  it("shows a bounded reason without control characters and keeps the key of the feed's own text", async () => {
    const reason = `stolen\u0007 keys\u001b[31m\n${"x".repeat(5000)}`;
    feed({ critical: [["maps", { reason }]], removed: [["maps", reason]] });
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: ["maps"] });
    const originalKey = advisoryKey("critical", "maps", { reason });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, reason: "advisory", advisoryKey: originalKey },
      null,
    );
    const details = raiseAttention.mock.calls.map(([item]) => item as Record<string, string>);
    expect(details.map((item) => item.occurrenceRef)).toEqual([
      advisoryKey("removed", "maps", { reason }),
      originalKey,
    ]);
    for (const item of details) {
      expect(item.detail?.startsWith("stolen keys [31m xxx")).toBe(true);
      expect(item.detail?.length).toBeLessThanOrEqual(600);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the test is about control characters
      expect(item.detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });

  it("leaves a version above the bound alone and clears its items", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "1.2.1", enabled: true }]);
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: [],
      cleared: ["maps"],
    });
    expect(resolveAttention).toHaveBeenCalledWith("extension-advisory:maps");
    expect(resolveAttention).toHaveBeenCalledWith("extension-withdrawn:maps");
  });

  it("raises an item for a withdrawn extension and changes nothing else", async () => {
    feed({ removed: [["maps", "abandoned"]] });
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: ["maps"],
      cleared: [],
    });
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
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: [],
      cleared: ["maps"],
    });
    expect(getCatalogCached).not.toHaveBeenCalled();
  });

  it("counts an installed version that is not a semantic version as covered", async () => {
    installed([{ id: "maps", name: "Maps", installedVersion: "nightly", enabled: true }]);
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toMatchObject({ disabled: ["maps"] });
  });

  it("raises items but queues no disable while another job of the extension is active", async () => {
    activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
      options?.types?.includes("extension.install") ? new Set(["maps"]) : new Set(),
    );
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: ["maps"],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-advisory:maps", occurrenceRef: key }),
    );
  });

  it("skips raising items and queuing a disable while an uninstall of the extension is active", async () => {
    activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
      options?.types?.includes("extension.remove") ? new Set(["maps"]) : new Set(),
    );
    feed({ critical: [["maps", advisory]] });
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: [],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(resolveAttention).not.toHaveBeenCalled();
  });

  it("changes nothing and clears no attention items when the revocation snapshot is unverified", async () => {
    feed({}, { unverified: true, stale: true, fetchedAtMs: null });
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: [],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(resolveAttention).not.toHaveBeenCalled();
  });

  it("raises its item but queues no second job while a disable of the extension is queued", async () => {
    activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
      options?.types?.includes("extension.disable") ? new Set(["maps"]) : new Set(),
    );
    await expect(enforceRevocations()).resolves.toEqual({
      disabled: [],
      flagged: ["maps"],
      cleared: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-advisory:maps", occurrenceRef: key }),
    );
  });

  it("keeps earlier denials in force while the feed cannot be read", async () => {
    feed({ critical: [["maps", advisory]] }, { stale: true });
    await expect(enforceRevocations({ maxAgeMs: 0 })).resolves.toMatchObject({
      disabled: ["maps"],
    });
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
      disabled: [],
      flagged: [],
      cleared: ["maps"],
    });
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: 0 });
  });

  it("does not count the install job that asks as a job that holds the extension", async () => {
    activeExtensionJobIds.mockImplementation(async (options?: { exceptJobId?: string }) =>
      options?.exceptJobId === "install-1" ? new Set() : new Set(["maps"]),
    );
    await expect(
      enforceRevocations({ only: "maps", maxAgeMs: 0, exceptJobId: "install-1" }),
    ).resolves.toMatchObject({ disabled: ["maps"] });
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
    expect(enqueue).toHaveBeenCalledTimes(1);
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

  it("applies browsed snapshots to installed extensions and retries held jobs without network reads", async () => {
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
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      expect.objectContaining({ id: "maps" }),
      null,
    );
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
