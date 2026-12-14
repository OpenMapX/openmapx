import { getKillSwitch } from "../extension-store";
import { TrustedConfigurationApplyError } from "../trusted-config-outcome";
/**
 * Characterization + regression tests for the extension bundle install
 * pipeline (`installExtension`). These pin the observable behavior of the
 * orchestrated install/rollback flow and the bookkeeping writes so the
 * transaction-wrapping fix can prove it preserved them.
 *
 * Only the public `installExtension` is exercised; every host mutation
 * (docker/compose/filesystem/registry) and the db client are mocked. The
 * extension workflow is the real one, so its step cursor, resume and input
 * checks run as in production against an in-memory job row.
 */

import { itemAt } from "@openmapx/core/item-at";
import { canonicalJson } from "@openmapx/core/ops";
import type { services as coreServices } from "@openmapx/core/server";
import { afterEach, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminJob, installedExtension } from "../../db/schema";
import { createDbMock, type DbMock, makeQueryChain } from "../../test/db.js";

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
  // What the installed integrations run, as the archives the inspection mock reports.
  getIntegration: vi.fn((id: string) => ({
    id,
    manifest: { id, backend: { entry: "dist/index.js" } },
  })),
  reloadIntegrations: vi.fn().mockResolvedValue({ message: "ok", reloaded: 1, enabled: 1 }),
  failedIntegrationLoads: vi.fn().mockReturnValue([]),
  heldBackIntegrationLoads: vi.fn().mockReturnValue([]),
}));

vi.mock("../../utils/docker-compose", () => ({
  dockerComposeAction: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
}));

vi.mock("../admin-cli", () => ({
  getServiceSelectionSummary: vi.fn().mockReturnValue({ selectedRoots: [] }),
}));

vi.mock("../trusted-config-operations", () => ({
  applyTrustedConfiguration: vi.fn().mockResolvedValue({ revisionId: "revision_1" }),
}));

vi.mock("../admin-ops", () => ({
  renderAndPersistCompose: vi.fn().mockResolvedValue({ revisionId: `cfg1_${"a".repeat(43)}` }),
  serviceStart: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../agent-integrations", () => ({
  inspectIntegration: vi.fn(async (source: { url: string }) => {
    const id = /([a-z0-9-]+)\.tar\.gz$/.exec(source.url)?.[1] ?? "unknown";
    return {
      integrationId: id,
      valid: true,
      problems: [],
      manifest: { id, backend: { entry: "dist/index.js" } },
    };
  }),
  publishIntegration: vi.fn(),
  readInstalledIntegrations: vi.fn(),
  removeIntegration: vi.fn(),
  settleIntegration: vi.fn(),
}));

const installedState = vi.hoisted(() => ({
  manifest: null as Record<string, unknown> | null,
  storedKeys: [] as string[],
  sealedKeys: [] as string[],
}));
vi.mock("../extension-settings", async (actual) => ({
  ...(await actual<typeof import("../extension-settings")>()),
  installedExtensionManifest: vi.fn(async () => installedState.manifest),
  readExtensionSettingRows: vi.fn(async () =>
    installedState.storedKeys.map((key) => ({
      key,
      ciphertext: installedState.sealedKeys.includes(key) ? "sealed" : null,
    })),
  ),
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
  removeExtensionData: vi.fn(async () => ({ removed: ["volume openmapx-bundle-x-data"] })),
}));
const pendingErasures = vi.hoisted(() => new Map<string, number>());
const enforceRevocationsMock = vi.hoisted(() => vi.fn(async () => ({ flagged: [], cleared: [] })));
vi.mock("../extension-revocation-check", () => ({
  enforceRevocations: enforceRevocationsMock,
}));
vi.mock("../extension-state", () => ({
  extensionEnabled: async (id: string) => id !== "bundle-x",
  installedExtensionRecord: async () =>
    installedState.manifest ? { enabled: false, components: [] } : null,
  extensionPendingErasures: vi.fn(async (id: string) => pendingErasures.get(id) ?? 0),
}));
vi.mock("../extension-health-wait", () => ({
  waitForExtensionServicesHealthy: vi.fn(async () => undefined),
}));
vi.mock("../capability-consumers", () => ({
  capabilityEndpointSnapshot: vi.fn(async () => new Map([["data-manager", "[]"]])),
  applyChangedCapabilityConsumers: vi.fn(async () => undefined),
}));
vi.mock("../admin-job-ops", async (actual) => ({
  ...(await actual<typeof import("../admin-job-ops")>()),
  executeAdminJobOperation: vi.fn(async () => ({})),
}));

const applyEnabledIds = vi.fn();
vi.mock("../service-registry", () => ({
  restoreEnabledServiceIds: vi.fn(),
  getServiceRegistry: vi.fn(() => ({
    list: () => [SVC_DEF, SVC_TWO_DEF],
    get: (id: string) => (id === "svc-one" ? SVC_DEF : id === "svc-two" ? SVC_TWO_DEF : undefined),
    applyEnabledIds,
  })),
  initServiceRegistry: vi.fn().mockResolvedValue(undefined),
  communityServiceRepository: vi.fn((id: string) =>
    id === "svc-one" ? REPO_ONE : id === "svc-two" ? REPO_TWO : undefined,
  ),
}));

vi.mock("../community-repositories", () => ({
  inspectServiceRepository: vi.fn(),
  publishServiceRepository: vi.fn(),
  readCommunityServices: vi.fn(),
  settleServiceRepository: vi.fn(),
  removeServiceRepository: vi.fn(),
}));

vi.mock("../extension-recovery", () => ({
  withExtensionChangeLock: vi.fn((work: () => Promise<unknown>) => work()),
  recoverInterruptedExtensionChanges: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../attention", () => ({
  raiseAttention: vi.fn(async () => "inserted"),
  resolveAttention: vi.fn(async () => undefined),
}));

vi.mock("../extension-rollback-retry", () => ({
  findExtensionJobPendingRecovery: vi.fn(async () => null),
}));

import {
  failedIntegrationLoads,
  heldBackIntegrationLoads,
  reloadIntegrations,
} from "../../integration-host";
import { dockerComposeAction } from "../../utils/docker-compose";
import { getServiceSelectionSummary } from "../admin-cli";
import { JobObservationPending } from "../admin-job-failure";
import { executeAdminJobOperation } from "../admin-job-ops";
import { renderAndPersistCompose, serviceStart } from "../admin-ops";
import {
  inspectIntegration,
  publishIntegration,
  readInstalledIntegrations,
  removeIntegration,
  settleIntegration,
} from "../agent-integrations";
import { raiseAttention, resolveAttention } from "../attention";
import {
  applyChangedCapabilityConsumers,
  capabilityEndpointSnapshot,
} from "../capability-consumers";
import {
  inspectServiceRepository,
  publishServiceRepository,
  readCommunityServices,
  removeServiceRepository,
  settleServiceRepository,
} from "../community-repositories";
import {
  provisionExtensionDatabase,
  readExtensionVolumes,
  removeExtensionData,
  removeExtensionDatabase,
  removeExtensionNetworks,
  removeExtensionVolumes,
} from "../extension-data-removal";
import { ExtensionPreflightError } from "../extension-errors";
import { waitForExtensionServicesHealthy } from "../extension-health-wait";
import {
  assertNamesClaimable,
  claimNames,
  releaseNameClaims,
  tagOwnedConfigurationRows,
} from "../extension-name-claims";
import { recoverInterruptedExtensionChanges, withExtensionChangeLock } from "../extension-recovery";
import { findExtensionJobPendingRecovery } from "../extension-rollback-retry";
import { deleteExtensionSettings, stageExtensionSettings } from "../extension-settings";
import type { JobContext } from "../job-runner.js";
import { ApiOpsError } from "../ops-client";
import {
  communityServiceRepository,
  getServiceRegistry,
  initServiceRegistry,
} from "../service-registry";
import { applyTrustedConfiguration } from "../trusted-config-operations";

// The SUT is imported dynamically (after the mocks are wired) so the db mock
// factory reads `dbMock.db` only once `dbMock` is initialized — a static import
// hoists above the const and hits the temporal dead zone.
type InstallOptions = Parameters<typeof import("../extension-installer.js").installExtension>[1];
let installExtension: (
  ctx: JobContext,
  opts: InstallOptions,
) => ReturnType<typeof import("../extension-installer.js").installExtension>;
let previewExtensionInstall: typeof import("../extension-installer.js").previewExtensionInstall;
let preflightExtensionInstall: typeof import("../extension-installer.js").preflightExtensionInstall;
let removeExtension: typeof import("../extension-installer.js").removeExtension;
let handleExtensionInstallJob: typeof import("../extension-installer.js").handleExtensionInstallJob;
let handleExtensionRemoveJob: typeof import("../extension-installer.js").handleExtensionRemoveJob;
let ExtensionReviewRequiredError: typeof import("../extension-installer.js").ExtensionReviewRequiredError;
let confirmationFor: (opts: InstallOptions) => Promise<string | undefined>;
// A cold full-suite run can spend over 10s transforming this API import graph
// under worker saturation. Keep the larger budget local to this setup hook.
beforeAll(async () => {
  const installer = await import("../extension-installer.js");
  const review = await import("../extension-preview.js");
  ({
    previewExtensionInstall,
    preflightExtensionInstall,
    removeExtension,
    handleExtensionInstallJob,
    handleExtensionRemoveJob,
    ExtensionReviewRequiredError,
  } = installer);
  // The confirmation the review of these mocked inspections yields, computed
  // without calling the mocks, so call counts stay those of the install.
  confirmationFor = async (opts) => {
    const normalized = review.normalizedInstallOptions(opts);
    const inspect = inspectMock.getMockImplementation();
    const inspectArchive = vi.mocked(inspectIntegration).getMockImplementation();
    assert.isDefined(inspect);
    assert.isDefined(inspectArchive);
    const repositories = new Map();
    for (const component of normalized.manifest.services ?? [])
      if (!repositories.has(component.repo))
        repositories.set(
          component.repo,
          await inspect(
            {
              url: component.repo,
              serviceIds: review.declaredServiceIds(normalized, component.repo),
            },
            { operationKey: "opk1_test-confirmation-000" },
          ),
        );
    const integrations = new Map();
    for (const integration of normalized.manifest.integrations ?? []) {
      const result = await inspectArchive(
        { kind: "artifact", url: integration.artifact, sha256: integration.sha256 },
        { operationKey: "opk1_test-confirmation-000" },
      );
      const manifest = (result.manifest ?? {}) as Record<string, unknown>;
      integrations.set(integration.id, {
        id: integration.id,
        sha256: integration.sha256,
        backend: Boolean((manifest.backend as { entry?: string } | undefined)?.entry),
        web: Boolean((manifest.frontend as { entry?: string } | undefined)?.entry),
      });
    }
    // A snapshot the review refuses has no confirmation; the install says why.
    const preview = await review
      .reviewExtensionInstall(
        normalized,
        repositories,
        integrations,
        await review.readReviewState(normalized.manifest),
      )
      .catch(() => null);
    return preview?.confirmation ?? undefined;
  };
  installExtension = async (ctx, opts) =>
    installer.installExtension(
      ctx,
      "confirmation" in opts ? opts : { ...opts, confirmation: await confirmationFor(opts) },
    );
}, 30_000);

type ExtensionManifest = coreServices.ExtensionManifest;

// Minimal service registry entry — `expandServiceSelection` (run un-mocked
// inside applySelectionRoots) reads `svc.manifest.id`; the manifest's service
// id must be present or it reports the selection missing and throws.
const SVC_DEF = {
  manifest: { id: "svc-one", container: { digest: `sha256:${"b".repeat(64)}` } },
  isBuiltIn: false,
  enabled: false,
} as never;

const SVC_TWO_DEF = {
  manifest: { id: "svc-two", container: { digest: `sha256:${"c".repeat(64)}` } },
  isBuiltIn: false,
  enabled: false,
} as never;

const VALHALLA_DEF = {
  manifest: { id: "valhalla", container: {} },
  isBuiltIn: true,
  enabled: true,
} as never;

const JOB_ID = "00000000-0000-4000-8000-000000000001";
let currentJob: JobContext | undefined;

/**
 * A job context for the real extension workflow. Like the job runner,
 * `checkpoint` keeps `checkpointResult` equal to the job row's saved
 * checkpoint, so a second context given the same `checkpointResult` resumes
 * the job.
 */
function makeCtx(jobType: JobContext["jobType"] = "extension.install"): JobContext {
  const ctx: JobContext = {
    jobId: JOB_ID,
    jobType,
    execution: { owner: "test-runner", version: 1 },
    checkpointResult: null,
    payload: {},
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn(async (result: Record<string, unknown>) => {
      ctx.checkpointResult = result;
    }),
  };
  // The bookkeeping steps publish their cursor by assigning it; record both ways.
  let saved: JobContext["checkpointResult"] = null;
  Object.defineProperty(ctx, "checkpointResult", {
    enumerable: true,
    get: () => saved,
    set: (value: JobContext["checkpointResult"]) => {
      saved = value;
      if (value) recordSteps(ctx, value);
    },
  });
  currentJob = ctx;
  return ctx;
}

/** A keep-data uninstall of the test bundle in a new job. */
const removeBundle = () => removeExtension(makeCtx("extension.remove"), "bundle-x", "keep");

const stepLogs = new WeakMap<JobContext, string[]>();
function recordSteps(ctx: JobContext, result: Record<string, unknown>): void {
  const saved = result._extensionWorkflow as { body?: string } | undefined;
  if (!saved?.body) return;
  const log = stepLogs.get(ctx) ?? [];
  for (const name of Object.keys((JSON.parse(saved.body) as { steps: object }).steps))
    if (!log.includes(name)) log.push(name);
  stepLogs.set(ctx, log);
}
/** The install's steps in the order they first ran, by kind. */
function stepOrder(ctx: JobContext): string[] {
  const kinds = (stepLogs.get(ctx) ?? [])
    .filter((name) => !/^(repository|integration)\.settle:/.test(name))
    .map((name) =>
      name.startsWith("lifecycle:")
        ? "pull"
        : name.replace(/^(render|start|repository\.publish|integration\.publish):.*$/, "$1"),
    );
  return kinds.filter((kind, index) => kinds[index - 1] !== kind);
}

/**
 * The bookkeeping transaction's view of the database: the workflow's locked
 * read of the job row returns the current job's saved checkpoint and its
 * checkpoint update succeeds, while every other query reaches the
 * queue-driven database mock.
 */
