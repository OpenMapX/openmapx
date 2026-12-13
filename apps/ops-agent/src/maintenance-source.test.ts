import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ControlInstallation, controlChildOperationKey } from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  executionFingerprint,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnedServiceSnapshot } from "./owned-services";
import type { OpsRuntime } from "./runtime";

/** What the mocked host reads return to a planning run. */
const host = vi.hoisted(() => ({
  candidate: undefined as unknown,
  generation: "" as string,
  enabled: [] as string[],
}));

vi.mock("./configuration-candidate-source", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./configuration-candidate-source")>()),
  readConfigurationCandidate: async () => host.candidate,
}));
vi.mock("./configuration-hardlinks-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./configuration-hardlinks-runtime")>()),
  assertConfigurationCoordinatorReady: async () => undefined,
}));
vi.mock("@openmapx/core/build-artifacts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/build-artifacts")>()),
  verifyConfigurationSourceWitness: () => undefined,
}));
vi.mock("@openmapx/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
      currentConfigurationGeneration: () => host.generation,
      readDesiredSelection: () => ({ roots: [], source: "default" }),
      renderConfiguration: () => ({
        resolved: { enabled: host.enabled.map((id) => ({ manifest: { id } })) },
        rendered: { hardlinkPlan: [], composeYaml: "" },
      }),
      readAppliedServiceIds: () => [...host.enabled],
      readServiceReleaseImageSelection: () => ({
        imageReference: `ghcr.io/openmapx/data-manager@sha256:${"e".repeat(64)}`,
        releaseSelectionDigest: "f".repeat(64),
      }),
    },
  };
});

const { planConfigurationMaintenance, registerConfigurationMaintenanceSource } = await import(
  "./maintenance-source"
);

const maintenanceId = "33333333-3333-4333-8333-333333333333";
const candidateId = "44444444-4444-4444-8444-444444444444";
const handoffId = "66666666-6666-4666-8666-666666666666";
const revisionId = `cfg1_${"a".repeat(43)}`;
/** A stable image id per service. */
const imageOf = (id: string) =>
  `sha256:${Buffer.from(id).toString("hex").padEnd(64, "0").slice(0, 64)}`;

