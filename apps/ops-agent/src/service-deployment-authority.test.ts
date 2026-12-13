/**
 * Neither the API's nor data-manager's credential deploys software through the
 * operations agent. Starting the whole stack, updating a service, staging an
 * image and pulling data-manager's image for a coordinator update are refused
 * at admission before any job, lease or runtime call, even by an agent whose
 * runtime still had handlers for them. A candidate cannot carry a coordinator
 * update into a maintenance, and the agent reports an update, and a protected
 * service's image pull, as host steps. Start, stop, restart, the coordinator's
 * Apply and an extension's image pull stay admitted. The host operator's CLI
 * runs `openmapx compose up`, `openmapx services update` and `openmapx compose pull`.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlInstallation,
  closeControlInstallation,
  controlChildOperationKey,
  type LeaseStore,
  leaseStoreDirectory,
  openControlInstallation,
  openLeaseStore,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  createControlRootOperationKey,
  executionFingerprint,
  type OpsRole,
  opsOperationFingerprint,
  prepareConfigurationCandidate,
} from "@openmapx/core/ops";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildControlTestServer, controlTestKey } from "./__fixtures__/server";
import {
  planConfigurationMaintenance,
  registerConfigurationMaintenanceSource,
} from "./maintenance-source";
import { createRegistryResourceClaimer, denyAllTrustedOpsData } from "./policy";
import type { OpsRuntime } from "./runtime";
import { decideServiceAction } from "./service-action-policy";

const apiToken = Buffer.alloc(32, 61).toString("base64url");
const dataManagerToken = Buffer.alloc(32, 62).toString("base64url");
const TOKENS: Record<OpsRole, string> = { api: apiToken, "data-manager": dataManagerToken };
const SERVICE_IDS = ["api", "data-manager", "martin", "ops-agent", "postgis", "traefik", "web"];
const revision = `cfg1_${"a".repeat(43)}`;
const maintenanceId = "11111111-1111-4111-8111-111111111111";
const candidateId = "22222222-2222-4222-8222-222222222222";

/** Every resource a request names is permitted, so only the protocol decides. */
const permitAll = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowPreparedRun: () => true,
  allowCandidate: () => true,
  allowRegion: () => true,
  allowCountry: () => true,
  allowDataType: () => true,
  allowCatalogRevision: () => true,
  allowTrustedRevision: () => true,
};

/** Every shape the removed deployment operations accepted, each valid before. */
const FORMER_DEPLOYMENTS = [
  ["a stack start", { kind: "stack.start", expectedConfigurationRevisionId: revision }],
  [
    "an update",
    { kind: "service.update", serviceId: "martin", expectedConfigurationRevisionId: revision },
  ],
  [
    "a coordinator update",
    {
      kind: "service.update",
      serviceId: "data-manager",
      expectedConfigurationRevisionId: revision,
      noDeps: true,
    },
  ],
  [
    "an image staging",
    { kind: "service.image.stage", serviceId: "martin", expectedConfigurationRevisionId: revision },
  ],
  [
    "a protected image staging",
    { kind: "service.image.stage", serviceId: "api", expectedConfigurationRevisionId: revision },
  ],
  [
    "a coordinator update's pull",
    {
      kind: "service.pull",
      serviceId: "data-manager",
      expectedConfigurationRevisionId: revision,
      candidateId,
    },
  ],
] as const;

interface Reply {
  statusCode: number;
  body: string;
  json(): { error?: { class?: string } };
}
interface Served {
  app: FastifyInstance;
  leaseStore: LeaseStore;
  runtime: Record<string, ReturnType<typeof vi.fn>>;
  submit(
    operation: unknown,
    name: string,
    options?: { role?: OpsRole; extra?: Record<string, unknown> },
  ): Promise<Reply>;
  jobOf(operation: unknown, name: string, role?: OpsRole): Promise<Reply>;
}
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
  vi.restoreAllMocks();
});

