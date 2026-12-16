import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type ControlIssuer,
  type ExecutionRef,
  executionFingerprint,
} from "../ops/execution-identity";
import { opsOperationFingerprint } from "../ops/fingerprint";
import { controlDigest } from "./control-records";
import { type ControlPlannedChild, retainedControlParent } from "./execution-record";
import {
  type ControlChildPhase,
  controlChildOperationKey,
  leaseStoreDirectory,
  openLeaseStore,
} from "./lease-store";
import { provisionControlDirectories } from "./private-records";
import {
  acquireArtifactTargetLease,
  closeArtifactTargetLeaseHandle,
  delegateArtifactTargetLease,
  releaseArtifactTargetLease,
} from "./target-lease";

let root: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "omx-peer-process-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await provisionControlDirectories(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function ref(
  role: ControlIssuer,
  kind: string,
  operation: unknown,
  parent?: ExecutionRef,
  phase?: ControlChildPhase,
): ExecutionRef {
  if (parent && !phase) throw Error("Missing child phase in fixture");
  const operationFingerprint =
    role === "ops-agent" &&
    !["configurationHandoff.prepare", "configurationMaintenance.prepare"].includes(kind)
      ? opsOperationFingerprint(operation as Parameters<typeof opsOperationFingerprint>[0])
      : controlDigest(operation);
  const deadlineAt = parent?.deadlineAt ?? Date.now() + 60000;
  return {
    executor: role,
    principal: role === "ops-agent" ? (parent ? "data-manager" : "api") : role,
    executionId: role === "ops-agent" ? `job1_${randomUUID().replaceAll("-", "")}` : randomUUID(),
    operationKey: parent
      ? controlChildOperationKey(parent.operationKey, phase ?? "lifecycle", 0)
      : createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({
      kind,
      operationFingerprint,
      deadlineAt,
      ...(parent ? { parent: retainedControlParent(parent) } : {}),
    }),
  };
}
it("rejects a logical configuration-fence delegation without the actual maintenance producer's owner", async () => {
  const c = await import("./test-fixtures/control");
  const operation = {
    kind: "configurationMaintenance.prepare",
    maintenanceId: randomUUID(),
    candidateId: randomUUID(),
  };
  const execution = ref("ops-agent", operation.kind, operation);
  const body = {
    kind: "configuration-maintenance.prepare",
    maintenanceId: operation.maintenanceId,
    candidateId: operation.candidateId,
  };
  const childRef = ref("data-manager", body.kind, body, execution, "configuration-fence");
  const plan: ControlPlannedChild = {
    phase: "configuration-fence",
    ordinal: 0,
    kind: body.kind,
    execution: childRef,
    serviceIds: ["motis"],
    recipient: "data-manager",
  };
  const installation = c.openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["motis"],
  });
  const authority = await c.retainAdmittedControlExecution(installation, {
    requestedDeadlineAt: execution.deadlineAt,
    execution,
    kind: operation.kind,
    operation,
    admittedAt: execution.deadlineAt - 60000,
    serviceIds: ["motis"],
    plan: [plan],
  });
  const lease = await acquireArtifactTargetLease({
    serviceIds: ["motis"],
    owner: authority,
  });
  try {
    // A bare root/plan cannot impersonate the actual maintenance producer.
    // Genuine short-leaf/SQL preparation, forged/foreign controls and held-root
    // acceptance run through the owned API/agent/DM PostgreSQL fixture.
    await expect(delegateArtifactTargetLease(lease, plan)).rejects.toThrow();
    await expect(releaseArtifactTargetLease(lease)).rejects.toThrow();
    expect(
      openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" })
        .list()
        .map((value) => value.owner.operationKey),
    ).toEqual([execution.operationKey]);
  } finally {
    closeArtifactTargetLeaseHandle(lease);
    c.closeControlInstallation(installation);
  }
});
