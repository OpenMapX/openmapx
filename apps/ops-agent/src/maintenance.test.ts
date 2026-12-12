import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlInstallation,
  closeControlInstallation,
  controlChildOperationKey,
  leaseNodeForward,
  openControlInstallation,
  provisionControlDirectories,
  releaseCommitRevisionId,
  writePrivateRecord,
} from "@openmapx/core/build-artifacts";
import { DataManagerHttpError } from "@openmapx/core/data-manager-sdk";
import {
  createControlRootOperationKey,
  executionFingerprint,
  type HandoffProgress,
  MaintenanceTransitionRefused,
  opsOperationFingerprint,
  toMaintenanceResult,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleMaintenanceFence } from "../../../packages/cli/src/lib/control-resolve";
import { buildFixedConfigurationMaintenancePlan } from "../../../packages/core/src/build-artifacts/fixed-configuration-maintenance";
import { installationState } from "../../../packages/core/src/build-artifacts/private-records";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import {
  fromRevision,
  helperRevision,
  type ReleaseHost,
  apiJobId as releaseApiJobId,
  releaseHost,
  maintenanceId as releaseMaintenanceId,
} from "./__fixtures__/release-maintenance";
import {
  ConfigurationMaintenance,
  createMaintenance,
  type MaintenanceAdapters,
  MaintenanceFenceRefused,
  type MaintenanceFile,
  MaintenanceSettlementRefused,
  maintenanceCapacityReached,
  pendingHandoffs,
  readHandoffOutcome,
  readMaintenance,
  releaseMaintenanceUnsettled,
  writeHandoffProgress,
} from "./maintenance";
import { applyFailure, maintenanceFailure } from "./maintenance-runtime";
import {
  type MaintenancePlanning,
  planConfigurationMaintenance,
  registerConfigurationMaintenanceSource,
  type Source,
} from "./maintenance-source";
import type { OwnedServiceSnapshot } from "./owned-services";
import { OpsExecutionFailure, type OpsRuntime } from "./runtime";

vi.mock("@openmapx/core/data-manager-sdk", async (original) => ({
  ...(await original<typeof import("@openmapx/core/data-manager-sdk")>()),
  settleDataConfigurationFence: vi.fn(),
  inspectDataConfigurationFence: vi.fn(),
}));

const maintenanceId = "33333333-3333-4333-8333-333333333333";
const candidateId = "44444444-4444-4444-8444-444444444444";
const apiJobId = "11111111-1111-4111-8111-111111111111";
const handoffId = "66666666-6666-4666-8666-666666666666";
const revisionId = `cfg1_${"a".repeat(43)}`;
const oldContainer = "1".repeat(64);
const image = `sha256:${"2".repeat(64)}`;