/** The agent's real admission, job table and leases over a control installation. */
async function serve(): Promise<Served> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-deployment-authority-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await provisionControlDirectories(root);
  const installation: ControlInstallation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: SERVICE_IDS,
  });
  const leaseStore = openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" });
  const handler = (result: unknown) => vi.fn(async () => structuredClone(result));
  const runtime: Record<string, ReturnType<typeof vi.fn>> = {
    // Handlers an earlier agent had; admission must never reach them.
    "stack.start": handler({ changed: true }),
    "service.update": handler({ changed: true, revisionId: revision }),
    "service.image.stage": handler({}),
    "service.pull": handler({}),
    "service.start": handler({ changed: true }),
    "service.restart": handler({ changed: true }),
    "coreService.restart": handler({ changed: true, serviceId: "api" }),
    "configuration.candidate.retain": handler({ retained: true }),
  };
  const app = await buildControlTestServer({
    tokens: TOKENS,
    resourcePolicy: permitAll as never,
    controlInstallation: installation,
    leaseStore,
    runtime: runtime as unknown as OpsRuntime,
  });
  cleanup.push(async () => {
    await app.close();
    closeControlInstallation(installation);
    rmSync(root, { recursive: true, force: true });
  });
  const deadlineAt = Date.now() + 3_600_000;
  const body = (operation: unknown, name: string, extra: Record<string, unknown> = {}) => ({
    version: 1,
    requestId: `ops1_${name}${crypto.randomUUID().slice(0, 8)}`,
    operationKey: controlTestKey(`opk1_${name}`, deadlineAt),
    execution: { requestedDeadlineAt: deadlineAt },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 20_000).toISOString(),
    operation,
    ...extra,
  });
  return {
    app,
    leaseStore,
    runtime,
    submit: (operation, name, options = {}) =>
      app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: {
          authorization: `Bearer ${TOKENS[options.role ?? "api"]}`,
          "x-ops-protocol-version": "1",
        },
        payload: body(operation, name, options.extra),
      }),
    // The body's digest as a caller computes it; a removed kind has no schema to normalize it.
    jobOf: (operation, name, role = "api") =>
      app.inject({
        method: "GET",
        url: `/v1/operation-keys/${controlTestKey(`opk1_${name}`, deadlineAt)}`,
        headers: {
          authorization: `Bearer ${TOKENS[role]}`,
          "x-ops-protocol-version": "1",
          "x-ops-body-fingerprint": createHash("sha256")
            .update(canonicalJson(operation))
            .digest("hex"),
        },
      }),
  };
}

/** A refusal before admission: no job, no lease and no runtime call. */
async function expectRefusedBeforeAdmission(
  served: Served,
  response: Reply,
  operation: unknown,
  name: string,
  role: OpsRole = "api",
) {
  expect([400, 403], response.body).toContain(response.statusCode);
  expect(["authorization", "validation"]).toContain(response.json().error?.class);
  // Give a job that was admitted anyway the time to start.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(served.leaseStore.list()).toEqual([]);
  expect((await served.jobOf(operation, name, role)).statusCode).toBe(404);
  for (const spy of Object.values(served.runtime)) expect(spy).not.toHaveBeenCalled();
}

describe("a service deployment at the agent's admission", () => {
  it.each(FORMER_DEPLOYMENTS)(
    "refuses the API credential's %s before any job, lease or runtime call",
    async (shape, operation) => {
      const served = await serve();
      const name = `api${shape.replaceAll(/[ ']/g, "")}`;
      await expectRefusedBeforeAdmission(
        served,
        await served.submit(operation, name),
        operation,
        name,
      );
    },
  );

  it.each(FORMER_DEPLOYMENTS)(
    "refuses data-manager's %s, also as a lease child",
    async (shape, operation) => {
      const served = await serve();
      const name = `dm${shape.replaceAll(/[ ']/g, "")}`;
      await expectRefusedBeforeAdmission(
        served,
        await served.submit(operation, name, { role: "data-manager" }),
        operation,
        name,
        "data-manager",
      );
      const child = `${name}Child`;
      await expectRefusedBeforeAdmission(
        served,
        await served.submit(operation, child, {
          role: "data-manager",
          extra: {
            leaseChild: {
              leaseId: "88888888-8888-4888-8888-888888888888",
              childKey: "99999999-9999-4999-8999-999999999999",
            },
          },
        }),
        operation,
        child,
        "data-manager",
      );
    },
  );

  it("refuses the API's bare pull of data-manager's image before any job, lease or runtime call", async () => {
    const served = await serve();
    const operation = {
      kind: "service.pull",
      serviceId: "data-manager",
      expectedConfigurationRevisionId: revision,
    };
    const response = await served.submit(operation, "bareCoordinatorPull");
    expect(response.statusCode, response.body).toBeGreaterThanOrEqual(400);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(served.leaseStore.list()).toEqual([]);
    expect((await served.jobOf(operation, "bareCoordinatorPull")).statusCode).toBe(404);
    for (const spy of Object.values(served.runtime)) expect(spy).not.toHaveBeenCalled();
  });

  it("still admits the API's start, restart and core restart", async () => {
    const served = await serve();
    for (const [name, operation] of [
      [
        "keptStart",
        { kind: "service.start", serviceId: "martin", expectedConfigurationRevisionId: revision },
      ],
      ["keptRestart", { kind: "service.restart", serviceId: "martin" }],
      [
        "keptCoreRestart",
        {
          kind: "coreService.restart",
          serviceId: "api",
          expectedConfigurationRevisionId: revision,
        },
      ],
    ] as const) {
      const response = await served.submit(operation, name);
      expect(response.statusCode, response.body).toBe(202);
      const kind = operation.kind;
      await vi.waitFor(() => expect(served.runtime[kind]).toHaveBeenCalledTimes(1));
    }
  });
});

