import { createControlRootOperationKey, parseControlRootOperationKey } from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  lastReportedUpdateId: string | null;
  resolveOperationKey: string | null;
}
interface AgentCall {
  kind: string;
  operationKey: string;
  requestedDeadlineAt?: number;
  parentAssertion?: string;
  retainedKey: string | null;
}
interface Admission {
  execution: "async";
  version: 1;
  kind: "release.resolve";
  operationId: string;
  operationKey: string;
  state: "queued";
  admittedAt: string;
  deadlineAt: string;
  fingerprint: string;
}

const store = vi.hoisted(() => ({
  row: null as Row | null,
  writes: [] as Partial<Row>[],
  activeJobs: new Set<string>(),
}));
const settings = vi.hoisted(() => new Map<string, unknown>());
const agent = vi.hoisted(() => ({
  calls: [] as AgentCall[],
  lookups: [] as string[],
  known: new Map<string, Admission>(),
  resolveError: null as Error | null,
  statusError: null as Error | null,
}));
const logged = vi.hoisted(() => vi.fn());
const registerPeriodicTask = vi.hoisted(() => vi.fn());

const emptyRow: Row = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastReportedUpdateId: null,
  resolveOperationKey: null,
};

function admissionFor(operationKey: string): Admission {
  return {
    execution: "async",
    version: 1,
    kind: "release.resolve",
    operationId: `job1_${"a".repeat(24)}`,
    operationKey,
    state: "queued",
    admittedAt: new Date().toISOString(),
    deadlineAt: new Date(parseControlRootOperationKey(operationKey).notAfter).toISOString(),
    fingerprint: "f".repeat(64),
  };
}

vi.mock("../update-check-store", () => ({
  readUpdateCheck: async () => store.row,
  writeUpdateCheck: async (fields: Partial<Row>) => {
    store.writes.push(fields);
    store.row = { ...emptyRow, ...store.row, ...fields };
  },
  activeJobOfTypes: async (types: readonly string[]) =>
    types.some((type) => store.activeJobs.has(type)),
}));
vi.mock("../settings", () => ({
  resolveSetting: async (key: string) => settings.get(key) ?? true,
}));
vi.mock("../app-logger.js", () => ({ appLogger: { add: logged } }));
vi.mock("../scheduler", () => ({ registerPeriodicTask }));
vi.mock("../ops-client", async (original) => {
  const actual = await original<typeof import("../ops-client")>();
  const { OpsClientError } = await import("@openmapx/core/ops");
  const client = {
    async execute(
      operation: { kind: string },
      options: {
        operationKey: string;
        execution?: { requestedDeadlineAt: number };
        parentAssertion?: string;
      },
    ) {
      agent.calls.push({
        kind: operation.kind,
        operationKey: options.operationKey,
        requestedDeadlineAt: options.execution?.requestedDeadlineAt,
        parentAssertion: options.parentAssertion,
        retainedKey: store.row?.resolveOperationKey ?? null,
      });
      if (operation.kind === "release.status") {
        if (agent.statusError) throw agent.statusError;
        return {
          execution: "sync",
          kind: operation.kind,
          value: { update: null, progress: null, open: false },
        };
      }
      if (operation.kind === "release.inspect")
        return {
          execution: "sync",
          kind: operation.kind,
          value: { configuredSelector: "stable", availableReleaseId: "release-2" },
        };
      if (agent.resolveError) throw agent.resolveError;
      const admission = admissionFor(options.operationKey);
      agent.known.set(options.operationKey, admission);
      return admission;
    },
    async status(_kind: string, operationId: string) {
      const admission = [...agent.known.values()].find((a) => a.operationId === operationId);
      if (!admission) throw new OpsClientError("not_found", 404);
      const { execution: _execution, ...rest } = admission;
      return { ...rest, state: "succeeded", result: { releaseId: "release-2" } };
    },
    async lookup(_operation: { kind: string }, operationKey: string) {
      agent.lookups.push(operationKey);
      const admission = agent.known.get(operationKey);
      if (!admission) throw new OpsClientError("not_found", 404);
      const { execution: _execution, ...rest } = admission;
      return rest;
    },
    async events() {
      throw new Error("not used");
    },
    async cancel() {
      throw new Error("not used");
    },
  };
  return { ...actual, createApiOpsClient: () => client };
});