function plan(options: { handoff?: boolean; maintenanceId?: string; hardlinks?: boolean } = {}) {
  const id = options.maintenanceId ?? maintenanceId;
  const deadlineAt = Date.now() + 600_000,
    root = createControlRootOperationKey({ notAfter: deadlineAt, nonce: Buffer.alloc(16, 9) });
  const parent = {
    issuer: "api" as const,
    apiJobId,
    apiOwnerVersion: 1,
    operationKey: "opk1_originalApiParent0001",
    fingerprint: "a".repeat(64),
    deadlineAt,
    attemptId: "22222222-2222-4222-8222-222222222222",
    assertionDigest: "b".repeat(64),
  };
  const apply = {
    kind: "stack.render" as const,
    maintenanceId: id,
    candidateId,
    revisionId,
    payloadDigest: "d".repeat(64),
    expectedCurrentRevisionId: `cfg1_${"b".repeat(43)}`,
    expectedSourceRevision: "55555555-5555-4555-8555-555555555555",
    coordinatorMode: "ensure-running" as const,
  };
  const operation = {
    kind: "configurationMaintenance.prepare" as const,
    maintenanceId: id,
    candidateId,
    applyOperationKey: controlChildOperationKey(root, "configuration-commit", 0),
    applyOperationFingerprint: opsOperationFingerprint(apply),
    revisionId,
    expectedCurrentRevisionId: apply.expectedCurrentRevisionId,
    expectedSourceRevision: apply.expectedSourceRevision,
    coordinatorMode: apply.coordinatorMode,
    followUp: options.handoff ? ("platform-apply" as const) : ("service-apply" as const),
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  return buildFixedConfigurationMaintenancePlan({
    prepare: {
      executor: "ops-agent",
      principal: "api",
      executionId: "job1_originalPrepare0001",
      operationKey: root,
      deadlineAt,
      operationFingerprint,
      fingerprint: executionFingerprint({
        kind: operation.kind,
        operationFingerprint,
        deadlineAt,
        parent,
      }),
    },
    operation,
    apiParent: parent,
    apply,
    candidateRecordDigest: "c".repeat(64),
    sourceAuthorityRevision: "registry-v1",
    previewDigest: "d".repeat(64),
    serviceIds: ["api", "data-manager", "motis"],
    recreateServiceIds: options.handoff ? [] : ["motis"],
    hardlinkPlan: {
      prune: true,
      plan: options.hardlinks
        ? [
            {
              source: "data/source-osm",
              target: "data/motis/osm",
              consumerService: "motis",
              dataType: "osm-pbf",
            },
          ]
        : [],
    },
    ...(options.handoff
      ? {
          handoff: {
            handoffId,
            previewFingerprint: "7".repeat(64),
            serviceIds: ["api"],
            expectedImageIdentities: { api: image },
            mode: { kind: "configuration" as const },
          },
        }
      : {}),
  });
}

const fence = (state: "prepared" | "settled", file: MaintenanceFile) => ({
  maintenanceId,
  candidateId,
  ownerPrepare: file.plan.prepare,
  planDigest: file.plan.planDigest,
  revisionId,
  hardlinkPlanDigest: null,
  fenceId: "77777777-7777-4777-8777-777777777777",
  sequence: state === "prepared" ? 0 : 1,
  state,
});

let root: string;
let installation: ControlInstallation;
let helper: { id: string; running: boolean; created: boolean; exitCode: number | null } | null;
/** The maintenance's lease as the store keeps it: the store refuses to release
 * it while a handoff child it recorded is unsettled. */
let lease: { held: boolean; handoff: "none" | "held" | "settled"; adopted: boolean };
let order: string[];
let adapters: MaintenanceAdapters;

function admit(options: { handoff?: boolean; maintenanceId?: string } = {}) {
  return createMaintenance(installation, {
    plan: plan(options),
    originalContainers: [],
    apiJobId,
    leaseId: "88888888-8888-4888-8888-888888888888",
    now: new Date(),
  });
}
/** The maintenance's lease as `openmapx control resolve` reads it from the store. */
function fenceLease(file: MaintenanceFile) {
  return {
    leaseId: "88888888-8888-4888-8888-888888888888",
    owner: file.plan.prepare,
    ownerKind: "configurationMaintenance.prepare",
    targets: ["data-manager"],
    state: "held" as const,
    createdAt: Date.now(),
    children: [
      {
        key: "99999999-9999-4999-8999-999999999999",
        parentKey: null,
        parent: file.plan.prepare,
        execution: { ...file.plan.prepare, executor: "data-manager", principal: "data-manager" },
        kind: "configuration-maintenance.prepare",
        phase: "configuration-fence",
        recipient: "data-manager",
        targets: ["data-manager"],
        evidence: { maintenanceId, candidateId, planDigest: file.plan.planDigest },
        adopted: true,
        state: "settled" as const,
      },
    ],
  } as Parameters<typeof settleMaintenanceFence>[1];
}
function progress(
  phase: HandoffProgress["phase"],
  target: HandoffProgress["targets"][number]["phase"],
) {
  writeHandoffProgress(installation, {
    version: 1,
    maintenanceId,
    handoffId,
    phase,
    targets: [
      {
        serviceId: "api",
        phase: target,
        oldContainerId: oldContainer,
        newContainerId: target === "verified" ? "3".repeat(64) : null,
        expectedImageId: image,
      },
    ],
    updatedAt: new Date().toISOString(),
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-maintenance-"));
  const infraDir = join(root, "infra", "docker");
  // The control directories refuse group-writable ancestors, whatever the umask.
  mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
  provisionControlDirectories(infraDir);
  installation = openControlInstallation({ infraDir, role: "ops-agent" });
  helper = null;
  lease = { held: true, handoff: "none", adopted: false };
  order = [];
  adapters = {
    now: () => new Date(),
    prepareFence: vi.fn(async (file) => {
      order.push("prepare-fence");
      return fence("prepared", file);
    }),
    fenceDelegated: async () => true,
    settleFence: vi.fn(async (file, outcome) => {
      order.push(`settle-fence:${outcome}`);
      return fence("settled", file);
    }),
    runStep: vi.fn(async (file, ordinal) => {
      // The step is recorded attempted before its effect.
      expect(readMaintenance(installation, maintenanceId).record.steps[ordinal]?.state).toBe(
        "attempted",
      );
      order.push(`step:${ordinal}`);
      return ordinal === 0
        ? {
            outcome: "committed" as const,
            appliedRevisionId: revisionId,
            result: { outcome: "committed" },
          }
        : { outcome: "committed" as const };
    }),
    launchHelper: vi.fn(async () => {
      expect(readMaintenance(installation, maintenanceId).record.handoff).toEqual({
        handoffId,
        containerId: null,
      });
      order.push("launch");
      lease.handoff = "held";
      helper = { id: "c".repeat(64), running: true, created: false, exitCode: null };
      return { containerId: helper.id };
    }),
    findHelper: vi.fn(async () => helper),
    helperAdopted: () => lease.adopted,
    settleHandoff: vi.fn(async (_file, outcome) => {
      order.push(`settle-handoff:${outcome}`);
      if (outcome !== "unknown" && lease.handoff === "held") lease.handoff = "settled";
    }),
    removeHelper: vi.fn(async () => {
      order.push("remove-helper");
      helper = null;
    }),
    cancelLease: vi.fn(async () => {
      order.push("cancel-lease");
    }),
    leaseHeld: () => lease.held,
    releaseLease: vi.fn(async () => {
      if (!lease.held) return;
      if (lease.handoff === "held") throw Error("Every attempted descendant must settle");
      lease.held = false;
      order.push("release");
    }),
  };
});
afterEach(() => {
  closeControlInstallation(installation);
  rmSync(root, { recursive: true, force: true });
});

describe("configuration maintenance in the agent", () => {
  it("prepares, applies each step after recording it, settles and releases", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    expect((await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000))).state).toBe(
      "prepared",
    );
    const applied = await maintenance.applySteps(
      maintenanceId,
      apiJobId,
      AbortSignal.timeout(5000),
    );
    expect(applied.outcome).toBe("committed");
    expect(applied.generation).toEqual({ outcome: "committed" });
    expect(applied.record).toMatchObject({ generation: "committed", followUp: "complete" });
    const settled = await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    expect(settled.state).toBe("settled");
    expect(order).toEqual(["prepare-fence", "step:0", "step:1", "settle-fence:applied", "release"]);
    // Settle is idempotent: a repeat returns the record and does nothing.
    await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    expect(order.at(-1)).toBe("release");
  });

  it("settles a refused fence preparation and releases; an unknown one is held", async () => {
    admit();
    adapters.prepareFence = async () => {
      throw new MaintenanceFenceRefused();
    };
    const refused = new ConfigurationMaintenance(installation, adapters);
    expect((await refused.prepare(maintenanceId, AbortSignal.timeout(5000))).state).toBe("settled");
    expect(order).toEqual(["release"]);
  });

  it("holds a fence preparation whose outcome is unknown for recovery", async () => {
    admit();
    adapters.prepareFence = async () => {
      throw Error("data-manager unreachable");
    };
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    expect((await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000))).state).toBe(
      "recovery_required",
    );
    expect(order).toEqual([]);
  });

  it("holds an unknown step for recovery and never releases", async () => {
    admit();
    adapters.runStep = async () => {
      throw Error("lost");
    };
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    const applied = await maintenance.applySteps(
      maintenanceId,
      apiJobId,
      AbortSignal.timeout(5000),
    );
    expect(applied.outcome).toBe("unknown");
    expect(applied.record.state).toBe("recovery_required");
    await expect(
      maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000)),
    ).rejects.toThrow(MaintenanceTransitionRefused);
    expect(order).toEqual(["prepare-fence"]);
  });

  it("moves a record needing recovery to settled through the operator's resolve", async () => {
    const file = admit();
    adapters.runStep = async () => {
      throw Error("lost");
    };
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("recovery_required");
    const sdk = await import("@openmapx/core/data-manager-sdk");
    vi.mocked(sdk.settleDataConfigurationFence).mockResolvedValue(fence("settled", file));
    vi.stubEnv("DATA_MANAGER_URL", "http://127.0.0.1:1");
    vi.stubEnv("DATA_MANAGER_TOKEN", "x".repeat(43));
    const evidence = { maintenanceId, candidateId, planDigest: file.plan.planDigest };
    await settleMaintenanceFence(
      join(root, "infra", "docker"),
      {
        leaseId: "88888888-8888-4888-8888-888888888888",
        owner: file.plan.prepare,
        ownerKind: "configurationMaintenance.prepare",
        targets: ["data-manager"],
        state: "held",
        createdAt: Date.now(),
        children: [
          {
            key: "99999999-9999-4999-8999-999999999999",
            parentKey: null,
            parent: file.plan.prepare,
            execution: {
              ...file.plan.prepare,
              executor: "data-manager",
              principal: "data-manager",
            },
            kind: "configuration-maintenance.prepare",
            phase: "configuration-fence",
            recipient: "data-manager",
            targets: ["data-manager"],
            evidence,
            adopted: true,
            state: "settled",
          },
        ],
      },
      "failed",
    );
    // The record decides the fence's outcome: the generation was unknown and
    // is resolved as not committed.
    expect(vi.mocked(sdk.settleDataConfigurationFence).mock.calls[0]?.[0]).toEqual({
      ...evidence,
      outcome: "contained",
    });
    expect(readMaintenance(installation, maintenanceId).record).toMatchObject({
      state: "settled",
      generation: "not_committed",
      fenceOutcome: "contained",
      fence: { state: "settled" },
    });
    vi.unstubAllEnvs();
  });

  it("resolves with the record's fence outcome and never while the agent drives the maintenance", async () => {
    const file = admit({ handoff: true });
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    const sdk = await import("@openmapx/core/data-manager-sdk");
    vi.mocked(sdk.settleDataConfigurationFence).mockReset();
    vi.mocked(sdk.settleDataConfigurationFence).mockResolvedValue(fence("settled", file));
    vi.stubEnv("DATA_MANAGER_URL", "http://127.0.0.1:1");
    vi.stubEnv("DATA_MANAGER_TOKEN", "x".repeat(43));
    const evidence = { maintenanceId, candidateId, planDigest: file.plan.planDigest };
    const held = {
      leaseId: "88888888-8888-4888-8888-888888888888",
      owner: file.plan.prepare,
      ownerKind: "configurationMaintenance.prepare",
      targets: ["data-manager"],
      state: "held" as const,
      createdAt: Date.now(),
      children: [
        {
          key: "99999999-9999-4999-8999-999999999999",
          parentKey: null,
          parent: file.plan.prepare,
          execution: { ...file.plan.prepare, executor: "data-manager", principal: "data-manager" },
          kind: "configuration-maintenance.prepare",
          phase: "configuration-fence",
          recipient: "data-manager",
          targets: ["data-manager"],
          evidence,
          adopted: true,
          state: "settled" as const,
        },
      ],
    } as Parameters<typeof settleMaintenanceFence>[1];
    const infraDir = join(root, "infra", "docker");
    // Applying, whether its helper still runs or exited unobserved: the agent
    // finishes it, so the operator is told to wait.
    await expect(settleMaintenanceFence(infraDir, held, "committed")).rejects.toThrow(
      "The agent is still driving this maintenance (applying)",
    );
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 1 };
    await expect(settleMaintenanceFence(infraDir, held, "committed")).rejects.toThrow(
      "still driving",
    );
    expect(sdk.settleDataConfigurationFence).not.toHaveBeenCalled();
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("applying");
    // A record that settled with its outcome fixed decides the fence's outcome.
    progress("cancelled", "pending");
    await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    const settled = readMaintenance(installation, maintenanceId).record;
    expect(settled).toMatchObject({ state: "settled", fenceOutcome: "applied" });
    await settleMaintenanceFence(infraDir, held, "failed");
    expect(vi.mocked(sdk.settleDataConfigurationFence).mock.calls[0]?.[0]).toEqual({
      ...evidence,
      outcome: "applied",
    });
    vi.unstubAllEnvs();
  });

  it("stops sending a settlement data-manager refuses for good, until the operator resolves it", async () => {
    const file = admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    const infraDir = join(root, "infra", "docker");
    await expect(settleMaintenanceFence(infraDir, fenceLease(file), "failed")).rejects.toThrow(
      "The agent is still driving this maintenance (prepared)",
    );
    adapters.settleFence = vi.fn(async () => {
      throw new MaintenanceSettlementRefused(Error("404"));
    });
    const refused = await maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000));
    expect(refused).toMatchObject({ state: "recovery_required", fenceOutcome: "unused" });
    await maintenance.tick(AbortSignal.timeout(5000));
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(adapters.settleFence).toHaveBeenCalledOnce();
    expect(lease.held).toBe(true);
    // Data-manager has no such fence for the operator either; the resolution ends it.
    const sdk = await import("@openmapx/core/data-manager-sdk");
    vi.mocked(sdk.settleDataConfigurationFence).mockReset();
    vi.mocked(sdk.settleDataConfigurationFence).mockRejectedValue(
      new DataManagerHttpError("Configuration maintenance identity is unknown", 404),
    );
    vi.stubEnv("DATA_MANAGER_URL", "http://127.0.0.1:1");
    vi.stubEnv("DATA_MANAGER_TOKEN", "x".repeat(43));
    await settleMaintenanceFence(infraDir, fenceLease(file), "failed");
    expect(readMaintenance(installation, maintenanceId).record).toMatchObject({
      state: "settled",
      fenceOutcome: "unused",
    });
    // Settled, it is released and receipted like any other, and never sent again.
    await maintenance.recover(AbortSignal.timeout(5000));
    expect(lease.held).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });

  it("refuses to end a maintenance whose fence data-manager still holds prepared after a conflicting settle", async () => {
    const file = admit();
    adapters.runStep = async () => {
      throw Error("lost");
    };
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    const sdk = await import("@openmapx/core/data-manager-sdk");
    vi.mocked(sdk.settleDataConfigurationFence).mockReset();
    vi.mocked(sdk.settleDataConfigurationFence).mockRejectedValue(
      new DataManagerHttpError("Configuration fence settlement conflict", 409),
    );
    vi.mocked(sdk.inspectDataConfigurationFence).mockResolvedValue(fence("prepared", file));
    vi.stubEnv("DATA_MANAGER_URL", "http://127.0.0.1:1");
    vi.stubEnv("DATA_MANAGER_TOKEN", "x".repeat(43));
    const infraDir = join(root, "infra", "docker");
    await expect(settleMaintenanceFence(infraDir, fenceLease(file), "failed")).rejects.toThrow(
      "still holds it prepared",
    );
    expect(vi.mocked(sdk.inspectDataConfigurationFence).mock.calls[0]?.[0]).toBe(maintenanceId);
    // The record keeps waiting for the fence; nothing claims it was settled.
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settling");
    // Once data-manager reports the fence settled otherwise, the resolution ends it.
    vi.mocked(sdk.inspectDataConfigurationFence).mockResolvedValue(fence("settled", file));
    await settleMaintenanceFence(infraDir, fenceLease(file), "failed");
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    vi.unstubAllEnvs();
  });

  it("records a step whose result the record refuses as unknown, not as an apply refusal", async () => {
    admit();
    // The generation step commits another revision than the bound one.
    adapters.runStep = vi.fn(async () => ({
      outcome: "committed" as const,
      appliedRevisionId: `cfg1_${"b".repeat(43)}`,
      result: { outcome: "committed" },
    }));
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    const applied = await maintenance.applySteps(
      maintenanceId,
      apiJobId,
      AbortSignal.timeout(5000),
    );
    expect(applied.outcome).toBe("unknown");
    expect(applied.record).toMatchObject({ state: "recovery_required", generation: "unknown" });
    expect(applied.record.steps[0]).toMatchObject({ state: "terminal", outcome: "unknown" });
    expect(adapters.runStep).toHaveBeenCalledOnce();
    expect(lease.held).toBe(true);
  });

  it("gives recovery_required on restart with a step attempted and runs nothing again", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    let release!: () => void;
    adapters.runStep = vi.fn(() => new Promise<never>(() => (release = () => undefined)));
    void maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.runStep).toHaveBeenCalledOnce());
    release();
    const restarted = new ConfigurationMaintenance(installation, adapters);
    await restarted.recover(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("recovery_required");
    expect(adapters.runStep).toHaveBeenCalledOnce();
  });

  it("settles a preparation whose fence child was never recorded, on restart", async () => {
    admit();
    adapters.fenceDelegated = async () => false;
    await new ConfigurationMaintenance(installation, adapters).recover(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    expect(order).toEqual(["release"]);
  });

  it("succeeds apply with the handoff running and records nothing until the helper exited", async () => {
    admit({ handoff: true });
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    const applied = await maintenance.applySteps(
      maintenanceId,
      apiJobId,
      AbortSignal.timeout(5000),
    );
    expect(applied.outcome).toBe("running");
    expect(maintenance.handoffPending().has(maintenanceId)).toBe(true);
    progress("applying", "recreate_attempted");
    expect((await maintenance.inspect(maintenanceId)).steps.at(-1)?.state).toBe("attempted");
    await expect(
      maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000)),
    ).rejects.toThrow(MaintenanceTransitionRefused);
    // A restart while the helper runs only watches it.
    await new ConfigurationMaintenance(installation, adapters).recover(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("applying");
    progress("applied", "verified");
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 0 };
    const inspected = await maintenance.inspect(maintenanceId);
    expect(inspected.steps.at(-1)).toMatchObject({ state: "terminal", outcome: "committed" });
    expect(inspected.followUp).toBe("complete");
    expect(maintenance.handoffPending().size).toBe(0);
    expect(order).toContain("remove-helper");
    expect(
      (await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000))).state,
    ).toBe("settled");
  });

  it("abandons a prepared maintenance with no step attempted", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    expect(
      (await maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000))).state,
    ).toBe("settled");
    expect(order).toEqual(["prepare-fence", "settle-fence:unused", "release"]);
    expect(adapters.runStep).not.toHaveBeenCalled();
  });

  it("answers settling when data-manager does not settle, and settles it in its own check", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    const settleFence = adapters.settleFence;
    adapters.settleFence = async () => {
      throw Error("data-manager unreachable");
    };
    // The settle operation succeeds with the record as it stands; the API
    // reads the record until it is settled.
    expect(
      (await maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000))).state,
    ).toBe("settling");
    expect(readMaintenance(installation, maintenanceId).record.fenceOutcome).toBe("unused");
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settling");
    adapters.settleFence = settleFence;
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    expect(order).toEqual(["prepare-fence", "settle-fence:unused", "release"]);
    expect(lease.held).toBe(false);
  });

  it("settles a settling record left by a restart, once the agent is back", async () => {
    admit();
    await new ConfigurationMaintenance(installation, adapters).prepare(
      maintenanceId,
      AbortSignal.timeout(5000),
    );
    // The agent stops while data-manager settles the fence.
    adapters.settleFence = vi.fn(() => new Promise<never>(() => undefined));
    void new ConfigurationMaintenance(installation, adapters).settle(
      maintenanceId,
      "abandon",
      AbortSignal.timeout(5000),
    );
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settling");
    adapters.settleFence = vi.fn(async (file) => fence("settled", file));
    await new ConfigurationMaintenance(installation, adapters).recover(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    expect(lease.held).toBe(false);
  });

  it("releases the lease of a record that settled just before the agent stopped", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    // The agent is killed after the record settled, before the release.
    const release = adapters.releaseLease;
    adapters.releaseLease = vi.fn(async () => {
      throw Error("agent killed");
    });
    expect(
      (await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000))).state,
    ).toBe("settled");
    expect(lease.held).toBe(true);
    adapters.releaseLease = release;
    await new ConfigurationMaintenance(installation, adapters).recover(AbortSignal.timeout(5000));
    expect(lease.held).toBe(false);
    // Without a restart the agent's own check releases it too.
    lease.held = true;
    await new ConfigurationMaintenance(installation, adapters).tick(AbortSignal.timeout(5000));
    expect(lease.held).toBe(false);
    // And a repeated settle, as the API sends after a lost reply.
    lease.held = true;
    await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    expect(lease.held).toBe(false);
  });

  it("settles the handoff children before recording the helper's outcome, across a restart", async () => {
    admit({ handoff: true });
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    progress("applied", "verified");
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 0 };
    // The agent is killed between settling the children and recording the outcome.
    const settleHandoff = adapters.settleHandoff;
    adapters.settleHandoff = vi.fn(async (file, outcome) => {
      await settleHandoff(file, outcome);
      throw Error("agent killed");
    });
    await expect(maintenance.inspect(maintenanceId)).rejects.toThrow("agent killed");
    expect(readMaintenance(installation, maintenanceId).record.steps.at(-1)?.state).toBe(
      "attempted",
    );
    adapters.settleHandoff = settleHandoff;
    const restarted = new ConfigurationMaintenance(installation, adapters);
    await restarted.recover(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.steps.at(-1)).toMatchObject({
      state: "terminal",
      outcome: "committed",
    });
    expect(
      (await restarted.settle(maintenanceId, "complete", AbortSignal.timeout(5000))).state,
    ).toBe("settled");
    expect(lease.held).toBe(false);
  });

  it("records a helper that exited in its own check, without a request", async () => {
    admit({ handoff: true });
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(maintenance.handoffPending().has(maintenanceId)).toBe(true);
    progress("applied", "verified");
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 0 };
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(maintenance.handoffPending().size).toBe(0);
    expect(order).toContain("remove-helper");
  });

  it("observes no helper while its launch runs in the agent", async () => {
    admit({ handoff: true });
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    let launch!: () => void;
    const launchHelper = adapters.launchHelper;
    adapters.launchHelper = vi.fn(async (file, signal) => {
      await new Promise<void>((resolve) => (launch = resolve));
      return launchHelper(file, signal);
    });
    const applied = maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.launchHelper).toHaveBeenCalledOnce());
    // No container yet, and the check runs: the launch is not counted as never made.
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.steps.at(-1)?.state).toBe(
      "attempted",
    );
    launch();
    expect((await applied).outcome).toBe("running");
  });

  it("abandons a prepared maintenance at its deadline in its own check", async () => {
    const file = admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("prepared");
    adapters.now = () => new Date(file.plan.prepare.deadlineAt + 1);
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(readMaintenance(installation, maintenanceId).record).toMatchObject({
      state: "settled",
      fenceOutcome: "unused",
    });
    expect(order).toEqual(["prepare-fence", "settle-fence:unused", "release"]);
    expect(adapters.runStep).not.toHaveBeenCalled();
    // An apply that comes after the deadline is refused, distinguishable from a crash.
    await expect(
      maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ reason: "conflict" });
  });

  it("stops after the step in flight when cancelled", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    adapters.runStep = vi.fn(async (_file, ordinal) => {
      await maintenance.cancel(maintenanceId, AbortSignal.timeout(5000));
      order.push(`step:${ordinal}`);
      return { outcome: "committed" as const, appliedRevisionId: revisionId, result: {} };
    });
    const applied = await maintenance.applySteps(
      maintenanceId,
      apiJobId,
      AbortSignal.timeout(5000),
    );
    expect(applied.outcome).toBe("contained");
    expect(order).toEqual(["prepare-fence", "cancel-lease", "step:0"]);
    expect(applied.record.steps[1]?.state).toBe("pending");
  });

  it("cancels on an abandon once a step started, and returns the settled record on a repeat", async () => {
    admit({ handoff: true });
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    expect(
      (await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000))).outcome,
    ).toBe("running");
    progress("applying", "recreate_attempted");
    // The helper still runs: the abandon cancels the lease instead of settling.
    const abandoned = await maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000));
    expect(abandoned).toMatchObject({ state: "applying", cancelRequestedAt: expect.any(String) });
    expect(order).toContain("cancel-lease");
    expect(order).not.toContain("release");
    await expect(
      maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000)),
    ).rejects.toThrow(MaintenanceTransitionRefused);
    progress("cancelled", "verified");
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 1 };
    const settled = await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    expect(settled).toMatchObject({ state: "settled", followUp: "contained" });
    expect(order.at(-1)).toBe("release");
    // Settle is idempotent: a repeat of either outcome changes nothing.
    const releases = order.filter((entry) => entry === "release").length;
    expect(await maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000))).toEqual(
      settled,
    );
    expect(await maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000))).toEqual(
      settled,
    );
    expect(order.filter((entry) => entry === "release")).toHaveLength(releases);
  });

  it("skips a maintenance in tick while its fence settlement is already in flight", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    let finishFence!: () => void;
    const settleFence = adapters.settleFence;
    adapters.settleFence = vi.fn(async (file, outcome, signal) => {
      await new Promise<void>((resolve) => (finishFence = resolve));
      return settleFence(file, outcome, signal);
    });
    const settling = maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settling");
    // Periodic check returns immediately without sending a second settlement.
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(adapters.settleFence).toHaveBeenCalledOnce();
    expect(lease.held).toBe(true);
    finishFence();
    expect((await settling).state).toBe("settled");
    expect(lease.held).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
  });

  it("coalesces a concurrent settle onto an in-flight fence settlement", async () => {
    const file = admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    let finishFence!: () => void;
    const settleFence = adapters.settleFence;
    adapters.settleFence = vi.fn(async (current, outcome, signal) => {
      await new Promise<void>((resolve) => (finishFence = resolve));
      return settleFence(current, outcome, signal);
    });
    adapters.now = () => new Date(file.plan.prepare.deadlineAt + 1);
    const ticking = maintenance.tick(AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    let secondSettled = false;
    const second = maintenance
      .settle(maintenanceId, "complete", AbortSignal.timeout(5000))
      .then((record) => {
        secondSettled = true;
        return record;
      });
    await new Promise((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
    finishFence();
    const [, record] = await Promise.all([ticking, second]);
    expect(record.state).toBe("settled");
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    expect(lease.held).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
  });

  it("joins an in-flight settlement when abandon races with cancel on a prepared record", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    let finishFence!: () => void;
    const settleFence = adapters.settleFence;
    adapters.settleFence = vi.fn(async (current, outcome, signal) => {
      await new Promise<void>((resolve) => (finishFence = resolve));
      return settleFence(current, outcome, signal);
    });
    const cancelling = maintenance.cancel(maintenanceId, AbortSignal.timeout(5000));
    const abandoning = maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    finishFence();
    const [cancelled, abandoned] = await Promise.all([cancelling, abandoning]);
    expect(cancelled.state).toBe("settled");
    expect(abandoned.state).toBe("settled");
    expect(lease.held).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
  });

  it("returns settling when a secondary waiter aborts while waiting without cancelling the in-flight settlement", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    let finishFence!: () => void;
    let primarySignal: AbortSignal | undefined;
    const settleFence = adapters.settleFence;
    adapters.settleFence = vi.fn(async (file, outcome, signal) => {
      primarySignal = signal;
      await new Promise<void>((resolve) => (finishFence = resolve));
      return settleFence(file, outcome, signal);
    });
    const primary = maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    const secondaryAbort = new AbortController();
    const addListener = vi.spyOn(secondaryAbort.signal, "addEventListener");
    const secondary = maintenance.settle(maintenanceId, "complete", secondaryAbort.signal);
    await vi.waitFor(() =>
      expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true }),
    );
    secondaryAbort.abort();
    expect((await secondary).state).toBe("settling");
    expect(primarySignal?.aborted).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
    finishFence();
    expect((await primary).state).toBe("settled");
    expect(lease.held).toBe(false);
    expect(adapters.settleFence).toHaveBeenCalledOnce();
  });

  it("propagates a permanent settlement refusal to waiting callers without resending", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    let rejectFence!: (error: Error) => void;
    adapters.settleFence = vi.fn(
      () => new Promise<never>((_resolve, reject) => (rejectFence = reject)),
    );
    const primary = maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    const secondaryController = new AbortController();
    const addListener = vi.spyOn(secondaryController.signal, "addEventListener");
    const secondary = maintenance.settle(maintenanceId, "complete", secondaryController.signal);
    await vi.waitFor(() =>
      expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true }),
    );
    rejectFence(new MaintenanceSettlementRefused(Error("404")));
    const [first, second] = await Promise.all([primary, secondary]);
    expect(first).toMatchObject({ state: "recovery_required", fenceOutcome: "unused" });
    expect(second).toMatchObject({ state: "recovery_required", fenceOutcome: "unused" });
    expect(lease.held).toBe(true);
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(adapters.settleFence).toHaveBeenCalledOnce();
  });

  it("propagates an unexpected fence_settled refusal to waiting callers and clears the guard", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    let finishFirst!: () => void;
    const settleFence = adapters.settleFence;
    let attempt = 0;
    adapters.settleFence = vi.fn(async (file, outcome, signal) => {
      attempt += 1;
      if (attempt === 1) {
        await new Promise<void>((resolve) => (finishFirst = resolve));
        return {
          ...fence("settled", file),
          candidateId: "22222222-2222-4222-8222-222222222299",
        };
      }
      return settleFence(file, outcome, signal);
    });
    const primary = maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    const secondaryController = new AbortController();
    const addListener = vi.spyOn(secondaryController.signal, "addEventListener");
    const secondary = maintenance.settle(maintenanceId, "complete", secondaryController.signal);
    await vi.waitFor(() =>
      expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true }),
    );
    finishFirst();
    const [firstResult, secondResult] = await Promise.allSettled([primary, secondary]);
    expect(firstResult.status).toBe("rejected");
    expect(secondResult.status).toBe("rejected");
    if (firstResult.status === "rejected")
      expect(firstResult.reason).toBeInstanceOf(MaintenanceTransitionRefused);
    if (secondResult.status === "rejected")
      expect(secondResult.reason).toBeInstanceOf(MaintenanceTransitionRefused);
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(adapters.settleFence).toHaveBeenCalledTimes(2);
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    expect(lease.held).toBe(false);
  });

  it("clears the in-flight guard after a transient settlement failure so tick retries and settles", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    await maintenance.applySteps(maintenanceId, apiJobId, AbortSignal.timeout(5000));
    let failFirst!: (error: Error) => void;
    const settleFence = adapters.settleFence;
    let attempt = 0;
    adapters.settleFence = vi.fn(async (file, outcome, signal) => {
      attempt += 1;
      if (attempt === 1) {
        await new Promise<never>((_resolve, reject) => (failFirst = reject));
      }
      return settleFence(file, outcome, signal);
    });
    const first = maintenance.settle(maintenanceId, "complete", AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(adapters.settleFence).toHaveBeenCalledOnce());
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(adapters.settleFence).toHaveBeenCalledOnce();
    failFirst(Error("data-manager unreachable"));
    expect((await first).state).toBe("settling");
    expect(lease.held).toBe(true);
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(adapters.settleFence).toHaveBeenCalledTimes(2);
    expect(readMaintenance(installation, maintenanceId).record.state).toBe("settled");
    expect(lease.held).toBe(false);
  });
});

