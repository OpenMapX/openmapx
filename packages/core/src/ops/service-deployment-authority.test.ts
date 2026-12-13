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
  platformConfigurationIntentSchema,
  prepareConfigurationCandidate,
  preparedConfigurationRecordSchema,
} from "./configuration-preparation";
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
import { coordinatorLifecycleMetadataSchema } from "./coordinator-lifecycle-records";
import { executionFingerprint, opsExecutionBudget } from "./execution-identity";
import { hostServiceLifecycleFingerprint } from "./fingerprint";

const ROLES: readonly OpsRole[] = ["api", "data-manager"];
const revision = `cfg1_${"a".repeat(43)}`;
const candidateId = "22222222-2222-4222-8222-222222222222";
const REMOVED_KINDS = ["stack.start", "service.update", "service.image.stage"] as const;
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
    candidateId,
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

const sourceRevision = "55555555-5555-4555-8555-555555555555";
const platformIntent = {
  version: 1,
  sourceSnapshot: { revisionId: null, sourceRevision, services: [] },
  handoffId: "66666666-6666-4666-8666-666666666666",
  previewId: "77777777-7777-4777-8777-777777777777",
  previewFingerprint: "7".repeat(64),
  authPolicyRevision: "8".repeat(64),
  sourceRevision,
  expectedCurrentRevisionId: null,
  configuration: { version: 1 },
  affectedServiceIds: [],
  expectedDesiredRowVersion: null,
  confirmations: {
    domain: false,
    dnsTls: false,
    oauth: false,
    passkeys: false,
    alternateLogin: false,
  },
} as const;
const payload = { domain: "maps.example.test", serviceConfigs: [], serviceSecrets: [] };
const prepared = prepareConfigurationCandidate({
  role: "api",
  operationKey: "opk1_0123456789abcdef",
  payload,
  issuedAtMs: Date.parse("2026-08-24T08:00:00.000Z"),
  nonce: "nonce_0123456789abcdef",
  operationForRevision: (revisionId, payloadDigest) => ({
    kind: "stack.render",
    revisionId,
    payloadDigest,
    expectedCurrentRevisionId: null,
    expectedSourceRevision: sourceRevision,
    coordinatorMode: "ensure-running",
  }),
});
function candidate(extra: Record<string, unknown>) {
  return {
    version: 1,
    candidateId,
    operationKey: "opk1_0123456789abcdef",
    operation: prepared.operation,
    sourceFingerprint: "a".repeat(64),
    expectedSourceRevision: sourceRevision,
    snapshot: prepared.snapshot,
    payload,
    privateOverlay: {},
    apiJobId: "33333333-3333-4333-8333-333333333333",
    actorId: "admin",
    parentOperationKey: "opk1_0123456789abcdef",
    parentFingerprint: "a".repeat(64),
    parentDeadlineAt: 1,
    affectedServiceIds: [],
    maintenanceId: "11111111-1111-4111-8111-111111111111",
    prepareOperationKey: "opk1_0123456789abcdeg",
    ...extra,
  };
}
const coordinatorApply = {
  version: 1,
  serviceId: "data-manager",
  action: "apply",
  originalOrdinal: null,
  noDeps: false,
} as const;
const coordinatorUpdate = {
  version: 1,
  serviceId: "data-manager",
  action: "update",
  originalOrdinal: 0,
  noDeps: false,
} as const;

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

  it("still parses the API's start, recreate, restart and an extension's image pull", () => {
    for (const operation of [
      { kind: "service.start", serviceId: "martin", expectedConfigurationRevisionId: revision },
      { kind: "service.recreate", serviceId: "martin", expectedConfigurationRevisionId: revision },
      { kind: "service.restart", serviceId: "martin" },
      { kind: "coreService.restart", serviceId: "api", expectedConfigurationRevisionId: revision },
      { kind: "service.pull", serviceId: "martin", expectedConfigurationRevisionId: revision },
      {
        kind: "service.pull",
        serviceId: "acme-tiles",
        expectedConfigurationRevisionId: revision,
      },
    ])
      expect(parseOpsRequest(request(operation), { role: "api" }).operation).toEqual(operation);
  });
});

describe("a protected reconcile or coordinator update in a prepared candidate", () => {
  it("refuses a platform intent naming protected services to reconcile", () => {
    expect(platformConfigurationIntentSchema.safeParse(platformIntent).success).toBe(true);
    for (const reconcileServiceIds of [["ops-agent"], ["api", "web"], []]) {
      const intent = { ...platformIntent, reconcileServiceIds };
      expect(platformConfigurationIntentSchema.safeParse(intent).success).toBe(false);
      expect(
        preparedConfigurationRecordSchema.safeParse(
          candidate({ apiFollowUp: "platform-apply", privatePlatformIntent: intent }),
        ).success,
      ).toBe(false);
    }
  });

  it("refuses a coordinator update, and keeps the coordinator apply", () => {
    expect(coordinatorLifecycleMetadataSchema.safeParse(coordinatorApply).success).toBe(true);
    for (const metadata of [coordinatorUpdate, { ...coordinatorUpdate, noDeps: true }])
      expect(coordinatorLifecycleMetadataSchema.safeParse(metadata).success).toBe(false);
    expect(
      preparedConfigurationRecordSchema.safeParse(
        candidate({
          affectedServiceIds: ["data-manager"],
          apiFollowUp: "coordinator-apply",
          privateCoordinatorLifecycle: coordinatorApply,
        }),
      ).success,
    ).toBe(true);
    for (const extra of [
      { apiFollowUp: "coordinator-update", privateCoordinatorLifecycle: coordinatorUpdate },
      { apiFollowUp: "coordinator-update", privateCoordinatorLifecycle: coordinatorApply },
      { apiFollowUp: "coordinator-apply", privateCoordinatorLifecycle: coordinatorUpdate },
    ])
      expect(
        preparedConfigurationRecordSchema.safeParse(
          candidate({ affectedServiceIds: ["data-manager"], ...extra }),
        ).success,
      ).toBe(false);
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
      "Expected the host service update's final generation",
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
