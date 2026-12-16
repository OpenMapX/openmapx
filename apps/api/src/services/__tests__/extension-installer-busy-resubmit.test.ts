import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpsClientError,
  type OpsJobStatus,
  type OpsOperation,
  opsBusyHolderMessage,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import type { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminJob } from "../../db/schema";
import { createDbMock, type DbMock, makeQueryChain } from "../../test/db.js";
import type { AdminJobProtocol } from "../admin-job-state";
import type { JobContext } from "../job-runner";
import type { ApiOpsClient } from "../ops-client";

const dbMock: DbMock = createDbMock();

vi.mock("../../db/index.js", () => ({
  get db() {
    return dbMock.db;
  },
}));

vi.mock("../extension-component-ownership", () => ({
  assertComponentOwnership: vi.fn().mockResolvedValue(undefined),
  ExtensionComponentOwnershipError: class extends Error {},
}));

vi.mock("../extension-store", async (importOriginal) => ({
  assertCommitPinnedServices: (await importOriginal<typeof import("../extension-store")>())
    .assertCommitPinnedServices,
  getKillSwitch: vi.fn().mockResolvedValue({
    removed: new Map(),
    critical: new Map(),
    stale: false,
  }),
}));

vi.mock("../../integration-host", () => ({
  getIntegration: vi.fn(),
  reloadIntegrations: vi.fn(
    async (
      _context: unknown,
      _id: unknown,
      commit?: Parameters<typeof import("../../integration-host").reloadIntegrations>[2],
    ) => {
      const result = { message: "ok", reloaded: 0, enabled: 0 };
      await commit?.(result);
      return result;
    },
  ),
  failedIntegrationLoads: vi.fn().mockReturnValue([]),
  heldBackIntegrationLoads: vi.fn().mockReturnValue([]),
}));

vi.mock("../../utils/docker-compose", () => ({
  dockerComposeAction: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
}));

vi.mock("../admin-cli", () => ({
  getServiceSelectionSummary: vi
    .fn()
    .mockResolvedValue({ selectedRoots: ["api", "postgis"], source: "file" }),
}));

vi.mock("../configuration-hardlinks", () => ({
  applyGenerationHardlinks: vi.fn().mockResolvedValue({ applied: 0, unchanged: 0 }),
}));

vi.mock("../agent-integrations", () => ({
  inspectIntegration: vi.fn(),
  publishIntegration: vi.fn(),
  readInstalledIntegrations: vi.fn(),
  removeIntegration: vi.fn(),
  settleIntegration: vi.fn(),
}));

vi.mock("../extension-settings", async (actual) => ({
  ...(await actual<typeof import("../extension-settings")>()),
  installedExtensionManifest: vi.fn(async () => null),
  readExtensionSettingRows: vi.fn(async () => []),
  stageExtensionSettings: vi.fn(async () => []),
  deleteExtensionSettings: vi.fn(async () => undefined),
  pendingExtensionSettingRows: vi.fn(async () => []),
}));

vi.mock("../extension-name-claims", async (actual) => ({
  ...(await actual<typeof import("../extension-name-claims")>()),
  assertNamesClaimable: vi.fn(async () => undefined),
  assertNoForeignConfigurationRows: vi.fn(async () => undefined),
  claimNames: vi.fn(async () => []),
  releaseNameClaims: vi.fn(async () => undefined),
  tagOwnedConfigurationRows: vi.fn(async () => undefined),
}));

vi.mock("../extension-data-removal", async (actual) => ({
  ...(await actual<typeof import("../extension-data-removal")>()),
  provisionExtensionDatabase: vi.fn(async () => []),
  removeExtensionDatabase: vi.fn(async () => ({ removedRoles: [], removedSchemas: [] })),
  readExtensionVolumes: vi.fn(async () => ({ labelled: [], foreign: [] })),
  removeExtensionVolumes: vi.fn(async () => ({ removed: [] })),
  removeExtensionNetworks: vi.fn(async () => ({ removed: [], inUse: [] })),
}));

vi.mock("../extension-revocation-check", () => ({
  enforceRevocations: vi.fn(async () => ({ flagged: [], cleared: [] })),
}));

vi.mock("../../utils/audit-log", () => ({
  writeAuditLog: vi.fn(async () => undefined),
}));

vi.mock("../extension-compatibility", () => ({
  extensionRequirements: vi.fn(async () => []),
  releaseHeldBack: vi.fn(),
}));

vi.mock("../extension-revocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../extension-revocations")>()),
  readRevocations: vi.fn(async () => ({
    document: { removed: [], critical: [] },
    fetchedAtMs: 1,
    lastAttemptAtMs: null,
    stale: false,
    changed: false,
    unverified: false,
  })),
}));