describe("helper outcome", () => {
  it("is failed_without_effect without a container or progress, running while the container runs", async () => {
    admit({ handoff: true });
    const record = {
      ...readMaintenance(installation, maintenanceId).record,
      handoff: { handoffId, containerId: null },
    };
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("failed_without_effect");
    helper = { id: "c".repeat(64), running: true, created: false, exitCode: null };
    progress("applied", "verified");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("running");
  });

  it("is committed only for exit 0 with every target verified, contained for a clean cancel", async () => {
    admit({ handoff: true });
    const record = {
      ...readMaintenance(installation, maintenanceId).record,
      handoff: { handoffId, containerId: null },
    };
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 0 };
    progress("applied", "verified");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("committed");
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 1 };
    progress("cancelled", "pending");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("contained");
    progress("cancelled", "recreate_attempted");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("unknown");
    // A helper that failed before any recreate replaced nothing.
    progress("failed", "pending");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("contained");
    progress("failed", "recreate_attempted");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("unknown");
    helper = null;
    progress("applying", "recreate_attempted");
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("unknown");
  });

  it("is unknown when the helper adopted its child but left no container or progress", async () => {
    admit({ handoff: true });
    const record = {
      ...readMaintenance(installation, maintenanceId).record,
      handoff: { handoffId, containerId: null },
    };
    lease.adopted = true;
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("unknown");
    helper = { id: "c".repeat(64), running: false, created: false, exitCode: 1 };
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("unknown");
  });

  it("removes a container Docker created and never started, and counts no launch", async () => {
    admit({ handoff: true });
    const record = {
      ...readMaintenance(installation, maintenanceId).record,
      handoff: { handoffId, containerId: null },
    };
    helper = { id: "c".repeat(64), running: false, created: true, exitCode: 0 };
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("failed_without_effect");
    expect(adapters.removeHelper).toHaveBeenCalledWith("c".repeat(64));
    // Adopted, it started after all: its outcome is not known.
    helper = { id: "c".repeat(64), running: false, created: true, exitCode: 0 };
    lease.adopted = true;
    expect(await readHandoffOutcome(installation, adapters, record)).toBe("unknown");
  });
});