describe("the agent's service decisions", () => {
  const container = (serviceId: string) => ({
    serviceId,
    containerId: "c".repeat(64),
    state: "running" as const,
    configHash: null,
    provenance: {
      project: "openmapx",
      composeWorkingDirectory: "/trusted",
      composeConfigFiles: ["/trusted/docker-compose.generated.yml"],
      imageId: `sha256:${"b".repeat(64)}`,
    },
  });
  const authority = (serviceId: string) => ({
    revisionId: "registry-v1",
    enabledServiceIds: new Set(SERVICE_IDS),
    services: [{ serviceId, isBuiltIn: true, buildable: true }],
  });

  it("reports every update, and a protected service's image pull, as a host step", () => {
    const host = { available: false, execution: "host", reason: "host_only", workflow: null };
    for (const serviceId of ["martin", "data-manager", "api", "web", "postgis"])
      expect(decideServiceAction(authority(serviceId), container(serviceId), "update")).toEqual(
        host,
      );
    for (const serviceId of ["data-manager", "api", "traefik", "postgis"])
      expect(decideServiceAction(authority(serviceId), container(serviceId), "pull")).toEqual(host);
    // The coordinator's Apply and an ordinary service's pull, for extensions, remain.
    expect(
      decideServiceAction(authority("data-manager"), container("data-manager"), "apply"),
    ).toMatchObject({ available: true, workflow: "coordinator-apply" });
    expect(decideServiceAction(authority("martin"), container("martin"), "pull")).toEqual({
      available: true,
      execution: "direct",
      reason: null,
      workflow: null,
    });
  });

  it("claims an ordinary service's image pull, and never data-manager's or a protected service's", async () => {
    const claimer = createRegistryResourceClaimer({
      serviceIds: SERVICE_IDS,
      enabledServiceIds: () => new Set(SERVICE_IDS),
      trustedData: denyAllTrustedOpsData,
      ownedServices: {
        inspectOwnedServices: async () => SERVICE_IDS.map((serviceId) => container(serviceId)),
      },
    });
    const signal = new AbortController().signal;
    const pull = (serviceId: string) =>
      claimer.claim(
        { kind: "service.pull", serviceId, expectedConfigurationRevisionId: revision },
        "a".repeat(64),
        signal,
      );
    await expect(pull("martin")).resolves.not.toBeNull();
    for (const serviceId of ["data-manager", "api", "traefik", "postgis"])
      await expect(pull(serviceId)).resolves.toBeNull();
  });

  it("claims a maintenance's coordinator recreate, never an isolated one a coordinator update ran", async () => {
    const claimer = createRegistryResourceClaimer({
      serviceIds: SERVICE_IDS,
      enabledServiceIds: () => new Set(SERVICE_IDS),
      trustedData: denyAllTrustedOpsData,
      ownedServices: {
        inspectOwnedServices: async () => SERVICE_IDS.map((serviceId) => container(serviceId)),
      },
    });
    const step = {
      role: "api" as const,
      operationKey: "opk1_maintenanceStep00001",
      maintenanceStep: true as const,
    };
    const recreate = (kind: "service.recreate" | "service.recreateIsolated") =>
      claimer.claim(
        { kind, serviceId: "data-manager", expectedConfigurationRevisionId: revision },
        "a".repeat(64),
        new AbortController().signal,
        step,
      );
    await expect(recreate("service.recreate")).resolves.not.toBeNull();
    await expect(recreate("service.recreateIsolated")).resolves.toBeNull();
  });
});