const installedExtensionState = vi.hoisted(() => ({
  enabled: false,
}));
vi.mock("../extension-state", () => ({
  withExtensionAdmission: (owners: string[], admit: (allowed: boolean) => Promise<unknown>) =>
    admit(owners.every((id) => id === "bundle-x" && installedExtensionState.enabled)),
  extensionPendingErasures: vi.fn(async () => 0),
  installedExtensionIds: vi.fn(async () => ["bundle-x"]),
  installedExtensionRecord: vi.fn(async (id: string) =>
    id === "bundle-x"
      ? {
          id: "bundle-x",
          name: "Bundle X",
          installedVersion: "1.2.3",
          installationKind: "catalog" as const,
          enabled: installedExtensionState.enabled,
          manifest: {
            services: [
              { repo: "https://github.com/example/repo.git", service: "svc-one" },
              { repo: "https://github.com/example/repo.git", service: "svc-two" },
            ],
            integrations: [],
          },
          components: [
            { kind: "service" as const, componentId: "svc-one" },
            { kind: "service" as const, componentId: "svc-two" },
          ],
        }
      : null,
  ),
  setExtensionEnabled: vi.fn(async (_tx: unknown, _id: string, enabled: boolean) => {
    installedExtensionState.enabled = enabled;
  }),
}));

vi.mock("../extension-health-wait", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../extension-health-wait")>()),
  waitForExtensionServicesHealthy: vi.fn(async () => undefined),
}));

vi.mock("../capability-consumers", () => ({
  capabilityEndpointSnapshot: vi.fn(async () => new Map()),
  applyChangedCapabilityConsumers: vi.fn(async () => undefined),
}));

vi.mock("../extension-recovery", () => ({
  withExtensionChangeLock: vi.fn((work: () => Promise<unknown>) => work()),
  recoverInterruptedExtensionChanges: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../attention", () => ({
  raiseAttention: vi.fn(async () => "inserted"),
  resolveAttention: vi.fn(async () => undefined),
}));

const opsClientRef = vi.hoisted(() => ({ current: null as ApiOpsClient | null }));
vi.mock("../ops-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops-client")>()),
  createApiOpsClient: vi.fn(() => {
    if (!opsClientRef.current) throw new Error("Test ops client not initialized");
    return opsClientRef.current;
  }),
}));

const communityServicesRef = vi.hoisted(() => ({
  services: [] as Array<Record<string, unknown>>,
}));
vi.mock("../community-service-inventory", () => ({
  readCommunityServices: vi.fn(async () => ({
    revisionId: `cfg1_${"d".repeat(43)}`,
    repositories: [],
    services: communityServicesRef.services,
    incompatible: [],
    problems: [],
    reportedServiceIds: communityServicesRef.services.map(
      (entry) => (entry.manifest as { id: string }).id,
    ),
  })),
}));

const REPO_URL = "https://github.com/example/repo.git";
const REPO_HASH = "1111111111111111";
const COMMIT = "d".repeat(40);
const TXN_ID = `txn1_${"1".repeat(24)}`;

function communityManifest(id: string) {
  return {
    id,
    name: id === "svc-one" ? "Service One" : "Service Two",
    version: "1.0.0",
    platform: "1.0",
    quality: "community" as const,
    container: {
      image: `registry.example.test/${id}`,
      tag: "1.0.0",
      digest: `sha256:${"b".repeat(64)}`,
      memory: "256m",
    },
  };
}

vi.mock("../community-repositories", () => ({
  inspectServiceRepository: vi.fn(async ({ url }: { url: string }) => ({
    url,
    repository: REPO_HASH,
    commit: COMMIT,
    valid: true,
    problems: [],
    missingHostPaths: [],
    services: [
      { manifest: communityManifest("svc-one"), path: "svc-one" },
      { manifest: communityManifest("svc-two"), path: "svc-two" },
    ],
  })),
  publishServiceRepository: vi.fn(async (request: { commit: string; serviceIds: string[] }) => {
    communityServicesRef.services = request.serviceIds.map((id) => ({
      repository: REPO_HASH,
      directory: `/srv/openmapx/infra/docker/state/ops-agent/community/${REPO_HASH}/${id}`,
      manifest: communityManifest(id),
      extensionId: "bundle-x",
      approvedGrants: [],
    }));
    return {
      repository: REPO_HASH,
      commit: request.commit,
      transactionId: TXN_ID,
      serviceIds: request.serviceIds,
    };
  }),
  settleServiceRepository: vi.fn(async (request: { repository: string; outcome: string }) => ({
    repository: request.repository,
    outcome: request.outcome,
    changed: true,
  })),
  removeServiceRepository: vi.fn(async (request: { repository: string }) => ({
    repository: request.repository,
    removed: true,
  })),
  readCommunityServices: vi.fn(async () => ({
    revisionId: `cfg1_${"d".repeat(43)}`,
    repositories: [],
    services: communityServicesRef.services,
    incompatible: [],
    problems: [],
    reportedServiceIds: communityServicesRef.services.map(
      (entry) => (entry.manifest as { id: string }).id,
    ),
  })),
}));

