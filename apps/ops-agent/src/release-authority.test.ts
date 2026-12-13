/**
 * Neither the API's nor data-manager's credential reaches a release effect
 * through the operations agent: a release download, finish or revert is
 * refused at admission before any job, lease or runtime call, and a platform
 * candidate cannot carry a release selection or a converge into a maintenance.
 * The release reads (`release.resolve`, `release.inspect`, `release.status`)
 * and a genuine platform candidate stay admitted. The host operator's CLI
 * applies, finishes and reverts releases.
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
  leaseRules,
  leaseStoreDirectory,
  openControlInstallation,
  openLeaseStore,
  provisionControlDirectories,
  releaseLeaseSettlement,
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
import { apiJobId as releaseApiJobId, releaseHost } from "./__fixtures__/release-maintenance";
import { buildControlTestServer, controlTestKey } from "./__fixtures__/server";
import { readMaintenance } from "./maintenance";
import { createMaintenanceRuntime } from "./maintenance-runtime";
import {
  planConfigurationMaintenance,
  registerConfigurationMaintenanceSource,
} from "./maintenance-source";
import type { OpsRuntime } from "./runtime";

const apiToken = Buffer.alloc(32, 41).toString("base64url");
const dataManagerToken = Buffer.alloc(32, 42).toString("base64url");
const TOKENS: Record<OpsRole, string> = { api: apiToken, "data-manager": dataManagerToken };
const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const SERVICE_IDS = ["api", "data-manager", "martin", "ops-agent", "web"];

/** Every resource a request names is permitted, so only authority decides. */
const permitAll = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowPreparedRun: () => true,
  allowCandidate: () => true,
  allowRelease: () => true,
  allowRegion: () => true,
  allowCountry: () => true,
  allowDataType: () => true,
  allowCatalogRevision: () => true,
  allowTrustedRevision: () => true,
};

const FORGED_RELEASE_OPERATIONS = [
  { kind: "release.images.pull", releaseId: "1.2.0", manifestDigest: "a".repeat(64) },
  { kind: "release.finish", updateId },
  { kind: "release.revert", updateId },
] as const;

const sourceRevision = "55555555-5555-4555-8555-555555555555";
const genuineIntent = {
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
};
const FORGED_INTENTS = [
  ["a release selection", { release: { releaseId: "1.2.0", manifestDigest: "a".repeat(64) } }],
  ["a converge", { converge: true }],
] as const;

const maintenanceId = "11111111-1111-4111-8111-111111111111";
const candidateId = "22222222-2222-4222-8222-222222222222";
const payload = {
  domain: "maps.example.test",
  serviceConfigs: [],
  serviceSecrets: [],
  platform: { version: 1 as const },
};