/** A coordinator candidate, bound to its prepare and parent as the API would bind it. */
function coordinatorCandidate(action: "apply" | "update", deadlineAt = Date.now() + 600_000) {
  const sourceRevision = "55555555-5555-4555-8555-555555555555";
  const payload = {
    domain: "maps.example.test",
    serviceConfigs: [],
    serviceSecrets: [],
  };
  const root = createControlRootOperationKey({ notAfter: deadlineAt, nonce: Buffer.alloc(16, 9) });
  const applyOperationKey = controlChildOperationKey(root, "configuration-commit", 0);
  const prepared = prepareConfigurationCandidate({
    role: "api",
    operationKey: applyOperationKey,
    payload,
    issuedAtMs: Date.now(),
    nonce: "nonce_coordinatorupdate01",
    operationForRevision: (revisionId, payloadDigest) => ({
      kind: "stack.render",
      revisionId,
      payloadDigest,
      expectedCurrentRevisionId: revision,
      expectedSourceRevision: sourceRevision,
      coordinatorMode: "ensure-running",
      maintenanceId,
      candidateId,
    }),
  });
  const parent = {
    issuer: "api" as const,
    apiJobId: "33333333-3333-4333-8333-333333333333",
    apiOwnerVersion: 1,
    operationKey: "opk1_originalApiParent0002",
    fingerprint: "a".repeat(64),
    deadlineAt,
    attemptId: "44444444-4444-4444-8444-444444444444",
    assertionDigest: "b".repeat(64),
  };
  const operation = {
    kind: "configurationMaintenance.prepare" as const,
    maintenanceId,
    candidateId,
    applyOperationKey,
    applyOperationFingerprint: prepared.operationFingerprint,
    revisionId: prepared.revisionId,
    expectedCurrentRevisionId: revision,
    expectedSourceRevision: sourceRevision,
    coordinatorMode: "ensure-running" as const,
    followUp: "service-apply" as const,
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  const execution = {
    executor: "ops-agent" as const,
    principal: "api" as const,
    executionId: "job1_coordinatorUpdatePrep1",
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
  const record = {
    version: 1,
    candidateId,
    operationKey: applyOperationKey,
    operation: prepared.operation,
    sourceFingerprint: "a".repeat(64),
    expectedSourceRevision: sourceRevision,
    snapshot: prepared.snapshot,
    payload,
    privateOverlay: { purpose: "render", coordinatorMode: "ensure-running", changes: [] },
    apiJobId: parent.apiJobId,
    actorId: "admin",
    parentOperationKey: parent.operationKey,
    parentFingerprint: parent.fingerprint,
    parentDeadlineAt: parent.deadlineAt,
    affectedServiceIds: ["data-manager"],
    apiFollowUp: `coordinator-${action}`,
    privateCoordinatorLifecycle: {
      version: 1,
      serviceId: "data-manager",
      action,
      originalOrdinal: action === "apply" ? null : 0,
      noDeps: false,
    },
    maintenanceId,
    prepareOperationKey: root,
  };
  return { record, operation, execution, parent };
}

describe("a coordinator update in a prepared candidate", () => {
  it("retains the coordinator's Apply and refuses its update", async () => {
    const served = await serve();
    const apply = await served.submit(
      { kind: "configuration.candidate.retain", record: coordinatorCandidate("apply").record },
      "retainCoordinatorApply",
    );
    expect([400, 401, 403], apply.body).not.toContain(apply.statusCode);
    expect(served.runtime["configuration.candidate.retain"]).toHaveBeenCalledTimes(1);
    const update = await served.submit(
      { kind: "configuration.candidate.retain", record: coordinatorCandidate("update").record },
      "retainCoordinatorUpdate",
    );
    expect(update.statusCode, update.body).toBe(400);
    expect(update.json().error?.class).toBe("validation");
    expect(served.runtime["configuration.candidate.retain"]).toHaveBeenCalledTimes(1);
  });

  it("refuses to plan a maintenance from a stored coordinator update before reading the host", async () => {
    const infraDir = mkdtempSync(join(tmpdir(), "openmapx-coordinator-update-plan-"));
    cleanup.push(() => rmSync(infraDir, { recursive: true, force: true }));
    const { record, operation, execution, parent } = coordinatorCandidate("update");
    // Written beside the retain path, as a record the agent never accepted would be.
    const candidates = join(infraDir, "candidates");
    mkdirSync(candidates, { recursive: true, mode: 0o700 });
    writeFileSync(join(candidates, `${record.operationKey}.json`), `${JSON.stringify(record)}\n`);
    const execFile = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const inspectOwnedServices = vi.fn(async () => []);
    const loadAuthority = vi.fn(async () => ({
      revisionId: "registry-v1",
      services: [],
      integrationSchemas: new Map(),
    }));
    const runtime = {} as OpsRuntime;
    registerConfigurationMaintenanceSource(runtime, {
      rootDir: infraDir,
      infraDir,
      candidateSource: { directory: candidates },
      stack: { infraDir, composePath: join(infraDir, "compose.yml") },
      execFile: execFile as never,
      loadAuthority: loadAuthority as never,
      ownedServices: { inspectOwnedServices } as never,
    });
    await expect(
      planConfigurationMaintenance(runtime, {
        installation: { role: "ops-agent" } as ControlInstallation,
        execution,
        operation,
        apiParent: parent,
        journal: { records: () => [] },
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(inspectOwnedServices).not.toHaveBeenCalled();
    expect(loadAuthority).not.toHaveBeenCalled();
    // Only the open-update check's helper listing ran.
    for (const [, args] of execFile.mock.calls as unknown as [string, string[]][])
      expect(args.slice(0, 2)).toEqual(["container", "ls"]);
  });
});
