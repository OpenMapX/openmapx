import { afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { createDbMock, type DbMock } from "../../test/db.js";

const dbMock: DbMock = createDbMock();

vi.mock("../../db/index.js", () => ({ db: dbMock.db }));

vi.mock("../ops-client", () => ({
  createApiOpsClient: vi.fn(() => ({})),
  createDurableOpsKey: vi.fn(
    (namespace: string, identity: string) => `opk1_${namespace}:${identity}`,
  ),
  executeAndWait: vi.fn(),
}));
vi.mock("../admin-job-ops", () => ({
  executeAdminJobOperation: vi.fn((_ctx, operation, _namespace, options) =>
    executeAndWait(createApiOpsClient(), operation, options.operationKey, { signal: undefined }),
  ),
}));
vi.mock("../admin-job-projection", () => ({
  readProjection: (protocol: { operations: unknown }) => protocol.operations,
}));

import { executeAdminJobOperation } from "../admin-job-ops";
import type { JobContext } from "../job-runner";
import { createApiOpsClient, executeAndWait } from "../ops-client";

let repositories: typeof import("../community-repositories.js");
beforeAll(async () => {
  repositories = await import("../community-repositories.js");
}, 30_000);

const executeMock = vi.mocked(executeAndWait);

const URL = "https://github.com/example/services.git";
const COMMIT = "a".repeat(40);
const TRANSACTION = `txn1_${"b".repeat(24)}`;

function manifest(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    version: "1.0.0",
    platform: "1.0",
    quality: "community",
    container: {
      image: `registry.example.test/${id}`,
      tag: "1.0.0",
      digest: `sha256:${"c".repeat(64)}`,
      memory: "256m",
    },
    ...overrides,
  };
}

function pendingRepository(
  repository: string,
  transactionId: string,
  phase: "published" | "rolledBack" = "published",
) {
  return {
    repository,
    url: URL,
    commit: COMMIT,
    extensionId: "bundle-x",
    pending: {
      transactionId,
      phase,
      previousCommit: null,
      recovery: {
        selectionBefore: ["valhalla"],
        touchedServiceIds: ["svc-one"],
        previouslyEnabledServiceIds: ["svc-two"],
      },
    },
  };
}