/** A platform candidate with this intent, bound to its prepare and parent as the API would bind it. */
function platformCandidate(intent: Record<string, unknown>, deadlineAt = Date.now() + 600_000) {
  const root = createControlRootOperationKey({ notAfter: deadlineAt, nonce: Buffer.alloc(16, 7) });
  const applyOperationKey = controlChildOperationKey(root, "configuration-commit", 0);
  const prepared = prepareConfigurationCandidate({
    role: "api",
    operationKey: applyOperationKey,
    payload,
    issuedAtMs: Date.now(),
    nonce: "nonce_forgedrelease0001",
    operationForRevision: (revisionId, payloadDigest) => ({
      kind: "stack.render",
      revisionId,
      payloadDigest,
      expectedCurrentRevisionId: null,
      expectedSourceRevision: sourceRevision,
      coordinatorMode: "require-running",
      maintenanceId,
      candidateId,
    }),
  });
  const parent = {
    issuer: "api" as const,
    apiJobId: "33333333-3333-4333-8333-333333333333",
    apiOwnerVersion: 1,
    operationKey: "opk1_originalApiParent0001",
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
    expectedCurrentRevisionId: null,
    expectedSourceRevision: sourceRevision,
    coordinatorMode: "require-running" as const,
    followUp: "platform-apply" as const,
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  const execution = {
    executor: "ops-agent" as const,
    principal: "api" as const,
    executionId: "job1_forgedReleasePrepare1",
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
    privateOverlay: {},
    apiJobId: parent.apiJobId,
    actorId: "admin",
    parentOperationKey: parent.operationKey,
    parentFingerprint: parent.fingerprint,
    parentDeadlineAt: parent.deadlineAt,
    affectedServiceIds: [],
    apiFollowUp: "platform-apply",
    privatePlatformIntent: intent,
    maintenanceId,
    prepareOperationKey: root,
  };
  return { record, operation, execution, parent };
}

/** What the tests read of an injected reply. */
interface Reply {
  statusCode: number;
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

/** The agent's real admission, job table and settlement over a control installation and its lease store. */
async function serve(): Promise<Served> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-release-authority-"));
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
    "release.images.pull": handler({ images: [], plan: { images: [], recreate: [] } }),
    "release.resolve": handler({}),
    "release.inspect": handler({}),
    "release.status": handler({ update: null, progress: null, open: false }),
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
    // The body's digest as a caller computes it; a forged kind has no schema to normalize it.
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
  expect([400, 403]).toContain(response.statusCode);
  expect(["authorization", "validation"]).toContain(response.json().error?.class);
  // Give a job that was admitted anyway the time to start.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(served.leaseStore.list()).toEqual([]);
  expect((await served.jobOf(operation, name, role)).statusCode).toBe(404);
  for (const spy of Object.values(served.runtime)) expect(spy).not.toHaveBeenCalled();
}

describe("a forged release mutation at the agent's admission", () => {
  it.each(FORGED_RELEASE_OPERATIONS.map((operation) => [operation.kind, operation] as const))(
    "refuses the API credential's %s before any job, lease or runtime call",
    async (kind, operation) => {
      const served = await serve();
      const name = `forged${kind.replaceAll(".", "")}`;
      await expectRefusedBeforeAdmission(
        served,
        await served.submit(operation, name),
        operation,
        name,
      );
    },
  );

  it.each(FORGED_RELEASE_OPERATIONS.map((operation) => [operation.kind, operation] as const))(
    "refuses data-manager's %s, also as a lease child",
    async (kind, operation) => {
      const served = await serve();
      const name = `dm${kind.replaceAll(".", "")}`;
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

  it("still admits the API's release resolve, inspect and status, and refuses them to data-manager", async () => {
    const served = await serve();
    for (const operation of [
      { kind: "release.inspect" },
      { kind: "release.status" },
      { kind: "release.status", updateId },
    ]) {
      const response = await served.submit(operation, `read${operation.kind.replaceAll(".", "")}`);
      expect([400, 401, 403]).not.toContain(response.statusCode);
    }
    expect(served.runtime["release.inspect"]).toHaveBeenCalledTimes(1);
    expect(served.runtime["release.status"]).toHaveBeenCalledTimes(2);
    const resolve = await served.submit({ kind: "release.resolve" }, "resolveRelease");
    expect(resolve.statusCode).toBe(202);
    await vi.waitFor(() => expect(served.runtime["release.resolve"]).toHaveBeenCalledTimes(1));
    for (const operation of [{ kind: "release.resolve" }, { kind: "release.status" }]) {
      const refused = await served.submit(
        operation,
        `dmread${operation.kind.replaceAll(".", "")}`,
        {
          role: "data-manager",
        },
      );
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error?.class).toBe("authorization");
    }
  });
});

describe("admission while the host operator's finish or revert holds its release root", () => {
  it.each(["release.finish", "release.revert"] as const)(
    "admits only recovery reads while a host %s lease is held, and everything once it goes",
    async (ownerKind) => {
      const served = await serve();
      const deadlineAt = Date.now() + 3_600_000;
      const owner = {
        executor: "host-cli" as const,
        principal: "host-cli" as const,
        executionId: crypto.randomUUID(),
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: Buffer.alloc(16, 3),
        }),
        operationFingerprint: "a".repeat(64),
        fingerprint: "b".repeat(64),
        deadlineAt,
      };
      const lease = await served.leaseStore.update((leases) =>
        leaseRules.acquire(leases, { owner, ownerKind, targets: SERVICE_IDS }, Date.now()),
      );
      const busy = await served.submit({ kind: "release.resolve" }, "resolveWhileHostRoot");
      expect(busy.statusCode).toBe(409);
      expect(busy.json().error?.class).toBe("busy");
      expect(served.runtime["release.resolve"]).not.toHaveBeenCalled();
      const read = await served.submit({ kind: "release.status" }, "statusWhileHostRoot");
      expect([400, 401, 403, 409]).not.toContain(read.statusCode);
      expect(served.runtime["release.status"]).toHaveBeenCalledTimes(1);
      // The host command settles its root with the attempt's outcome and releases it.
      await served.leaseStore.update((leases) => {
        leaseRules.settle(leases, {
          leaseId: lease.leaseId,
          key: null,
          settlement: releaseLeaseSettlement(owner, {
            updateId,
            attemptId: crypto.randomUUID(),
            outcome: "committed",
          }),
        });
        leaseRules.release(leases, { leaseId: lease.leaseId });
      });
      expect(
        (await served.submit({ kind: "release.resolve" }, "resolveAfterHostRoot")).statusCode,
      ).toBe(202);
    },
  );
});

