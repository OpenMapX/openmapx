import { controlChildOperationKey } from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  executionFingerprint,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import type { services } from "@openmapx/core/server";
import { describe, expect, it } from "vitest";
import { buildFixedConfigurationMaintenancePlan } from "../../../packages/core/src/build-artifacts/fixed-configuration-maintenance";
import { convergeServiceTargets, protectedHandoff } from "./maintenance-source";

const maintenanceId = "33333333-3333-4333-8333-333333333333";
const candidateId = "44444444-4444-4444-8444-444444444444";
const handoffId = "66666666-6666-4666-8666-666666666666";
const revisionId = `cfg1_${"a".repeat(43)}`;
/** A stable image id per service. */
const imageOf = (id: string) =>
  `sha256:${Buffer.from(id).toString("hex").padEnd(64, "0").slice(0, 64)}`;

const running = (...ids: string[]) =>
  ids.map((serviceId) => ({
    serviceId,
    state: "running" as const,
    provenance: { imageId: imageOf(serviceId) },
  }));

/** The fixed plan a platform-apply maintenance freezes for these targets. */
function freeze(
  targets: ReturnType<typeof convergeServiceTargets>,
  containers: ReturnType<typeof running>,
) {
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
  const operation = {
    kind: "configurationMaintenance.prepare" as const,
    maintenanceId,
    candidateId,
    applyOperationKey: controlChildOperationKey(root, "configuration-commit", 0),
    applyOperationFingerprint: opsOperationFingerprint(apply),
    revisionId,
    expectedCurrentRevisionId: apply.expectedCurrentRevisionId,
    expectedSourceRevision: apply.expectedSourceRevision,
    coordinatorMode: apply.coordinatorMode,
    followUp: "platform-apply" as const,
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  const handoff = protectedHandoff(
    { handoffId, previewFingerprint: "7".repeat(64) },
    targets.handoffServiceIds,
    containers,
  );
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
    serviceIds: containers.map((container) => container.serviceId).sort(),
    recreateServiceIds: targets.recreateServiceIds,
    hardlinkPlan: { prune: true, plan: [] },
    ...(handoff ? { handoff } : {}),
  });
}

function planConverge(
  drift: Readonly<Record<string, services.ServiceDrift>>,
  containers = running("api", "data-manager", "martin", "web"),
) {
  return freeze(convergeServiceTargets(drift, containers), containers);
}

describe("planning a converge", () => {
  it("recreates only the drifted services, protected ones through the handoff", () => {
    const plan = planConverge({ martin: "definition", api: "image", web: "current" });
    expect(
      plan.steps
        .filter((step) => step.phase === "maintenance-recreate")
        .map((step) => (step.operation as { serviceId: string }).serviceId),
    ).toEqual(["martin"]);
    expect(plan.handoff?.serviceIds).toEqual(["api"]);
    expect(plan.handoff?.expectedImageIdentities).toEqual({ api: imageOf("api") });
  });

  it("starts no missing service and recreates none without a drift reading", () => {
    const containers = [
      ...running("api", "data-manager", "martin"),
      { serviceId: "valhalla", state: "stopped" as const, provenance: { imageId: imageOf("x") } },
    ];
    expect(
      convergeServiceTargets(
        { martin: "missing", valhalla: "definition", "data-manager": "current" },
        containers,
      ),
    ).toEqual({ recreateServiceIds: [], handoffServiceIds: [] });
  });

  it("commits the current configuration without a recreate or handoff when nothing drifted", () => {
    const plan = planConverge({ api: "current", martin: "current" });
    expect(plan.steps.map((step) => step.phase)).toEqual(["configuration-commit"]);
    expect(plan.handoff).toBeUndefined();
  });

  it("recreates a drifted data-manager only when no other service drifts", () => {
    expect(
      convergeServiceTargets(
        { "data-manager": "definition", martin: "image" },
        running("data-manager", "martin"),
      ).recreateServiceIds,
    ).toEqual(["martin"]);
    expect(
      convergeServiceTargets({ "data-manager": "definition" }, running("data-manager", "martin"))
        .recreateServiceIds,
    ).toEqual(["data-manager"]);
  });
});