const { createDurableOpsKey } = await import("../ops-client");
const { nextUpdateCheckAt, registerUpdateCheck, runUpdateCheck } = await import("../update-check");

const start = new Date("2026-12-08T10:00:00.000Z");
const signal = new AbortController().signal;
const hoursAgo = (hours: number) => new Date(start.getTime() - hours * 3_600_000);
const daysAgo = (days: number) => hoursAgo(days * 24);
const earlier = daysAgo(3);

function row(fields: Partial<Row> = {}): Row {
  return { ...emptyRow, ...fields };
}
/** A check is due: the last attempt is days old and the start spread has passed. */
function due(): void {
  store.row = row({ lastAttemptAt: daysAgo(2), lastSuccessAt: earlier });
  vi.setSystemTime(start.getTime() + 11 * 60_000);
}
function agentCalls(): AgentCall[] {
  return agent.calls;
}
function agentCall(kind: string): AgentCall | undefined {
  return agent.calls.find((call) => call.kind === kind);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  store.row = null;
  store.writes = [];
  store.activeJobs.clear();
  settings.clear();
  agent.calls = [];
  agent.lookups = [];
  agent.known.clear();
  agent.resolveError = null;
  agent.statusError = null;
  logged.mockReset();
  registerPeriodicTask.mockReset();
  registerUpdateCheck();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("when an update check is due", () => {
  it("checks 30 s to 10.5 min after start when the last attempt is a day old", () => {
    expect(nextUpdateCheckAt(null, start, 0).getTime()).toBe(start.getTime() + 30_000);
    expect(nextUpdateCheckAt(daysAgo(2), start, 1).getTime()).toBe(start.getTime() + 630_000);
  });

  it("checks a day after the last attempt plus up to an hour", () => {
    expect(nextUpdateCheckAt(hoursAgo(1), start, 0.5).getTime()).toBe(
      hoursAgo(1).getTime() + 86_400_000 + 1_800_000,
    );
  });

  it("does not move the due time between runs of one process", async () => {
    vi.resetModules();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const fresh = await import("../update-check");
    fresh.registerUpdateCheck();
    store.row = row({ lastAttemptAt: hoursAgo(1) });
    await fresh.runUpdateCheck({ signal });
    vi.setSystemTime(start.getTime() + 300_000);
    await fresh.runUpdateCheck({ signal });
    expect(random).toHaveBeenCalledTimes(1);
    expect(agentCall("release.resolve")).toBeUndefined();
  });

  it("treats a last attempt the clock has not reached as unknown", async () => {
    store.row = row({ lastAttemptAt: new Date(start.getTime() + 365 * 86_400_000) });
    vi.setSystemTime(start.getTime() + 11 * 60_000);
    await runUpdateCheck({ signal });
    expect(agentCall("release.resolve")).toBeDefined();
  });

  it("registers on the periodic task runner every five minutes", () => {
    expect(registerPeriodicTask).toHaveBeenCalledWith({
      name: "updates-check",
      intervalMs: 300_000,
      run: runUpdateCheck,
    });
  });
});

describe("a run of the update check", () => {
  it("skips while a host-mutating or backup job is active, and reads release.status every run", async () => {
    due();
    store.activeJobs.add("backup.schedule.run");
    await runUpdateCheck({ signal });
    expect(agentCalls().map((c) => c.kind)).toEqual(["release.status"]);
    store.activeJobs.clear();
    store.activeJobs.add("system.converge");
    await runUpdateCheck({ signal });
    expect(agentCalls().map((c) => c.kind)).toEqual(["release.status", "release.status"]);
    expect(store.writes).toEqual([]);
  });

  it("resolves under its own control root and inspects with a key per day", async () => {
    due();
    await runUpdateCheck({ signal });
    const resolve = agentCall("release.resolve");
    const inspect = agentCall("release.inspect");
    expect(resolve?.parentAssertion).toBeUndefined();
    expect(resolve?.requestedDeadlineAt).toBe(Date.now() + 120_000);
    expect(parseControlRootOperationKey(resolve?.operationKey ?? "").notAfter).toBe(
      resolve?.requestedDeadlineAt,
    );
    expect(inspect?.operationKey).toBe(createDurableOpsKey("updates-check.inspect", "2026-12-08"));
    expect(inspect?.operationKey).not.toBe(resolve?.operationKey);
    expect(agentCalls().map((c) => c.kind)).toEqual([
      "release.status",
      "release.resolve",
      "release.inspect",
    ]);
  });

  it("retains the resolve key before sending it and records the success", async () => {
    due();
    await runUpdateCheck({ signal });
    const resolve = agentCall("release.resolve");
    expect(resolve?.retainedKey).toBe(resolve?.operationKey);
    expect(store.writes[0]).toEqual({
      lastAttemptAt: new Date(),
      resolveOperationKey: resolve?.operationKey,
    });
    expect(store.row).toMatchObject({
      lastAttemptAt: new Date(),
      lastSuccessAt: new Date(),
      lastError: null,
      resolveOperationKey: null,
    });
  });

  it("looks up a resolve a restart left in flight and sends nothing new", async () => {
    const notAfter = start.getTime() + 60_000;
    const inFlight = createControlRootOperationKey({ notAfter, nonce: new Uint8Array(16) });
    agent.known.set(inFlight, admissionFor(inFlight));
    store.row = row({
      lastAttemptAt: hoursAgo(0.01),
      lastSuccessAt: earlier,
      resolveOperationKey: inFlight,
    });
    await runUpdateCheck({ signal });
    expect(agent.lookups).toEqual([inFlight]);
    expect(agentCall("release.resolve")).toBeUndefined();
    expect(agentCalls().map((c) => c.kind)).toEqual(["release.status", "release.inspect"]);
    expect(store.row).toMatchObject({
      lastAttemptAt: hoursAgo(0.01),
      lastSuccessAt: new Date(),
      resolveOperationKey: null,
    });
  });

  it("keeps the key of a resolve whose observation was cut off", async () => {
    due();
    const stopped = new AbortController();
    stopped.abort();
    await runUpdateCheck({ signal: stopped.signal });
    expect(store.row?.resolveOperationKey).toMatch(/^opk1_t1_/);
    expect(store.row?.lastError).toBeNull();
  });

  it("gives up a retained key once its deadline and settlement have passed", async () => {
    const notAfter = start.getTime() - 31_000;
    const expired = createControlRootOperationKey({ notAfter, nonce: new Uint8Array(16) });
    store.row = row({ lastAttemptAt: hoursAgo(1), resolveOperationKey: expired });
    const stopped = new AbortController();
    stopped.abort();
    await runUpdateCheck({ signal: stopped.signal });
    expect(store.row).toMatchObject({
      resolveOperationKey: null,
      lastError: "The release registry request did not end before its deadline",
    });
  });

  it("writes last_error and keeps last_success_at on failure", async () => {
    due();
    agent.resolveError = new Error("registry unreachable");
    await runUpdateCheck({ signal });
    expect(store.row).toMatchObject({
      lastError: "registry unreachable",
      lastSuccessAt: earlier,
      lastAttemptAt: new Date(),
      resolveOperationKey: null,
    });
    expect(agentCall("release.inspect")).toBeUndefined();
  });

  it("bounds the recorded error to 1000 characters", async () => {
    due();
    agent.resolveError = new Error("x".repeat(5000));
    await runUpdateCheck({ signal });
    expect(store.row?.lastError).toHaveLength(1000);
  });

  it("makes no registry request with the setting off", async () => {
    due();
    settings.set("updates.automaticCheck", false);
    await runUpdateCheck({ signal });
    expect(agentCall("release.resolve")).toBeUndefined();
    expect(agentCalls().map((c) => c.kind)).toEqual(["release.status"]);
  });

  it("records an unreadable update status once, and still checks", async () => {
    due();
    agent.statusError = new Error("recovery_required");
    await runUpdateCheck({ signal });
    await runUpdateCheck({ signal });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[0]).toMatchObject({
      level: "warn",
      source: "updates",
      message: "The operations agent did not report whether an update is open",
    });
    expect(agentCall("release.resolve")).toBeDefined();
  });
});