const jobRowDatabase = new Proxy(dbMock.db, {
  get(target, property, receiver) {
    if (property === "select")
      return (...fields: unknown[]) => ({
        from: (table: unknown) =>
          table === adminJob
            ? makeQueryChain(
                currentJob
                  ? [
                      {
                        type: currentJob.jobType,
                        payload: currentJob.payload,
                        result: currentJob.checkpointResult ?? null,
                        protocol: { execution: currentJob.execution },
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
        table === adminJob
          ? makeQueryChain([{ id: currentJob?.jobId }])
          : (target.update as (table: unknown) => unknown)(table);
    return Reflect.get(target, property, receiver);
  },
});
dbMock.db.transaction.mockImplementation(async (work: (tx: unknown) => unknown) =>
  work(jobRowDatabase),
);

const INTEGRATION = {
  artifact: "https://ex.example/intg-one.tar.gz",
  id: "intg-one",
  sha256: "a".repeat(64),
};

const MANIFEST = {
  id: "bundle-x",
  name: "Bundle X",
  version: "1.2.3",
  platform: "1.0",
  services: [{ repo: "https://github.com/example/repo.git", service: "svc-one" }],
  integrations: [INTEGRATION],
} satisfies ExtensionManifest;

const TWO_REPO_MANIFEST = {
  ...MANIFEST,
  services: [
    { repo: "https://github.com/example/repo.git", service: "svc-one" },
    { repo: "https://github.com/example/other.git", service: "svc-two" },
  ],
  integrations: [],
} satisfies ExtensionManifest;

const INTEGRATION_ONLY = {
  id: "bundle-x",
  name: "Bundle X",
  version: "1.2.3",
  platform: "1.0",
  integrations: [
    { artifact: "https://ex.example/intg-one.tar.gz", id: "intg-one", sha256: "a".repeat(64) },
  ],
} satisfies ExtensionManifest;

const REPO_URL = "https://github.com/example/repo.git";
const REPO_ONE = "1111111111111111";
const REPO_TWO = "2222222222222222";
const REPO_OTHER = "3333333333333333";
const COMMIT = "d".repeat(40);

function communityManifest(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id === "svc-one" ? "Service One" : "Service Two",
    version: "1.0.0",
    quality: "community",
    container: {
      image: `registry.example.test/${id}`,
      tag: "1.0.0",
      digest: `sha256:${"b".repeat(64)}`,
    },
    ...overrides,
  };
}

function inspection(url: string, overrides: Record<string, unknown> = {}) {
  const repository = url === REPO_URL ? REPO_ONE : REPO_TWO;
  return {
    url,
    repository,
    commit: COMMIT,
    valid: true,
    problems: [],
    missingHostPaths: [],
    services: [
      { manifest: communityManifest("svc-one"), path: "svc-one" },
      { manifest: communityManifest("svc-two"), path: "svc-two" },
    ],
    ...overrides,
  };
}

function transactionFor(repository: string): string {
  return `txn1_${repository.slice(0, 1).repeat(24)}`;
}

const RECOVERY = {
  selectionBefore: [],
  touchedServiceIds: ["svc-one"],
  previouslyEnabledServiceIds: [],
};

const publishIntegrationMock = vi.mocked(publishIntegration);
const settleIntegrationMock = vi.mocked(settleIntegration);
const removeIntegrationMock = vi.mocked(removeIntegration);
const readInstalledMock = vi.mocked(readInstalledIntegrations);
const reloadMock = vi.mocked(reloadIntegrations);
const composeMock = vi.mocked(dockerComposeAction);
const inspectMock = vi.mocked(inspectServiceRepository);
const publishMock = vi.mocked(publishServiceRepository);
const settleMock = vi.mocked(settleServiceRepository);
const removeRepositoryMock = vi.mocked(removeServiceRepository);
const readCommunityMock = vi.mocked(readCommunityServices);
const recoverMock = vi.mocked(recoverInterruptedExtensionChanges);
const lockMock = vi.mocked(withExtensionChangeLock);
const serviceStartMock = vi.mocked(serviceStart);
const renderMock = vi.mocked(renderAndPersistCompose);
const writeSelectionMock = vi.mocked(applyTrustedConfiguration);
const initRegistryMock = vi.mocked(initServiceRegistry);

const INTEGRATION_TRANSACTION = `itx1_${"e".repeat(24)}`;

/** How often the bookkeeping transaction wrote the extension's parent row. */
function bookkeepingWrites(): number {
  return dbMock.db.insert.mock.calls.filter(([table]) => table === installedExtension).length;
}
/** When the bookkeeping transaction began: the last database step of the install. */
function bookkeepingOrder(): number {
  const index = dbMock.db.insert.mock.calls.findIndex(([table]) => table === installedExtension);
  return index === -1
    ? Number.POSITIVE_INFINITY
    : (dbMock.db.insert.mock.invocationCallOrder[index] ?? Number.POSITIVE_INFINITY);
}

function installedSnapshot(
  integrations: Array<{ integrationId: string; extensionId: string | null }>,
  unrecorded: string[] = [],
) {
  return {
    integrations: integrations.map((entry) => ({
      ...entry,
      status: "ok" as const,
      reason: null,
      source: null,
      files: [],
      pending: null,
    })),
    unrecorded,
  };
}

beforeEach(() => {
  // clearAllMocks resets call history but preserves mockReturnValue /
  // mockResolvedValue implementations (see integration-host.test.ts:135-139).
  vi.clearAllMocks();
  vi.mocked(getKillSwitch).mockResolvedValue({
    removed: new Map(),
    critical: new Map(),
    stale: false,
    checkedAtMs: null,
  });
  // Re-prime implementations cleared history relies on but that must persist.
  reloadMock.mockImplementation(async (_context, _id, commit) => {
    const result = { message: "ok", reloaded: 1, enabled: 1 };
    await commit?.(result);
    return result;
  });
  composeMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  inspectMock.mockImplementation(async ({ url }) => inspection(url) as never);
  publishMock.mockImplementation(async (request) => {
    const repository = request.url === REPO_URL ? REPO_ONE : REPO_TWO;
    return {
      repository,
      commit: request.commit,
      transactionId: transactionFor(repository),
      serviceIds: ["svc-one", "svc-two"],
    };
  });
  settleMock.mockImplementation(async (request) => ({
    repository: request.repository,
    outcome: request.outcome,
    changed: true,
  }));
  removeRepositoryMock.mockImplementation(async (request) => ({
    repository: request.repository,
    removed: true,
  }));
  readCommunityMock.mockResolvedValue({
    revisionId: `cfg1_${"d".repeat(43)}`,
    repositories: [],
    services: [],
    problems: ["svc-one was rejected"],
    incompatible: [],
    reportedServiceIds: ["svc-one"],
  } as never);
  publishIntegrationMock.mockImplementation(async (request) => ({
    integrationId: request.integrationId,
    transactionId: INTEGRATION_TRANSACTION,
    manifestSha256: "f".repeat(64),
  }));
  settleIntegrationMock.mockImplementation(async (request) => ({
    integrationId: request.integrationId,
    outcome: request.outcome,
    changed: true,
  }));
  removeIntegrationMock.mockImplementation(async (request) => ({
    integrationId: request.integrationId,
    removed: true,
  }));
  readInstalledMock.mockResolvedValue(
    installedSnapshot([{ integrationId: "intg-one", extensionId: "bundle-x" }]),
  );
  recoverMock.mockResolvedValue(undefined);
  lockMock.mockImplementation((work) => work());
  installedState.manifest = null;
  installedState.storedKeys = [];
  installedState.sealedKeys = [];
  vi.mocked(provisionExtensionDatabase).mockResolvedValue([]);
  vi.mocked(waitForExtensionServicesHealthy).mockResolvedValue(undefined);
  vi.mocked(executeAdminJobOperation).mockResolvedValue({} as never);
  vi.mocked(stageExtensionSettings).mockResolvedValue([]);
  vi.mocked(claimNames).mockResolvedValue([]);
  vi.mocked(removeExtensionNetworks).mockResolvedValue({ removed: [], inUse: [] });
  vi.mocked(readExtensionVolumes).mockResolvedValue({ labelled: [], foreign: [] });
  vi.mocked(getServiceSelectionSummary).mockReturnValue({ selectedRoots: [] } as never);
  vi.mocked(getServiceRegistry).mockReturnValue({
    list: () => [SVC_DEF, SVC_TWO_DEF],
    get: (id: string) => (id === "svc-one" ? SVC_DEF : id === "svc-two" ? SVC_TWO_DEF : undefined),
    applyEnabledIds,
  } as never);
});

describe("installExtension", () => {
  it.each([
    [undefined, ["0.1.0", "1.0.0", "2.0.0", "10.0.0"]],
    ["1.0.0", ["0.1.0", "1.0.0-rc.1", "1.0.0"]],
    ["10.0.0", ["2.0.0", "10.0.0"]],
  ])(
    "blocks critical preview and queued execution up to maxVersion %s",
    async (maxVersion, versions) => {
      vi.mocked(getKillSwitch).mockResolvedValue({
        removed: new Map(),
        critical: new Map([[MANIFEST.id, { reason: "Synthetic advisory", maxVersion }]]),
        stale: false,
        checkedAtMs: null,
      });
      for (const version of versions) {
        const opts = { manifest: { ...MANIFEST, version }, sourceTrust: "community" as const };
        await expect(previewExtensionInstall(opts)).rejects.toThrow(/critical/);
        await expect(installExtension(makeCtx(), opts)).rejects.toThrow(/critical/);
      }
      expect(inspectMock).not.toHaveBeenCalled();
      expect(writeSelectionMock).not.toHaveBeenCalled();
      expect(serviceStartMock).not.toHaveBeenCalled();
      expect(publishIntegrationMock).not.toHaveBeenCalled();
    },
  );
  it("refuses an extension id its admin routes could not reach, before anything else", async () => {
    const opts = { manifest: { ...MANIFEST, id: "catalog" }, sourceTrust: "community" as const };
    const message = 'Id "catalog" is reserved by OpenMapX';
    await expect(previewExtensionInstall(opts)).rejects.toThrow(message);
    await expect(installExtension(makeCtx(), opts)).rejects.toThrow(message);
    expect(inspectMock).not.toHaveBeenCalled();
    expect(writeSelectionMock).not.toHaveBeenCalled();
  });
  it("refuses a reserved component before inspecting its repository", async () => {
    const services = [{ repo: "https://github.com/acme/demo", service: "openmapx-future" }];
    const opts = { manifest: { ...MANIFEST, services }, sourceTrust: "community" as const };
    await expect(installExtension(makeCtx(), opts)).rejects.toThrow(
      'Id "openmapx-future" is reserved by OpenMapX',
    );
    expect(inspectMock).not.toHaveBeenCalled();
    expect(writeSelectionMock).not.toHaveBeenCalled();
  });
  it("lets a version newer than the advisory's maxVersion through", async () => {
    vi.mocked(getKillSwitch).mockResolvedValue({
      removed: new Map(),
      critical: new Map([[MANIFEST.id, { reason: "Fixed in 1.2.4", maxVersion: "1.2.3" }]]),
      stale: false,
      checkedAtMs: null,
    });
    const opts = { manifest: { ...MANIFEST, version: "1.2.4" }, sourceTrust: "community" as const };
    await expect(previewExtensionInstall(opts)).resolves.toBeDefined();
    await expect(installExtension(makeCtx(), opts)).resolves.toBeDefined();
  });
  it("rechecks revocation after preview while queued and permits flow once cleared", async () => {
    const opts = { manifest: MANIFEST, sourceTrust: "community" as const };
    await previewExtensionInstall(opts);
    inspectMock.mockClear();
    vi.mocked(getKillSwitch).mockResolvedValue({
      removed: new Map(),
      critical: new Map([[MANIFEST.id, { reason: "Arrived while queued", maxVersion: "2.0.0" }]]),
      stale: true,
      checkedAtMs: null,
    });
    await expect(installExtension(makeCtx(), opts)).rejects.toThrow(/critical/);
    expect(inspectMock).not.toHaveBeenCalled();
    expect(publishIntegrationMock).not.toHaveBeenCalled();
    vi.mocked(getKillSwitch).mockResolvedValue({
      removed: new Map(),
      critical: new Map(),
      stale: true,
      checkedAtMs: null,
    });
    await expect(installExtension(makeCtx(), opts)).resolves.toBeDefined();
  });
  it("refuses a first install without a matching confirmation", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                exposure: { hostPorts: [{ host: 8080, container: 80 }] },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    for (const confirmation of [undefined, "f".repeat(64)])
      await expect(
        installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community", confirmation }),
      ).rejects.toThrow("This extension needs a fresh review and explicit confirmation");
    expect(publishMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();

    const preview = await previewExtensionInstall({ manifest: MANIFEST, sourceTrust: "community" });
    expect(preview).toMatchObject({
      services: [
        {
          id: "svc-one",
          repositoryCommit: COMMIT,
          hostPorts: [{ bindAddress: "127.0.0.1", host: 8080, container: 80 }],
          securityRating: { hostPorts: 1 },
        },
      ],
    });
    await expect(
      installExtension(makeCtx(), {
        manifest: MANIFEST,
        sourceTrust: "community",
        confirmation: preview.confirmation ?? undefined,
      }),
    ).resolves.toEqual({ id: "bundle-x", components: 2 });
  });

  it("requires a fresh confirmation even when an update adds no grants", async () => {
    installedState.manifest = MANIFEST;
    const opts = { manifest: { ...MANIFEST, version: "2.0.0" }, sourceTrust: "community" as const };
    const preview = await previewExtensionInstall(opts);
    expect(preview.changes?.reviewRequired).toBe(false);
    for (const confirmation of [undefined, "f".repeat(64)]) {
      await expect(installExtension(makeCtx(), { ...opts, confirmation })).rejects.toThrow(
        "This extension needs a fresh review and explicit confirmation",
      );
    }
    expect(publishMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    await expect(
      installExtension(makeCtx(), { ...opts, confirmation: preview.confirmation ?? undefined }),
    ).resolves.toMatchObject({ id: "bundle-x" });
  });

  it("stops an update that adds a grant without a review, before any mutation", async () => {
    installedState.manifest = MANIFEST;
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                container: {
                  image: "registry.example.test/svc-one",
                  tag: "1.0.0",
                  digest: `sha256:${"b".repeat(64)}`,
                  privileged: true,
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    const error = await installExtension(makeCtx(), {
      manifest: MANIFEST,
      sourceTrust: "community",
      confirmation: undefined,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExtensionReviewRequiredError);
    expect((error as InstanceType<typeof ExtensionReviewRequiredError>).changes.grants).toEqual([
      { serviceId: "svc-one", added: ["privileged"], removed: [] },
    ]);
    expect((error as Error).message).toContain("privileged");
    expect(publishMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    expect(executeAdminJobOperation).not.toHaveBeenCalled();
  });

  it("stops an update that adds an integration with backend code without a review, before any mutation", async () => {
    installedState.manifest = { ...MANIFEST, integrations: [] };
    const error = await installExtension(makeCtx(), {
      manifest: MANIFEST,
      sourceTrust: "community",
      confirmation: undefined,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExtensionReviewRequiredError);
    expect((error as InstanceType<typeof ExtensionReviewRequiredError>).changes).toMatchObject({
      addedIntegrations: ["intg-one"],
      addedCode: { backend: true, web: false },
      reviewRequired: true,
    });
    expect((error as Error).message).toContain("integrations: intg-one");
    expect((error as Error).message).toContain("code that runs in the API");
    expect(publishMock).not.toHaveBeenCalled();
    expect(publishIntegrationMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    expect(executeAdminJobOperation).not.toHaveBeenCalled();
  });

  it("stops an update whose publisher changed, before any mutation", async () => {
    installedState.manifest = MANIFEST;
    const { ExtensionPreflightError } = await import("../extension-errors");
    vi.mocked(assertNamesClaimable).mockRejectedValueOnce(
      new ExtensionPreflightError("Service was installed from another publisher"),
    );
    const error = await installExtension(makeCtx(), {
      manifest: MANIFEST,
      sourceTrust: "community",
      confirmation: undefined,
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("publisher");
    expect(publishMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();
  });

  it("refuses a verified install whose service names a tag, in the job's own preflight", async () => {
    const manifest = {
      ...MANIFEST,
      services: [{ repo: REPO_URL, service: "svc-one", ref: "v1.0.0" }],
    };
    await expect(preflightExtensionInstall({ manifest, sourceTrust: "verified" })).rejects.toThrow(
      "Verified extension must pin every service to a full commit",
    );
    await expect(
      preflightExtensionInstall({ manifest, sourceTrust: "community" }),
    ).resolves.toBeDefined();
  });

  it("refuses a verified install whose repository resolved to another commit than the pinned one, before any mutation", async () => {
    const opts = {
      manifest: {
        ...MANIFEST,
        services: [{ repo: REPO_URL, service: "svc-one", ref: "a".repeat(40) }],
      },
      sourceTrust: "verified" as const,
    };
    await expect(installExtension(makeCtx(), opts)).rejects.toThrow(
      `Service repository "${REPO_URL}" resolved to a commit other than the one the catalogue pinned`,
    );
    expect(publishMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    inspectMock.mockImplementation(
      async ({ url }) => inspection(url, { commit: "a".repeat(40) }) as never,
    );
    await expect(installExtension(makeCtx(), opts)).resolves.toMatchObject({ id: "bundle-x" });
  });

  it("refuses a manifest that needs a web protocol this release does not provide", async () => {
    await expect(
      preflightExtensionInstall({
        manifest: { ...MANIFEST, id: "maps", webPlatform: "9.0" },
        sourceTrust: "community",
      }),
    ).rejects.toThrow('Extension "maps" requires web platform >= 9.0 (this is 1.0).');
  });

  it.each([
    ["commit", { commit: "e".repeat(40) }],
    ["image digest", { digest: `sha256:${"9".repeat(64)}` }],
  ])(
    "refuses the confirmation of a repository whose %s moved after the review, before any mutation",
    async (_what, moved) => {
      const opts = { manifest: MANIFEST, sourceTrust: "community" as const };
      const reviewed = await confirmationFor(opts);
      inspectMock.mockImplementation(
        async ({ url }) =>
          inspection(url, {
            ...("commit" in moved ? { commit: moved.commit } : {}),
            services: [
              {
                manifest: communityManifest("svc-one", {
                  container: {
                    image: "registry.example.test/svc-one",
                    tag: "1.0.0",
                    digest: "digest" in moved ? moved.digest : `sha256:${"b".repeat(64)}`,
                  },
                }),
                path: "svc-one",
              },
            ],
          }) as never,
      );
      await expect(
        installExtension(makeCtx(), { ...opts, confirmation: reviewed }),
      ).rejects.toThrow("This extension needs a fresh review and explicit confirmation");
      expect(publishMock).not.toHaveBeenCalled();
      expect(stageExtensionSettings).not.toHaveBeenCalled();
    },
  );

  it("refuses an empty value supplied for a setting, before any mutation", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                configSchema: { properties: { SVC_REGION: { type: "string" } } },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    const manifest = {
      ...MANIFEST,
      config: [{ key: "region", targets: [{ component: "service:svc-one", key: "SVC_REGION" }] }],
    } as ExtensionManifest;
    await expect(
      installExtension(makeCtx(), {
        manifest,
        sourceTrust: "community",
        settings: [{ key: "region", value: "" }],
      }),
    ).rejects.toThrow('Setting "region" has no value');
    expect(stageExtensionSettings).not.toHaveBeenCalled();
  });

  it('succeeds through settings.stage when optional settings with default "" are not supplied', async () => {
    const actualSettings =
      await vi.importActual<typeof import("../extension-settings")>("../extension-settings");
    const insertedRows: Array<Record<string, unknown>> = [];
    const fakeTx = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      delete: () => ({ where: async () => undefined }),
      insert: () => ({
        values: (row: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            insertedRows.push(row);
          },
          onConflictDoNothing: () => ({
            returning: async () => {
              insertedRows.push(row);
              return [{ key: row.key }];
            },
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    };
    vi.mocked(stageExtensionSettings).mockImplementation((_tx, targetManifest, supplied, opts) =>
      actualSettings.stageExtensionSettings(fakeTx as never, targetManifest, supplied, opts),
    );
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                configSchema: {
                  properties: {
                    CROWD_LICENSE: { type: "string", default: "" },
                    CROWD_SOURCE_URI: { type: "string", default: "" },
                    INGEST_FEEDS: { type: "string", default: "" },
                  },
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    const manifest = {
      ...MANIFEST,
      config: [
        {
          key: "crowdLicense",
          default: "",
          targets: [{ component: "service:svc-one", key: "CROWD_LICENSE" }],
        },
        {
          key: "crowdSourceUri",
          default: "",
          targets: [{ component: "service:svc-one", key: "CROWD_SOURCE_URI" }],
        },
        {
          key: "ingestFeeds",
          default: "",
          targets: [{ component: "service:svc-one", key: "INGEST_FEEDS" }],
        },
      ],
    } as ExtensionManifest;
    const opts = { manifest, sourceTrust: "community" as const };
    const confirmation = await confirmationFor(opts);
    await expect(installExtension(makeCtx(), { ...opts, confirmation })).resolves.toEqual({
      id: "bundle-x",
      components: 2,
    });
    expect(insertedRows).toEqual([]);

    // Supplying "" for an optional setting is also accepted as unset.
    await expect(
      installExtension(makeCtx(), {
        ...opts,
        confirmation,
        settings: [{ key: "crowdLicense", value: "" }],
      }),
    ).resolves.toEqual({ id: "bundle-x", components: 2 });
    expect(insertedRows).toEqual([]);
  });

  it("requires confirmation before sharing a stored secret with another grant-free service", async () => {
    const targets = TWO_REPO_MANIFEST.services.map(({ service }) => ({
      component: `service:${service}`,
      key: "SVC_TOKEN",
    }));
    const setting = { key: "token", secret: true, generated: true, targets };
    installedState.manifest = {
      ...TWO_REPO_MANIFEST,
      services: TWO_REPO_MANIFEST.services.slice(0, 1),
      config: [{ ...setting, targets: targets.slice(0, 1) }],
    };
    installedState.storedKeys = ["token"];
    installedState.sealedKeys = ["token"];
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: TWO_REPO_MANIFEST.services
            .filter(({ repo }) => repo === url)
            .map(({ service }) => ({
              manifest: communityManifest(service, {
                configSchema: {
                  properties: { SVC_TOKEN: { type: "string", "x-openmapx-secret": true } },
                },
              }),
              path: service,
            })),
        }) as never,
    );
    const opts = {
      manifest: { ...TWO_REPO_MANIFEST, config: [setting] },
      sourceTrust: "community" as const,
    };
    await expect(
      installExtension(makeCtx(), {
        ...opts,
        manifest: { ...opts.manifest, integrations: [INTEGRATION] },
        confirmation: undefined,
      }),
    ).rejects.toThrow(/integrations: intg-one.*secret recipients: token/);
    await expect(installExtension(makeCtx(), { ...opts, confirmation: undefined })).rejects.toThrow(
      "secret recipients: token",
    );
    // An intervening version dropped the declaration but kept the generated value.
    installedState.manifest = { ...installedState.manifest, config: [] };
    await expect(installExtension(makeCtx(), { ...opts, confirmation: undefined })).rejects.toThrow(
      "secret recipients: token",
    );
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    expect(publishMock).not.toHaveBeenCalled();
    const confirmation = await confirmationFor(opts);
    await expect(installExtension(makeCtx(), { ...opts, confirmation })).resolves.toMatchObject({
      components: 2,
    });
  });

  it("stops an update that adds a host port or a required setting without a review", async () => {
    installedState.manifest = MANIFEST;
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                exposure: { hostPorts: [{ host: 8089, container: 8080 }] },
                configSchema: {
                  properties: { SVC_INSTANCE: { type: "string" } },
                  required: ["SVC_INSTANCE"],
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    const manifest = {
      ...MANIFEST,
      config: [
        { key: "instance", targets: [{ component: "service:svc-one", key: "SVC_INSTANCE" }] },
      ],
    } satisfies ExtensionManifest;
    const error = await installExtension(makeCtx(), {
      manifest,
      sourceTrust: "community",
      confirmation: undefined,
      settings: [{ key: "instance", value: "maps.example.org" }],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExtensionReviewRequiredError);
    expect((error as InstanceType<typeof ExtensionReviewRequiredError>).changes).toMatchObject({
      addedHostPorts: ["8089/tcp/127.0.0.1"],
      addedRequiredSettings: ["instance"],
      reviewRequired: true,
    });
    expect((error as Error).message).toContain("host ports: 8089/tcp/127.0.0.1");
    expect((error as Error).message).toContain("required settings: instance");
    expect(publishMock).not.toHaveBeenCalled();
    expect(serviceStartMock).not.toHaveBeenCalled();
  });

  it("runs the steps in order and publishes the grants the review approved", async () => {
    installedState.manifest = null;
    const ctx = makeCtx();
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                requests: {
                  platformServices: ["postgis"],
                  reachableByPlatform: true,
                  database: { roles: [{ name: "svc_writer", privileges: ["create-schema:svc"] }] },
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    await installExtension(ctx, { manifest: MANIFEST, sourceTrust: "community" });
    expect(stepOrder(ctx)).toEqual([
      "preflight",
      "selection.before",
      "inspections",
      "review",
      "volumes.before",
      "settings.stage",
      "names.claim",
      "repository.publish",
      "database.provision",
      "selection.enable",
      "render",
      "pull",
      "start",
      "health.wait",
      "integration.publish",
      "bookkeeping",
      "consumers.apply",
    ]);
    expect(publishMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serviceIds: ["svc-one"],
        approvedGrants: {
          "svc-one": [
            "database-role:svc_writer",
            "platform-service:postgis",
            "reachable-by-platform",
          ],
        },
      }),
      expect.anything(),
    );
    expect(applyChangedCapabilityConsumers).toHaveBeenCalledWith(
      expect.anything(),
      new Map([["data-manager", "[]"]]),
      "Bundle X",
    );
  });

  it("publishes and records an optional service but neither selects, starts nor waits for it", async () => {
    const manifest = {
      ...MANIFEST,
      services: [
        { repo: REPO_URL, service: "svc-one" },
        { repo: REPO_URL, service: "svc-two", optional: true },
      ],
    } satisfies ExtensionManifest;
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            { manifest: communityManifest("svc-one"), path: "svc-one" },
            {
              manifest: communityManifest("svc-two", {
                container: {
                  image: "registry.example.test/svc-two",
                  tag: "1.0.0",
                  digest: `sha256:${"b".repeat(64)}`,
                  gpu: { driver: "nvidia", count: 1, capabilities: ["gpu"] },
                },
              }),
              path: "svc-two",
            },
          ],
        }) as never,
    );
    vi.mocked(communityServiceRepository).mockImplementation(() => REPO_ONE);
    try {
      await installExtension(makeCtx(), { manifest, sourceTrust: "community" });
    } finally {
      vi.mocked(communityServiceRepository).mockImplementation((id: string) =>
        id === "svc-one" ? REPO_ONE : id === "svc-two" ? REPO_TWO : undefined,
      );
    }
    expect(publishMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serviceIds: ["svc-one", "svc-two"],
        approvedGrants: { "svc-one": [], "svc-two": ["gpu"] },
      }),
      expect.anything(),
    );
    expect(writeSelectionMock).toHaveBeenCalledWith(
      expect.objectContaining({ selectedRoots: ["svc-one"] }),
    );
    expect(serviceStartMock.mock.calls.map(([id]) => id)).toEqual(["svc-one"]);
    expect(waitForExtensionServicesHealthy).toHaveBeenCalledWith(
      [{ id: "svc-one", hasHealthcheck: false }],
      expect.anything(),
    );
    const componentRows = dbMock.db.insert.mock.results
      .map(
        (result) =>
          (result.value as { values: ReturnType<typeof vi.fn> }).values.mock.calls[0]?.[0],
      )
      .find((rows) => Array.isArray(rows) && rows.some((row) => row.kind === "service"));
    expect(componentRows.map((row: { componentId: string }) => row.componentId)).toEqual([
      "svc-one",
      "svc-two",
      "intg-one",
    ]);
  });

  it("records what was approved, in its stored form", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                container: {
                  image: "registry.example.test/svc-one",
                  tag: "1.0.0",
                  digest: `sha256:${"b".repeat(64)}`,
                  capAdd: ["NET_ADMIN", "CHOWN"],
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    const values = dbMock.db.insert.mock.results.map(
      (result) => (result.value as { values: ReturnType<typeof vi.fn> }).values.mock.calls[0]?.[0],
    );
    const parent = values.find((row) => row && !Array.isArray(row) && row.id === "bundle-x");
    expect(parent).toMatchObject({
      enabled: true,
      approvedGrants: { "svc-one": ["capability:CHOWN", "capability:NET_ADMIN"] },
    });
    const components = values.find((rows) => Array.isArray(rows));
    expect(components).toContainEqual({
      extensionId: "bundle-x",
      kind: "service",
      componentId: "svc-one",
      resolvedCommit: COMMIT,
      imageDigest: `sha256:${"b".repeat(64)}`,
    });
    expect(tagOwnedConfigurationRows).toHaveBeenCalledWith(
      expect.anything(),
      "bundle-x",
      expect.arrayContaining([{ kind: "service", id: "svc-one" }]),
    );
  });

  it("rolls a first install back completely when the services do not become healthy", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                requests: {
                  platformServices: ["postgis"],
                  database: { roles: [{ name: "svc_writer", privileges: ["create-schema:svc"] }] },
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    vi.mocked(provisionExtensionDatabase).mockResolvedValue([
      { name: "svc_writer", created: true, schemas: ["svc"] },
    ]);
    vi.mocked(stageExtensionSettings).mockResolvedValue(["secretsKey"]);
    vi.mocked(claimNames).mockResolvedValue([
      { kind: "service", name: "svc-one", source: "https://github.com/example/repo.git" },
    ]);
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(
      new Error("Services did not become healthy within 15 minutes: svc-one (running, unhealthy)"),
    );
    const ctx = makeCtx();
    const error = await installExtension(ctx, {
      manifest: MANIFEST,
      sourceTrust: "community",
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(
      'Install failed at step "health.wait": Services did not become healthy within 15 minutes: svc-one (running, unhealthy)',
    );
    expect((error as { result?: unknown }).result).toEqual({
      failedStep: "health.wait",
      rollback: { outcome: "completed" },
      configuration: null,
    });
    expect(
      composeMock.mock.calls.filter(([, action]) => action === "remove").map(([id]) => id),
    ).toEqual(["svc-one"]);
    expect(removeExtensionVolumes).toHaveBeenCalledTimes(1);
    expect(removeExtensionNetworks).toHaveBeenCalledTimes(1);
    expect(removeExtensionDatabase).toHaveBeenLastCalledWith(
      { extensionId: "bundle-x", roles: ["svc_writer"] },
      expect.anything(),
    );
    expect(settleMock.mock.calls.map(([request]) => request.outcome)).toEqual([
      "rollback",
      "release",
    ]);
    expect(releaseNameClaims).toHaveBeenCalledWith(expect.anything(), "bundle-x", [
      { kind: "service", name: "svc-one", source: "https://github.com/example/repo.git" },
    ]);
    expect(deleteExtensionSettings).toHaveBeenCalledWith(expect.anything(), "bundle-x", [
      "secretsKey",
    ]);
    expect(bookkeepingWrites()).toBe(0);
    // The selection is restored as the default, which no file holds.
    expect(writeSelectionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ selectedRoots: [] }),
    );
  });

  it("keeps the volumes an earlier installation left when a reinstall fails", async () => {
    // An uninstall keeps the data; the reinstall's rollback removes only what it created.
    vi.mocked(readExtensionVolumes).mockResolvedValue({
      labelled: ["openmapx_openmapx-svc-one-data"],
      foreign: [],
    });
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(new Error("unhealthy"));
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow('Install failed at step "health.wait"');
    expect(readExtensionVolumes).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readExtensionVolumes).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(stageExtensionSettings).mock.invocationCallOrder[0] ?? 0,
    );
    expect(removeExtensionVolumes).toHaveBeenCalledWith(
      "bundle-x",
      expect.objectContaining({ keep: ["openmapx_openmapx-svc-one-data"] }),
    );
  });

  it("keeps the first attempt's record of existing volumes when a resumed job rolls back", async () => {
    vi.mocked(readExtensionVolumes).mockResolvedValueOnce({
      labelled: ["openmapx_openmapx-svc-one-data"],
      foreign: [],
    });
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValueOnce(
      new JobObservationPending("recovery_required"),
    );
    const ctx = makeCtx();
    await expect(
      installExtension(ctx, { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toBeInstanceOf(JobObservationPending);
    // By the resumed run, the failed install's new volume carries the label too.
    vi.mocked(readExtensionVolumes).mockResolvedValue({
      labelled: ["openmapx_openmapx-svc-one-data", "openmapx_openmapx-svc-one-cache"],
      foreign: [],
    });
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(new Error("unhealthy"));
    const resumed = makeCtx();
    resumed.checkpointResult = ctx.checkpointResult;
    await expect(
      installExtension(resumed, { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow('Install failed at step "health.wait"');
    expect(readExtensionVolumes).toHaveBeenCalledTimes(1);
    expect(removeExtensionVolumes).toHaveBeenCalledWith(
      "bundle-x",
      expect.objectContaining({ keep: ["openmapx_openmapx-svc-one-data"] }),
    );
  });

  it("refuses a declared volume that exists with another extension's label, before any mutation", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                volumes: [{ name: "openmapx-svc-one-data", mountAt: "/data" }],
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    vi.mocked(readExtensionVolumes).mockResolvedValue({
      labelled: [],
      foreign: [{ volume: "openmapx-svc-one-data", extensionId: "other-ext" }],
    });
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(
      'Volume "openmapx-svc-one-data" already exists and belongs to extension "other-ext"',
    );
    expect(readExtensionVolumes).toHaveBeenCalledWith(
      "bundle-x",
      expect.objectContaining({ volumes: ["openmapx-svc-one-data"] }),
    );
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("restores a default selection as the default, not as a file", async () => {
    vi.mocked(getServiceSelectionSummary).mockReturnValue({
      source: "default",
      selectedRoots: [],
    } as never);
    composeMock.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow('Install failed at step "pull"');
    expect(writeSelectionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "serviceSelection.apply",
        selectedRoots: [],
        defaultSelection: true,
      }),
    );
  });

  describe("a rollback that cannot finish", () => {
    const ROLE_SERVICE = () =>
      inspectMock.mockImplementation(
        async ({ url }) =>
          inspection(url, {
            services: [
              {
                manifest: communityManifest("svc-one", {
                  requests: {
                    platformServices: ["postgis"],
                    database: {
                      roles: [{ name: "svc_writer", privileges: ["create-schema:svc"] }],
                    },
                  },
                }),
                path: "svc-one",
              },
            ],
          }) as never,
      );
    const opts = { manifest: MANIFEST, sourceTrust: "community" as const };
    const resumedFrom = (ctx: JobContext) => {
      const resumed = makeCtx();
      resumed.checkpointResult = ctx.checkpointResult;
      return resumed;
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.mocked(stageExtensionSettings).mockResolvedValue(["secretsKey"]);
      vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(new Error("unhealthy"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("stays pending, names what it left behind and retries until the undo succeeds", async () => {
      ROLE_SERVICE();
      vi.mocked(provisionExtensionDatabase).mockResolvedValue([
        { name: "svc_writer", created: true, schemas: ["svc"] },
      ]);
      vi.mocked(claimNames).mockResolvedValue([
        { kind: "service", name: "svc-one", source: REPO_URL },
        { kind: "database-role", name: "svc_writer", source: REPO_URL },
      ]);
      vi.mocked(removeExtensionDatabase).mockRejectedValueOnce(
        new ExtensionPreflightError('Database role "svc_writer" is in use'),
      );
      const ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      // The repository is restored but the job keeps its recovery note.
      expect(settleMock.mock.calls.map(([request]) => request.outcome)).toEqual(["rollback"]);
      expect(writeSelectionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ selectedRoots: [] }),
      );
      expect(releaseNameClaims).not.toHaveBeenCalled();
      expect(deleteExtensionSettings).not.toHaveBeenCalled();
      expect(ctx.checkpointResult).toMatchObject({
        failedStep: "health.wait",
        rollback: {
          outcome: "incomplete",
          leftBehind: [
            "database role svc_writer",
            `recovery note of service repository ${REPO_ONE}`,
            "name claims",
            "settings",
          ],
        },
      });
      expect(raiseAttention).toHaveBeenCalledWith(
        expect.objectContaining({
          key: `extension-rollback:${JOB_ID}`,
          code: "extension-rollback",
          params: { operation: "install", extensionId: expect.any(String) },
          severity: "critical",
          source: "extensions",
          action: {
            label: "Open the job",
            href: `/admin/activity?tab=jobs&job=${JOB_ID}&source=application`,
          },
        }),
      );
      const firstKey = vi.mocked(removeExtensionDatabase).mock.calls[0]?.[1].operationKey;

      // Too early for the next attempt: nothing is tried again.
      vi.clearAllMocks();
      const early = resumedFrom(ctx);
      await expect(installExtension(early, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(removeExtensionDatabase).not.toHaveBeenCalled();

      vi.setSystemTime(Date.now() + 3 * 60_000);
      const later = resumedFrom(early);
      const error = await installExtension(later, opts).catch((caught: unknown) => caught);
      expect((error as { result?: unknown }).result).toEqual({
        failedStep: "health.wait",
        rollback: { outcome: "completed" },
        configuration: null,
      });
      // Only the undo that failed runs again, under a new operation.
      expect(removeExtensionDatabase).toHaveBeenCalledTimes(1);
      expect(vi.mocked(removeExtensionDatabase).mock.calls[0]?.[1].operationKey).not.toBe(firstKey);
      expect(composeMock).not.toHaveBeenCalled();
      expect(settleMock.mock.calls.map(([request]) => request.outcome)).toEqual(["release"]);
      expect(releaseNameClaims).toHaveBeenCalledTimes(1);
      expect(deleteExtensionSettings).toHaveBeenCalledWith(expect.anything(), "bundle-x", [
        "secretsKey",
      ]);
      expect(resolveAttention).toHaveBeenCalledWith(`extension-rollback:${JOB_ID}`);
    });

    it("keeps a selection change made between the failure and a retried rollback", async () => {
      vi.mocked(getServiceSelectionSummary).mockResolvedValue({
        source: "file",
        selectedRoots: ["svc-two"],
      } as never);
      settleMock.mockRejectedValueOnce(new Error("agent unavailable"));
      const ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(writeSelectionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ selectedRoots: ["svc-two", "svc-one"] }),
      );
      // Meanwhile the administrator deselects svc-two and selects another service.
      vi.mocked(getServiceSelectionSummary).mockResolvedValue({
        source: "file",
        selectedRoots: ["svc-one", "valhalla"],
      } as never);
      vi.mocked(getServiceRegistry).mockReturnValue({
        list: () => [SVC_DEF, SVC_TWO_DEF, VALHALLA_DEF],
        get: () => undefined,
        applyEnabledIds,
      } as never);
      vi.setSystemTime(Date.now() + 3 * 60_000);
      writeSelectionMock.mockClear();
      const error = await installExtension(resumedFrom(ctx), opts).catch(
        (caught: unknown) => caught,
      );
      expect((error as { result?: unknown }).result).toMatchObject({
        rollback: { outcome: "completed" },
      });
      // Only what the install added goes; the administrator's change stays.
      expect(writeSelectionMock).toHaveBeenCalledTimes(1);
      expect(writeSelectionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ selectedRoots: ["valhalla"] }),
      );
      expect(writeSelectionMock.mock.calls[0]?.[0]).not.toHaveProperty("defaultSelection");
    });

    it("stops instead of overwriting a selection that names a service the rollback removes", async () => {
      settleMock.mockRejectedValueOnce(new Error("agent unavailable"));
      const ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      // Selected meanwhile: a service the registry no longer has.
      vi.mocked(getServiceSelectionSummary).mockResolvedValue({
        source: "file",
        selectedRoots: ["svc-one", "svc-two"],
      } as never);
      vi.mocked(getServiceRegistry).mockReturnValue({
        list: () => [SVC_DEF],
        get: () => undefined,
        applyEnabledIds,
      } as never);
      vi.setSystemTime(Date.now() + 3 * 60_000);
      writeSelectionMock.mockClear();
      const resumed = resumedFrom(ctx);
      await expect(installExtension(resumed, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(writeSelectionMock).not.toHaveBeenCalled();
      expect(resumed.checkpointResult).toMatchObject({
        rollback: {
          outcome: "incomplete",
          leftBehind: expect.arrayContaining([
            "service selection: svc-two is selected but no longer installed",
          ]),
        },
      });
      expect(releaseNameClaims).not.toHaveBeenCalled();
    });

    it("keeps the job pending and the repositories unsettled when a container cannot be removed", async () => {
      composeMock.mockImplementation(async (_service, action) => ({
        exitCode: action === "remove" ? 1 : 0,
        stdout: "",
        stderr: "",
      }));
      const ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(settleMock).not.toHaveBeenCalled();
      expect(ctx.checkpointResult).toMatchObject({
        rollback: {
          outcome: "incomplete",
          leftBehind: expect.arrayContaining([
            "container of svc-one",
            `service repository ${REPO_ONE}`,
            "settings",
          ]),
        },
      });
      expect(
        vi
          .mocked(ctx.log)
          .mock.calls.map(([line]) => line)
          .join("\n"),
      ).toContain("Left behind: container of svc-one");
    });

    it("restores the selection but keeps the repositories when volumes cannot be removed", async () => {
      vi.mocked(removeExtensionVolumes).mockRejectedValueOnce(
        new ExtensionPreflightError("Volume openmapx-svc-one-data is still in use"),
      );
      const ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(settleMock.mock.calls.map(([request]) => request.outcome)).toEqual(["rollback"]);
      expect(writeSelectionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ selectedRoots: [] }),
      );
      expect(ctx.checkpointResult).toMatchObject({
        rollback: { leftBehind: expect.arrayContaining(["volumes and networks"]) },
      });
    });

    it("stops retrying on its own after the last attempt and stays pending", async () => {
      composeMock.mockImplementation(async (_service, action) => ({
        exitCode: action === "remove" ? 1 : 0,
        stdout: "",
        stderr: "",
      }));
      let ctx = makeCtx();
      const logs: string[] = [];
      const run = async () => {
        await expect(installExtension(ctx, opts)).rejects.toMatchObject({
          reason: "recovery_required",
        });
        logs.push(...vi.mocked(ctx.log).mock.calls.map(([line]) => line));
      };
      await run();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        vi.setSystemTime(Date.now() + 60 * 60_000);
        ctx = resumedFrom(ctx);
        await run();
      }
      expect(
        composeMock.mock.calls.filter(([, action]) => action === "remove").length,
      ).toBeLessThanOrEqual(4);
      const whatNow =
        "Automatic retries have ended: this job does not try again on its own. " +
        "Once what blocks it is resolved, an administrator retries its recovery from the job in Activity " +
        `or with "openmapx extensions recover ${JOB_ID}". Until then, other extension changes are refused.`;
      expect(vi.mocked(raiseAttention).mock.calls.at(-1)?.[0].detail).toContain(whatNow);
      expect(logs.filter((line) => line.startsWith("Rollback did not finish")).at(-1)).toContain(
        whatNow,
      );
      expect(logs.join("\n")).not.toContain("next time it runs");
      expect(ctx.checkpointResult).toMatchObject({
        rollback: { outcome: "incomplete", nextAttemptAt: null },
      });
    });

    it("says when it tries again and links the attention item to the job", async () => {
      composeMock.mockImplementation(async (_service, action) => ({
        exitCode: action === "remove" ? 1 : 0,
        stdout: "",
        stderr: "",
      }));
      const ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(ctx.checkpointResult).toMatchObject({
        rollback: {
          outcome: "incomplete",
          nextAttemptAt: new Date(Date.now() + 2 * 60_000).toISOString(),
        },
      });
      expect(vi.mocked(raiseAttention).mock.calls.at(-1)?.[0]).toMatchObject({
        action: {
          label: "Open the job",
          href: `/admin/activity?tab=jobs&job=${JOB_ID}&source=application`,
        },
        detail: expect.stringContaining(
          `It is tried again at ${new Date(Date.now() + 2 * 60_000).toISOString()}. ` +
            "To try sooner once what blocks it is resolved, retry its recovery from the job in Activity " +
            `or with "openmapx extensions recover ${JOB_ID}". Until it has finished, other extension changes are refused.`,
        ),
      });
    });

    it("tries again at once when an administrator retries it after the automatic retries ended", async () => {
      composeMock.mockImplementation(async (_service, action) => ({
        exitCode: action === "remove" ? 1 : 0,
        stdout: "",
        stderr: "",
      }));
      const removals = () =>
        composeMock.mock.calls.filter(([, action]) => action === "remove").length;
      let ctx = makeCtx();
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        vi.setSystemTime(Date.now() + 60 * 60_000);
        ctx = resumedFrom(ctx);
        await expect(installExtension(ctx, opts)).rejects.toMatchObject({
          reason: "recovery_required",
        });
      }
      const ended = removals();

      // What the retry action writes into the job's result.
      ctx = resumedFrom(ctx);
      ctx.checkpointResult = {
        ...ctx.checkpointResult,
        rollbackRetry: { requestedAt: new Date().toISOString() },
      };
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(removals()).toBe(ended + 1);
      // The schedule starts again: the next attempt waits its first delay.
      vi.setSystemTime(Date.now() + 60_000);
      ctx = resumedFrom(ctx);
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(removals()).toBe(ended + 1);
      vi.setSystemTime(Date.now() + 2 * 60_000);
      ctx = resumedFrom(ctx);
      await expect(installExtension(ctx, opts)).rejects.toMatchObject({
        reason: "recovery_required",
      });
      expect(removals()).toBe(ended + 2);
    });
  });

  it("removes the roles it claimed before releasing their claims when provisioning fails", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                requests: {
                  platformServices: ["postgis"],
                  database: { roles: [{ name: "svc_writer", privileges: ["create-schema:svc"] }] },
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    const roleClaim = { kind: "database-role" as const, name: "svc_writer", source: REPO_URL };
    vi.mocked(claimNames).mockResolvedValue([
      { kind: "service", name: "svc-one", source: REPO_URL },
      roleClaim,
    ]);
    // The agent may have created the role before it failed.
    vi.mocked(provisionExtensionDatabase).mockRejectedValue(new Error("helper exited with 2"));
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow('Install failed at step "database.provision"');
    expect(removeExtensionDatabase).toHaveBeenCalledWith(
      { extensionId: "bundle-x", roles: ["svc_writer"] },
      expect.anything(),
    );
    expect(vi.mocked(removeExtensionDatabase).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(releaseNameClaims).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("keeps the claims of roles it could not remove", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      inspectMock.mockImplementation(
        async ({ url }) =>
          inspection(url, {
            services: [
              {
                manifest: communityManifest("svc-one", {
                  requests: {
                    platformServices: ["postgis"],
                    database: {
                      roles: [{ name: "svc_writer", privileges: ["create-schema:svc"] }],
                    },
                  },
                }),
                path: "svc-one",
              },
            ],
          }) as never,
      );
      vi.mocked(claimNames).mockResolvedValue([
        { kind: "database-role", name: "svc_writer", source: REPO_URL },
      ]);
      vi.mocked(provisionExtensionDatabase).mockRejectedValue(new Error("helper exited with 2"));
      vi.mocked(removeExtensionDatabase).mockRejectedValueOnce(
        new ExtensionPreflightError('Database role "svc_writer" belongs to another extension'),
      );
      const ctx = makeCtx();
      await expect(
        installExtension(ctx, { manifest: MANIFEST, sourceTrust: "community" }),
      ).rejects.toMatchObject({ reason: "recovery_required" });
      expect(releaseNameClaims).not.toHaveBeenCalled();
      expect(ctx.checkpointResult).toMatchObject({
        rollback: {
          leftBehind: expect.arrayContaining(["database role svc_writer", "name claims"]),
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to start while another extension change is unfinished", async () => {
    recoverMock.mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow("Another extension change has not finished yet; try again once it has");
    expect(inspectMock).not.toHaveBeenCalled();
    recoverMock.mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(removeBundle()).rejects.toThrow(
      "Another extension change has not finished yet; try again once it has",
    );
  });

  it("names the job whose rollback has not finished when it refuses to start", async () => {
    vi.mocked(findExtensionJobPendingRecovery).mockResolvedValueOnce({
      id: "11111111-2222-4333-8444-555555555555",
      extensionId: "stuck-ext",
    });
    recoverMock.mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(
      'Job 11111111-2222-4333-8444-555555555555 has not finished undoing a change of extension "stuck-ext"',
    );
    vi.mocked(findExtensionJobPendingRecovery).mockResolvedValueOnce({
      id: "11111111-2222-4333-8444-555555555555",
      extensionId: "stuck-ext",
    });
    recoverMock.mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    // Removing the extension whose change is unfinished is refused.
    await expect(removeExtension(makeCtx("extension.remove"), "stuck-ext", "keep")).rejects.toThrow(
      'retry its recovery in Activity or with "openmapx extensions recover 11111111-2222-4333-8444-555555555555"',
    );
  });

  it("lets a change of one extension proceed past another extension's unfinished undo only when it asks to", async () => {
    const { recoverBeforeExtensionChange } = await import("../extension-installer.js");
    const stuck = { id: "11111111-2222-4333-8444-555555555555", extensionId: "stuck-ext" };
    vi.mocked(findExtensionJobPendingRecovery).mockResolvedValue(stuck);
    recoverMock.mockRejectedValue(new JobObservationPending("recovery_required"));
    try {
      await expect(
        recoverBeforeExtensionChange(makeCtx("extension.disable"), {
          proceedPastOtherExtension: "bundle-x",
        }),
      ).resolves.toBeUndefined();
      // The same extension, an unknown one, or a caller that did not ask: refused.
      await expect(
        recoverBeforeExtensionChange(makeCtx("extension.disable"), {
          proceedPastOtherExtension: "stuck-ext",
        }),
      ).rejects.toThrow('has not finished undoing a change of extension "stuck-ext"');
      await expect(recoverBeforeExtensionChange(makeCtx("extension.disable"))).rejects.toThrow(
        "has not finished undoing",
      );
      vi.mocked(findExtensionJobPendingRecovery).mockResolvedValue({ ...stuck, extensionId: null });
      await expect(
        recoverBeforeExtensionChange(makeCtx("extension.disable"), {
          proceedPastOtherExtension: "bundle-x",
        }),
      ).rejects.toThrow('of extension "unknown"');
      // Without a stuck job, the unfinished change is a running one: wait for it.
      vi.mocked(findExtensionJobPendingRecovery).mockResolvedValue(null);
      await expect(
        recoverBeforeExtensionChange(makeCtx("extension.disable"), {
          proceedPastOtherExtension: "bundle-x",
        }),
      ).rejects.toThrow("Another extension change has not finished yet");
    } finally {
      vi.mocked(findExtensionJobPendingRecovery).mockResolvedValue(null);
      recoverMock.mockResolvedValue(undefined);
    }
  });

  it("fails and rolls back when a database step refuses, instead of waiting for ever", async () => {
    vi.mocked(stageExtensionSettings).mockResolvedValue(["secretsKey"]);
    vi.mocked(claimNames).mockRejectedValueOnce(
      new ExtensionPreflightError('Service id "svc-one" belongs to extension "other-ext"'),
    );
    const error = await installExtension(makeCtx(), {
      manifest: MANIFEST,
      sourceTrust: "community",
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(
      'Install failed at step "names.claim": Service id "svc-one" belongs to extension "other-ext"',
    );
    expect(deleteExtensionSettings).toHaveBeenCalledWith(expect.anything(), "bundle-x", [
      "secretsKey",
    ]);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("after a failed update keeps existing roles, volumes and settings and reapplies the previous role definition", async () => {
    installedState.manifest = MANIFEST;
    installedState.storedKeys = [];
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                requests: {
                  platformServices: ["postgis"],
                  database: { roles: [{ name: "svc_writer", privileges: ["create-schema:svc"] }] },
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    readCommunityMock.mockResolvedValue({
      revisionId: `cfg1_${"d".repeat(43)}`,
      repositories: [],
      services: [
        {
          repository: REPO_ONE,
          directory: "/x",
          extensionId: "bundle-x",
          approvedGrants: [],
          manifest: { id: "svc-one", requests: { database: { roles: [] } } },
        },
      ],
      problems: [],
      reportedServiceIds: ["svc-one"],
    } as never);
    vi.mocked(provisionExtensionDatabase).mockResolvedValue([
      { name: "svc_writer", created: false, schemas: ["svc", "svc_next"] },
    ]);
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(new Error("x"));
    vi.mocked(readExtensionVolumes).mockResolvedValue({
      labelled: ["openmapx_openmapx-svc-one-data"],
      foreign: [],
    });
    const opts = { manifest: MANIFEST, sourceTrust: "community" as const, backup: false };
    await installExtension(makeCtx(), {
      ...opts,
      confirmation: await confirmationFor(opts),
    }).catch(() => {});
    expect(removeExtensionDatabase).not.toHaveBeenCalled();
    // Only the volumes the update made go; the installed version's stay.
    expect(removeExtensionVolumes).toHaveBeenCalledTimes(1);
    expect(removeExtensionVolumes).toHaveBeenCalledWith(
      "bundle-x",
      expect.objectContaining({ keep: ["openmapx_openmapx-svc-one-data"] }),
    );
    expect(removeExtensionNetworks).not.toHaveBeenCalled();
    expect(provisionExtensionDatabase).toHaveBeenCalledTimes(2);
    expect(deleteExtensionSettings).not.toHaveBeenCalled();
    expect(stageExtensionSettings).toHaveBeenCalledWith(expect.anything(), MANIFEST, [], {
      reconcile: false,
    });
  });

  it.each(["deselected", "disabled"])(
    "finishes rollback without restarting a service the host %s",
    async (change) => {
      installedState.manifest = MANIFEST;
      composeMock.mockImplementation(async (_id, action) => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        ...(action === "remove" ? { retainedVolumes: ["demo-data"] } : {}),
      }));
      let selected = true;
      const svcOne = () =>
        ({
          ...(SVC_DEF as object),
          enabled: selected,
          extension: { id: "bundle-x", approvedGrants: [] },
        }) as never;
      vi.mocked(getServiceRegistry).mockReturnValue({
        list: () => [svcOne(), SVC_TWO_DEF],
        get: (id: string) =>
          id === "svc-one" ? svcOne() : id === "svc-two" ? SVC_TWO_DEF : undefined,
        applyEnabledIds,
      } as never);
      vi.mocked(getServiceSelectionSummary).mockResolvedValue({
        source: "file",
        selectedRoots: ["svc-one"],
      } as never);
      vi.mocked(waitForExtensionServicesHealthy).mockImplementation(async () => {
        // An offline disable can leave the service selected.
        selected = change === "disabled";
        vi.mocked(getServiceSelectionSummary).mockResolvedValue({
          source: "file",
          selectedRoots: selected ? ["svc-one"] : [],
        } as never);
        throw new Error("unhealthy");
      });
      const opts = { manifest: MANIFEST, sourceTrust: "community" as const, backup: false };
      const ctx = makeCtx();
      const error = await installExtension(ctx, {
        ...opts,
        confirmation: await confirmationFor(opts),
      }).catch((caught: unknown) => caught);
      expect((error as { result?: unknown }).result).toMatchObject({
        rollback: {
          outcome: "completed",
          leftStopped: ["svc-one"],
          retainedVolumes: ["demo-data"],
        },
      });
      expect(ctx.log).toHaveBeenCalledWith("Retained volumes: demo-data.");
      expect(ctx.log).toHaveBeenCalledWith(
        expect.stringContaining(
          change === "disabled" ? "a required extension is disabled" : "it is no longer selected",
        ),
      );
      expect(composeMock).toHaveBeenCalledWith("svc-one", "remove", expect.anything());
      expect(removeExtensionVolumes).toHaveBeenCalledWith(
        "bundle-x",
        expect.objectContaining({ keep: ["demo-data"] }),
      );
      expect(
        serviceStartMock.mock.calls.filter(([, , reason]) => reason === "extension-restore"),
      ).toEqual([]);
      expect(writeSelectionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ selectedRoots: selected ? ["svc-one"] : [] }),
      );
    },
  );

  it("holds an update's values for the installed version's entries back until its commit point", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                configSchema: {
                  properties: { SVC_INSTANCE: { type: "string" }, SVC_REGION: { type: "string" } },
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    const manifest = {
      ...MANIFEST,
      config: [
        { key: "instance", targets: [{ component: "service:svc-one", key: "SVC_INSTANCE" }] },
        { key: "region", targets: [{ component: "service:svc-one", key: "SVC_REGION" }] },
      ],
    } as ExtensionManifest;
    installedState.manifest = { ...manifest, config: manifest.config?.slice(0, 1) };
    installedState.storedKeys = ["instance"];
    const settings = [
      { key: "instance", value: "next.example.org" },
      { key: "region", value: "eu" },
    ];
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValueOnce(new Error("unhealthy"));
    const opts = { manifest, sourceTrust: "community" as const, backup: false, settings };
    const failed = makeCtx();
    await expect(
      installExtension(failed, { ...opts, confirmation: await confirmationFor(opts) }),
    ).rejects.toThrow(/^Update failed at step "health\.wait"/);
    expect(vi.mocked(failed.log).mock.calls.map(([line]) => line)).toContain(
      'Update failed at step "health.wait": unhealthy. Rolling back...',
    );
    // Only the entry the installed version does not declare is written early.
    expect(vi.mocked(stageExtensionSettings).mock.calls).toEqual([
      [expect.anything(), manifest, [{ key: "region", value: "eu" }], { reconcile: false }],
    ]);

    vi.mocked(stageExtensionSettings).mockClear();
    await installExtension(makeCtx(), { ...opts, confirmation: await confirmationFor(opts) });
    expect(vi.mocked(stageExtensionSettings).mock.calls.at(-1)).toEqual([
      expect.anything(),
      manifest,
      settings,
    ]);
  });

  it("backs up before an update changes anything, unless told not to", async () => {
    const ctx = makeCtx();
    await installExtension(ctx, { manifest: MANIFEST, sourceTrust: "community" });
    expect(executeAdminJobOperation).not.toHaveBeenCalled();
    installedState.manifest = MANIFEST;
    const update = makeCtx();
    await installExtension(update, { manifest: MANIFEST, sourceTrust: "community" });
    expect(executeAdminJobOperation).toHaveBeenCalledWith(
      expect.anything(),
      {
        kind: "backup.create",
        backupId: `pre-extension-update-${update.jobId}`,
        scope: { serviceIds: ["postgis"] },
        labels: {
          "openmapx.purpose": "pre-extension-update",
          "openmapx.job": update.jobId,
          "openmapx.extension": "bundle-x",
        },
      },
      "extension.update.backup",
    );
    expect(stepOrder(update).slice(0, 7)).toEqual([
      "preflight",
      "selection.before",
      "inspections",
      "review",
      "volumes.before",
      "backup",
      "settings.stage",
    ]);
    await installExtension(makeCtx(), {
      manifest: MANIFEST,
      sourceTrust: "community",
      backup: false,
    });
    expect(executeAdminJobOperation).toHaveBeenCalledTimes(1);
  });

  it("backs up the database and the extension's backup volumes before an update", async () => {
    const svcOne = (enabled: boolean, backup: boolean) =>
      ({
        manifest: {
          id: "svc-one",
          container: { digest: `sha256:${"b".repeat(64)}` },
          volumes: [{ name: "svc-one-cache" }, { name: "svc-one-data", backup, backupMode: "tar" }],
        },
        isBuiltIn: false,
        enabled,
      }) as never;
    const registryWith = (svc: never) =>
      vi.mocked(getServiceRegistry).mockReturnValue({
        list: () => [svc, SVC_TWO_DEF],
        get: (id: string) => (id === "svc-one" ? svc : id === "svc-two" ? SVC_TWO_DEF : undefined),
        applyEnabledIds,
      } as never);
    installedState.manifest = MANIFEST;
    const scopes: unknown[] = [];
    vi.mocked(executeAdminJobOperation).mockImplementation(async (_ctx, operation) => {
      scopes.push((operation as { scope?: unknown }).scope);
      return {} as never;
    });
    const update = makeCtx();
    registryWith(svcOne(true, true));
    await installExtension(update, { manifest: MANIFEST, sourceTrust: "community" });
    expect(vi.mocked(executeAdminJobOperation).mock.calls[0]?.[1]).toEqual({
      kind: "backup.create",
      backupId: `pre-extension-update-${update.jobId}`,
      scope: { serviceIds: ["postgis", "svc-one"] },
      labels: {
        "openmapx.purpose": "pre-extension-update",
        "openmapx.job": update.jobId,
        "openmapx.extension": "bundle-x",
      },
    });
    // A service without a backup volume, or one not enabled, is not stopped for the backup.
    registryWith(svcOne(true, false));
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    registryWith(svcOne(false, true));
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    expect(scopes).toEqual([
      { serviceIds: ["postgis", "svc-one"] },
      { serviceIds: ["postgis"] },
      { serviceIds: ["postgis"] },
    ]);
  });

  it("holds no lease on the extension's services when it backs them up", async () => {
    installedState.manifest = MANIFEST;
    const svcOne = {
      manifest: {
        id: "svc-one",
        container: { digest: `sha256:${"b".repeat(64)}` },
        volumes: [{ name: "svc-one-data", backup: true, backupMode: "tar" }],
      },
      isBuiltIn: false,
      enabled: true,
    } as never;
    vi.mocked(getServiceRegistry).mockReturnValue({
      list: () => [svcOne, SVC_TWO_DEF],
      get: (id: string) => (id === "svc-one" ? svcOne : id === "svc-two" ? SVC_TWO_DEF : undefined),
      applyEnabledIds,
    } as never);
    // Each agent operation that leases a service (publish, settle, start, stop,
    // recreate through Compose) holds it only until the operation settles. The
    // backup runs before the first of them, and every earlier step only reads,
    // so the create can stop the extension's services under its own leases.
    const leasingCallsAtBackup: number[] = [];
    vi.mocked(executeAdminJobOperation).mockImplementation(async () => {
      leasingCallsAtBackup.push(
        publishMock.mock.calls.length +
          settleMock.mock.calls.length +
          serviceStartMock.mock.calls.length +
          composeMock.mock.calls.length +
          removeRepositoryMock.mock.calls.length,
      );
      return {} as never;
    });
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    expect(leasingCallsAtBackup).toEqual([0]);
    expect(publishMock).toHaveBeenCalled();
  });

  it("stops an update whose backup fails, with nothing changed", async () => {
    installedState.manifest = MANIFEST;
    vi.mocked(executeAdminJobOperation).mockRejectedValue(new Error("disk full"));
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow("The backup before the update failed; nothing was changed");
    expect(publishMock).not.toHaveBeenCalled();
    expect(stageExtensionSettings).not.toHaveBeenCalled();
    expect(claimNames).not.toHaveBeenCalled();
  });

  it("refuses a manifest whose required service setting no config entry covers", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                configSchema: {
                  properties: { DEMO_TOKEN: { type: "string" } },
                  required: ["DEMO_TOKEN"],
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(
      'Service "svc-one" requires "DEMO_TOKEN", which no config entry of the extension sets',
    );
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("refuses a requested host directory the host does not have, before any mutation", async () => {
    inspectMock.mockImplementation(
      async ({ url }) => inspection(url, { missingHostPaths: ["/srv/missing"] }) as never,
    );
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(
      "Host path /srv/missing does not exist on the host; create it before installing",
    );
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("rates each service in the preview by the grants it asks for", async () => {
    const container = {
      image: "registry.example.test/svc-one",
      tag: "1.0.0",
      digest: `sha256:${"b".repeat(64)}`,
    };
    const ratingOf = async (manifest: Record<string, unknown>) => {
      inspectMock.mockImplementation(
        async ({ url }) => inspection(url, { services: [{ manifest, path: "svc-one" }] }) as never,
      );
      const preview = await previewExtensionInstall({
        manifest: MANIFEST,
        sourceTrust: "community",
      });
      return preview.services[0]?.securityRating;
    };

    const plain = await ratingOf(communityManifest("svc-one"));
    const privileged = await ratingOf(
      communityManifest("svc-one", { container: { ...container, privileged: true } }),
    );
    expect(plain?.grants).toEqual([]);
    expect(privileged?.grants).toEqual(["privileged"]);
    expect(privileged?.score).toBeLessThan(plain?.score ?? 0);
  });

  it("installs the exact inspected commit with this run's recovery note", async () => {
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });

    expect(inspectMock).toHaveBeenCalledTimes(1);
    expect(inspectMock).toHaveBeenCalledWith(
      { url: REPO_URL, serviceIds: ["svc-one"] },
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    expect(publishMock).toHaveBeenCalledWith(
      {
        url: REPO_URL,
        commit: COMMIT,
        ref: "HEAD",
        extensionId: "bundle-x",
        recovery: RECOVERY,
        serviceIds: ["svc-one"],
        approvedGrants: { "svc-one": [] },
      },
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    expect(inspectMock.mock.invocationCallOrder[0]).toBeLessThan(
      publishMock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("publishes only the declared services, each with the grants its review approved", async () => {
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    expect(publishMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ serviceIds: ["svc-one"], approvedGrants: { "svc-one": [] } }),
      expect.anything(),
    );

    publishMock.mockClear();
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          services: [
            {
              manifest: communityManifest("svc-one", {
                container: {
                  image: "registry.example.test/svc-one",
                  tag: "1.0.0",
                  digest: `sha256:${"b".repeat(64)}`,
                  privileged: true,
                },
              }),
              path: "svc-one",
            },
          ],
        }) as never,
    );
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    expect(publishMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serviceIds: ["svc-one"],
        approvedGrants: { "svc-one": ["privileged"] },
      }),
      expect.anything(),
    );
  });

  it("recovers interrupted changes under the extension change lock before installing", async () => {
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });

    expect(lockMock).toHaveBeenCalledTimes(1);
    expect(recoverMock.mock.invocationCallOrder[0]).toBeLessThan(
      inspectMock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("refuses a repository the agent rejects and installs nothing", async () => {
    inspectMock.mockImplementation(
      async ({ url }) =>
        inspection(url, {
          valid: false,
          problems: [
            "service.json: community_bind_mount_forbidden: bindMounts are not allowed for community services",
          ],
          services: [],
        }) as never,
    );

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow("community_bind_mount_forbidden");

    expect(publishMock).not.toHaveBeenCalled();
    expect(settleMock).not.toHaveBeenCalled();
    expect(initRegistryMock).not.toHaveBeenCalled();
    expect(applyEnabledIds).not.toHaveBeenCalled();
    expect(publishIntegrationMock).not.toHaveBeenCalled();
    expect(settleIntegrationMock).not.toHaveBeenCalled();
    expect(renderMock).not.toHaveBeenCalled();
    expect(composeMock).not.toHaveBeenCalled();
    expect(serviceStartMock).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(dbMock.db.select).not.toHaveBeenCalled();
    expect(bookkeepingWrites()).toBe(0);
  });

  it("inspects every repository before installing any of them", async () => {
    inspectMock
      .mockImplementationOnce(async ({ url }) => inspection(url) as never)
      .mockImplementationOnce(
        async ({ url }) =>
          inspection(url, {
            valid: false,
            problems: ["community_bind_mount_forbidden"],
            services: [],
          }) as never,
      );

    await expect(
      installExtension(makeCtx(), { manifest: TWO_REPO_MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow("community_bind_mount_forbidden");

    expect(inspectMock).toHaveBeenCalledTimes(2);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("happy path installs a service + integration and records all bookkeeping", async () => {
    const result = await installExtension(makeCtx(), {
      manifest: MANIFEST,
      sourceTrust: "community",
    });

    expect(result).toEqual({ id: "bundle-x", components: 2 });

    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(composeMock).toHaveBeenCalledWith("svc-one", "pull", expect.anything());
    expect(serviceStartMock).toHaveBeenCalledWith("svc-one", expect.anything(), {
      installingExtensionId: "bundle-x",
    });
    expect(publishIntegrationMock).toHaveBeenCalledTimes(1);
    expect(publishIntegrationMock).toHaveBeenCalledWith(
      {
        integrationId: "intg-one",
        source: {
          kind: "artifact",
          url: "https://ex.example/intg-one.tar.gz",
          sha256: "a".repeat(64),
        },
        extensionId: "bundle-x",
      },
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    expect(reloadMock).toHaveBeenCalledTimes(1);

    // Four inserts: serviceRepository, installedIntegration, installedExtension,
    // installedExtensionComponent.
    expect(dbMock.db.insert).toHaveBeenCalledTimes(4);
    expect(dbMock.db.delete).toHaveBeenCalledTimes(1);

    // The component delete happens before the (last) component insert.
    const deleteOrder = dbMock.db.delete.mock.invocationCallOrder[0];
    const lastInsertOrder = Math.max(...dbMock.db.insert.mock.invocationCallOrder);
    expect(deleteOrder).toBeLessThan(lastInsertOrder);

    // All bookkeeping writes run inside the last transaction, after the
    // settings and the name claims had their own.
    expect(bookkeepingWrites()).toBe(1);
    expect(dbMock.db.transaction).toHaveBeenCalledTimes(3);
    const txOrder = dbMock.db.transaction.mock.invocationCallOrder.at(-1);
    assert.isDefined(txOrder);
    const writeOrders = [
      ...dbMock.db.insert.mock.invocationCallOrder,
      ...dbMock.db.delete.mock.invocationCallOrder,
    ];
    for (const order of writeOrders) expect(order).toBeGreaterThan(txOrder);
  });

  it("keeps the validated generation when a second setup would fail", async () => {
    installedState.manifest = INTEGRATION_ONLY;
    let failed = false;
    reloadMock
      .mockImplementationOnce(async (_context, _id, commit) => {
        const result = { message: "ok", reloaded: 1, enabled: 1 };
        await commit?.(result);
        return result;
      })
      .mockImplementationOnce(async () => {
        failed = true;
        return { message: "ok", reloaded: 1, enabled: 0 };
      });
    try {
      await installExtension(makeCtx(), { manifest: INTEGRATION_ONLY, sourceTrust: "community" });
      expect(failed).toBe(false);
      expect(bookkeepingWrites()).toBe(1);
    } finally {
      reloadMock.mockReset();
    }
  });

  it("leaves an updated extension enabled and resolves its incompatibility once the record is committed", async () => {
    // The installed copy was disabled; an update is how it comes back.
    installedState.manifest = MANIFEST;
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    expect(reloadMock).toHaveBeenCalledWith(undefined, "bundle-x", expect.any(Function));
    const parentIndex = dbMock.db.insert.mock.calls.findIndex(
      ([table]) => table === installedExtension,
    );
    const parentInsert = dbMock.db.insert.mock.results[parentIndex]?.value as {
      values: ReturnType<typeof vi.fn>;
      onConflictDoUpdate: ReturnType<typeof vi.fn>;
    };
    expect(parentInsert.values.mock.calls[0]?.[0]).toMatchObject({ enabled: true });
    expect(parentInsert.onConflictDoUpdate.mock.calls[0]?.[0]).toMatchObject({
      set: { enabled: true },
    });
    expect(vi.mocked(resolveAttention).mock.calls).toEqual([["extension-incompatible:bundle-x"]]);
    const lastBookkeepingWrite = Math.max(
      ...dbMock.db.insert.mock.invocationCallOrder,
      ...dbMock.db.delete.mock.invocationCallOrder,
    );
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolveAttention).mock.invocationCallOrder[0]).toBeGreaterThan(
      lastBookkeepingWrite,
    );
  });

  it("does not fail an install whose incompatibility cannot be resolved", async () => {
    vi.mocked(resolveAttention).mockRejectedValueOnce(new Error("database unavailable"));
    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).resolves.toEqual({ id: "bundle-x", components: 2 });
  });

  it("canonicalizes every locator before host calls and durable bookkeeping", async () => {
    const manifest = {
      ...MANIFEST,
      services: [
        {
          repo: "https://GitHub.com:443/example/releases/../repo.git",
          service: "svc-one",
        },
      ],
      integrations: [
        {
          ...INTEGRATION,
          artifact: "https://EX.example:443/releases/../intg-one.tar.gz",
        },
      ],
    } satisfies ExtensionManifest;
    const sourceUrl = "https://EX.example:443/releases/../extension.json";

    await installExtension(makeCtx(), { manifest, sourceUrl, sourceTrust: "community" });

    expect(inspectMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: REPO_URL }),
      expect.anything(),
    );
    expect(publishIntegrationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ url: "https://ex.example/intg-one.tar.gz" }),
      }),
      expect.anything(),
    );
    const integrationInsert = itemAt(dbMock.db.insert.mock.results, 1).value as {
      values: ReturnType<typeof vi.fn>;
    };
    expect(integrationInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ repository: "https://ex.example/extension.json" }),
    );
    const extensionInsert = itemAt(dbMock.db.insert.mock.results, 2).value as {
      values: ReturnType<typeof vi.fn>;
    };
    expect(extensionInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceUrl: "https://ex.example/extension.json",
        manifest: expect.objectContaining({
          services: [expect.objectContaining({ repo: REPO_URL })],
          integrations: [
            expect.objectContaining({ artifact: "https://ex.example/intg-one.tar.gz" }),
          ],
        }),
      }),
    );
  });

  it("does not write repository, artifact, or source locators to job logs", async () => {
    const ctx = makeCtx();
    await installExtension(ctx, {
      manifest: MANIFEST,
      sourceUrl: "https://ex.example/extension.json",
      sourceTrust: "community",
    });

    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toContain(REPO_URL);
    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toContain(INTEGRATION.artifact);
    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toContain(
      "https://ex.example/extension.json",
    );
  });

  it("records the agent transaction with the repository in the bookkeeping transaction", async () => {
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });

    expect(bookkeepingWrites()).toBe(1);
    const firstInsert = itemAt(dbMock.db.insert.mock.results, 0).value as {
      values: ReturnType<typeof vi.fn>;
    };
    expect(firstInsert.values).toHaveBeenCalledWith({
      hash: REPO_ONE,
      url: REPO_URL,
      lastSha: COMMIT,
      pinnedRef: null,
      lastTransactionId: transactionFor(REPO_ONE),
    });
  });

  it("records the integration's agent transaction on its row in the bookkeeping transaction", async () => {
    await installExtension(makeCtx(), { manifest: INTEGRATION_ONLY, sourceTrust: "community" });

    expect(bookkeepingWrites()).toBe(1);
    const integrationInsert = itemAt(dbMock.db.insert.mock.results, 0).value as {
      values: ReturnType<typeof vi.fn>;
      onConflictDoUpdate: ReturnType<typeof vi.fn>;
    };
    expect(integrationInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "intg-one",
        lastTransactionId: INTEGRATION_TRANSACTION,
      }),
    );
    expect(integrationInsert.onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: expect.objectContaining({ lastTransactionId: INTEGRATION_TRANSACTION }),
      }),
    );
  });

  it("commits the integration transaction only after the bookkeeping transaction", async () => {
    await installExtension(makeCtx(), { manifest: INTEGRATION_ONLY, sourceTrust: "community" });

    expect(settleIntegrationMock).toHaveBeenCalledTimes(1);
    expect(settleIntegrationMock).toHaveBeenCalledWith(
      { integrationId: "intg-one", transactionId: INTEGRATION_TRANSACTION, outcome: "commit" },
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    expect(settleIntegrationMock.mock.invocationCallOrder[0]).toBeGreaterThan(bookkeepingOrder());
    expect(publishIntegrationMock.mock.invocationCallOrder[0]).toBeLessThan(
      reloadMock.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("keeps a committed integration install when the agent cannot settle it yet", async () => {
    settleIntegrationMock.mockRejectedValueOnce(new Error("agent unavailable"));
    const ctx = makeCtx();

    await expect(
      installExtension(ctx, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    // Recovery commits the pending transaction the row records.
    expect(settleIntegrationMock).toHaveBeenCalledTimes(1);
    expect(settleIntegrationMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "rollback" }),
      expect.anything(),
    );
    expect(ctx.log).not.toHaveBeenCalledWith(
      expect.stringContaining("agent unavailable"),
      "stderr",
    );
  });

  it("scrubs provider details from cleanup diagnostics", async () => {
    const secret = "provider failed\nht\ttps://example.test/private? sentinel-query";
    settleIntegrationMock.mockRejectedValueOnce(new Error(secret));
    const ctx = makeCtx();

    await expect(
      installExtension(ctx, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toMatch(
      /sentinel-|example\.test|\/private/,
    );
  });

  describe("resuming an interrupted install", () => {
    /** The first attempt commits bookkeeping, then the agent cannot settle. */
    async function interruptedCheckpoint() {
      settleIntegrationMock.mockRejectedValueOnce(new Error("agent unavailable"));
      const first = makeCtx();
      await expect(
        installExtension(first, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
      ).rejects.toMatchObject({ reason: "recovery_required" });
      expect(first.checkpoint).toHaveBeenCalled();
      vi.clearAllMocks();
      return first.checkpointResult as Record<string, unknown>;
    }

    /** The saved checkpoint with one recorded step's input fingerprint replaced. */
    function withRecordedInput(checkpoint: Record<string, unknown>, prefix: string) {
      const saved = checkpoint._extensionWorkflow as { body: string };
      const state = JSON.parse(saved.body) as { steps: Record<string, { input: string }> };
      const name = Object.keys(state.steps).find((step) => step.startsWith(prefix));
      const step = name === undefined ? undefined : state.steps[name];
      if (!step) throw new Error(`The saved job records no ${prefix} step`);
      step.input = "0".repeat(64);
      return { ...checkpoint, _extensionWorkflow: { body: canonicalJson(state) } };
    }

    it("finishes from the saved steps without repeating them", async () => {
      const checkpoint = await interruptedCheckpoint();
      const resumed = makeCtx();
      resumed.checkpointResult = checkpoint;

      await expect(
        installExtension(resumed, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
      ).resolves.toEqual({ id: "bundle-x", components: 1 });
      expect(publishIntegrationMock).not.toHaveBeenCalled();
      expect(bookkeepingWrites()).toBe(0);
      expect(settleIntegrationMock.mock.calls.map(([request]) => request.outcome)).toEqual([
        "commit",
      ]);
    });

    it("refuses a step the saved job recorded with another input", async () => {
      const checkpoint = await interruptedCheckpoint();
      const resumed = makeCtx();
      resumed.checkpointResult = withRecordedInput(checkpoint, "integration.settle:");

      await expect(
        installExtension(resumed, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
      ).rejects.toMatchObject({ reason: "recovery_required" });
      expect(settleIntegrationMock).not.toHaveBeenCalled();
      expect(publishIntegrationMock).not.toHaveBeenCalled();
    });
  });

  it("commits each repository transaction only after the bookkeeping transaction", async () => {
    await installExtension(makeCtx(), { manifest: TWO_REPO_MANIFEST, sourceTrust: "community" });

    expect(settleMock).toHaveBeenCalledTimes(2);
    expect(settleMock).toHaveBeenNthCalledWith(
      1,
      { repository: REPO_ONE, transactionId: transactionFor(REPO_ONE), outcome: "commit" },
      expect.anything(),
    );
    expect(settleMock).toHaveBeenNthCalledWith(
      2,
      { repository: REPO_TWO, transactionId: transactionFor(REPO_TWO), outcome: "commit" },
      expect.anything(),
    );
    const txOrder = bookkeepingOrder();
    for (const order of settleMock.mock.invocationCallOrder) {
      expect(order).toBeGreaterThan(txOrder);
    }
  });

  it("keeps a committed install when the agent cannot settle it yet", async () => {
    settleMock.mockRejectedValueOnce(new Error("agent unavailable"));

    await expect(
      installExtension(makeCtx(), { manifest: TWO_REPO_MANIFEST, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    // Recovery commits a pending transaction the database records.
    expect(settleMock).toHaveBeenCalledTimes(1);
    expect(settleMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "rollback" }),
      expect.anything(),
    );
    expect(composeMock).not.toHaveBeenCalledWith("svc-one", "remove", expect.anything());
  });

  it("does not roll back a committed install when final progress reporting fails", async () => {
    const ctx = makeCtx();
    vi.mocked(ctx.setProgress).mockImplementation(async (progress) => {
      if (progress === 100) throw new Error("job store unavailable");
    });

    await expect(
      installExtension(ctx, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
    ).resolves.toEqual({ id: "bundle-x", components: 1 });

    expect(bookkeepingWrites()).toBe(1);
    expect(settleIntegrationMock.mock.calls.map(([request]) => request.outcome)).toEqual([
      "commit",
    ]);
    expect(settleMock).not.toHaveBeenCalled();
  });

  it("makes the new service part of the operator's selection through one apply, init once", async () => {
    await installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });

    // The apply writes the selection file and moves the registry to what it applied.
    expect(writeSelectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "serviceSelection.apply",
        selectedRoots: ["svc-one"],
      }),
    );
    expect(initRegistryMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a service the agent did not install from its declared repository", async () => {
    publishMock.mockImplementationOnce(async (request) => ({
      repository: REPO_ONE,
      commit: request.commit,
      transactionId: transactionFor(REPO_ONE),
      serviceIds: ["svc-two"],
    }));

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(/was not installed from its declared repository/);

    expect(writeSelectionMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ selectedRoots: ["svc-one"] }),
    );
    expect(composeMock).not.toHaveBeenCalled();
    expect(settleMock).toHaveBeenCalledWith(
      { repository: REPO_ONE, transactionId: transactionFor(REPO_ONE), outcome: "rollback" },
      expect.anything(),
    );
    expect(bookkeepingWrites()).toBe(0);
  });

  it.each(["unknown", "committed"] as const)(
    "leaves the transaction pending for recovery after a %s configuration failure",
    async (outcome) => {
      const error = new TrustedConfigurationApplyError(
        outcome === "unknown"
          ? {
              outcome,
              reason: "transport_or_result",
              registryUpdateFailed: false,
            }
          : {
              outcome,
              revisionId: `cfg1_${"a".repeat(43)}`,
              enabledServiceIds: ["svc-one"],
              followUp: "failed",
              cleanupFailed: false,
              registryUpdateFailed: false,
            },
      );
      writeSelectionMock.mockRejectedValueOnce(error);
      await expect(
        installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
      ).rejects.toBe(error);
      expect(settleMock).not.toHaveBeenCalled();
      expect(renderMock).not.toHaveBeenCalled();
      expect(bookkeepingWrites()).toBe(0);
    },
  );

  it("rolls back via the ledger when serviceStart fails, writing no extension rows", async () => {
    serviceStartMock.mockRejectedValueOnce(new Error("boom"));

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(/boom/);

    // Rollback removed the freshly-added runtime, then had the agent undo the
    // repository change, then restored the selection and re-rendered compose.
    expect(composeMock).toHaveBeenCalledWith("svc-one", "remove", expect.anything());
    expect(settleMock).toHaveBeenCalledWith(
      { repository: REPO_ONE, transactionId: transactionFor(REPO_ONE), outcome: "rollback" },
      expect.anything(),
    );
    const removeOrder = composeMock.mock.invocationCallOrder.at(-1) ?? 0;
    expect(settleMock.mock.invocationCallOrder[0]).toBeGreaterThan(removeOrder);
    expect(renderMock).toHaveBeenCalled();
    // No integration was installed this run, and no bookkeeping was written.
    expect(publishIntegrationMock).not.toHaveBeenCalled();
    expect(settleIntegrationMock).not.toHaveBeenCalled();
    expect(dbMock.db.insert).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("still rolls back and preserves the install error when rollback logging fails", async () => {
    serviceStartMock.mockRejectedValueOnce(new Error("start failed"));
    const ctx = makeCtx();
    vi.mocked(ctx.log).mockImplementation(async (message) => {
      if (message.startsWith("Install failed") || message.startsWith("Rollback:")) {
        throw new Error("job log unavailable");
      }
    });

    await expect(
      installExtension(ctx, { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow("start failed");

    expect(settleMock).toHaveBeenCalledWith(
      expect.objectContaining({ repository: REPO_ONE, outcome: "rollback" }),
      expect.anything(),
    );
    expect(renderMock).toHaveBeenCalled();
  });

  it("retains the original rollback when the agent cannot undo a repository yet", async () => {
    serviceStartMock.mockRejectedValueOnce(new Error("start failed"));
    settleMock.mockRejectedValueOnce(new Error("agent unavailable"));

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    expect(settleMock).toHaveBeenCalledTimes(1);
    expect(writeSelectionMock).toHaveBeenCalledTimes(1);
    expect(renderMock).toHaveBeenCalledTimes(1);
  });

  it("rolls back repositories newest first", async () => {
    serviceStartMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("start failed"));

    await expect(
      installExtension(makeCtx(), { manifest: TWO_REPO_MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow("start failed");

    // Checkouts are restored newest first, then the selection, and only then
    // are the agent's recovery notes released.
    expect(settleMock.mock.calls.map(([request]) => request)).toEqual([
      { repository: REPO_TWO, transactionId: transactionFor(REPO_TWO), outcome: "rollback" },
      { repository: REPO_ONE, transactionId: transactionFor(REPO_ONE), outcome: "rollback" },
      { repository: REPO_TWO, transactionId: transactionFor(REPO_TWO), outcome: "release" },
      { repository: REPO_ONE, transactionId: transactionFor(REPO_ONE), outcome: "release" },
    ]);
    const restoreOrder = writeSelectionMock.mock.invocationCallOrder.at(-1) ?? 0;
    expect(settleMock.mock.invocationCallOrder[1]).toBeLessThan(restoreOrder);
    expect(settleMock.mock.invocationCallOrder[2]).toBeGreaterThan(restoreOrder);
  });

  it("keeps the recovery notes when restoring the selection fails", async () => {
    serviceStartMock.mockRejectedValueOnce(new Error("start failed"));
    writeSelectionMock
      .mockResolvedValueOnce({ revisionId: "revision_1" } as never)
      .mockRejectedValueOnce(new Error("selection unavailable"));

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    expect(settleMock.mock.calls.map(([request]) => request.outcome)).toEqual(["rollback"]);
  });

  it("leaves every repository transaction pending when failed-install runtime removal fails", async () => {
    serviceStartMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("start failed"));
    composeMock
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });

    await expect(
      installExtension(makeCtx(), { manifest: TWO_REPO_MANIFEST, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    expect(composeMock).toHaveBeenCalledWith("svc-one", "remove", expect.anything());
    expect(composeMock).toHaveBeenCalledWith("svc-two", "remove", expect.anything());
    // The job keeps its repository transactions and retries the rollback.
    expect(settleMock).not.toHaveBeenCalled();
    expect(writeSelectionMock).toHaveBeenCalledTimes(1);
    expect(renderMock).toHaveBeenCalledTimes(1);
  });

  it("pulls every started service before starting any even when a start advances the configuration revision", async () => {
    const initialRevision = `cfg1_${"r".repeat(43)}`;
    let currentRevision = initialRevision;
    let startCount = 0;
    const events: string[] = [];
    const originalCompose = composeMock.getMockImplementation();
    const originalStart = serviceStartMock.getMockImplementation();
    renderMock.mockImplementationOnce(async () => {
      currentRevision = initialRevision;
      return { revisionId: currentRevision };
    });
    composeMock.mockImplementation(async (service, action, options) => {
      events.push(`${action}:${service}`);
      if (action === "pull" && options?.expectedConfigurationRevisionId !== currentRevision) {
        throw new ApiOpsError("conflict", {
          diagnostics: {
            tail: [{ stream: "stderr", message: "Pull configuration revision changed" }],
            truncated: false,
          },
        });
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    serviceStartMock.mockImplementation(async (service) => {
      events.push(`start:${service}`);
      startCount += 1;
      currentRevision = `cfg1_${String(startCount).repeat(43)}`;
    });

    try {
      await expect(
        installExtension(makeCtx(), { manifest: TWO_REPO_MANIFEST, sourceTrust: "community" }),
      ).resolves.toMatchObject({ id: "bundle-x" });
    } finally {
      if (originalCompose) composeMock.mockImplementation(originalCompose);
      else composeMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
      if (originalStart) serviceStartMock.mockImplementation(originalStart);
      else serviceStartMock.mockResolvedValue(undefined);
    }

    expect(events).toEqual(["pull:svc-one", "pull:svc-two", "start:svc-one", "start:svc-two"]);
  });

  it("appends the first diagnostic line from an ops pull failure to the job error", async () => {
    composeMock.mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: {
          truncated: false,
          tail: [
            { stream: "stdout", message: "Pulling from ghcr.io/example/service" },
            { stream: "stderr", message: "Error response from daemon: manifest unknown" },
          ],
        },
      }),
    );

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(
      'Install failed at step "pull": Operations request failed (runtime): Error response from daemon: manifest unknown',
    );
  });

  it("fails the install with the public-image rule when the agent cannot pull anonymously", async () => {
    const refusal =
      "The image registry.example/private@sha256:0123 of demo could not be pulled without credentials. Community images must be publicly pullable.";
    composeMock.mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: {
          truncated: false,
          tail: [
            { stream: "stdout", message: "Pulling from registry.example/private" },
            { stream: "stderr", message: refusal },
          ],
        },
      }),
    );

    const failure = installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" });
    await expect(failure).rejects.toThrow(`Install failed at step "pull": ${refusal}`);
    await expect(failure).rejects.toThrow(
      /could not be pulled without credentials\. Community images must be publicly pullable\.$/,
    );
    expect(serviceStartMock).not.toHaveBeenCalled();
    expect(bookkeepingWrites()).toBe(0);
  });

  it("keeps the refusal readable for an image whose repository is named git", async () => {
    const refusal = `The image docker.io/alpine/git:2.45.2@sha256:${"a".repeat(64)} of demo could not be pulled without credentials. Community images must be publicly pullable.`;
    composeMock.mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: { truncated: false, tail: [{ stream: "stderr", message: refusal }] },
      }),
    );

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(`Install failed at step "pull": ${refusal}`);
  });

  it("keeps the error class of a pull that did not fail at runtime", async () => {
    composeMock.mockRejectedValueOnce(
      new ApiOpsError("timeout", {
        diagnostics: {
          truncated: false,
          tail: [
            { stream: "stderr", message: "The image example/x:1 of demo could not be pulled" },
          ],
        },
      }),
    );

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow('Install failed at step "pull": Operations request failed (timeout): ');
  });

  it("keeps the operation's own message when its last diagnostic line names no image", async () => {
    composeMock.mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: {
          truncated: false,
          tail: [
            { stream: "stderr", message: "The image example/x:1 of demo could not be pulled" },
            { stream: "stderr", message: "agent stopped" },
          ],
        },
      }),
    );

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow('Install failed at step "pull": Operations request failed (runtime): ');
  });

  it("fails closed on a service image pull failure and records no requested version", async () => {
    composeMock.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toThrow(/Failed to pull community service image svc-one/i);

    expect(serviceStartMock).not.toHaveBeenCalled();
    expect(settleMock).toHaveBeenCalledWith(
      expect.objectContaining({ repository: REPO_ONE, outcome: "rollback" }),
      expect.anything(),
    );
    expect(bookkeepingWrites()).toBe(0);
  });

  it("rejects an extension service whose image is not pinned by digest", async () => {
    // What the registry loads from the published repository lacks the digest.
    const original = vi.mocked(getServiceRegistry).getMockImplementation();
    let published = false;
    initRegistryMock.mockImplementationOnce(async () => {
      published = true;
    });
    vi.mocked(getServiceRegistry).mockImplementation(
      () =>
        ({
          list: () => [SVC_DEF],
          get: () =>
            published
              ? { manifest: { id: "svc-one", container: {} }, isBuiltIn: false, enabled: false }
              : SVC_DEF,
          applyEnabledIds,
        }) as never,
    );

    try {
      await expect(
        installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
      ).rejects.toThrow(/must pin.*digest/i);
    } finally {
      if (original) vi.mocked(getServiceRegistry).mockImplementation(original);
    }

    expect(composeMock).not.toHaveBeenCalledWith("svc-one", "pull", expect.anything());
    expect(settleMock).toHaveBeenCalledWith(
      expect.objectContaining({ repository: REPO_ONE, outcome: "rollback" }),
      expect.anything(),
    );
    expect(bookkeepingWrites()).toBe(0);
  });

  it("rolls back the installed integration when the reload fails", async () => {
    reloadMock.mockRejectedValueOnce(new Error("reload-fail"));

    await expect(
      installExtension(makeCtx(), { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
    ).rejects.toThrow(/reload-fail/);

    // The agent restores the previous copy, or removes a fresh install.
    expect(settleIntegrationMock.mock.calls.map(([request]) => request)).toEqual([
      { integrationId: "intg-one", transactionId: INTEGRATION_TRANSACTION, outcome: "rollback" },
    ]);
    // Pipeline reload (threw) + rollback reload.
    expect(reloadMock).toHaveBeenCalledTimes(2);
    expect(reloadMock.mock.invocationCallOrder[1]).toBeGreaterThan(
      settleIntegrationMock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    // The reload threw before the bookkeeping transaction, so no rows to leak.
    expect(bookkeepingWrites()).toBe(0);
    expect(dbMock.db.insert).not.toHaveBeenCalled();
  });

  it("keeps rollback pending if the old integration state cannot be reloaded", async () => {
    installedState.manifest = INTEGRATION_ONLY;
    reloadMock
      .mockRejectedValueOnce(new Error("load failed"))
      .mockRejectedValueOnce(new Error("restore failed"));
    await expect(
      installExtension(makeCtx(), {
        manifest: INTEGRATION_ONLY,
        sourceTrust: "community",
      }),
    ).rejects.toMatchObject({ reason: "recovery_required" });
  });

  it("fails and rolls back when the reload leaves the installed integration out", async () => {
    installedState.manifest = INTEGRATION_ONLY;
    const failedLoadsMock = vi.mocked(failedIntegrationLoads);
    failedLoadsMock.mockReturnValueOnce([
      { id: "intg-one", phase: "setup", message: "setup exploded" },
    ]);

    await expect(
      installExtension(makeCtx(), { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
    ).rejects.toThrow("Integration intg-one failed to load: setup exploded");

    expect(failedLoadsMock).toHaveBeenCalledWith(["intg-one"]);
    expect(settleIntegrationMock.mock.calls.map(([request]) => request)).toEqual([
      { integrationId: "intg-one", transactionId: INTEGRATION_TRANSACTION, outcome: "rollback" },
    ]);
    expect(reloadMock.mock.calls).toEqual([[undefined, "bundle-x", expect.any(Function)], []]);
    // Pipeline reload + rollback reload, so the restored files are what runs.
    expect(reloadMock).toHaveBeenCalledTimes(2);
    expect(reloadMock.mock.invocationCallOrder[1]).toBeGreaterThan(
      settleIntegrationMock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(bookkeepingWrites()).toBe(0);
    expect(dbMock.db.insert).not.toHaveBeenCalled();
  });

  it("installs an integration the operator holds back and says it is not loaded", async () => {
    const heldBackMock = vi.mocked(heldBackIntegrationLoads);
    const message =
      "Integration intg-one is installed but not loaded: the API runs in safe mode. It loads when safe mode is left.";
    heldBackMock.mockReturnValueOnce([{ id: "intg-one", loadState: "safe-mode", message }]);
    const ctx = makeCtx();

    await installExtension(ctx, { manifest: INTEGRATION_ONLY, sourceTrust: "community" });

    expect(heldBackMock).toHaveBeenCalledWith(["intg-one"]);
    expect(ctx.log).toHaveBeenCalledWith(message);
    expect(settleIntegrationMock.mock.calls.map(([request]) => request.outcome)).toEqual([
      "commit",
    ]);
    expect(dbMock.db.transaction).toHaveBeenCalled();
  });

  it("rolls back an integration the agent reports under a different id", async () => {
    publishIntegrationMock.mockResolvedValueOnce({
      integrationId: "intg-other",
      transactionId: INTEGRATION_TRANSACTION,
      manifestSha256: "f".repeat(64),
    });

    await expect(
      installExtension(makeCtx(), { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
    ).rejects.toThrow(/installed "intg-other" but the manifest declared "intg-one"/);

    expect(settleIntegrationMock).toHaveBeenCalledWith(
      { integrationId: "intg-one", transactionId: INTEGRATION_TRANSACTION, outcome: "rollback" },
      expect.anything(),
    );
    expect(bookkeepingWrites()).toBe(0);
  });

  it("rolls back integrations newest first, before the services", async () => {
    const manifest = {
      ...MANIFEST,
      integrations: [
        ...MANIFEST.integrations,
        { artifact: "https://ex.example/intg-two.tar.gz", id: "intg-two", sha256: "b".repeat(64) },
      ],
    } satisfies ExtensionManifest;
    publishIntegrationMock.mockImplementation(async (request) => ({
      integrationId: request.integrationId,
      transactionId: `itx1_${(request.integrationId === "intg-one" ? "1" : "2").repeat(24)}`,
      manifestSha256: "f".repeat(64),
    }));
    reloadMock.mockRejectedValueOnce(new Error("reload-fail"));

    await expect(
      installExtension(makeCtx(), { manifest, sourceTrust: "community" }),
    ).rejects.toThrow(/reload-fail/);

    expect(settleIntegrationMock.mock.calls.map(([request]) => request.integrationId)).toEqual([
      "intg-two",
      "intg-one",
    ]);
    expect(settleIntegrationMock.mock.invocationCallOrder.at(-1)).toBeLessThan(
      settleMock.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("keeps the original rollback pending when the agent cannot undo an integration yet", async () => {
    reloadMock.mockRejectedValueOnce(new Error("reload-fail"));
    settleIntegrationMock.mockRejectedValueOnce(new Error("agent unavailable"));

    await expect(
      installExtension(makeCtx(), { manifest: MANIFEST, sourceTrust: "community" }),
    ).rejects.toMatchObject({ reason: "recovery_required" });

    expect(settleMock).not.toHaveBeenCalled();
  });

  it("update/re-install re-writes the component links (delete + insert)", async () => {
    const result = await installExtension(makeCtx(), {
      manifest: INTEGRATION_ONLY,
      sourceTrust: "community",
    });

    expect(result).toEqual({ id: "bundle-x", components: 1 });
    expect(dbMock.db.delete).toHaveBeenCalledTimes(1);

    // Inserts: [0]=installedIntegration, [1]=installedExtension, [2]=component.
    const componentInsertChain = itemAt(dbMock.db.insert.mock.results, 2).value as {
      values: ReturnType<typeof vi.fn>;
    };
    expect(componentInsertChain.values).toHaveBeenCalledWith([
      {
        extensionId: "bundle-x",
        kind: "integration",
        componentId: "intg-one",
        resolvedCommit: null,
        imageDigest: null,
      },
    ]);
  });

  it("rejects on a platform version gate before touching any host or db state", async () => {
    const manifest = { ...INTEGRATION_ONLY, platform: "9999.0" } satisfies ExtensionManifest;

    await expect(
      installExtension(makeCtx(), { manifest, sourceTrust: "community" }),
    ).rejects.toThrow(/requires platform/);

    expect(inspectMock).not.toHaveBeenCalled();
    expect(publishMock).not.toHaveBeenCalled();
    expect(publishIntegrationMock).not.toHaveBeenCalled();
    expect(dbMock.db.insert).not.toHaveBeenCalled();
  });
});

describe("removeExtension", () => {
  beforeEach(() => {
    pendingErasures.clear();
    vi.mocked(getServiceSelectionSummary).mockResolvedValue({
      source: "file",
      selectedRoots: ["api", "svc-one"],
      effectiveIds: ["api", "svc-one"],
    } as never);
  });

  /** The parent row, its one service component and its repository row. */
  const queueServiceExtension = () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    dbMock.queueSelect([{ hash: REPO_ONE }]);
  };
  /** Each effect of a removal, by name, in the order they ran. */
  const effectOrder = () =>
    [
      ...composeMock.mock.calls.map(([svc, action], i) => ({
        at: composeMock.mock.invocationCallOrder[i] ?? 0,
        name: `service.${action}:${svc}`,
      })),
      ...removeRepositoryMock.mock.calls.map(([request], i) => ({
        at: removeRepositoryMock.mock.invocationCallOrder[i] ?? 0,
        name: `repository.remove:${request.repository}`,
      })),
      ...vi.mocked(removeExtensionNetworks).mock.invocationCallOrder.map((at) => ({
        at,
        name: "networks.remove",
      })),
      ...dbMock.db.delete.mock.calls.flatMap(([table], i) =>
        table === installedExtension
          ? [{ at: dbMock.db.delete.mock.invocationCallOrder[i] ?? 0, name: "remove.parent" }]
          : [],
      ),
      ...vi.mocked(resolveAttention).mock.invocationCallOrder.map((at) => ({
        at,
        name: "resolveAttention",
      })),
      ...vi.mocked(applyChangedCapabilityConsumers).mock.invocationCallOrder.map((at) => ({
        at,
        name: "consumers.apply",
      })),
      ...vi.mocked(removeExtensionData).mock.invocationCallOrder.map((at) => ({
        at,
        name: "remove.data",
      })),
    ]
      .sort((left, right) => left.at - right.at)
      .map((entry) => entry.name)
      .filter((name, index, all) => name !== "resolveAttention" || all[index - 1] !== name);

  it("refreshes advisory notices when an uninstall fails before deleting the row", async () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    composeMock.mockRejectedValueOnce(new Error("remove failed"));
    const ctx = makeCtx("extension.remove");
    await expect(
      handleExtensionRemoveJob({ ...ctx, payload: { id: "bundle-x", data: "keep" } }),
    ).rejects.toThrow("remove failed");
    expect(enforceRevocationsMock).toHaveBeenCalledWith({
      only: "bundle-x",
      exceptJobId: ctx.jobId,
    });
  });

  it("requires the data choice in the job payload", async () => {
    await expect(
      handleExtensionRemoveJob({
        ...makeCtx("extension.remove"),
        payload: { id: "bundle-x", actorId: "u1" },
      }),
    ).rejects.toThrow("extension remove job is missing the data choice");
    expect(composeMock).not.toHaveBeenCalled();
  });

  it("resolves the extension's attention items after its record is gone", async () => {
    queueServiceExtension();
    await removeBundle();
    expect(vi.mocked(resolveAttention).mock.calls).toEqual([
      ["extension-incompatible:bundle-x"],
      ["extension-advisory:bundle-x"],
      ["extension-withdrawn:bundle-x"],
    ]);
    const order = effectOrder();
    expect(order.indexOf("remove.parent")).toBeLessThan(order.indexOf("resolveAttention"));
  });

  it("does not fail an uninstall whose attention items cannot be resolved", async () => {
    queueServiceExtension();
    vi.mocked(resolveAttention).mockRejectedValueOnce(new Error("database unavailable"));
    await expect(removeBundle()).resolves.toMatchObject({ id: "bundle-x" });
    expect(resolveAttention).toHaveBeenCalledTimes(3);
  });

  it("refuses keep-data while erasures are pending and changes nothing", async () => {
    // Refused before the extension's record is even read.
    pendingErasures.set("bundle-x", 2);
    await expect(removeBundle()).rejects.toThrow(
      'Extension "bundle-x" has 2 pending erasure request(s); enable it so they can run, or remove its data',
    );
    expect(composeMock).not.toHaveBeenCalled();
    expect(removeRepositoryMock).not.toHaveBeenCalled();
    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });

  it("removes the data only after the extension record is gone, also with erasures owed", async () => {
    queueServiceExtension();
    pendingErasures.set("bundle-x", 2);
    const ctx = makeCtx("extension.remove");
    await expect(removeExtension(ctx, "bundle-x", "remove")).resolves.toEqual({
      id: "bundle-x",
      removed: 1,
      data: "remove",
    });
    expect(effectOrder()).toEqual([
      "service.remove:svc-one",
      `repository.remove:${REPO_ONE}`,
      "networks.remove",
      "remove.parent",
      "resolveAttention",
      "consumers.apply",
      "remove.data",
    ]);
    // The removal discharges what is owed: the owed erasures go with the data.
    expect(removeExtensionData).toHaveBeenCalledWith(ctx, "bundle-x");
    expect(vi.mocked(ctx.log).mock.calls.map(([line]) => line)).toContain(
      "Removed data: volume openmapx-bundle-x-data",
    );
  });

  it("says where to finish when the data removal fails after the uninstall", async () => {
    queueServiceExtension();
    vi.mocked(removeExtensionData).mockRejectedValueOnce(new Error("volume in use"));
    await expect(
      removeExtension(makeCtx("extension.remove"), "bundle-x", "remove"),
    ).rejects.toThrow(
      "volume in use. The extension is uninstalled; remove its remaining data under Extensions, Installed.",
    );
    expect(effectOrder()).toContain("remove.parent");
    expect(applyChangedCapabilityConsumers).toHaveBeenCalledTimes(1);
  });

  it("keeps data untouched on a keep-data uninstall, owed erasures included", async () => {
    queueServiceExtension();
    await removeBundle();
    expect(removeExtensionData).not.toHaveBeenCalled();
    expect(removeExtensionNetworks).toHaveBeenCalledTimes(1);
  });

  it("removes a disabled extension without asking the agent to remove a deselected service", async () => {
    queueServiceExtension();
    vi.mocked(getServiceSelectionSummary).mockResolvedValue({
      source: "file",
      selectedRoots: ["api", "web"],
      effectiveIds: ["api", "web"],
    } as never);
    await removeBundle();
    expect(composeMock).not.toHaveBeenCalled();
    expect(writeSelectionMock).not.toHaveBeenCalled();
    expect(removeRepositoryMock).toHaveBeenCalledTimes(1);
  });

  it("removes the container of a service this release cannot run before removing its repository", async () => {
    queueServiceExtension();
    vi.mocked(getServiceSelectionSummary).mockResolvedValue({
      source: "file",
      selectedRoots: ["api"],
      effectiveIds: ["api"],
    } as never);
    readCommunityMock.mockResolvedValueOnce({
      revisionId: `cfg1_${"d".repeat(43)}`,
      repositories: [
        {
          repository: REPO_ONE,
          url: REPO_URL,
          commit: COMMIT,
          extensionId: "bundle-x",
          pending: null,
        },
      ],
      services: [],
      problems: [],
      incompatible: [
        {
          repository: REPO_ONE,
          serviceId: "svc-one",
          extensionId: "bundle-x",
          requiredPlatform: "9.0",
          reason: "platform",
          hasContainer: true,
        },
      ],
      reportedServiceIds: ["svc-one"],
    } as never);
    await removeBundle();
    const order = effectOrder();
    expect(order.indexOf("service.remove:svc-one")).toBeLessThan(
      order.indexOf(`repository.remove:${REPO_ONE}`),
    );
    expect(writeSelectionMock).not.toHaveBeenCalled();
    expect(dbMock.db.delete.mock.calls.some(([table]) => table === installedExtension)).toBe(true);
  });

  it("removes one of two incompatible extensions and leaves the other's service alone", async () => {
    queueServiceExtension();
    vi.mocked(getServiceSelectionSummary).mockResolvedValue({
      source: "file",
      selectedRoots: ["api"],
      effectiveIds: ["api"],
    } as never);
    readCommunityMock.mockResolvedValueOnce({
      revisionId: `cfg1_${"d".repeat(43)}`,
      repositories: [
        {
          repository: REPO_ONE,
          url: REPO_URL,
          commit: COMMIT,
          extensionId: "bundle-x",
          pending: null,
        },
        { repository: REPO_OTHER, url: null, commit: COMMIT, extensionId: "other", pending: null },
      ],
      services: [],
      problems: [],
      incompatible: [
        { repository: REPO_ONE, serviceId: "svc-one", extensionId: "bundle-x" },
        { repository: REPO_OTHER, serviceId: "other-svc", extensionId: "other" },
      ].map((entry) => ({
        ...entry,
        requiredPlatform: "9.0",
        reason: "platform",
        hasContainer: true,
      })),
      reportedServiceIds: ["svc-one", "other-svc"],
    } as never);
    await expect(removeBundle()).resolves.toMatchObject({ id: "bundle-x" });
    expect(composeMock.mock.calls.map(([svc]) => svc)).toEqual(["svc-one"]);
    expect(removeRepositoryMock.mock.calls.map(([request]) => request.repository)).toEqual([
      REPO_ONE,
    ]);
  });

  it("proceeds past another extension's unfinished undo, and snapshots the consumers first", async () => {
    queueServiceExtension();
    vi.mocked(findExtensionJobPendingRecovery).mockResolvedValueOnce({
      id: "11111111-2222-4333-8444-555555555555",
      extensionId: "stuck-ext",
    });
    recoverMock.mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(removeBundle()).resolves.toMatchObject({ id: "bundle-x" });
    expect(vi.mocked(capabilityEndpointSnapshot).mock.invocationCallOrder[0]).toBeLessThan(
      composeMock.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("removes the extension's networks once, after its containers and repositories", async () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    dbMock.queueSelect([{ hash: REPO_ONE }]);
    vi.mocked(removeExtensionNetworks).mockResolvedValue({
      removed: [],
      inUse: ["openmapx-peers-bundle-x"],
    });
    const ctx = makeCtx("extension.remove");
    await expect(removeExtension(ctx, "bundle-x", "keep")).resolves.toEqual({
      id: "bundle-x",
      removed: 1,
      data: "keep",
    });
    expect(removeExtensionNetworks).toHaveBeenCalledTimes(1);
    expect(removeExtensionNetworks).toHaveBeenCalledWith(
      "bundle-x",
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    const networksAt = vi.mocked(removeExtensionNetworks).mock.invocationCallOrder[0] ?? 0;
    expect(Math.max(...composeMock.mock.invocationCallOrder)).toBeLessThan(networksAt);
    expect(Math.max(...removeRepositoryMock.mock.invocationCallOrder)).toBeLessThan(networksAt);
    expect(vi.mocked(ctx.log).mock.calls.map(([line]) => line)).toContain(
      "Networks still in use were left in place: openmapx-peers-bundle-x",
    );
  });

  it("has the agent remove the extension's repositories before deleting its records", async () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    dbMock.queueSelect([{ hash: REPO_ONE }]);

    await expect(removeBundle()).resolves.toEqual({
      id: "bundle-x",
      removed: 1,
      data: "keep",
    });

    expect(lockMock).toHaveBeenCalledTimes(1);
    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(composeMock).toHaveBeenCalledWith("svc-one", "remove", expect.anything());
    expect(writeSelectionMock).toHaveBeenCalledTimes(1);
    expect(removeRepositoryMock).toHaveBeenCalledWith(
      { repository: REPO_ONE, extensionId: "bundle-x" },
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    // The repository row, then the extension record.
    expect(dbMock.db.delete).toHaveBeenCalledTimes(2);
    expect(removeRepositoryMock.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.db.delete.mock.invocationCallOrder[0] ?? 0,
    );
    expect(renderMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the extension record when the agent cannot remove its repository", async () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    dbMock.queueSelect([{ hash: REPO_ONE }]);
    removeRepositoryMock.mockRejectedValueOnce(new Error("busy"));

    await expect(removeBundle()).rejects.toThrow("busy");

    expect(dbMock.db.delete).not.toHaveBeenCalled();
    expect(renderMock).not.toHaveBeenCalled();
  });

  it("removes a repository the agent records for the extension after an update dropped it", async () => {
    // The current manifest keeps svc-one from REPO_ONE; an earlier version also
    // installed REPO_TWO, which the agent still records for this extension.
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    dbMock.queueSelect([{ hash: REPO_ONE }]);
    readCommunityMock.mockResolvedValueOnce({
      revisionId: `cfg1_${"d".repeat(43)}`,
      repositories: [
        {
          repository: REPO_ONE,
          url: REPO_URL,
          commit: COMMIT,
          extensionId: "bundle-x",
          pending: null,
        },
        { repository: REPO_TWO, url: null, commit: COMMIT, extensionId: "bundle-x", pending: null },
        { repository: REPO_OTHER, url: null, commit: COMMIT, extensionId: "other", pending: null },
      ],
      services: [],
      problems: [],
      incompatible: [],
      reportedServiceIds: ["svc-one"],
    } as never);

    await expect(removeBundle()).resolves.toMatchObject({
      id: "bundle-x",
    });

    expect(removeRepositoryMock.mock.calls.map(([request]) => request)).toEqual([
      { repository: REPO_ONE, extensionId: "bundle-x" },
      { repository: REPO_TWO, extensionId: "bundle-x" },
    ]);
  });

  it("removes the extension's repositories after an update dropped every service", async () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: INTEGRATION_ONLY }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "integration", componentId: "intg-one" }]);
    readCommunityMock.mockResolvedValueOnce({
      revisionId: `cfg1_${"d".repeat(43)}`,
      repositories: [
        {
          repository: REPO_ONE,
          url: REPO_URL,
          commit: COMMIT,
          extensionId: "bundle-x",
          pending: null,
        },
        { repository: REPO_OTHER, url: null, commit: COMMIT, extensionId: "other", pending: null },
      ],
      services: [],
      problems: [],
      incompatible: [],
      reportedServiceIds: [],
    } as never);

    await expect(removeBundle()).resolves.toEqual({
      id: "bundle-x",
      removed: 1,
      data: "keep",
    });

    expect(composeMock).not.toHaveBeenCalled();
    expect(writeSelectionMock).not.toHaveBeenCalled();
    expect(removeRepositoryMock.mock.calls.map(([request]) => request)).toEqual([
      { repository: REPO_ONE, extensionId: "bundle-x" },
    ]);
    expect(renderMock).toHaveBeenCalledTimes(1);
    expect(removeIntegrationMock).toHaveBeenCalledTimes(1);
    // The repository row, the integration row, then the extension record.
    expect(dbMock.db.delete).toHaveBeenCalledTimes(3);
  });

  it("retries a removal whose repository the agent already deleted", async () => {
    dbMock.queueSelect([{ id: "bundle-x", manifest: MANIFEST }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    dbMock.queueSelect([{ hash: REPO_ONE }]);
    readCommunityMock.mockResolvedValueOnce({
      revisionId: `cfg1_${"d".repeat(43)}`,
      repositories: [],
      services: [],
      problems: [],
      incompatible: [],
      reportedServiceIds: [],
    } as never);
    removeRepositoryMock.mockResolvedValueOnce({ repository: REPO_ONE, removed: false });

    await expect(removeBundle()).resolves.toMatchObject({
      id: "bundle-x",
    });

    expect(composeMock).not.toHaveBeenCalled();
    expect(dbMock.db.delete).toHaveBeenCalledTimes(2);
  });

  it("has the agent remove the extension's integrations before deleting its records", async () => {
    dbMock.queueSelect([{ id: "bundle-x" }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "integration", componentId: "intg-one" }]);

    await expect(removeBundle()).resolves.toEqual({
      id: "bundle-x",
      removed: 1,
      data: "keep",
    });

    expect(removeIntegrationMock).toHaveBeenCalledWith(
      { integrationId: "intg-one", extensionId: "bundle-x" },
      expect.objectContaining({ operationKey: expect.stringMatching(/^opk1_/) }),
    );
    // The integration row, then the extension record.
    expect(dbMock.db.delete).toHaveBeenCalledTimes(2);
    expect(removeIntegrationMock.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.db.delete.mock.invocationCallOrder[0] ?? 0,
    );
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the extension record when the agent cannot remove its integration", async () => {
    dbMock.queueSelect([{ id: "bundle-x" }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "integration", componentId: "intg-one" }]);
    removeIntegrationMock.mockRejectedValueOnce(new Error("busy"));

    await expect(removeBundle()).rejects.toThrow("busy");

    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });

  it("leaves an integration someone else now installs in place", async () => {
    dbMock.queueSelect([{ id: "bundle-x" }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "integration", componentId: "intg-one" }]);
    readInstalledMock.mockResolvedValueOnce(
      installedSnapshot([{ integrationId: "intg-one", extensionId: null }]),
    );

    await expect(removeBundle()).resolves.toMatchObject({
      id: "bundle-x",
    });

    expect(removeIntegrationMock).not.toHaveBeenCalled();
    expect(dbMock.db.delete).toHaveBeenCalledTimes(2);
  });

  it("retains selection and repository ownership when community runtime removal fails", async () => {
    dbMock.queueSelect([{ id: "bundle-x" }]);
    dbMock.queueSelect([{ extensionId: "bundle-x", kind: "service", componentId: "svc-one" }]);
    composeMock.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });

    await expect(removeBundle()).rejects.toThrow(
      "Failed to remove community service runtime svc-one",
    );

    expect(composeMock).toHaveBeenCalledWith("svc-one", "remove", expect.anything());
    expect(writeSelectionMock).not.toHaveBeenCalled();
    expect(removeRepositoryMock).not.toHaveBeenCalled();
    expect(renderMock).not.toHaveBeenCalled();
    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });
});

it("finishes original committed bookkeeping despite a later revocation without rollback or rewriting rows", async () => {
  const ctx = makeCtx();
  publishIntegrationMock.mockResolvedValue({
    integrationId: "intg-one",
    transactionId: INTEGRATION_TRANSACTION,
    manifestSha256: "f".repeat(64),
  });
  readInstalledMock.mockResolvedValue(installedSnapshot([]));
  settleIntegrationMock.mockResolvedValue({
    integrationId: "intg-one",
    outcome: "commit",
    changed: true,
  });
  await installExtension(ctx, { manifest: INTEGRATION_ONLY, sourceTrust: "community" });
  vi.mocked(getKillSwitch).mockResolvedValue({
    removed: new Map(),
    critical: new Map([["bundle-x", { reason: "later advisory" }]]),
    stale: false,
    checkedAtMs: null,
  });
  await expect(
    installExtension(ctx, { manifest: INTEGRATION_ONLY, sourceTrust: "community" }),
  ).resolves.toEqual({ id: "bundle-x", components: 1 });
  expect(publishIntegrationMock).toHaveBeenCalledTimes(1);
  expect(bookkeepingWrites()).toBe(1);
  expect(settleIntegrationMock).not.toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "rollback" }),
    expect.anything(),
  );
});

describe("handleExtensionInstallJob", () => {
  it("enforces revocations on terminal failure and skips enforcement on resume-later errors", async () => {
    enforceRevocationsMock.mockClear();
    const { JobObservationPending } = await import("../admin-job-failure.js");
    const confirmation = await confirmationFor({
      manifest: INTEGRATION_ONLY,
      sourceTrust: "community",
    });
    const makePayloadCtx = () => ({
      ...makeCtx("extension.install"),
      payload: {
        manifest: INTEGRATION_ONLY,
        sourceTrust: "community",
        confirmation,
      },
    });

    vi.mocked(getKillSwitch).mockResolvedValueOnce({
      removed: new Map(),
      critical: new Map([["bundle-x", { reason: "revoked before install" }]]),
      stale: false,
      checkedAtMs: null,
    });
    const terminalCtx = makePayloadCtx();
    await expect(handleExtensionInstallJob(terminalCtx)).rejects.toThrow("revoked before install");
    expect(enforceRevocationsMock).toHaveBeenCalledWith({
      only: "bundle-x",
      maxAgeMs: 0,
      exceptJobId: terminalCtx.jobId,
    });

    enforceRevocationsMock.mockClear();
    publishIntegrationMock.mockRejectedValueOnce(new JobObservationPending("transport"));
    const pendingCtx = makePayloadCtx();
    await expect(handleExtensionInstallJob(pendingCtx)).rejects.toBeInstanceOf(
      JobObservationPending,
    );
    expect(enforceRevocationsMock).not.toHaveBeenCalled();
  });
});