let enabledServiceIds = ["api", "postgis"];
let renderCounter = 0;

const applyTrustedMock = vi.hoisted(() => ({
  fn: null as ((options: Record<string, unknown>) => Promise<unknown>) | null,
}));

vi.mock("../trusted-config-operations", () => ({
  applyTrustedConfiguration: vi.fn((options: Record<string, unknown>) =>
    applyTrustedMock.fn ? applyTrustedMock.fn(options) : Promise.resolve({ revisionId: "cfg1_0" }),
  ),
}));

vi.mock("../trusted-configuration-producer", () => ({
  applyTrustedConfiguration: vi.fn((options: Record<string, unknown>) =>
    applyTrustedMock.fn ? applyTrustedMock.fn(options) : Promise.resolve({ revisionId: "cfg1_0" }),
  ),
}));

type ExtensionManifest = coreServices.ExtensionManifest;

const TWO_SERVICE_MANIFEST = {
  id: "bundle-x",
  name: "Bundle X",
  version: "1.2.3",
  platform: "1.0",
  services: [
    { repo: REPO_URL, service: "svc-one" },
    { repo: REPO_URL, service: "svc-two" },
  ],
  integrations: [],
} satisfies ExtensionManifest;

const JOB_ID = "00000000-0000-4000-8000-000000000001";
const HELD_BY = opsBusyHolderMessage({
  target: "data-manager",
  executor: "data-manager",
  operationKey: `opk1_${"h".repeat(24)}`,
  ownerKind: "notable-places-build",
  state: "held",
});

let tmp: string;
let originalCwd: string;
let originalAgentUrl: string | undefined;
let originalAppliedServices: string | undefined;
let currentJob: JobContext | undefined;
let currentAdminJobTable: unknown = adminJob;

const jobRowDatabase = new Proxy(dbMock.db, {
  get(target, property, receiver) {
    if (property === "select")
      return (...fields: unknown[]) => ({
        from: (table: unknown) =>
          table === currentAdminJobTable
            ? makeQueryChain(
                currentJob
                  ? [
                      {
                        type: currentJob.jobType,
                        payload: currentJob.payload,
                        result: currentJob.checkpointResult ?? null,
                        protocol: currentJob.protocol ?? { execution: currentJob.execution },
                      },
                    ]
                  : [],
              )
            : (target.select as (...args: unknown[]) => { from: (table: unknown) => unknown })(
                ...fields,
              ).from(table),
      });
    if (property === "update")
      return (table: unknown) =>
        table === currentAdminJobTable
          ? makeQueryChain([{ id: currentJob?.jobId }])
          : (target.update as (table: unknown) => unknown)(table);
    return Reflect.get(target, property, receiver);
  },
});

function writeBuiltInManifest(root: string, id: string) {
  const dir = join(root, "services", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "service.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `t/${id}`, tag: "latest", expose: [80] },
    }),
  );
}

function makeCtx(
  initialResult: Record<string, unknown> | null = null,
  initialProtocol: AdminJobProtocol = { execution: { owner: "test-runner", version: 1 } },
): JobContext {
  const ctx: JobContext = {
    jobId: JOB_ID,
    jobType: "extension.install",
    execution: { owner: "test-runner", version: 1 },
    checkpointResult: initialResult ? structuredClone(initialResult) : null,
    protocol: structuredClone(initialProtocol),
    payload: {},
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn(
      async (
        result: Record<string, unknown>,
        _progress?: number,
        _admissionKey?: string,
        _stepAddress?: string,
        operations?: unknown,
      ) => {
        ctx.checkpointResult = structuredClone(result);
        if (operations) {
          const currentOps = (ctx.protocol?.operations ?? {
            version: 1,
            steps: {},
            eventTotal: 0,
            byteTotal: 0,
            truncated: false,
            operations: {},
          }) as {
            version: 1;
            steps: Record<string, unknown>;
            operations: Record<string, unknown>;
            eventTotal: number;
            byteTotal: number;
            truncated: boolean;
          };
          const incoming = operations as typeof currentOps;
          ctx.protocol = {
            ...ctx.protocol,
            operations: {
              ...incoming,
              steps: { ...currentOps.steps, ...incoming.steps },
              operations: { ...currentOps.operations, ...incoming.operations },
            },
          };
        }
      },
    ),
  };
  currentJob = ctx;
  return ctx;
}

