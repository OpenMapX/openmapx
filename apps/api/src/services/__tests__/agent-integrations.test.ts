import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDbMock, type DbMock } from "../../test/db.js";
import type { JobContext } from "../job-runner";

const inventory = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@openmapx/core/server")>();
  return {
    ...original,
    services: { ...original.services, installedIntegrationInventory: inventory },
  };
});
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
  inventory.mockReset().mockImplementation(() => snapshots[Math.min(read++, snapshots.length - 1)]);
  executeMock.mockImplementation(async (_client, operation) => {
    const request = operation as Request;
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
    expect(inventory).toHaveBeenCalledTimes(2);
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
    expect(kinds).toEqual(["catalogIntegration.publish", "catalogIntegration.settle"]);
  });

  it("reports every database row missing from the installed store", async () => {
    agentAnswers([
      snapshot([{ integrationId: "intg-ok", extensionId: "bundle-y" }], ["intg-one", "local-only"]),
    ]);
    dbMock.queueSelect([
      { id: "intg-ok", installationKind: "catalog" },
      { id: "intg-one", installationKind: "catalog" },
      // No directory and no record in the agent's store.
      { id: "intg-gone", installationKind: "catalog" },
      // Even inconsistent old rows cannot stand in for an agent record.
      { id: "local-only", installationKind: "standalone" },
      { id: "local-elsewhere", installationKind: "standalone" },
    ]);
    const log = silentLog();

    const outcome = await integrations.recoverAgentIntegrations({ ctx: jobContext(), log });

    expect(outcome).toEqual({ committed: [], rolledBack: [] });
    expect(log.warn.mock.calls.map(([message]) => message)).toEqual([
      'Integration "intg-one" is not recorded by the operations agent; it is not loaded until it is reinstalled',
      'Integration "intg-gone" is not recorded by the operations agent; it is not loaded until it is reinstalled',
      'Integration "local-only" is not recorded by the operations agent; it is not loaded until it is reinstalled',
      'Integration "local-elsewhere" is not recorded by the operations agent; it is not loaded until it is reinstalled',
    ]);
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(executeMock).not.toHaveBeenCalled();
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

describe("installedIntegrationTrust", () => {
  const checkoutInfra = "/srv/checkout/infra/docker";

  it("matches the API's one read-only mount of the agent's records directory", () => {
    const manifest = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "..", "..", "..", "services", "api", "service.json"),
        "utf8",
      ),
    ) as {
      bindMounts: Array<{ source: string; target: string; readOnly?: boolean; optional?: boolean }>;
    };
    const target = integrations.DEPLOYED_INTEGRATION_RECORDS_DIR;
    const records = manifest.bindMounts.filter(
      (mount) => mount.source === "@infra:state/ops-agent/integrations",
    );
    // A fixed target, mounted always and read-only.
    expect(records).toEqual([
      { source: "@infra:state/ops-agent/integrations", target, readOnly: true },
    ]);
    // Only the two stores, records and the non-secret selection projection.
    expect(
      manifest.bindMounts
        .filter((mount) => mount.source.startsWith("@infra:state/"))
        .map((mount) => mount.source)
        .sort(),
    ).toEqual([
      "@infra:state/api/selection",
      "@infra:state/ops-agent/community",
      "@infra:state/ops-agent/custom-integrations",
      "@infra:state/ops-agent/extensions",
      "@infra:state/ops-agent/integrations",
    ]);
  });

  it("reads the fixed records mount in a deployed API, with or without an agent URL", () => {
    for (const env of [
      { NODE_ENV: "production" },
      { NODE_ENV: "production", OPS_AGENT_URL: "http://openmapx-ops-agent:4300" },
      // A path override moves where files are read, never where trust comes from.
      { NODE_ENV: "production", OPENMAPX_CUSTOM_INTEGRATIONS_DIR: "/tmp/elsewhere" },
    ]) {
      expect(integrations.installedIntegrationTrust(env, checkoutInfra)).toEqual({
        kind: "records",
        directory: integrations.DEPLOYED_INTEGRATION_RECORDS_DIR,
      });
    }
  });

  it("refuses the checkout opt-in in a deployed API", () => {
    const error = vi.spyOn(processLogger, "error").mockImplementation(() => {});
    expect(
      integrations.installedIntegrationTrust(
        { NODE_ENV: "production", [integrations.TRUST_CHECKOUT_INTEGRATIONS_ENV]: "1" },
        checkoutInfra,
      ),
    ).toEqual({ kind: "records", directory: integrations.DEPLOYED_INTEGRATION_RECORDS_DIR });
    expect(error).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(integrations.TRUST_CHECKOUT_INTEGRATIONS_ENV),
    );
    error.mockRestore();
  });

  it("verifies against the checkout's records in development unless the checkout is trusted explicitly", () => {
    // No agent URL is not an opt-in.
    expect(
      integrations.installedIntegrationTrust({ NODE_ENV: "development" }, checkoutInfra),
    ).toEqual({ kind: "development", infraDir: checkoutInfra });
    expect(integrations.installedIntegrationTrust({}, checkoutInfra)).toEqual({
      kind: "development",
      infraDir: checkoutInfra,
    });
    expect(
      integrations.installedIntegrationTrust(
        { NODE_ENV: "development", [integrations.TRUST_CHECKOUT_INTEGRATIONS_ENV]: "true" },
        checkoutInfra,
      ),
    ).toEqual({ kind: "development", infraDir: checkoutInfra });
    expect(
      integrations.installedIntegrationTrust(
        { NODE_ENV: "development", [integrations.TRUST_CHECKOUT_INTEGRATIONS_ENV]: "1" },
        checkoutInfra,
      ),
    ).toEqual({ kind: "checkout" });
  });
});

