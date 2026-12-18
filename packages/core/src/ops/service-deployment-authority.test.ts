import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  retainAdmittedControlExecution,
  retainControlEffectReceipt,
} from "../build-artifacts/execution-record";
import { serviceLifecycleFinalRevisionId } from "../build-artifacts/fixed-service-lifecycle";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "../build-artifacts/private-records";
import { createControlRootOperationKey } from "./control-root-key";
import { executionFingerprint, opsExecutionBudget } from "./execution-identity";
import { hostServiceLifecycleFingerprint } from "./fingerprint";

const revision = `cfg1_${"a".repeat(43)}`;
describe("the host operator's own service update", () => {
  const roots: string[] = [];
  const installations: ReturnType<typeof openControlInstallation>[] = [];
  afterEach(() => {
    for (const installation of installations.splice(0)) closeControlInstallation(installation);
    while (roots.length) rmSync(roots.pop() as string, { recursive: true, force: true });
  });
  async function admit(
    role: "host-cli" | "ops-agent",
    principal: "api" | "host-cli" = role === "host-cli" ? "host-cli" : "api",
    serviceIds = ["martin", "web"],
  ) {
    const root = mkdtempSync(join(tmpdir(), "omx-host-service-update-"));
    roots.push(root);
    mkdirSync(join(root, "data"), { mode: 0o755 });
    await provisionControlDirectories(root);
    const installation = openControlInstallation({
      infraDir: root,
      role,
      serviceIds: ["martin", "web"],
    });
    installations.push(installation);
    const operation = {
      kind: "service.update" as const,
      serviceId: "martin",
      expectedConfigurationRevisionId: revision,
      noDeps: true,
    };
    const deadlineAt = Date.now() + 60_000,
      operationFingerprint = hostServiceLifecycleFingerprint(operation);
    const execution = {
      executor: role,
      principal,
      executionId: role === "host-cli" ? randomUUID() : `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      deadlineAt,
      operationFingerprint,
      fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
    };
    return retainAdmittedControlExecution(installation, {
      operation,
      execution: execution as never,
      kind: operation.kind,
      admittedAt: deadlineAt - 60_000,
      requestedDeadlineAt: deadlineAt,
      serviceIds,
    });
  }

  it("requires a host principal and a lease target for the updated service", async () => {
    await expect(admit("host-cli", "api")).rejects.toThrow("Unsupported fixed control operation");
    await expect(admit("host-cli", "host-cli", ["web"])).rejects.toThrow(
      "Unsupported fixed control operation",
    );
  });

  it("settles a host update only for the generation that command published", async () => {
    const owner = await admit("host-cli");
    const complete = (revisionId: string) =>
      retainControlEffectReceipt(owner, {
        outcome: "committed",
        publication: "committed",
        receipt: { kind: "host-service-update", revisionId },
      });
    await expect(complete(revision)).rejects.toThrow(
      "Expected the host service command's final generation",
    );
    await expect(
      complete(serviceLifecycleFinalRevisionId(owner.execution.operationKey)),
    ).resolves.toBeUndefined();
  });

  it("is admitted as the host CLI's own root, with its budget, and never as the agent's", async () => {
    expect(opsExecutionBudget("service.update").processMs).toBe(15 * 60_000);
    await expect(admit("host-cli")).resolves.toMatchObject({ kind: "service.update" });
    await expect(admit("ops-agent")).rejects.toThrow("Unsupported fixed control operation");
  });
});