function snapshot(repositoriesList: unknown[]) {
  return {
    revisionId: `cfg1_${"d".repeat(43)}`,
    repositories: repositoriesList,
    services: [],
    incompatible: [],
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("inspectServiceRepository", () => {
  it("canonicalizes the URL and checks the agent inspected that repository", async () => {
    const repository = repositories.hashUrl(URL);
    executeMock.mockResolvedValueOnce({
      url: URL,
      repository,
      commit: COMMIT,
      valid: true,
      problems: [],
      missingHostPaths: ["/srv/missing"],
      services: [{ path: "svc-one", manifest: manifest("svc-one") }],
    } as never);

    const result = await repositories.inspectServiceRepository(
      { url: "https://GitHub.com/example//services.git", ref: "v1", serviceIds: ["svc-one"] },
      { operationKey: "opk1_key" },
    );

    expect(executeMock).toHaveBeenCalledWith(
      {},
      { kind: "serviceRepository.inspect", url: URL, ref: "v1", serviceIds: ["svc-one"] },
      "opk1_key",
      { signal: undefined },
    );
    expect(result).toMatchObject({
      url: URL,
      repository,
      commit: COMMIT,
      valid: true,
      missingHostPaths: ["/srv/missing"],
    });
    expect(result.services.map((service) => service.manifest.id)).toEqual(["svc-one"]);
  });

  it("keeps host paths an agent of an earlier release did not check apart from present ones", async () => {
    executeMock.mockResolvedValueOnce({
      url: URL,
      repository: repositories.hashUrl(URL),
      commit: COMMIT,
      valid: true,
      problems: [],
      services: [{ path: "svc-one", manifest: manifest("svc-one") }],
    } as never);
    const result = await repositories.inspectServiceRepository(
      { url: URL, serviceIds: ["svc-one"] },
      { operationKey: "opk1_key" },
    );
    expect(result).toMatchObject({ valid: true, missingHostPaths: null });
  });

  it("revalidates reported manifests with the community rules", async () => {
    executeMock.mockResolvedValueOnce({
      url: URL,
      repository: repositories.hashUrl(URL),
      commit: COMMIT,
      valid: true,
      problems: [],
      missingHostPaths: [],
      services: [
        { path: "svc-one", manifest: manifest("svc-one") },
        { path: "svc-two", manifest: manifest("svc-two", { quality: "built-in" }) },
      ],
    } as never);

    const result = await repositories.inspectServiceRepository(
      { url: URL },
      { operationKey: "opk1_key" },
    );

    expect(result.valid).toBe(false);
    expect(result.services.map((service) => service.manifest.id)).toEqual(["svc-one"]);
    expect(result.problems).toEqual([expect.stringMatching(/^svc-two\/service\.json: /)]);
  });

  it("refuses an answer about a different repository", async () => {
    executeMock.mockResolvedValueOnce({
      url: URL,
      repository: "0".repeat(16),
      commit: COMMIT,
      valid: true,
      problems: [],
      services: [],
    } as never);

    await expect(
      repositories.inspectServiceRepository({ url: URL }, { operationKey: "opk1_key" }),
    ).rejects.toThrow("inspected a different repository");
  });

  it("refuses a URL outside the allowed Git hosts before asking the agent", async () => {
    await expect(
      repositories.inspectServiceRepository(
        { url: "https://intranet.example/repo.git" },
        { operationKey: "opk1_key" },
      ),
    ).rejects.toThrow();
    expect(executeMock).not.toHaveBeenCalled();
  });
});

describe("publishServiceRepository", () => {
  it("uses the original extension job broker before publishing a repository", async () => {
    const ctx = {
      jobId: "original-extension-job",
      payload: {},
      signal: new AbortController().signal,
      checkpoint: vi.fn(),
      log: vi.fn(),
      setProgress: vi.fn(),
    } satisfies JobContext;
    const result = {
      repository: repositories.hashUrl(URL),
      commit: COMMIT,
      transactionId: TRANSACTION,
      serviceIds: ["svc-one"],
    };
    vi.mocked(executeAdminJobOperation).mockResolvedValueOnce(result as never);
    const request = {
      url: URL,
      commit: COMMIT,
      extensionId: "bundle-x",
      recovery: { selectionBefore: null, touchedServiceIds: [], previouslyEnabledServiceIds: [] },
      serviceIds: ["svc-one"],
      approvedGrants: {},
    };
    await repositories.publishServiceRepository(request, {
      operationKey: "opk1_original_extension_publish",
      ctx,
    });
    expect(executeAdminJobOperation).toHaveBeenCalledWith(
      ctx,
      { kind: "serviceRepository.publish", ...request },
      "extension.repository.publish",
      { operationKey: "opk1_original_extension_publish" },
    );
    expect(executeMock).not.toHaveBeenCalled();
  });
  it("refuses an answer that installed a different commit", async () => {
    vi.mocked(executeAdminJobOperation).mockResolvedValueOnce({
      repository: repositories.hashUrl(URL),
      commit: "e".repeat(40),
      transactionId: TRANSACTION,
      serviceIds: ["svc-one"],
    } as never);

    await expect(
      repositories.publishServiceRepository(
        {
          url: URL,
          commit: COMMIT,
          extensionId: "bundle-x",
          recovery: {
            selectionBefore: null,
            touchedServiceIds: [],
            previouslyEnabledServiceIds: [],
          },
          serviceIds: ["svc-one"],
          approvedGrants: {},
        },
        { operationKey: "opk1_key", ctx: context() },
      ),
    ).rejects.toThrow("installed a different repository");
  });
});

describe("readCommunityServices", () => {
  it("drops reported services the community rules reject and reports why", async () => {
    executeMock.mockResolvedValueOnce({
      ...snapshot([]),
      services: [
        {
          repository: "1".repeat(16),
          directory: "/x/a",
          manifest: manifest("svc-one"),
          extensionId: "bundle-x",
          approvedGrants: ["gpu"],
        },
        {
          repository: "1".repeat(16),
          directory: "/x/b",
          manifest: manifest("svc-two", { container: { image: "x", tag: "latest" } }),
          extensionId: "bundle-x",
          approvedGrants: [],
        },
      ],
    } as never);

    const result = await repositories.readCommunityServices();

    expect(result.services.map((service) => service.manifest.id)).toEqual(["svc-one"]);
    expect(result.services[0]).toMatchObject({ extensionId: "bundle-x", approvedGrants: ["gpu"] });
    expect(result.problems).toEqual([
      expect.stringContaining(`Community service in repository ${"1".repeat(16)} was rejected`),
    ]);
    expect(result.reportedServiceIds).toEqual(["svc-one", "svc-two"]);
  });

  it("reports the services the agent cannot run, so that their removal is still asked for", async () => {
    const incompatible = [
      {
        repository: "2".repeat(16),
        serviceId: "old-svc",
        extensionId: "old-extension",
        requiredPlatform: "9.0",
        reason: "platform" as const,
        hasContainer: true,
      },
    ];
    executeMock.mockResolvedValueOnce({ ...snapshot([]), incompatible } as never);

    const result = await repositories.readCommunityServices();

    expect(result.services).toEqual([]);
    expect(result.incompatible).toEqual(incompatible);
    expect(result.reportedServiceIds).toEqual(["old-svc"]);
  });
});

function context(): JobContext {
  return {
    jobId: "original-extension-job",
    payload: {},
    signal: new AbortController().signal,
    log: vi.fn(),
    setProgress: vi.fn(),
    checkpoint: vi.fn(),
    protocol: {
      operations: {
        steps: { original: { operationKey: "original" } },
        operations: {
          original: {
            operationKey: "original",
            kind: "serviceRepository.publish",
            attempt: { apiJobId: "original-extension-job" },
            operation: { kind: "serviceRepository.publish", url: URL, commit: COMMIT },
          },
        },
      },
    },
  };
}
describe("reconcileCommunityRepositoryTransactions", () => {
  /** The settle requests sent to the agent, in order. */
  function settled() {
    return executeMock.mock.calls
      .map(([, operation]) => operation as { kind: string; repository?: string; outcome?: string })
      .filter((operation) => operation.kind === "serviceRepository.settle")
      .map((operation) => `${operation.outcome}:${operation.repository}`);
  }

  let recoveryContext: JobContext;
  function agentAnswers(repositoriesList: ReturnType<typeof pendingRepository>[]) {
    recoveryContext = context();
    const steps: Record<string, unknown> = {},
      operations: Record<string, unknown> = {};
    for (const entry of repositoriesList) {
      const url = entry.repository === repositories.hashUrl(URL) ? URL : `${URL}-two`;
      steps[entry.repository] = { operationKey: entry.repository };
      operations[entry.repository] = {
        operationKey: entry.repository,
        kind: "serviceRepository.publish",
        attempt: { apiJobId: recoveryContext.jobId },
        operation: { kind: "serviceRepository.publish", url, commit: COMMIT },
      };
    }
    recoveryContext.protocol = { operations: { steps, operations } };
    executeMock.mockImplementation(async (_client, operation) => {
      const request = operation as {
        kind: string;
        repository?: string;
        outcome?: string;
        url?: string;
      };
      if (request.kind === "communityServices.inspect") return snapshot(repositoriesList) as never;
      if (request.kind === "serviceRepository.publish") {
        assert.isDefined(request.url, "the publish request has no URL");
        const id = repositories.hashUrl(request.url);
        const published = repositoriesList.find((entry) => entry.repository === id);
        assert.isDefined(published, "the published repository is not listed");
        return { repository: id, transactionId: published.pending.transactionId } as never;
      }
      return { repository: request.repository, outcome: request.outcome, changed: true } as never;
    });
  }

  afterEach(() => {
    executeMock.mockReset();
  });

  it("does nothing when no transaction is pending", async () => {
    agentAnswers([]);
    const restoreSelection = vi.fn();

    await expect(
      repositories.reconcileCommunityRepositoryTransactions({
        ctx: recoveryContext,
        restoreSelection,
      }),
    ).resolves.toEqual({
      runtimeRecoveryNeeded: false,
      orphanedServiceIds: [],
      restartServiceIds: [],
    });
    expect(restoreSelection).not.toHaveBeenCalled();
    expect(settled()).toEqual([]);
  });

  it("commits a transaction the database recorded", async () => {
    const repository = repositories.hashUrl(URL);
    agentAnswers([pendingRepository(repository, TRANSACTION)]);
    dbMock.queueSelect([{ lastTransactionId: TRANSACTION }]);
    const restoreSelection = vi.fn();
    const persistRuntimeRecovery = vi.fn();

    const result = await repositories.reconcileCommunityRepositoryTransactions({
      ctx: recoveryContext,
      restoreSelection,
      persistRuntimeRecovery,
    });

    expect(result.runtimeRecoveryNeeded).toBe(false);
    expect(settled()).toEqual([`commit:${repository}`]);
    expect(restoreSelection).not.toHaveBeenCalled();
    expect(persistRuntimeRecovery).not.toHaveBeenCalled();
  });

  it("records runtime repair, rolls back, restores the selection, then releases", async () => {
    const one = repositories.hashUrl(URL);
    const two = repositories.hashUrl(`${URL}-two`);
    const otherTransaction = `txn1_${"c".repeat(24)}`;
    agentAnswers([pendingRepository(one, TRANSACTION), pendingRepository(two, otherTransaction)]);
    // The database still records an earlier install of the first repository.
    dbMock.queueSelect([{ lastTransactionId: `txn1_${"f".repeat(24)}` }]);
    dbMock.queueSelect([]);
    const order: string[] = [];
    const restoreSelection = vi.fn(async () => {
      order.push(`selection:${settled().join(",")}`);
    });
    const persistRuntimeRecovery = vi.fn(async () => {
      order.push(`runtime:${settled().join(",")}`);
    });

    const result = await repositories.reconcileCommunityRepositoryTransactions({
      ctx: recoveryContext,
      restoreSelection,
      persistRuntimeRecovery,
    });

    // Runtime repair is recorded before anything changes; the selection is
    // restored once, after every checkout is back; notes are released last.
    expect(order).toEqual(["runtime:", `selection:rollback:${two},rollback:${one}`]);
    expect(settled()).toEqual([
      `rollback:${two}`,
      `rollback:${one}`,
      `release:${one}`,
      `release:${two}`,
    ]);
    expect(restoreSelection).toHaveBeenCalledTimes(1);
    expect(restoreSelection).toHaveBeenCalledWith(["valhalla"], result.incidentId);
    expect(result).toMatchObject({
      runtimeRecoveryNeeded: true,
      orphanedServiceIds: ["svc-one"],
      restartServiceIds: ["svc-two"],
      incidentId: expect.stringMatching(/^recovery_[a-f0-9]{64}$/),
    });
  });

  it("finishes a rollback whose selection restore failed earlier", async () => {
    const repository = repositories.hashUrl(URL);
    agentAnswers([pendingRepository(repository, TRANSACTION, "rolledBack")]);
    const restoreSelection = vi.fn();

    await repositories.reconcileCommunityRepositoryTransactions({
      ctx: recoveryContext,
      restoreSelection,
    });

    // A rolled-back transaction is never committed, whatever the database says.
    expect(dbMock.db.select).not.toHaveBeenCalled();
    expect(settled()).toEqual([`release:${repository}`]);
    expect(restoreSelection).toHaveBeenCalledWith(["valhalla"], expect.any(String));
  });

  it("keeps the recovery note when restoring the selection fails, so recovery can retry", async () => {
    const repository = repositories.hashUrl(URL);
    agentAnswers([pendingRepository(repository, TRANSACTION)]);
    dbMock.queueSelect([]);

    await expect(
      repositories.reconcileCommunityRepositoryTransactions({
        ctx: recoveryContext,
        restoreSelection: vi.fn().mockRejectedValue(new Error("selection unavailable")),
      }),
    ).rejects.toThrow("selection unavailable");
    expect(settled()).toEqual([`rollback:${repository}`]);
  });
});