function writeSelectionView(ids: string[], revisionId = `cfg1_${"d".repeat(43)}`) {
  const directory = join(tmp, "infra", "docker", "state", "api", "selection");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "desired.json"),
    JSON.stringify({ revisionId, source: "file", roots: ids }),
  );
  writeFileSync(
    join(directory, "applied.json"),
    JSON.stringify({ revisionId, enabledServiceIds: ids, osmQueryEngines: [] }),
  );
}

function installApplyTrustedStub(
  getServiceRegistry: () => { applyEnabledIds(ids: Set<string>): void },
  revisionPad = "a",
  beforeApply?: (kind: string) => void,
): void {
  applyTrustedMock.fn = async (options) => {
    const opts = options as {
      kind: string;
      operationKey: string;
      selectedRoots?: string[];
      ctx?: JobContext;
    };
    beforeApply?.(opts.kind);
    renderCounter += 1;
    const revisionId = `cfg1_${String(renderCounter).padStart(43, revisionPad)}`;
    if (opts.kind === "serviceSelection.apply" && opts.selectedRoots) {
      enabledServiceIds = [...new Set(opts.selectedRoots)];
    }
    writeSelectionView(enabledServiceIds, revisionId);
    getServiceRegistry().applyEnabledIds(new Set(enabledServiceIds));
    if (opts.ctx) {
      const outcome = {
        outcome: "committed" as const,
        revisionId,
        enabledServiceIds: [...enabledServiceIds],
        followUp: "complete" as const,
        cleanupFailed: false,
        registryUpdateFailed: false,
      };
      await opts.ctx.checkpoint({
        ...opts.ctx.checkpointResult,
        configuration: outcome,
        _configurationOutcomes: {
          ...(opts.ctx.checkpointResult?._configurationOutcomes as Record<string, unknown>),
          [opts.operationKey]: outcome,
        },
      });
    }
    return { revisionId, enabledServiceIds: [...enabledServiceIds] };
  };
}

