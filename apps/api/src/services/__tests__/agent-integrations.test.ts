import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDbMock, type DbMock } from "../../test/db.js";
import type { JobContext } from "../job-runner";

const dbMock: DbMock = createDbMock();

vi.mock("../../db/index.js", () => ({ db: dbMock.db }));

vi.mock("../ops-client", () => ({
  createApiOpsClient: vi.fn(() => ({})),
  createDurableOpsKey: vi.fn(
    (namespace: string, identity: string) => `opk1_${namespace}:${identity}`,
  ),
  executeAndWait: vi.fn(),
  OpsObservationPending: class OpsObservationPending extends Error {},
}));

import { createApiOpsClient, executeAndWait } from "../ops-client";

vi.mock("../admin-job-ops", () => ({
  executeAdminJobOperation: vi.fn((_ctx, operation, _namespace, options) =>
    executeAndWait(createApiOpsClient(), operation, options.operationKey, { signal: undefined }),
  ),
}));
vi.mock("../admin-job-projection", () => ({
  readProjection: (protocol: { operations: unknown }) => protocol.operations,
}));

import { executeAdminJobOperation } from "../admin-job-ops";

const { processLogger } = vi.hoisted(() => ({
  processLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../process-logger", () => ({ processLogger }));

function jobContext(): JobContext {
  const operations = Object.fromEntries(
    ["intg-one", "intg-two"].map((id) => [
      id,
      {
        operationKey: id,
        kind: "catalogIntegration.publish",
        attempt: { apiJobId: "extension-job" },
        operation: {
          kind: "catalogIntegration.publish",
          integrationId: id,
          source: { kind: "artifact", url: ARTIFACT, sha256: SHA },
        },
      },
    ]),
  );
  return {
    jobId: "extension-job",
    payload: {},
    signal: new AbortController().signal,
    log: vi.fn(),
    setProgress: vi.fn(),
    checkpoint: vi.fn(),
    protocol: {
      operations: {
        operations,
        steps: Object.fromEntries(
          Object.keys(operations).map((key) => [key, { operationKey: key }]),
        ),
      },
    },
  };
}

let integrations: typeof import("../agent-integrations.js");
beforeAll(async () => {
  integrations = await import("../agent-integrations.js");
}, 30_000);

const executeMock = vi.mocked(executeAndWait);

const PENDING = `itx1_${"a".repeat(24)}`;
const OTHER = `itx1_${"b".repeat(24)}`;
const ARTIFACT = "https://releases.example/intg-one.tar.gz";
const SHA = "c".repeat(64);

type Entry = {
  integrationId: string;
  extensionId?: string | null;
  status?: "ok" | "needs_reinstall";
  reason?: string | null;
  files?: Array<{ path: string; sha256: string }>;
  pending?: { transactionId: string } | null;
};

function snapshot(entries: Entry[], unrecorded: string[] = []) {
  return {
    integrations: entries.map((entry) => ({
      extensionId: null,
      status: "ok",
      reason: null,
      source: null,
      files: [],
      pending: null,
      ...entry,
    })),
    unrecorded,
  };
}

interface Request {
  kind: string;
  integrationId?: string;
  outcome?: string;
  extensionId?: string;
  source?: unknown;
}

/** Answer every operation; inspections come from `snapshots` in turn. */
function agentAnswers(snapshots: Array<ReturnType<typeof snapshot>>) {
  let read = 0;
  executeMock.mockImplementation(async (_client, operation) => {
    const request = operation as Request;
    if (request.kind === "installedIntegrations.inspect") {
      const answer = snapshots[Math.min(read, snapshots.length - 1)];
      read += 1;
      return answer as never;
    }
    if (request.kind === "catalogIntegration.publish")
      return {
        integrationId: request.integrationId,
        transactionId: request.integrationId === "intg-two" ? OTHER : PENDING,
        manifestSha256: SHA,
      } as never;
    if (request.kind === "catalogIntegration.settle") {
      return {
        integrationId: request.integrationId,
        outcome: request.outcome,
        changed: true,
      } as never;
    }
    throw new Error(`unexpected ${request.kind}`);
  });
}

function requests(kind: string): Request[] {
  return executeMock.mock.calls
    .map(([, operation]) => operation as Request)
    .filter((operation) => operation.kind === kind);
}

function silentLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

afterEach(() => {
  executeMock.mockReset();
  vi.clearAllMocks();
});

describe("agent integration client", () => {
  it("returns the publish answer as given, for the caller to check after recording it", async () => {
    executeMock.mockResolvedValueOnce({
      integrationId: "intg-other",
      transactionId: PENDING,
      manifestSha256: SHA,
    } as never);

    await expect(
      integrations.publishIntegration(
        {
          integrationId: "intg-one",
          source: { kind: "artifact", url: ARTIFACT, sha256: SHA },
          extensionId: "bundle-x",
        },
        { ctx: jobContext(), operationKey: "opk1_key" },
      ),
    ).resolves.toMatchObject({ integrationId: "intg-other", transactionId: PENDING });
    expect(executeAdminJobOperation).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "extension-job" }),
      {
        kind: "catalogIntegration.publish",
        integrationId: "intg-one",
        source: { kind: "artifact", url: ARTIFACT, sha256: SHA },
        extensionId: "bundle-x",
      },
      "extension.catalog.publish",
      { operationKey: "opk1_key" },
    );
  });

  it.each([
    [
      "settle",
      () =>
        integrations.settleIntegration(
          { integrationId: "intg-one", transactionId: PENDING, outcome: "commit" },
          { ctx: jobContext(), operationKey: "opk1_key" },
        ),
      { integrationId: "intg-two", outcome: "commit", changed: true },
    ],
    [
      "remove",
      () =>
        integrations.removeIntegration(
          { integrationId: "intg-one", extensionId: "bundle-x" },
          { ctx: jobContext(), operationKey: "opk1_key" },
        ),
      { integrationId: "intg-two", removed: true },
    ],
  ])("refuses a %s answer about a different integration", async (_kind, call, answer) => {
    executeMock.mockResolvedValueOnce(answer as never);
    await expect(call()).rejects.toThrow(/different integration/);
  });

  it("refuses a settle answer with a different outcome", async () => {
    executeMock.mockResolvedValueOnce({
      integrationId: "intg-one",
      outcome: "rollback",
      changed: true,
    } as never);
    await expect(
      integrations.settleIntegration(
        { integrationId: "intg-one", transactionId: PENDING, outcome: "commit" },
        { ctx: jobContext(), operationKey: "opk1_key" },
      ),
    ).rejects.toThrow(/different integration change/);
  });
});