describe("readLoadableIntegrations", () => {
  const previousUrl = process.env.OPS_AGENT_URL;
  const MANIFEST_SHA = "d".repeat(64);
  const NEXT_SHA = "e".repeat(64);
  const files = [{ path: "manifest.json", sha256: MANIFEST_SHA }];
  const nextFiles = [{ path: "manifest.json", sha256: NEXT_SHA }];
  let infraDir: string;
  let recordsDir: string;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  function installation(overrides: Record<string, unknown> = {}) {
    return {
      extensionId: null,
      status: "ok",
      reason: null,
      source: { kind: "upload", sha256: SHA },
      files,
      ...overrides,
    };
  }

  function writeRecord(integrationId: string, record: unknown, name = `${integrationId}.json`) {
    const path = join(recordsDir, name);
    writeFileSync(path, typeof record === "string" ? record : JSON.stringify(record), {
      mode: 0o600,
    });
    chmodSync(path, 0o600);
  }

  function record(integrationId: string, overrides: Record<string, unknown> = {}) {
    return { version: 1, integrationId, ...installation(), pending: null, ...overrides };
  }

  const read = () =>
    integrations.readLoadableIntegrations({ kind: "records", directory: recordsDir });

  beforeEach(() => {
    infraDir = mkdtempSync(join(tmpdir(), "omx-integration-records-"));
    recordsDir = join(infraDir, "state", "ops-agent", "integrations");
    mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
    chmodSync(recordsDir, 0o700);
    delete process.env.OPS_AGENT_URL;
    warn = vi.spyOn(processLogger, "warn").mockImplementation(() => {});
    error = vi.spyOn(processLogger, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
    rmSync(infraDir, { recursive: true, force: true });
    if (previousUrl === undefined) delete process.env.OPS_AGENT_URL;
    else process.env.OPS_AGENT_URL = previousUrl;
  });

  it("scans the directory only for an explicitly trusted checkout", async () => {
    await expect(integrations.readLoadableIntegrations({ kind: "checkout" })).resolves.toBeNull();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("allows an empty development checkout without trusting unrecorded integrations", async () => {
    rmSync(recordsDir, { recursive: true });
    const trust = integrations.installedIntegrationTrust({ NODE_ENV: "development" }, infraDir);
    await expect(integrations.readLoadableIntegrations(trust)).resolves.toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("offers the recorded integrations on a cold start without an operations agent", async () => {
    writeRecord("intg-one", record("intg-one", { extensionId: "weather-package" }));
    writeRecord("intg-two", record("intg-two"));

    await expect(read()).resolves.toEqual([
      { integrationId: "intg-one", extensionId: "weather-package", files },
      { integrationId: "intg-two", extensionId: null, files },
    ]);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("does not offer an integration the agent marked for reinstallation", async () => {
    writeRecord(
      "intg-one",
      record("intg-one", {
        status: "needs_reinstall",
        reason: "manifest changed",
        source: null,
        files: [],
      }),
    );

    await expect(read()).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: "intg-one" }),
      expect.stringContaining("manifest changed"),
    );
  });

  it.each([
    ["malformed JSON", "{"],
    ["an unsupported version", JSON.stringify({ ...record("intg-one"), version: 2 })],
    ["another integration's id", JSON.stringify(record("intg-two"))],
    [
      "a digest that is not SHA-256",
      JSON.stringify(record("intg-one", { files: [{ path: "manifest.json", sha256: "x" }] })),
    ],
  ])("does not offer a record with %s", async (_label, contents) => {
    writeRecord("intg-one", contents);
    writeRecord("intg-two", record("intg-two"));
    const loadable = await read();
    expect((loadable ?? []).map((entry) => entry.integrationId)).toEqual(["intg-two"]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: "intg-one" }),
      expect.stringContaining("record"),
    );
  });

  it("does not offer a record another user wrote or others may change", async () => {
    writeRecord("intg-one", record("intg-one"));
    chmodSync(join(recordsDir, "intg-one.json"), 0o666);
    await expect(read()).resolves.toEqual([]);
  });

  it("offers nothing when the records directory is missing", async () => {
    rmSync(recordsDir, { recursive: true });
    await expect(read()).resolves.toEqual([]);
    expect(error).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("no installed integration is loaded"),
    );
  });

  it.each([
    ["is reachable by others", () => chmodSync(recordsDir, 0o755)],
    [
      "is a link",
      () => {
        const real = join(infraDir, "elsewhere");
        renameSync(recordsDir, real);
        symlinkSync(real, recordsDir);
      },
    ],
  ])("offers nothing when the records directory %s", async (_label, change) => {
    writeRecord("intg-one", record("intg-one"));
    change();
    await expect(read()).resolves.toEqual([]);
    expect(error).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("no installed integration is loaded"),
    );
  });

  it("offers nothing when the records belong to another user", async () => {
    writeRecord("intg-one", record("intg-one"));
    await expect(
      integrations.readLoadableIntegrations(
        { kind: "records", directory: recordsDir },
        { uid: (process.geteuid?.() ?? 0) + 1 },
      ),
    ).resolves.toEqual([]);
  });

  it("stops offering a removed integration on the next read, with no cached list", async () => {
    writeRecord("intg-one", record("intg-one"));
    await expect(read()).resolves.toHaveLength(1);
    rmSync(join(recordsDir, "intg-one.json"));
    await expect(read()).resolves.toEqual([]);
    // An unreachable agent changes nothing: it is never asked.
    process.env.OPS_AGENT_URL = "http://ops-agent:8080";
    executeMock.mockRejectedValue(new Error("connection refused"));
    await expect(read()).resolves.toEqual([]);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("keeps a prepared fresh install out and the previous files of a prepared replacement", async () => {
    const pending = (previous: unknown) => ({
      transactionId: PENDING,
      phase: "prepared",
      replaced: previous !== null,
      previous,
      next: installation({ files: nextFiles }),
    });
    writeRecord(
      "intg-one",
      record("intg-one", {
        status: "needs_reinstall",
        reason: "It is being installed.",
        source: null,
        files: [],
        pending: pending(null),
      }),
    );
    writeRecord("intg-two", record("intg-two", { pending: pending(installation()) }));

    await expect(read()).resolves.toEqual([
      { integrationId: "intg-two", extensionId: null, files },
    ]);
  });

  it("offers the new files of a published transaction", async () => {
    writeRecord(
      "intg-one",
      record("intg-one", {
        files: nextFiles,
        pending: {
          transactionId: PENDING,
          phase: "published",
          replaced: true,
          previous: installation(),
          next: installation({ files: nextFiles }),
        },
      }),
    );

    await expect(read()).resolves.toEqual([
      { integrationId: "intg-one", extensionId: null, files: nextFiles },
    ]);
  });
});