describe("a disguised release or converge in a platform candidate", () => {
  it("retains a genuine platform candidate", async () => {
    const served = await serve();
    const { record } = platformCandidate(genuineIntent);
    const response = await served.submit(
      { kind: "configuration.candidate.retain", record },
      "retainGenuine",
    );
    expect([400, 401, 403]).not.toContain(response.statusCode);
    expect(served.runtime["configuration.candidate.retain"]).toHaveBeenCalledTimes(1);
  });

  it.each(FORGED_INTENTS)(
    "refuses to retain a platform candidate carrying %s",
    async (name, extra) => {
      const served = await serve();
      const operation = {
        kind: "configuration.candidate.retain",
        record: platformCandidate({ ...genuineIntent, ...extra }).record,
      };
      const key = `retain${name.replaceAll(" ", "")}`;
      const response = await served.submit(operation, key);
      expect(response.statusCode).toBe(400);
      expect(response.json().error?.class).toBe("validation");
      expect(served.runtime["configuration.candidate.retain"]).not.toHaveBeenCalled();
    },
  );

  it.each(FORGED_INTENTS)(
    "refuses to plan a maintenance from a stored candidate carrying %s before reading the host",
    async (_name, extra) => {
      const infraDir = mkdtempSync(join(tmpdir(), "openmapx-release-authority-plan-"));
      cleanup.push(() => rmSync(infraDir, { recursive: true, force: true }));
      const { record, operation, execution, parent } = platformCandidate({
        ...genuineIntent,
        ...extra,
      });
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
    },
  );
});

describe("a release maintenance an earlier agent prepared", () => {
  it("is not started by the API's apply, which leaves it prepared for abandoning", async () => {
    const host = await releaseHost();
    cleanup.push(() => host.close());
    const maintenanceId = host.file.record.maintenanceId;
    expect(host.file.plan.release).toBeDefined();
    host.order.length = 0;
    host.docker.calls.length = 0;
    const runtime = createMaintenanceRuntime({
      runtime: {} as OpsRuntime,
      installation: host.installation,
      journal: { records: () => [] },
      runStepOperation: vi.fn(async () => {
        throw Error("No step may run");
      }),
      otherActiveOperations: () => 0,
    });
    const refused = await runtime
      .apply(
        { kind: "configurationMaintenance.apply", maintenanceId },
        {
          execution: host.file.plan.prepare,
          signal: AbortSignal.timeout(5000),
          emitLog: () => {},
          claim: {} as never,
        },
        releaseApiJobId,
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refused).toMatchObject({ errorClass: "conflict" });
    expect(readMaintenance(host.installation, maintenanceId).record).toMatchObject({
      state: "prepared",
      steps: [expect.objectContaining({ state: "pending" })],
    });
    // No helper was launched, nor any update written.
    expect(host.docker.calls).toEqual([]);
    expect(host.order).toEqual([]);
  });
});