describe("maintenance records the agent keeps", () => {
  it("refuses a new preparation at the bound and still lists every record", () => {
    for (let index = 0; index < 64; index++) {
      expect(maintenanceCapacityReached(installation)).toBe(false);
      admit({ maintenanceId: `33333333-3333-4333-8333-${String(index).padStart(12, "0")}` });
    }
    expect(maintenanceCapacityReached(installation)).toBe(true);
    // A record written past the bound breaks no other admission.
    admit({ maintenanceId: "33333333-3333-4333-8333-999999999999" });
    expect(pendingHandoffs(installation).size).toBe(0);
  });

  it("admits a preparation whose containers report their health and starts, and records them without", () => {
    const snapshot = {
      serviceId: "data-manager",
      containerId: "c".repeat(64),
      state: "running" as const,
      provenance: {
        project: "openmapx",
        composeWorkingDirectory: `/srv/openmapx/infra/docker/state/configurations/${revisionId}`,
        composeConfigFiles: [
          `/srv/openmapx/infra/docker/state/configurations/${revisionId}/docker-compose.generated.yml`,
        ],
        imageId: `sha256:${"d".repeat(64)}`,
      },
    };
    const live: OwnedServiceSnapshot = {
      ...snapshot,
      health: "healthy",
      startedAt: "2026-12-01T10:00:00.000Z",
      restartCount: 2,
      configHash: "e".repeat(64),
    };
    const file = createMaintenance(installation, {
      plan: plan(),
      originalContainers: [live],
      apiJobId,
      leaseId: "88888888-8888-4888-8888-888888888888",
      now: new Date(),
    });
    expect(file.originalContainers).toEqual([snapshot]);
    expect(readMaintenance(installation, maintenanceId).originalContainers).toEqual([snapshot]);
  });

  it("records the containers the real resolver reads, health and start included, as planning hands them over", async () => {
    const host = await ownedServiceHost();
    try {
      host.row.Health = "healthy";
      host.row.StartedAt = "2026-12-01T10:00:00.123456789Z";
      host.row.RestartCount = 2;
      // What planning stores as the maintenance's original containers.
      const originalContainers = await host.owned.inspectOwnedServices(
        new AbortController().signal,
      );
      expect(originalContainers[0]).toMatchObject({
        health: "healthy",
        startedAt: "2026-12-01T10:00:00.123Z",
        restartCount: 2,
      });
      const planning: MaintenancePlanning = { plan: plan(), originalContainers };
      const file = createMaintenance(installation, {
        ...planning,
        apiJobId,
        leaseId: "88888888-8888-4888-8888-888888888888",
        now: new Date(),
      });
      const stored = originalContainers.map(({ serviceId, containerId, state, provenance }) => ({
        serviceId,
        containerId,
        state,
        provenance,
      }));
      expect(file.originalContainers).toEqual(stored);
      expect(readMaintenance(installation, maintenanceId).originalContainers).toEqual(stored);
    } finally {
      rmSync(host.root, { recursive: true, force: true });
    }
  });

  it("fails a refused transition with its own class, distinct from a crash", () => {
    const failure = (reason: ConstructorParameters<typeof MaintenanceTransitionRefused>[0]) =>
      maintenanceFailure(new MaintenanceTransitionRefused(reason));
    expect(failure("expired")).toMatchObject({ errorClass: "stale" });
    expect(failure("busy")).toMatchObject({ errorClass: "busy" });
    expect(failure("conflict")).toMatchObject({ errorClass: "conflict" });
    expect(failure("recovery_required")).toMatchObject({ errorClass: "recovery_required" });
    expect(failure("busy")).toBeInstanceOf(OpsExecutionFailure);
    const crash = Error("lost");
    expect(maintenanceFailure(crash)).toBe(crash);
  });

  it("tells the API an apply was refused only while no step started", () => {
    const { record } = admit();
    const conflict = new MaintenanceTransitionRefused("conflict");
    expect(applyFailure(conflict, record)).toMatchObject({ errorClass: "conflict" });
    const started = {
      ...record,
      state: "applying" as const,
      steps: record.steps.map((step, index) =>
        index === 0 ? { ...step, state: "attempted" as const } : step,
      ),
    };
    expect(applyFailure(conflict, started)).toMatchObject({ errorClass: "recovery_required" });
    const crash = Error("lost");
    expect(applyFailure(crash, started)).toBe(crash);
  });

  it("completes only a settle the agent's stop interrupted, once its record settled", async () => {
    admit();
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    const row = (interrupted: boolean) => ({
      operation: {
        kind: "configurationMaintenance.settle" as const,
        maintenanceId,
        outcome: "complete" as const,
      },
      state: "failed" as const,
      ...(interrupted ? { interrupted: true as const } : {}),
    });
    await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
    adapters.settleFence = async () => {
      throw Error("data-manager unreachable");
    };
    await maintenance.settle(maintenanceId, "abandon", AbortSignal.timeout(5000));
    // Settling proves no settlement yet.
    expect(maintenance.interruptedSettleResult(row(true))).toBeUndefined();
    adapters.settleFence = async (file) => fence("settled", file);
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(maintenance.interruptedSettleResult(row(true))).toMatchObject({ state: "settled" });
    // A settle that failed by itself keeps its failure.
    expect(maintenance.interruptedSettleResult(row(false))).toBeUndefined();
  });

  it("counts no configuration maintenance as an unsettled release maintenance, but an unreadable record as one", () => {
    expect(releaseMaintenanceUnsettled(installation)).toBe(false);
    admit();
    expect(readMaintenance(installation, maintenanceId).record.state).not.toBe("settled");
    expect(releaseMaintenanceUnsettled(installation)).toBe(false);
    writePrivateRecord(
      installationState(installation),
      "maintenance",
      "33333333-3333-4333-8333-000000000099.json",
      { version: 99 },
    );
    expect(releaseMaintenanceUnsettled(installation)).toBe(true);
  });

  it("logs a record it cannot read and keeps checking", async () => {
    admit();
    writePrivateRecord(
      installationState(installation),
      "maintenance",
      "33333333-3333-4333-8333-000000000099.json",
      { version: 99 },
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const maintenance = new ConfigurationMaintenance(installation, adapters);
    await expect(maintenance.tick(AbortSignal.timeout(5000))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "Configuration maintenance records are unreadable",
      expect.anything(),
    );
    await expect(maintenance.tick(AbortSignal.timeout(5000))).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it("still observes finish and revert roots while a record cannot be read", async () => {
    admit();
    writePrivateRecord(
      installationState(installation),
      "maintenance",
      "33333333-3333-4333-8333-000000000099.json",
      { version: 99 },
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const observeAgentAttempts = vi.fn(async () => {});
    const maintenance = new ConfigurationMaintenance(installation, {
      ...adapters,
      release: { ...adapters.release, observeAgentAttempts } as NonNullable<
        typeof adapters.release
      >,
    });
    await maintenance.tick(AbortSignal.timeout(5000));
    expect(observeAgentAttempts).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("a release maintenance", () => {
  let release: ReleaseHost;
  const releaseId = releaseMaintenanceId;
  const signal = () => AbortSignal.timeout(5000);
  const record = () => readMaintenance(release.installation, releaseId).record;
  const apply = () => release.maintenance.applySteps(releaseId, releaseApiJobId, signal());
  const tick = () => release.maintenance.tick(signal());
  const helperChildren = () =>
    release.leases
      .readSync(release.leaseId)
      ?.children.filter((child) => child.phase === "release-helper")
      .map((child) => child.state);
  const warn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
  beforeEach(async () => {
    release = await releaseHost();
  });
  afterEach(() => {
    release.close();
    vi.restoreAllMocks();
  });

  it("launches the candidate's helper and closes admissions while it runs", async () => {
    const applied = await apply();
    expect(applied).toMatchObject({ outcome: "running", generation: null });
    expect(record()).toMatchObject({
      state: "applying",
      steps: [{ phase: "release-handoff", state: "attempted" }],
      release: { attemptNumber: 1, resolveAttempts: 0, outcome: null },
    });
    expect(record().release?.containerId).toMatch(/^[a-f0-9]{64}$/);
    expect(pendingHandoffs(release.installation).has(releaseId)).toBe(true);
    // A helper still running is observed and left alone.
    await tick();
    expect(record().state).toBe("applying");
    expect(release.docker.calls.filter((call) => call[0] === "run")).toHaveLength(1);
  });

  it("settles contained, closes the update and releases the root when docker run fails", async () => {
    release.docker.failRun = true;
    await apply();
    expect(record()).toMatchObject({
      state: "settled",
      generation: "not_committed",
      fenceOutcome: "contained",
      release: { outcome: "contained" },
    });
    expect(services.openReleaseUpdate(release.infraDir)).toBeNull();
    expect(services.readReleaseProgress(release.infraDir, release.updateId())).toMatchObject({
      outcome: "contained",
      phase: "verifying",
    });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
    expect(pendingHandoffs(release.installation).has(releaseId)).toBe(false);
  });

  it("launches nothing and writes no update.json when data-manager refuses the fence", async () => {
    release.close();
    release = await releaseHost({ refuseFence: true });
    expect(record().state).toBe("settled");
    await expect(apply()).rejects.toThrow(MaintenanceTransitionRefused);
    expect(services.listReleaseUpdates(release.infraDir)).toEqual([]);
    expect(release.docker.ran()).toBe(false);
  });

  it("fails the step without effect when the candidate's helper speaks no common version", async () => {
    warn();
    release.docker.label = "2";
    const applied = await apply();
    expect(applied.outcome).toBe("contained");
    expect(record()).toMatchObject({
      state: "applying",
      generation: "not_committed",
      release: null,
      steps: [{ state: "terminal", outcome: "failed_without_effect" }],
    });
    expect(services.listReleaseUpdates(release.infraDir)).toEqual([]);
    const settled = await release.maintenance.settle(releaseId, "complete", signal());
    expect(settled).toMatchObject({ state: "settled", fenceOutcome: "contained" });
  });

  it("settles a helper that ended contained at verify with the previous generation current and the fence contained", async () => {
    await apply();
    release.helperExits({ outcome: "contained", phase: "verifying" });
    await tick();
    expect(record()).toMatchObject({
      state: "settled",
      generation: "not_committed",
      appliedRevisionId: null,
      fenceOutcome: "contained",
    });
    expect(release.generation.current).toBe(fromRevision);
    expect(release.order).toEqual(["fence_settled:contained", "release_lease"]);
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
    expect(release.docker.containers.size).toBe(0);
  });

  it("settles a committed update with the helper's generation and applies nothing unchanged", async () => {
    await apply();
    release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await tick();
    expect(record()).toMatchObject({
      state: "settled",
      generation: "committed",
      appliedRevisionId: helperRevision,
      followUp: "complete",
      fenceOutcome: "applied",
      release: {
        outcome: "committed",
        committedRevisionId: helperRevision,
        hardlinks: "unchanged",
      },
    });
    expect(release.order).toEqual(["fence_settled:applied", "release_lease"]);
    expect(services.openReleaseUpdate(release.infraDir)).toBeNull();
  });

  it("keeps verification when apply dies before its first write and resolve cannot launch", async () => {
    await apply();
    const updateId = release.updateId();
    release.docker.containers.clear();
    release.docker.failRun = true;
    await tick();
    const attempts = services.listReleaseAttempts(release.infraDir, updateId);
    expect(attempts.map(({ mode }) => mode)).toEqual(["apply", "resolve"]);
    expect(services.openReleaseUpdate(release.infraDir)?.progress).toMatchObject({
      attemptId: attempts.at(-1)?.attemptId,
      outcome: "unknown",
      phase: "verifying",
    });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
  });

  it("launches exactly one resolve attempt after a helper that exited without an outcome", async () => {
    await apply();
    release.helperExits({ outcome: null });
    await tick();
    await tick();
    const updateId = release.updateId();
    expect(services.listReleaseAttempts(release.infraDir, updateId).map((a) => a.mode)).toEqual([
      "apply",
      "resolve",
    ]);
    expect(helperChildren()).toEqual(["settled", "held"]);
    expect(record()).toMatchObject({
      state: "applying",
      release: { attemptNumber: 2, resolveAttempts: 1, outcome: null },
    });
    // The resolve attempt's helper finishes what the interrupted one began.
    release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await tick();
    expect(record()).toMatchObject({ state: "settled", generation: "committed" });
  });

  it("records unknown after the resolve attempt also ends without an outcome, and releases the root", async () => {
    await apply();
    release.helperExits({ outcome: null });
    await tick();
    release.helperExits({ outcome: null });
    await tick();
    const updateId = release.updateId();
    expect(services.readReleaseProgress(release.infraDir, updateId)).toMatchObject({
      outcome: "unknown",
      phase: "launcher",
    });
    expect(record()).toMatchObject({
      state: "settled",
      generation: "unknown",
      fenceOutcome: "contained",
    });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
    // The open update record, not the lease, fences an unknown outcome.
    expect(services.openReleaseUpdate(release.infraDir)?.reason).toBe("unknown");
    expect(
      await release.leases.acquire({
        owner: { ...release.file.plan.prepare, operationKey: "opk1_anotherRootOperation01" },
        ownerKind: "service.restart",
        targets: ["martin"],
      }),
    ).toMatchObject({ targets: ["martin"] });
  });

  it("records a commit the helper made under its derived revision when no progress names it", async () => {
    await apply();
    const updateId = release.updateId();
    const [first] = services.listReleaseAttempts(release.infraDir, updateId);
    if (!first) throw Error("No attempt");
    release.generation.current = releaseCommitRevisionId(updateId, first.attemptId);
    release.helperExits({ outcome: null });
    await tick();
    release.helperExits({ outcome: null });
    await tick();
    expect(record()).toMatchObject({
      state: "settled",
      generation: "unknown",
      fenceOutcome: "applied",
      release: { outcome: "unknown", committedRevisionId: release.generation.current },
    });
  });

  it("stops a helper still running one hour after its child's deadline and records unknown when no resolve fits the root", async () => {
    warn();
    await apply();
    const [attempt] = services.listReleaseAttempts(release.infraDir, release.updateId());
    if (!attempt) throw Error("No attempt");
    release.clock.now = Date.parse(attempt.deadlineAt) + 3_600_000 + 1;
    await tick();
    expect(release.docker.calls).toContainEqual([
      "stop",
      "-t",
      "60",
      `openmapx-release-helper-${attempt.attemptId}`,
    ]);
    expect(services.readReleaseProgress(release.infraDir, release.updateId())?.outcome).toBe(
      "unknown",
    );
    expect(services.listReleaseAttempts(release.infraDir, release.updateId())).toHaveLength(1);
    expect(record()).toMatchObject({ state: "settled", generation: "unknown" });
  });

  it("applies the committed generation's data links after the fence settled, under the root lease, and records a failure", async () => {
    warn();
    release.generation.plans[helperRevision] = [
      { source: "data/source-osm", target: "data/motis/osm" },
    ];
    release.links.fail = true;
    await apply();
    release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await tick();
    expect(release.order).toEqual([
      "fence_settled:applied",
      "applyAgentGenerationLinks",
      "release_lease",
    ]);
    expect(release.links.calls).toEqual([{ revisionId: helperRevision, leaseId: release.leaseId }]);
    expect(record()).toMatchObject({
      state: "settled",
      release: { outcome: "committed", hardlinks: "failed" },
    });
  });

  it("applies the links once across a restart between the fence and the links", async () => {
    release.generation.plans[helperRevision] = [
      { source: "data/source-osm", target: "data/motis/osm" },
    ];
    await apply();
    release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    const host = release.adapters.release;
    if (!host) throw Error("No release adapters");
    // The agent stops after the fence settled and before the links applied:
    // its application never returns.
    const applyHardlinks = host.applyHardlinks;
    host.applyHardlinks = () => new Promise(() => {});
    void tick();
    for (let wait = 0; record().fence?.state !== "settled" && wait < 100; wait++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(record()).toMatchObject({ state: "settling", release: { hardlinks: null } });
    host.applyHardlinks = applyHardlinks;
    const restarted = new ConfigurationMaintenance(release.installation, release.adapters);
    await restarted.recover(signal());
    await restarted.tick(signal());
    expect(release.links.calls).toHaveLength(1);
    expect(record()).toMatchObject({ state: "settled", release: { hardlinks: "applied" } });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
  });

  it("retries the fence settlement while data-manager does not answer, then releases the root", async () => {
    warn();
    await apply();
    release.helperExits({ outcome: "rolled_back", failedService: "api" });
    release.dataManager.silent = 2;
    await tick();
    expect(record()).toMatchObject({ state: "settling", fenceOutcome: "contained" });
    await tick();
    await tick();
    expect(record()).toMatchObject({
      state: "settled",
      fenceOutcome: "contained",
      release: { outcome: "rolled_back", failedService: "api" },
    });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
  });

  it("keeps settling without sending a settlement data-manager refused for good", async () => {
    warn();
    await apply();
    release.helperExits({ outcome: "rolled_back" });
    release.dataManager.refuse = true;
    await tick();
    expect(record()).toMatchObject({ state: "settling", settlementRefusedAt: expect.any(String) });
    release.dataManager.refuse = false;
    await tick();
    expect(record().state).toBe("settling");
    expect(release.order).toEqual([]);
  });

  it("observes the helper again after the agent restarts", async () => {
    await apply();
    const restarted = new ConfigurationMaintenance(release.installation, release.adapters);
    await restarted.recover(signal());
    expect(record().state).toBe("applying");
    release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    const again = new ConfigurationMaintenance(release.installation, release.adapters);
    await again.recover(signal());
    expect(record()).toMatchObject({ state: "settled", generation: "committed" });
  });

  it("keeps the fields a later release wrote into the record and leaves them out of results", async () => {
    await apply();
    const file = readMaintenance(release.installation, releaseId);
    writePrivateRecord(
      installationState(release.installation),
      "maintenance",
      `${releaseId}.json`,
      { ...file, record: { ...file.record, observedBy: "ops-agent" } },
    );
    release.helperExits({ outcome: "rolled_back" });
    await tick();
    expect(readMaintenance(release.installation, releaseId).record).toMatchObject({
      state: "settled",
      observedBy: "ops-agent",
    });
    const settled = await release.maintenance.settle(releaseId, "complete", signal());
    expect(settled).toHaveProperty("observedBy");
    expect(toMaintenanceResult(settled)).not.toHaveProperty("observedBy");
  });

  it.each([
    ["preparing", true],
    ["prepared", true],
    ["applying", true],
    ["settling", true],
    ["recovery_required", true],
    ["settled", false],
  ] as const)("counts a release maintenance %s as unsettled: %s", (state, unsettled) => {
    const file = readMaintenance(release.installation, releaseId);
    writePrivateRecord(
      installationState(release.installation),
      "maintenance",
      `${releaseId}.json`,
      { ...file, record: { ...file.record, state } },
    );
    expect(record().state).toBe(state);
    expect(releaseMaintenanceUnsettled(release.installation)).toBe(unsettled);
  });

  it("finds an update a stopped agent wrote but did not record", async () => {
    await apply();
    const file = readMaintenance(release.installation, releaseId);
    writePrivateRecord(
      installationState(release.installation),
      "maintenance",
      `${releaseId}.json`,
      {
        ...file,
        record: { ...file.record, release: null },
      },
    );
    release.helperExits({ outcome: "rolled_back" });
    await tick();
    expect(record()).toMatchObject({
      state: "settled",
      release: { updateId: release.updateId(), outcome: "rolled_back" },
    });
  });

  /** The record as an agent that stopped before recording its launch left it. */
  const forgetLaunch = () => {
    const file = readMaintenance(release.installation, releaseId);
    writePrivateRecord(
      installationState(release.installation),
      "maintenance",
      `${releaseId}.json`,
      {
        ...file,
        record: { ...file.record, release: null },
      },
    );
  };

  it("keeps the root and the children held while the update record cannot be read", async () => {
    warn();
    await apply();
    forgetLaunch();
    const updateFile = join(
      services.releaseUpdateDirectory(release.infraDir, release.updateId()),
      "update.json",
    );
    writeFileSync(updateFile, "{", { mode: 0o600 });
    await tick();
    await tick();
    expect(record()).toMatchObject({
      state: "applying",
      release: null,
      steps: [{ state: "attempted" }],
    });
    expect(release.leases.readSync(release.leaseId)?.children.map((child) => child.state)).toEqual([
      "held",
      "held",
    ]);
    expect(release.order).toEqual([]);
  });

  it("ends an update written without its attempt contained when the candidate's helper is refused", async () => {
    warn();
    const host = release.adapters.release;
    if (!host) throw Error("No release adapters");
    const launch = host.launch;
    const updateId = "37777777-7777-4777-8777-777777777777";
    // The agent stopped after writing update.json and before the attempt.
    host.launch = async (file) => {
      const candidate = file.plan.release;
      if (!candidate) throw Error("No release");
      services.writeReleaseRecordAtomically(
        join(services.releaseUpdateDirectory(release.infraDir, updateId), "update.json"),
        {
          version: 1,
          updateId,
          apiJobId: releaseApiJobId,
          maintenanceId: releaseId,
          from: {
            releaseId: "1.0.0",
            manifestDigest: `sha256:${"9".repeat(64)}`,
            ociDigest: null,
            revisionId: fromRevision,
            agentImageId: `sha256:${"a".repeat(64)}`,
          },
          to: {
            releaseId: candidate.releaseId,
            manifestDigest: `sha256:${candidate.manifestDigest}`,
            ociDigest: null,
            imagePrefix: candidate.imagePrefix,
            manifest: candidate.canonicalManifest,
            helperImageId: `sha256:${"b".repeat(64)}`,
          },
          backupId: null,
          createdAt: new Date(release.clock.now).toISOString(),
        },
      );
      throw Error("The agent stopped");
    };
    await apply();
    expect(record()).toMatchObject({ state: "applying", release: null });
    host.launch = launch;
    release.docker.label = "2";
    await tick();
    expect(record()).toMatchObject({
      state: "settled",
      generation: "not_committed",
      release: { updateId, outcome: "contained", attemptNumber: 1 },
    });
    expect(record().release?.message).toMatch(/cannot be applied by the running release's updater/);
    expect(services.openReleaseUpdate(release.infraDir)).toBeNull();
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
  });

  it("records the refusal of a helper launch refused before any update record", async () => {
    warn();
    release.docker.label = "2";
    await apply();
    expect(record()).toMatchObject({
      release: null,
      releaseRefusal: expect.stringMatching(/cannot be applied by the running release's updater/),
    });
  });

  it("does not let a check's own timeout end a resolve launch waiting for other operations", async () => {
    warn();
    await apply();
    release.helperExits({ outcome: null });
    let others = 1;
    release.deps.otherActiveOperations = () => others;
    await release.maintenance.tick(AbortSignal.timeout(30));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(record()).toMatchObject({ state: "applying", release: { resolveAttempts: 0 } });
    others = 0;
    await tick();
    expect(record()).toMatchObject({
      state: "applying",
      release: { attemptNumber: 2, resolveAttempts: 1, outcome: null },
    });
    expect(services.readReleaseProgress(release.infraDir, release.updateId())?.outcome).toBeNull();
  });

  it("records no outcome when the agent stops while a resolve launch waits", async () => {
    warn();
    await apply();
    release.helperExits({ outcome: null });
    const lifetime = new AbortController();
    const agent = new ConfigurationMaintenance(
      release.installation,
      release.adapters,
      lifetime.signal,
    );
    release.deps.otherActiveOperations = () => 1;
    const check = agent.tick(signal());
    await new Promise((resolve) => setTimeout(resolve, 30));
    lifetime.abort();
    await check;
    expect(record()).toMatchObject({
      state: "applying",
      release: { resolveAttempts: 0, outcome: null },
    });
    expect(services.readReleaseProgress(release.infraDir, release.updateId())?.outcome).toBeNull();
  });

  it("leaves the data links owed when the agent stops or data-manager is busy, and applies them later", async () => {
    warn();
    release.generation.plans[helperRevision] = [
      { source: "data/source-osm", target: "data/motis/osm" },
    ];
    const lifetime = new AbortController();
    const agent = new ConfigurationMaintenance(
      release.installation,
      release.adapters,
      lifetime.signal,
    );
    const applyLinks = release.deps.applyLinks;
    release.deps.applyLinks = async () => {
      lifetime.abort();
      throw Error("aborted");
    };
    await agent.applySteps(releaseId, releaseApiJobId, signal());
    release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await agent.tick(signal());
    expect(record()).toMatchObject({ state: "settling", release: { hardlinks: null } });
    release.deps.applyLinks = async () => {
      throw Object.assign(new OpsExecutionFailure("busy", {}), {});
    };
    await tick();
    expect(record()).toMatchObject({ state: "settling", release: { hardlinks: null } });
    release.deps.applyLinks = applyLinks;
    await tick();
    expect(record()).toMatchObject({ state: "settled", release: { hardlinks: "applied" } });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
  });

  it("removes an exited helper container a stop left behind after its outcome was recorded", async () => {
    await apply();
    const [attempt] = services.listReleaseAttempts(release.infraDir, release.updateId());
    if (!attempt) throw Error("No attempt");
    const host = release.adapters.release;
    if (!host) throw Error("No release adapters");
    const remove = host.remove;
    host.remove = async () => {
      throw Error("the agent stopped");
    };
    release.helperExits({ outcome: "rolled_back" });
    await tick();
    expect(record().state).toBe("settled");
    expect(release.docker.containers.get(attempt.attemptId)?.state).toBe("exited");
    host.remove = remove;
    const restarted = new ConfigurationMaintenance(release.installation, release.adapters);
    await restarted.recover(signal());
    expect(release.docker.containers.size).toBe(0);
    const calls = release.docker.calls.length;
    await restarted.tick(signal());
    expect(release.docker.calls).toHaveLength(calls);
  });

  describe("the data links a converge applies", () => {
    const linkEntry = { source: "data/source-osm", target: "data/motis/osm" };
    /** The agent that ran the last converge. */
    let converging: ConfigurationMaintenance | undefined;
    /** A configuration maintenance, as a converge's, run to settled; its links step ends `links`. */
    const converge = async (links: "committed" | "failed_without_effect" = "committed") => {
      const file = createMaintenance(release.installation, {
        plan: plan({ hardlinks: true }),
        originalContainers: [],
        apiJobId,
        leaseId: "88888888-8888-4888-8888-888888888888",
        now: new Date(release.clock.now),
      });
      const receipt = (state: "prepared" | "settled") => ({
        ...fence(state, file),
        hardlinkPlanDigest: file.plan.dmPrepare.hardlinkPlanDigest,
      });
      const steps: string[] = [];
      converging = new ConfigurationMaintenance(release.installation, {
        ...release.adapters,
        prepareFence: async () => receipt("prepared"),
        settleFence: async () => receipt("settled"),
        runStep: async (current, ordinal) => {
          const phase = current.record.steps[ordinal]?.phase ?? "";
          steps.push(phase);
          return phase === "configuration-commit"
            ? { outcome: "committed" as const, appliedRevisionId: revisionId, result: {} }
            : { outcome: phase === "maintenance-hardlinks" ? links : ("committed" as const) };
        },
        leaseHeld: () => false,
        releaseLease: async () => {},
      });
      await converging.prepare(maintenanceId, signal());
      await converging.applySteps(maintenanceId, apiJobId, signal());
      await converging.settle(maintenanceId, "complete", signal());
      expect(readMaintenance(release.installation, maintenanceId).record).toMatchObject({
        state: "settled",
        generation: "committed",
      });
      return steps;
    };
    /** A finish the host CLI ran that committed the update. */
    const hostFinishCommitted = () => {
      const updateId = release.updateId();
      services.writeReleaseRecordAtomically(
        join(
          services.releaseUpdateDirectory(release.infraDir, updateId),
          `attempt-${services.nextAttemptNumber(release.infraDir, updateId)}.json`,
        ),
        {
          version: 1,
          updateId,
          attemptId: "3a111111-1111-4111-8111-111111111111",
          mode: "finish",
          leaseId: "3b111111-1111-4111-8111-111111111111",
          leaseChild: null,
          deadlineAt: new Date(release.clock.now + 600_000).toISOString(),
          launchedBy: "host-cli",
          launcherContainerId: null,
        },
      );
      release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    };

    it("records them applied on a committed update whose own links failed", async () => {
      warn();
      release.generation.plans[helperRevision] = [linkEntry];
      release.links.fail = true;
      await apply();
      release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
      await tick();
      expect(record().release?.hardlinks).toBe("failed");
      expect(await converge()).toContain("maintenance-hardlinks");
      expect(record()).toMatchObject({
        state: "settled",
        release: { outcome: "committed", hardlinks: "applied" },
      });
    });

    it("records them on a partial update once a host finish committed it, and not before", async () => {
      await apply();
      release.helperExits({ outcome: "partial", committedRevisionId: helperRevision });
      await tick();
      expect(record()).toMatchObject({ state: "settled", release: { hardlinks: null } });
      hostFinishCommitted();
      await converge();
      expect(record().release).toMatchObject({ outcome: "partial", hardlinks: "applied" });
    });

    it("leaves a partial update's links to the finish the agent observes", async () => {
      await apply();
      release.helperExits({ outcome: "partial", committedRevisionId: helperRevision });
      await tick();
      await converge();
      expect(record().release).toMatchObject({ outcome: "partial", hardlinks: null });
    });

    it("keeps them owed when the converge's own links step failed", async () => {
      await apply();
      release.helperExits({ outcome: "partial", committedRevisionId: helperRevision });
      await tick();
      hostFinishCommitted();
      await converge("failed_without_effect");
      expect(record().release?.hardlinks).toBe("failed");
    });

    it("changes nothing on an update that owes none", async () => {
      await apply();
      release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
      await tick();
      const before = record();
      expect(before.release?.hardlinks).toBe("unchanged");
      await converge();
      expect(record()).toEqual(before);
    });

    it("records them when the settled converge is settled again, as after a restart", async () => {
      warn();
      release.generation.plans[helperRevision] = [linkEntry];
      release.links.fail = true;
      await apply();
      release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
      await tick();
      expect(record().release?.hardlinks).toBe("failed");
      // The agent stops before it records them: the first reading fails.
      const host = release.adapters.release;
      if (!host) throw Error("No release adapters");
      const attempts = host.attempts;
      host.attempts = () => {
        host.attempts = attempts;
        throw Error("the agent stopped");
      };
      await converge();
      expect(record().release?.hardlinks).toBe("failed");
      await converging?.settle(maintenanceId, "complete", signal());
      expect(record().release?.hardlinks).toBe("applied");
    });

    it("never records them for an update that settled after the converge", async () => {
      warn();
      await converge();
      release.clock.now += 60_000;
      release.generation.plans[helperRevision] = [linkEntry];
      release.links.fail = true;
      await apply();
      release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
      await tick();
      expect(record().release?.hardlinks).toBe("failed");
      await converging?.settle(maintenanceId, "complete", signal());
      expect(record().release?.hardlinks).toBe("failed");
    });

    it("records an empty link plan as unchanged, as nothing is sent for it", async () => {
      warn();
      release.generation.plans[helperRevision] = [linkEntry];
      release.links.fail = true;
      await apply();
      release.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
      await tick();
      const file = createMaintenance(release.installation, {
        plan: plan(),
        originalContainers: [],
        apiJobId,
        leaseId: "88888888-8888-4888-8888-888888888888",
        now: new Date(release.clock.now),
      });
      const receipt = (state: "prepared" | "settled") => ({
        ...fence(state, file),
        hardlinkPlanDigest: file.plan.dmPrepare.hardlinkPlanDigest,
      });
      const empty = new ConfigurationMaintenance(release.installation, {
        ...release.adapters,
        prepareFence: async () => receipt("prepared"),
        settleFence: async () => receipt("settled"),
        runStep: async () => ({
          outcome: "committed" as const,
          appliedRevisionId: revisionId,
          result: {},
        }),
        leaseHeld: () => false,
        releaseLease: async () => {},
      });
      await empty.prepare(maintenanceId, signal());
      await empty.applySteps(maintenanceId, apiJobId, signal());
      await empty.settle(maintenanceId, "complete", signal());
      expect(
        readMaintenance(release.installation, maintenanceId).record.steps.map((step) => step.phase),
      ).not.toContain("maintenance-hardlinks");
      expect(record().release?.hardlinks).toBe("unchanged");
    });
  });

  describe("while an update is open", () => {
    /** Helper containers by attempt id, with their Docker state. */
    const helpers: [string, string][] = [];
    const plan = async (infraDir: string) => {
      const runtime = {} as OpsRuntime;
      registerConfigurationMaintenanceSource(runtime, {
        infraDir,
        candidateSource: { directory: join(infraDir, "missing-candidates") },
        stack: {} as Source["stack"],
        execFile: (async () => ({
          stdout: helpers.map(([id, state]) => `${id} ${state}\n`).join(""),
          stderr: "",
        })) as unknown as Source["execFile"],
        loadAuthority: async () => {
          throw Error("not reached");
        },
        ownedServices: {} as Source["ownedServices"],
      });
      const file = readMaintenance(release.installation, releaseId);
      return planConfigurationMaintenance(runtime, {
        installation: release.installation,
        execution: file.plan.prepare,
        operation: file.plan.operation,
        apiParent: file.plan.apiParent,
        journal: { records: () => [] },
        signal: signal(),
      });
    };
    beforeEach(() => {
      helpers.length = 0;
    });

    it("refuses a prepare of either mode with a conflict naming the update", async () => {
      await apply();
      release.helperExits({ outcome: "partial", committedRevisionId: helperRevision });
      await tick();
      const refusal = await plan(release.infraDir).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(OpsExecutionFailure);
      expect(refusal).toMatchObject({ errorClass: "conflict" });
      expect((refusal as Error).message).toBe(
        `Update ${release.updateId()} is open; finish or revert it first`,
      );
    });

    it("does not count an update whose helper still runs, or restarts, as open", async () => {
      await apply();
      const [attempt] = services.listReleaseAttempts(release.infraDir, release.updateId());
      helpers.push([attempt?.attemptId ?? "", "restarting"]);
      // Past the refusal, the candidate is read: there is none here.
      await expect(plan(release.infraDir)).rejects.toThrow("Configuration candidate missing");
      helpers[0] = [attempt?.attemptId ?? "", "exited"];
      await expect(plan(release.infraDir)).rejects.toMatchObject({ errorClass: "conflict" });
    });

    it("refuses as needing recovery when an update record cannot be read", async () => {
      await apply();
      writeFileSync(
        join(services.releaseUpdateDirectory(release.infraDir, release.updateId()), "update.json"),
        "{",
        { mode: 0o600 },
      );
      await expect(plan(release.infraDir)).rejects.toMatchObject({
        errorClass: "recovery_required",
      });
    });
  });

  it("cancels the root and the held children, and settles with the helper's restore", async () => {
    await apply();
    const cancelled = await release.maintenance.settle(releaseId, "abandon", signal());
    expect(cancelled.cancelRequestedAt).not.toBeNull();
    expect(release.leases.readSync(release.leaseId)?.children.map((child) => child.state)).toEqual([
      "cancel_pending",
      "cancel_pending",
    ]);
    release.helperExits({ outcome: "rolled_back" });
    await tick();
    expect(record()).toMatchObject({ state: "settled", release: { outcome: "rolled_back" } });
  });

  it("answers a cancelled job's calls while its helper restores, and reports the helper's outcome once it exited", async () => {
    // The apply returns while the helper replaces the services; the job's
    // cancel then abandons the maintenance.
    expect((await apply()).outcome).toBe("running");
    const abandoned = await release.maintenance.settle(releaseId, "abandon", signal());
    expect(abandoned).toMatchObject({ state: "applying", cancelRequestedAt: expect.any(String) });
    const lease = release.leases.readSync(release.leaseId);
    const helper = lease?.children.find((child) => child.phase === "release-helper");
    if (!lease || !helper) throw Error("The helper's lease child is not recorded");
    // The helper's forward check refuses from here; its restoring effects stay covered.
    expect(leaseNodeForward(lease, helper.key, release.clock.now)).toBe(false);
    expect(helper.state).toBe("cancel_pending");
    // The job's calls while the helper restores neither wait for it nor change anything.
    expect(await release.maintenance.settle(releaseId, "abandon", signal())).toMatchObject({
      state: "applying",
      cancelRequestedAt: abandoned.cancelRequestedAt,
    });
    expect(await release.maintenance.inspect(releaseId)).toMatchObject({ state: "applying" });
    expect(release.order).toEqual([]);
    release.helperExits({ outcome: "rolled_back", failedService: "api" });
    await tick();
    // What the resumed job reads: the helper's outcome, settled, with the root released.
    for (const settled of [
      await release.maintenance.inspect(releaseId),
      await release.maintenance.settle(releaseId, "abandon", signal()),
      await release.maintenance.settle(releaseId, "complete", signal()),
    ])
      expect(toMaintenanceResult(settled)).toMatchObject({
        state: "settled",
        steps: [{ state: "terminal" }],
        fenceOutcome: "contained",
        release: { outcome: "rolled_back", failedService: "api" },
      });
    expect(release.leases.readSync(release.leaseId)).toBeUndefined();
    expect(release.docker.calls.filter((call) => call[0] === "run")).toHaveLength(1);
  });
});