function createFakeStartOpsClient(
  options: {
    opIdPad?: string;
    onServiceStart?: (
      serviceId: string,
      attempt: number,
      operationKey: string,
    ) => "admit" | "busy" | "recovery_required";
  } = {},
) {
  const startedServices: string[] = [];
  const startKeys: string[] = [];
  const attemptsByService = new Map<string, number>();
  const admitted = new Map<string, OpsJobStatus>();
  let opCounter = 0;
  const pad = options.opIdPad ?? "a";

  const client = {
    execute: vi.fn(async (operation: OpsOperation, execOptions?: { operationKey?: string }) => {
      if (operation.kind !== "service.start") {
        throw new Error(`Unexpected ops operation: ${operation.kind}`);
      }
      const operationKey = execOptions?.operationKey ?? `opk1_${"k".repeat(24)}`;
      const attempt = (attemptsByService.get(operation.serviceId) ?? 0) + 1;
      attemptsByService.set(operation.serviceId, attempt);
      startKeys.push(operationKey);
      const decision =
        options.onServiceStart?.(operation.serviceId, attempt, operationKey) ?? "admit";
      if (decision === "busy") {
        const busy = new OpsClientError("busy", 409);
        busy.message = HELD_BY;
        throw busy;
      }
      if (decision === "recovery_required") {
        throw new OpsClientError("recovery_required", 409);
      }
      opCounter += 1;
      const operationId = `job1_${String(opCounter).padStart(24, pad)}`;
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const deadlineAt = now + 60_000;
      const fingerprint = opsOperationFingerprint(operation);
      const status: OpsJobStatus = {
        version: 1,
        operationId,
        operationKey,
        kind: "service.start",
        resourceId: operation.serviceId,
        state: "succeeded",
        admittedAt: now,
        submittedAt: nowIso,
        updatedAt: nowIso,
        deadlineAt,
        fingerprint,
        result: { changed: true },
      };
      admitted.set(operationId, status);
      startedServices.push(operation.serviceId);
      return {
        version: 1,
        execution: "async",
        kind: "service.start",
        operationId,
        operationKey,
        state: "queued",
        admittedAt: now,
        deadlineAt,
        fingerprint,
      };
    }),
    lookup: vi.fn(async () => {
      throw new OpsClientError("not_found", 404);
    }),
    status: vi.fn(async (_kind: string, operationId: string) => {
      const status = admitted.get(operationId);
      if (!status) throw new OpsClientError("not_found", 404);
      return status;
    }),
    events: vi.fn(async (operationId: string) => ({
      version: 1 as const,
      operationId,
      events: [],
      nextCursor: 0,
      terminal: true,
      truncated: false,
    })),
    cancel: vi.fn(),
  } as unknown as ApiOpsClient;

  return {
    client,
    startedServices,
    startKeys,
    attemptsFor: (serviceId: string) => attemptsByService.get(serviceId) ?? 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.db.transaction.mockImplementation(async (work: (tx: unknown) => unknown) =>
    work(jobRowDatabase),
  );
  communityServicesRef.services = [];
  installedExtensionState.enabled = false;
  enabledServiceIds = ["api", "postgis"];
  renderCounter = 0;

  originalCwd = process.cwd();
  originalAgentUrl = process.env.OPS_AGENT_URL;
  originalAppliedServices = process.env.OPENMAPX_APPLIED_SERVICES;

  tmp = mkdtempSync(join(tmpdir(), "openmapx-installer-busy-resubmit-"));
  mkdirSync(join(tmp, "apps", "api"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  writeBuiltInManifest(tmp, "api");
  writeBuiltInManifest(tmp, "postgis");
  writeSelectionView(enabledServiceIds);
  process.chdir(join(tmp, "apps", "api"));

  process.env.OPS_AGENT_URL = "http://ops-agent:8787";
  process.env.OPENMAPX_APPLIED_SERVICES = "api,postgis";
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
  if (originalAgentUrl === undefined) delete process.env.OPS_AGENT_URL;
  else process.env.OPS_AGENT_URL = originalAgentUrl;
  if (originalAppliedServices === undefined) delete process.env.OPENMAPX_APPLIED_SERVICES;
  else process.env.OPENMAPX_APPLIED_SERVICES = originalAppliedServices;
});

describe("extension install busy start resubmission", () => {
  it("completes a two-service install without rolling back when service.start gets 409 busy once and is admitted on resubmission", async () => {
    const { initServiceRegistry, getServiceRegistry } = await import("../service-registry");
    const { installExtension } = await import("../extension-installer");
    const { OpsObservationPending } = await import("../ops-client");
    const { reviewExtensionInstall, readReviewState, normalizedInstallOptions } = await import(
      "../extension-preview"
    );
    const { inspectServiceRepository, settleServiceRepository } = await import(
      "../community-repositories"
    );

    // Boot the API registry with container-baked OPENMAPX_APPLIED_SERVICES.
    await initServiceRegistry();
    installApplyTrustedStub(getServiceRegistry, "a");

    const fakeOps = createFakeStartOpsClient({
      opIdPad: "a",
      onServiceStart: (serviceId, attempt) =>
        serviceId === "svc-one" && attempt === 1 ? "busy" : "admit",
    });
    opsClientRef.current = fakeOps.client;

    const opts = { manifest: TWO_SERVICE_MANIFEST, sourceTrust: "community" as const };
    const normalized = normalizedInstallOptions(opts);
    const inspected = await inspectServiceRepository(
      { url: REPO_URL, serviceIds: ["svc-one", "svc-two"] },
      { operationKey: "opk1_test-confirmation-000" },
    );
    const review = await reviewExtensionInstall(
      normalized,
      new Map([[REPO_URL, inspected]]),
      new Map(),
      await readReviewState(TWO_SERVICE_MANIFEST),
    );
    const installOpts = { ...opts, confirmation: review.confirmation ?? undefined };

    // First attempt: svc-one service.start is refused 409 busy and parks pending.
    const ctx1 = makeCtx();
    await expect(installExtension(ctx1, installOpts)).rejects.toBeInstanceOf(OpsObservationPending);
    expect(fakeOps.attemptsFor("svc-one")).toBe(1);
    expect(vi.mocked(settleServiceRepository)).not.toHaveBeenCalled();

    // Second attempt (reconciliation re-run): pin that strict initServiceRegistry
    // itself preserved svc-one as enabled BEFORE restoreAppliedSelectionFromJob runs.
    let svcOneEnabledAfterStrictInit: boolean | undefined;
    const ctx2 = makeCtx(ctx1.checkpointResult, ctx1.protocol);
    ctx2.log = vi.fn(async (line: string) => {
      if (line === "Rendering compose...") {
        svcOneEnabledAfterStrictInit = getServiceRegistry().get("svc-one")?.enabled;
      }
    });
    await expect(installExtension(ctx2, installOpts)).resolves.toMatchObject({
      id: "bundle-x",
      components: 2,
    });
    expect(svcOneEnabledAfterStrictInit).toBe(true);
    expect(fakeOps.attemptsFor("svc-one")).toBe(2);
    expect(fakeOps.startedServices).toEqual(["svc-one", "svc-two"]);
    expect(
      vi
        .mocked(settleServiceRepository)
        .mock.calls.some(([req]) => req.outcome === "rollback" || req.outcome === "release"),
    ).toBe(false);
  });

  it("completes the install after an API restart when OPENMAPX_APPLIED_SERVICES predates selection.enable", async () => {
    vi.resetModules();
    currentAdminJobTable = (await import("../../db/schema")).adminJob;
    const { initServiceRegistry, getServiceRegistry } = await import("../service-registry");
    const { installExtension } = await import("../extension-installer");
    const { OpsObservationPending } = await import("../ops-client");
    const { reviewExtensionInstall, readReviewState, normalizedInstallOptions } = await import(
      "../extension-preview"
    );
    const { inspectServiceRepository, settleServiceRepository } = await import(
      "../community-repositories"
    );

    await initServiceRegistry();
    installApplyTrustedStub(getServiceRegistry, "b");

    const fakeOps = createFakeStartOpsClient({
      opIdPad: "b",
      onServiceStart: (serviceId, attempt) =>
        serviceId === "svc-one" && attempt === 1 ? "busy" : "admit",
    });
    opsClientRef.current = fakeOps.client;

    const opts = { manifest: TWO_SERVICE_MANIFEST, sourceTrust: "community" as const };
    const normalized = normalizedInstallOptions(opts);
    const inspected = await inspectServiceRepository(
      { url: REPO_URL, serviceIds: ["svc-one", "svc-two"] },
      { operationKey: "opk1_test-confirmation-001" },
    );
    const review = await reviewExtensionInstall(
      normalized,
      new Map([[REPO_URL, inspected]]),
      new Map(),
      await readReviewState(TWO_SERVICE_MANIFEST),
    );
    const installOpts = { ...opts, confirmation: review.confirmation ?? undefined };

    const ctx1 = makeCtx();
    await expect(installExtension(ctx1, installOpts)).rejects.toBeInstanceOf(OpsObservationPending);
    expect(fakeOps.attemptsFor("svc-one")).toBe(1);

    // Restart against a generation that lacks the job’s committed IDs.
    writeSelectionView(["api", "postgis"]);
    vi.resetModules();
    currentAdminJobTable = (await import("../../db/schema")).adminJob;
    const restartedRegistry = await import("../service-registry");
    const restartedInstaller = await import("../extension-installer");
    await restartedRegistry.initServiceRegistry();
    expect(restartedRegistry.getServiceRegistry().get("svc-one")?.enabled).toBe(false);

    const ctx2 = makeCtx(ctx1.checkpointResult, ctx1.protocol);
    await expect(restartedInstaller.installExtension(ctx2, installOpts)).resolves.toMatchObject({
      id: "bundle-x",
      components: 2,
    });
    expect(fakeOps.attemptsFor("svc-one")).toBe(2);
    expect(fakeOps.startedServices).toEqual(["svc-one", "svc-two"]);
    expect(
      vi
        .mocked(settleServiceRepository)
        .mock.calls.some(([req]) => req.outcome === "rollback" || req.outcome === "release"),
    ).toBe(false);
  });

  it("fails and rolls back when a busy start passes its request deadline and resubmission is refused recovery_required", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));
      const { initServiceRegistry, getServiceRegistry } = await import("../service-registry");
      const { installExtension } = await import("../extension-installer");
      const { AdminJobFailure } = await import("../admin-job-failure");
      const { OpsObservationPending } = await import("../ops-client");
      const { readProjection } = await import("../admin-job-projection");
      const { reviewExtensionInstall, readReviewState, normalizedInstallOptions } = await import(
        "../extension-preview"
      );
      const { inspectServiceRepository, settleServiceRepository } = await import(
        "../community-repositories"
      );

      await initServiceRegistry();
      installApplyTrustedStub(getServiceRegistry, "c");

      const fakeOps = createFakeStartOpsClient({
        opIdPad: "c",
        onServiceStart: (_serviceId, attempt) => (attempt === 1 ? "busy" : "recovery_required"),
      });
      opsClientRef.current = fakeOps.client;

      const opts = { manifest: TWO_SERVICE_MANIFEST, sourceTrust: "community" as const };
      const normalized = normalizedInstallOptions(opts);
      const inspected = await inspectServiceRepository(
        { url: REPO_URL, serviceIds: ["svc-one", "svc-two"] },
        { operationKey: "opk1_test-confirmation-002" },
      );
      const review = await reviewExtensionInstall(
        normalized,
        new Map([[REPO_URL, inspected]]),
        new Map(),
        await readReviewState(TWO_SERVICE_MANIFEST),
      );
      const installOpts = { ...opts, confirmation: review.confirmation ?? undefined };

      // Attempt 1: 409 busy parks pending and records the holder.
      const ctx1 = makeCtx();
      const firstRun = installExtension(ctx1, installOpts);
      const firstSettled = firstRun.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await vi.advanceTimersByTimeAsync(2_500);
      const firstOutcome = await firstSettled;
      expect(firstOutcome.ok).toBe(false);
      if (firstOutcome.ok) throw new Error("Expected attempt 1 to park");
      expect(firstOutcome.error).toBeInstanceOf(OpsObservationPending);
      expect((firstOutcome.error as InstanceType<typeof OpsObservationPending>).detail).toBe(
        HELD_BY,
      );

      const projectionAfterFirst = readProjection(ctx1.protocol, ctx1.checkpointResult);
      const startEntry = Object.values(projectionAfterFirst.operations).find(
        (entry) => entry.kind === "service.start",
      );
      expect(startEntry?.attempt?.requestedDeadlineAt).toBeDefined();
      const deadlineAt = startEntry?.attempt?.requestedDeadlineAt as number;

      // Advance past the control root's requestedDeadlineAt; job-runner has
      // recorded the last known busy holder on the job checkpoint.
      vi.setSystemTime(deadlineAt + 5_000);
      const ctx2 = makeCtx(
        {
          ...ctx1.checkpointResult,
          observation: {
            state: "unknown",
            reason: "busy",
            detail: HELD_BY,
            nextCheckAt: new Date(deadlineAt).toISOString(),
          },
          _busyLoggedHolders: [HELD_BY],
        },
        ctx1.protocol,
      );

      const secondRun = installExtension(ctx2, installOpts);
      const secondSettled = secondRun.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const secondOutcome = await secondSettled;

      expect(secondOutcome.ok).toBe(false);
      if (secondOutcome.ok) throw new Error("Expected attempt 2 to fail");
      expect(secondOutcome.error).toBeInstanceOf(AdminJobFailure);
      const failure = secondOutcome.error as InstanceType<typeof AdminJobFailure>;
      expect(failure.message).toContain("stayed busy past the request deadline");
      expect(failure.message).toContain(HELD_BY);
      expect(failure.result).toMatchObject({
        failedStep: "start",
        rollback: { outcome: "completed" },
      });

      // Same step identity was reused; no fresh service.start key was allocated.
      expect(fakeOps.startKeys).toHaveLength(2);
      expect(fakeOps.startKeys[0]).toBe(fakeOps.startKeys[1]);
      const finalProjection = readProjection(ctx2.protocol, ctx2.checkpointResult);
      const startEntries = Object.values(finalProjection.operations).filter(
        (entry) => entry.kind === "service.start",
      );
      expect(startEntries).toHaveLength(1);
      expect(startEntries[0]).toMatchObject({
        phase: "refused",
        terminal: true,
        errorClass: "expired",
      });
      expect(
        vi.mocked(settleServiceRepository).mock.calls.some(([req]) => req.outcome === "rollback"),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enables a disabled extension's services against the real service registry when OPENMAPX_APPLIED_SERVICES predates them", async () => {
    vi.resetModules();
    currentAdminJobTable = (await import("../../db/schema")).adminJob;
    communityServicesRef.services = ["svc-one", "svc-two"].map((id) => ({
      repository: REPO_HASH,
      directory: `/srv/openmapx/infra/docker/state/ops-agent/community/${REPO_HASH}/${id}`,
      manifest: communityManifest(id),
      extensionId: "bundle-x",
      approvedGrants: [],
    }));
    const { initServiceRegistry, getServiceRegistry } = await import("../service-registry");
    const { enableExtension } = await import("../extension-lifecycle");

    await initServiceRegistry({ strict: true });
    expect(getServiceRegistry().get("svc-one")?.enabled).toBe(false);
    expect(getServiceRegistry().get("svc-two")?.enabled).toBe(false);

    let svcOneEnabledAfterStrictInit: boolean | undefined;
    installApplyTrustedStub(getServiceRegistry, "d", (kind) => {
      if (kind === "stack.render" && svcOneEnabledAfterStrictInit === undefined) {
        svcOneEnabledAfterStrictInit = getServiceRegistry().get("svc-one")?.enabled;
      }
    });
    const fakeOps = createFakeStartOpsClient({
      opIdPad: "d",
      onServiceStart: (id, attempt) => (id === "svc-one" && attempt === 1 ? "busy" : "admit"),
    });
    opsClientRef.current = fakeOps.client;

    const ctx = makeCtx();
    ctx.jobType = "extension.enable";
    const payload = { id: "bundle-x", actorId: "admin-1" };
    const { OpsObservationPending } = await import("../ops-client");
    await expect(enableExtension(ctx, payload)).rejects.toBeInstanceOf(OpsObservationPending);
    expect(svcOneEnabledAfterStrictInit).toBe(true);

    // The configuration stub still targets the old process. Only the job's
    // recorded outcome can enable these services in the restarted registry.
    writeSelectionView(["api", "postgis"]);
    vi.resetModules();
    currentAdminJobTable = (await import("../../db/schema")).adminJob;
    const restarted = await import("../service-registry");
    const lifecycle = await import("../extension-lifecycle");
    await restarted.initServiceRegistry({ strict: true });
    expect(restarted.getServiceRegistry().get("svc-one")?.enabled).toBe(false);
    const resumed = makeCtx(ctx.checkpointResult, ctx.protocol);
    resumed.jobType = "extension.enable";
    await expect(lifecycle.enableExtension(resumed, payload)).resolves.toMatchObject({
      id: "bundle-x",
      services: 2,
    });
    expect(installedExtensionState.enabled).toBe(true);
    expect(fakeOps.attemptsFor("svc-one")).toBe(2);
    expect(fakeOps.startedServices).toEqual(["svc-one", "svc-two"]);
  });

  it("preserves applied IDs that are loaded only after restoring a job", async () => {
    vi.resetModules();
    currentAdminJobTable = (await import("../../db/schema")).adminJob;
    const service = (id: string) => ({
      repository: REPO_HASH,
      directory: `/srv/openmapx/infra/docker/state/ops-agent/community/${REPO_HASH}/${id}`,
      manifest: communityManifest(id),
      extensionId: "bundle-x",
      approvedGrants: [],
    });
    communityServicesRef.services = [service("svc-one")];
    const { initServiceRegistry, getServiceRegistry } = await import("../service-registry");
    const { restoreAppliedSelectionFromJob } = await import("../extension-installer");
    await initServiceRegistry({ strict: true });
    writeSelectionView(["api", "postgis", "svc-two"]);
    getServiceRegistry().applyEnabledIds(new Set(["api", "postgis", "svc-two"]));
    const ctx = makeCtx({
      configuration: { outcome: "committed", enabledServiceIds: ["svc-one"] },
    });
    restoreAppliedSelectionFromJob(ctx, [], ["svc-one"]);
    communityServicesRef.services.push(service("svc-two"));
    await initServiceRegistry({ strict: true });
    expect(getServiceRegistry().get("svc-two")?.enabled).toBe(true);
  });

  it("restores only missing started IDs from the job's newest committed outcome without replacing the registry set", async () => {
    vi.resetModules();
    currentAdminJobTable = (await import("../../db/schema")).adminJob;
    writeBuiltInManifest(tmp, "redis");
    process.env.OPENMAPX_APPLIED_SERVICES = "api,postgis,redis";
    writeSelectionView(["api", "postgis", "redis"]);
    communityServicesRef.services = ["svc-one", "svc-two"].map((id) => ({
      repository: REPO_HASH,
      directory: `/srv/openmapx/infra/docker/state/ops-agent/community/${REPO_HASH}/${id}`,
      manifest: communityManifest(id),
      extensionId: "bundle-x",
      approvedGrants: [],
    }));
    const { initServiceRegistry, getServiceRegistry } = await import("../service-registry");
    const { restoreAppliedSelectionFromJob } = await import("../extension-installer");
    const { createDurableOpsKey } = await import("../ops-client");

    await initServiceRegistry({ strict: true });
    expect(getServiceRegistry().get("redis")?.enabled).toBe(true);
    expect(getServiceRegistry().get("svc-one")?.enabled).toBe(false);
    expect(getServiceRegistry().get("svc-two")?.enabled).toBe(false);

    const selectionKey = createDurableOpsKey("extension.selection.enable", `${JOB_ID}:bundle-x`);
    const renderKey = createDurableOpsKey("extension.config.render", `${JOB_ID}:bundle-x`);
    const ctx = makeCtx({
      // Newer committed outcome (e.g. from a later start prepare) kept svc-one
      // but no longer includes svc-two, and predates redis in the current registry.
      configuration: {
        outcome: "committed",
        revisionId: `cfg1_${"2".padStart(43, "a")}`,
        enabledServiceIds: ["api", "postgis", "svc-one"],
      },
      _configurationOutcomes: {
        [selectionKey]: {
          outcome: "committed",
          revisionId: `cfg1_${"0".padStart(43, "a")}`,
          enabledServiceIds: ["api", "postgis", "svc-one", "svc-two"],
        },
        [renderKey]: {
          outcome: "committed",
          revisionId: `cfg1_${"1".padStart(43, "a")}`,
          enabledServiceIds: ["api", "postgis", "svc-one", "svc-two"],
        },
      },
    });

    restoreAppliedSelectionFromJob(ctx, [renderKey, selectionKey], ["svc-one", "svc-two"]);

    // Missing started ID present in newest committed outcome is restored.
    expect(getServiceRegistry().get("svc-one")?.enabled).toBe(true);
    // Started ID absent from the newest committed outcome is not re-enabled.
    expect(getServiceRegistry().get("svc-two")?.enabled).toBe(false);
    // Unrelated enabled service in the current registry is preserved.
    expect(getServiceRegistry().get("redis")?.enabled).toBe(true);

    // Restoring job-local history must not make it sticky across later reloads.
    await initServiceRegistry({ strict: true });
    expect(getServiceRegistry().get("svc-one")?.enabled).toBe(false);
    expect(getServiceRegistry().get("redis")?.enabled).toBe(true);
  });
});
