/**
 * The protocol has no service deployment: neither caller can start the whole
 * stack, update a service, stage an image, or pull data-manager's image for a
 * coordinator update, and a prepared candidate cannot carry a protected
 * reconcile or a coordinator update into a configuration maintenance. The host
 * operator's CLI does all of these. Start, recreate, restart and an extension's
 * image pull stay operations until their own cuts, and the host CLI's own
 * `openmapx services update` still records its execution, only on the host.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fixedCliArguments,
  retainAdmittedControlExecution,
  retainControlEffectReceipt,
} from "../build-artifacts/execution-record";
import { serviceLifecycleFinalRevisionId } from "../build-artifacts/fixed-service-lifecycle";
import { childPhaseKinds, verifyFiniteControlEdge } from "../build-artifacts/lease-store";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "../build-artifacts/private-records";
import {
  OPS_KIND_POLICIES,
  OPS_OPERATION_KINDS,
  OPS_RECEIVED_RESULT_SCHEMAS,
  OPS_RESULT_SCHEMAS,
  OpsContractError,
  type OpsRole,
  opsOperationSchema,
  parseOpsRequest,
} from "./contract";
import { createControlRootOperationKey } from "./control-root-key";
import { executionFingerprint, opsExecutionBudget } from "./execution-identity";
import { hostServiceLifecycleFingerprint } from "./fingerprint";

const ROLES: readonly OpsRole[] = ["api", "data-manager"];
const revision = `cfg1_${"a".repeat(43)}`;
const REMOVED_KINDS = [
  "vault.apply",
  "stack.start",
  "service.update",
  "service.image.stage",
] as const;
/** Every shape the removed deployment operations accepted, each valid before. */
const FORMER_DEPLOYMENTS = [
  { kind: "stack.start", expectedConfigurationRevisionId: revision },
  { kind: "service.update", serviceId: "martin", expectedConfigurationRevisionId: revision },
  {
    kind: "service.update",
    serviceId: "data-manager",
    expectedConfigurationRevisionId: revision,
    noDeps: true,
  },
  { kind: "service.image.stage", serviceId: "martin", expectedConfigurationRevisionId: revision },
  { kind: "service.image.stage", serviceId: "api", expectedConfigurationRevisionId: revision },
  {
    kind: "service.pull",
    serviceId: "data-manager",
    expectedConfigurationRevisionId: revision,
    candidateId: "22222222-2222-4222-8222-222222222222",
  },
] as const;

function request(operation: unknown) {
  return {
    version: 1,
    requestId: "ops1_0123456789abcdef",
    operationKey: "opk1_0123456789abcdef",
    issuedAt: "2026-08-23T18:00:00.000Z",
    expiresAt: "2026-08-23T18:00:20.000Z",
    operation,
  };
}

describe("service deployment in the operations protocol", () => {
  it.each(
    ROLES.flatMap((role) =>
      FORMER_DEPLOYMENTS.map((operation) => [role, JSON.stringify(operation), operation] as const),
    ),
  )("refuses a %s caller's %s as no operation at all", (role, _shape, operation) => {
    expect(() => parseOpsRequest(request(operation), { role })).toThrow(OpsContractError);
    expect(opsOperationSchema.safeParse(operation).success).toBe(false);
  });

  it("names no stack start, service update or image staging among the operations or their results", () => {
    for (const kind of REMOVED_KINDS) {
      expect(OPS_OPERATION_KINDS as readonly string[]).not.toContain(kind);
      expect(Object.keys(OPS_KIND_POLICIES)).not.toContain(kind);
      expect(Object.keys(OPS_RESULT_SCHEMAS)).not.toContain(kind);
      expect(Object.keys(OPS_RECEIVED_RESULT_SCHEMAS)).not.toContain(kind);
    }
  });

  it("gives no fixed CLI command and no delegated lifecycle child for a service update", () => {
    expect(() =>
      fixedCliArguments({
        kind: "service.update",
        serviceId: "martin",
        expectedConfigurationRevisionId: revision,
      } as never),
    ).toThrow();
    expect(childPhaseKinds.lifecycle).not.toContain("service.update");
    expect(() =>
      verifyFiniteControlEdge("ops-agent", "service.update", "lifecycle", "fixed-cli"),
    ).toThrow();
  });

  it("refuses start, recreate and pull even for a known service", () => {
    for (const operation of [
      { kind: "service.start", serviceId: "martin", expectedConfigurationRevisionId: revision },
      { kind: "service.recreate", serviceId: "martin", expectedConfigurationRevisionId: revision },
      { kind: "service.pull", serviceId: "martin", expectedConfigurationRevisionId: revision },
      {
        kind: "service.pull",
        serviceId: "acme-tiles",
        expectedConfigurationRevisionId: revision,
      },
    ])
      expect(() => parseOpsRequest(request(operation), { role: "api" })).toThrow();
  });
});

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