/** The preparation of a platform-apply maintenance, as the API sends it. */
function preparation() {
  const deadlineAt = Date.now() + 600_000,
    root = createControlRootOperationKey({ notAfter: deadlineAt, nonce: Buffer.alloc(16, 9) });
  const parent = {
    issuer: "api" as const,
    apiJobId: "11111111-1111-4111-8111-111111111111",
    apiOwnerVersion: 1,
    operationKey: "opk1_originalApiParent0001",
    fingerprint: "a".repeat(64),
    deadlineAt,
    attemptId: "22222222-2222-4222-8222-222222222222",
    assertionDigest: "b".repeat(64),
  };
  const apply = {
    kind: "stack.render" as const,
    maintenanceId,
    candidateId,
    revisionId,
    payloadDigest: "d".repeat(64),
    expectedCurrentRevisionId: revisionId,
    expectedSourceRevision: "55555555-5555-4555-8555-555555555555",
    coordinatorMode: "require-running" as const,
  };
  const applyOperationKey = controlChildOperationKey(root, "configuration-commit", 0);
  const operation = {
    kind: "configurationMaintenance.prepare" as const,
    maintenanceId,
    candidateId,
    applyOperationKey,
    applyOperationFingerprint: opsOperationFingerprint(apply),
    revisionId,
    expectedCurrentRevisionId: apply.expectedCurrentRevisionId,
    expectedSourceRevision: apply.expectedSourceRevision,
    coordinatorMode: apply.coordinatorMode,
    followUp: "platform-apply" as const,
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  const prepare = {
    executor: "ops-agent" as const,
    principal: "api" as const,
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
  };
  return { prepare, operation, parent, apply, applyOperationKey };
}

describe("planning a platform maintenance", () => {
  let infraDir: string;
  beforeEach(() => {
    infraDir = mkdtempSync(join(tmpdir(), "openmapx-platform-plan-"));
    host.generation = revisionId;
    host.enabled = ["data-manager", "martin"];
  });
  afterEach(() => rmSync(infraDir, { recursive: true, force: true }));

  /** The agent's runtime with these containers on the host, and a planning run for
   * `platform`; the candidate names `recordAffected`, the intent's own services by default. */
  function plan(
    platform: Record<string, unknown> & { affectedServiceIds?: string[] },
    containers: OwnedServiceSnapshot[],
    recordAffected = platform.affectedServiceIds ?? [],
  ) {
    const { prepare, operation, parent, apply } = preparation();
    const configuration = { domain: "maps.example.test" };
    host.candidate = {
      record: {
        candidateId,
        maintenanceId,
        apiJobId: parent.apiJobId,
        parentOperationKey: parent.operationKey,
        parentFingerprint: parent.fingerprint,
        parentDeadlineAt: parent.deadlineAt,
        prepareOperationKey: prepare.operationKey,
        operationKey: operation.applyOperationKey,
        apiFollowUp: "platform-apply",
        affectedServiceIds: recordAffected,
        privatePlatformIntent: {
          handoffId,
          previewFingerprint: "7".repeat(64),
          sourceRevision: apply.expectedSourceRevision,
          expectedCurrentRevisionId: apply.expectedCurrentRevisionId,
          configuration,
          affectedServiceIds: [],
          ...platform,
        },
      },
      payload: { platform: configuration },
      operation: apply,
    };
    const docker = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "image" && args[1] === "inspect")
        return { stdout: `${imageOf("data-manager-next")}\n`, stderr: "" };
      if (args[0] === "container" && args[1] === "ls") return { stdout: "", stderr: "" };
      throw Error(`Unexpected Docker request: ${args.join(" ")}`);
    });
    const runtime = {} as OpsRuntime;
    registerConfigurationMaintenanceSource(runtime, {
      infraDir,
      candidateSource: { directory: join(infraDir, "candidates") },
      stack: { infraDir, composePath: join(infraDir, "compose.yml") },
      execFile: docker as never,
      loadAuthority: async () => ({
        revisionId: "registry-v1",
        services: [],
        integrationSchemas: new Map(),
      }),
      ownedServices: { inspectOwnedServices: async () => structuredClone(containers) },
    });
    return planConfigurationMaintenance(runtime, {
      installation: { role: "ops-agent" } as ControlInstallation,
      execution: prepare,
      operation,
      apiParent: parent,
      journal: { records: () => [] },
      signal: new AbortController().signal,
    });
  }

  const snapshot = (serviceId: string): OwnedServiceSnapshot => ({
    serviceId,
    containerId: Buffer.from(serviceId).toString("hex").padEnd(64, "0").slice(0, 64),
    state: "running",
    configHash: "1".repeat(64),
    provenance: {
      project: "openmapx",
      composeWorkingDirectory: infraDir,
      composeConfigFiles: [join(infraDir, "generations", revisionId, "compose.yml")],
      imageId: imageOf(serviceId),
    },
  });

  it("recreates the unprotected services the change affects and hands off the protected ones", async () => {
    host.enabled = ["api", "data-manager", "martin"];
    const affectedServiceIds = ["api", "martin"];
    const planning = await plan({ affectedServiceIds }, [
      snapshot("api"),
      snapshot("data-manager"),
      snapshot("martin"),
    ]);
    expect(
      planning.plan.steps
        .filter((step) => step.phase === "maintenance-recreate")
        .map((step) => (step.operation as { serviceId: string }).serviceId),
    ).toEqual(["martin"]);
    expect(planning.plan.handoff?.serviceIds).toEqual(["api"]);
    expect(planning.plan.handoff?.expectedImageIdentities).toEqual({ api: imageOf("api") });
    expect(planning.plan.release).toBeUndefined();
    expect(planning.plan.coordinatorImage).toBeUndefined();
  });

  it("commits a change that affects no service without a recreate or handoff", async () => {
    const planning = await plan({}, [snapshot("data-manager"), snapshot("martin")]);
    expect(planning.plan.steps.map((step) => step.phase)).toEqual(["configuration-commit"]);
    expect(planning.plan.handoff).toBeUndefined();
  });

  it("refuses a change whose intent names other services than its candidate", async () => {
    await expect(
      plan({}, [snapshot("data-manager"), snapshot("martin")], ["martin"]),
    ).rejects.toThrow("Original platform candidate binding conflict");
  });
});