describe("recoverAgentIntegrations", () => {
  it("keeps contextless startup recovery observation-only", async () => {
    agentAnswers([
      snapshot([{ integrationId: "intg-one", pending: { transactionId: PENDING } }], ["intg-old"]),
    ]);
    const log = silentLog();
    const outcome = await integrations.recoverAgentIntegrations({ log });
    expect(requests("catalogIntegration.settle")).toEqual([]);
    expect(outcome.committed).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("original administrative job"));
  });

  it("refuses to settle another job's pending publication", async () => {
    agentAnswers([snapshot([{ integrationId: "intg-one", pending: { transactionId: PENDING } }])]);
    const ctx = jobContext();
    ctx.jobId = "another-job";
    await expect(
      integrations.recoverAgentIntegrations({ ctx, log: silentLog() }),
    ).rejects.toThrow();
    expect(requests("catalogIntegration.settle")).toEqual([]);
  });

  it("commits a pending transaction the row records and rolls back any other", async () => {
    agentAnswers([
      snapshot([
        { integrationId: "intg-one", extensionId: "bundle-x", pending: { transactionId: PENDING } },
        { integrationId: "intg-two", extensionId: "bundle-x", pending: { transactionId: OTHER } },
      ]),
    ]);
    dbMock.queueSelect([{ lastTransactionId: PENDING }]);
    // The row still records an earlier install of the second integration.
    dbMock.queueSelect([{ lastTransactionId: `itx1_${"f".repeat(24)}` }]);
    dbMock.queueSelect([]);

    const outcome = await integrations.recoverAgentIntegrations({
      ctx: jobContext(),
      log: silentLog(),
    });

    expect(requests("catalogIntegration.settle")).toEqual([
      {
        kind: "catalogIntegration.settle",
        integrationId: "intg-one",
        transactionId: PENDING,
        outcome: "commit",
      },
      {
        kind: "catalogIntegration.settle",
        integrationId: "intg-two",
        transactionId: OTHER,
        outcome: "rollback",
      },
    ]);
    expect(outcome).toMatchObject({ committed: ["intg-one"], rolledBack: ["intg-two"] });
  });

  it("rolls back a pending transaction without a row (an interrupted fresh install)", async () => {
    agentAnswers([
      snapshot([{ integrationId: "intg-one", pending: { transactionId: PENDING } }]),
      snapshot([]),
    ]);
    dbMock.queueSelect([]);
    dbMock.queueSelect([]);

    const outcome = await integrations.recoverAgentIntegrations({
      ctx: jobContext(),
      log: silentLog(),
    });

    expect(requests("catalogIntegration.settle").map((request) => request.outcome)).toEqual([
      "rollback",
    ]);
    // The report reads what the rollback left.
    expect(requests("installedIntegrations.inspect")).toHaveLength(2);
    expect(outcome.rolledBack).toEqual(["intg-one"]);
  });

  it("settles transactions and changes nothing else", async () => {
    agentAnswers([
      snapshot([{ integrationId: "intg-one", pending: { transactionId: PENDING } }], ["intg-old"]),
    ]);
    dbMock.queueSelect([{ lastTransactionId: PENDING }]);
    dbMock.queueSelect([
      { id: "intg-one", installationKind: "catalog" },
      { id: "intg-old", installationKind: null },
    ]);

    await integrations.recoverAgentIntegrations({ ctx: jobContext(), log: silentLog() });

    const kinds = executeMock.mock.calls.map(([, operation]) => (operation as Request).kind);
    expect(kinds).toEqual([
      "installedIntegrations.inspect",
      "catalogIntegration.publish",
      "catalogIntegration.settle",
    ]);
  });

  it("reports rows the agent does not record, except a standalone installation's", async () => {
    agentAnswers([
      snapshot([{ integrationId: "intg-ok", extensionId: "bundle-y" }], ["intg-one", "local-only"]),
    ]);
    dbMock.queueSelect([
      { id: "intg-ok", installationKind: "catalog" },
      { id: "intg-one", installationKind: "catalog" },
      // No directory and no record in the agent's store.
      { id: "intg-gone", installationKind: "catalog" },
      // Installed outside the agent's store by a standalone installation.
      { id: "local-only", installationKind: "standalone" },
      { id: "local-elsewhere", installationKind: "standalone" },
    ]);
    const log = silentLog();

    const outcome = await integrations.recoverAgentIntegrations({ ctx: jobContext(), log });

    expect(outcome).toEqual({ committed: [], rolledBack: [] });
    expect(log.warn.mock.calls.map(([message]) => message)).toEqual([
      'Integration "intg-one" is not recorded by the operations agent; it is not loaded until it is reinstalled',
      'Integration "intg-gone" is not recorded by the operations agent; it is not loaded until it is reinstalled',
    ]);
    expect(requests("installedIntegrations.inspect")).toHaveLength(1);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it("reports unrecorded directories no row names", async () => {
    agentAnswers([snapshot([], ["stray"])]);
    dbMock.queueSelect([]);
    const log = silentLog();

    await integrations.recoverAgentIntegrations({ ctx: jobContext(), log });

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("custom_integrations/stray"));
  });

  it("reports nothing the agent records, whatever its status", async () => {
    agentAnswers([
      snapshot([
        { integrationId: "intg-one", status: "needs_reinstall", reason: "manifest changed" },
      ]),
    ]);
    dbMock.queueSelect([{ id: "intg-one", installationKind: "catalog" }]);
    const log = silentLog();

    const outcome = await integrations.recoverAgentIntegrations({ ctx: jobContext(), log });

    expect(outcome).toEqual({ committed: [], rolledBack: [] });
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("readLoadableIntegrations", () => {
  const previousUrl = process.env.OPS_AGENT_URL;
  afterEach(() => {
    vi.useRealTimers();
    if (previousUrl === undefined) delete process.env.OPS_AGENT_URL;
    else process.env.OPS_AGENT_URL = previousUrl;
  });

  it("returns null without an operations agent, so the directory is scanned", async () => {
    delete process.env.OPS_AGENT_URL;
    await expect(integrations.readLoadableIntegrations()).resolves.toBeNull();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("offers only the integrations the agent reports intact", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8080";
    const warn = vi.spyOn(processLogger, "warn").mockImplementation(() => {});
    const files = [{ path: "manifest.json", sha256: SHA }];
    agentAnswers([
      snapshot(
        [
          { integrationId: "intg-one", files, extensionId: "weather-package" },
          { integrationId: "intg-two", status: "needs_reinstall", reason: "manifest changed" },
        ],
        ["stray"],
      ),
    ]);

    await expect(integrations.readLoadableIntegrations()).resolves.toEqual([
      { integrationId: "intg-one", files, extensionId: "weather-package" },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: "intg-two" }),
      expect.stringContaining("manifest changed"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: "stray" }),
      expect.stringContaining("did not install it"),
    );
    warn.mockRestore();
  });

  it("keeps the last reported list while the agent is unreachable and retries after a minute", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8080";
    vi.useFakeTimers();
    const warn = vi.spyOn(processLogger, "warn").mockImplementation(() => {});
    const files = [{ path: "manifest.json", sha256: SHA }];
    agentAnswers([snapshot([{ integrationId: "intg-one", files }])]);
    await integrations.readLoadableIntegrations();
    executeMock.mockRejectedValueOnce(new Error("connection refused"));
    const onChange = vi.fn();

    await expect(integrations.readLoadableIntegrations({ onChange })).resolves.toEqual([
      {
        integrationId: "intg-one",
        files: [{ path: "manifest.json", sha256: SHA }],
        extensionId: null,
      },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("loaded as last reported"),
    );

    agentAnswers([snapshot([{ integrationId: "intg-three" }])]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
