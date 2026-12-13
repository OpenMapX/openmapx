import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { expect, it } from "vitest";
import { type OpsJobJournal, openOpsJobJournal } from "./journal";
import type { OpsExecutionContext } from "./runtime";
import { buildOpsAgentServer } from "./server";

it("refuses paired approval as a bearer-only root before reserving a worker", async () => {
  const root = mkdtempSync(join(tmpdir(), "omx-closed-approval-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await control.provisionControlDirectories(root);
  const installation = control.openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["motis"],
  });
  const journal = await openOpsJobJournal(coreServices.agentStatePaths(root).journal);
  const app = buildOpsAgentServer({
    controlInstallation: installation,
    journal,
    tokens: { api: "a".repeat(32), "data-manager": "b".repeat(32) },
    resourcePolicy: { allowGlobal: () => true },
  });
  try {
    const requestedDeadlineAt = Date.now() + 60000;
    const response = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: { authorization: `Bearer ${"b".repeat(32)}`, "x-ops-protocol-version": "1" },
      payload: {
        version: 1,
        requestId: `ops1_${randomUUID().replaceAll("-", "")}`,
        operationKey: createControlRootOperationKey({
          notAfter: requestedDeadlineAt,
          nonce: randomBytes(16),
        }),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10000).toISOString(),
        execution: { requestedDeadlineAt },
        operation: {
          kind: "transitousLock.approve",
          proposalId: randomUUID(),
          validationId: randomUUID(),
          expectedGenerationId: null,
          diffDigest: "a".repeat(64),
          acknowledgeLicenseChanges: false,
        },
      },
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(journal.records()).toEqual([]);
  } finally {
    await app.close();
    control.closeControlInstallation(installation);
    rmSync(root, { recursive: true, force: true });
  }
});

it("admits a backup create without a lease and leases every service for a stack stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "omx-backup-admission-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await control.provisionControlDirectories(root);
  const installation = control.openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["postgis", "traefik"],
  });
  const leaseStore = control.openLeaseStore({
    directory: control.leaseStoreDirectory(root),
    purpose: "test",
  });
  const heldWhileRunning = new Map<string, string[]>();
  const token = "a".repeat(32);
  const app = buildOpsAgentServer({
    controlInstallation: installation,
    journal: await openOpsJobJournal(coreServices.agentStatePaths(root).journal),
    tokens: { api: token, "data-manager": "b".repeat(32) },
    resourcePolicy: { allowGlobal: () => true, allowBackup: () => true },
    leaseStore,
    dispatch: async (operation) => {
      heldWhileRunning.set(
        operation.kind,
        [...new Set(leaseStore.list().flatMap((lease) => lease.targets))].sort(),
      );
      return operation.kind === "stack.stop"
        ? { changed: true }
        : { backupId: (operation as { backupId: string }).backupId };
    },
  });
  const submit = (operation: Record<string, unknown>) => {
    const requestedDeadlineAt = Date.now() + 60000;
    return app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: { authorization: `Bearer ${token}`, "x-ops-protocol-version": "1" },
      payload: {
        version: 1,
        requestId: `ops1_${randomUUID().replaceAll("-", "")}`,
        operationKey: createControlRootOperationKey({
          notAfter: requestedDeadlineAt,
          nonce: randomBytes(16),
        }),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10000).toISOString(),
        execution: { requestedDeadlineAt },
        operation,
      },
    });
  };
  try {
    const created = await submit({ kind: "backup.create", backupId: "backup-create" });
    expect(created.statusCode, created.body).toBe(202);
    await expect.poll(() => heldWhileRunning.has("backup.create")).toBe(true);
    expect(heldWhileRunning.get("backup.create")).toEqual([]);
    await expect.poll(() => leaseStore.list()).toEqual([]);

    const stopped = await submit({ kind: "stack.stop" });
    expect(stopped.statusCode, stopped.body).toBe(202);
    await expect.poll(() => heldWhileRunning.has("stack.stop")).toBe(true);
    expect(heldWhileRunning.get("stack.stop")).toEqual(["postgis", "traefik"]);
  } finally {
    await app.close();
    control.closeControlInstallation(installation);
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["normal", "wrong-target", "canceled", "cancel-journal-failure"])(
  "adopts at authenticated HTTP admission without replay (%s)",
  async (scenario) => {
    const serviceIds = scenario === "wrong-target" ? ["osrm"] : ["motis"];
    const root = mkdtempSync(join(tmpdir(), "omx-control-http-"));
    mkdirSync(join(root, "data"), { mode: 0o700 });
    await control.provisionControlDirectories(root);
    const dm = control.openControlInstallation({
      infraDir: root,
      role: "data-manager",
      serviceIds: ["motis", "osrm"],
    });
    const agent = control.openControlInstallation({
      infraDir: root,
      role: "ops-agent",
      serviceIds: ["motis", "osrm"],
    });
    const operation = { kind: "transit-sync" };
    const hash = opsOperationFingerprint({ kind: "motis.primary.stop" });
    const deadlineAt = Date.now() + 60000;
    // The source root uses its canonical data-input digest.
    const { createHash } = await import("node:crypto");
    const rootHash = createHash("sha256").update(JSON.stringify(operation)).digest("hex");
    const owner: ExecutionRef = {
      executor: "data-manager",
      principal: "data-manager",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint: rootHash,
      deadlineAt,
      fingerprint: executionFingerprint({
        kind: operation.kind,
        operationFingerprint: rootHash,
        deadlineAt,
      }),
    };
    const child: ExecutionRef = {
      executor: "ops-agent",
      principal: "data-manager",
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey: control.controlChildOperationKey(owner.operationKey, "stop-primary", 0),
      operationFingerprint: hash,
      deadlineAt,
      fingerprint: executionFingerprint({
        kind: "motis.primary.stop",
        operationFingerprint: hash,
        deadlineAt,
        parent: control.retainedControlParent(owner),
      }),
    };
    const plan = {
      phase: "stop-primary" as const,
      ordinal: 0,
      kind: "motis.primary.stop",
      execution: child,
      serviceIds,
      recipient: "ops-agent" as const,
    };
    const authority = await control.retainAdmittedControlExecution(dm, {
      requestedDeadlineAt: owner.deadlineAt,
      execution: owner,
      kind: operation.kind,
      operation,
      admittedAt: deadlineAt - 60000,
      serviceIds,
      plan: [plan],
    });
    const lease = await control.acquireArtifactTargetLease({
      serviceIds,
      owner: authority,
    });
    const delegation = await control.delegateArtifactTargetLease(lease, plan);
    let calls = 0;
    let releaseWorker = () => {};
    const worker = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerContext: OpsExecutionContext | undefined;
    const token = "b".repeat(32);
    const journalFile = coreServices.agentStatePaths(root).journal;
    const options = {
      tokens: { api: "a".repeat(32), "data-manager": token },
      controlInstallation: agent,
      resourcePolicy: { allowGlobal: () => true, allowService: () => true },
      dispatch: async (_operation: unknown, _runtime: unknown, context: OpsExecutionContext) => {
        calls++;
        workerContext = context;
        if (scenario === "canceled" || scenario === "cancel-journal-failure") await worker;
        return { changed: true, state: "stopped" };
      },
    };
    const journal = await openOpsJobJournal(journalFile);
    const controlledJournal: OpsJobJournal = {
      records: () => journal.records(),
      foreignRecords: () => journal.foreignRecords(),
      replace: async (records) => {
        if (
          scenario === "cancel-journal-failure" &&
          records.some((record) => record.state === "termination_pending")
        )
          throw Error("synthetic cancellation journal failure");
        await journal.replace(records);
      },
    };
    const app = buildOpsAgentServer({ ...options, journal: controlledJournal });
    const request = () =>
      app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: {
          authorization: `Bearer ${token}`,
          "x-ops-protocol-version": "1",
        },
        payload: {
          version: 1,
          requestId: `ops1_${randomUUID().replaceAll("-", "")}`,
          operationKey: child.operationKey,
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 10000).toISOString(),
          operation: { kind: "motis.primary.stop" },
          execution: { requestedDeadlineAt: deadlineAt },
          leaseChild: { leaseId: lease.leaseId, childKey: delegation.childKey },
        },
      });
    try {
      const result = await request();
      if (scenario === "wrong-target") {
        expect(result.statusCode, result.body).toBe(403);
        expect(calls).toBe(0);
        expect(journal.records()).toHaveLength(0);
        return;
      }
      expect(result.statusCode, result.body).toBe(202);
      if (scenario === "canceled" || scenario === "cancel-journal-failure") {
        await expect.poll(() => calls).toBe(1);
        const cancellation = app.inject({
          method: "DELETE",
          url: `/v1/operations/${child.executionId}`,
          headers: {
            authorization: `Bearer ${token}`,
            "x-ops-protocol-version": "1",
            "x-ops-operation-fingerprint": child.fingerprint,
          },
        });
        await expect.poll(() => workerContext?.signal.aborted).toBe(true);
        if (!workerContext?.artifactLease || !workerContext.controlAuthority)
          throw Error("Missing real adopted authority");
        const { artifactLease, controlAuthority } = workerContext;
        await expect(control.assertArtifactTargetLeaseForward(artifactLease)).rejects.toThrow();
        await expect(control.assertControlExecutionForward(controlAuthority)).rejects.toThrow();
        await expect(control.releaseArtifactTargetLease(lease)).rejects.toThrow();
        if (scenario === "canceled")
          expect(journal.records()[0]).toMatchObject({ state: "termination_pending" });
        expect(journal.records()[0]?.terminalAt).toBeUndefined();
        if (scenario === "cancel-journal-failure") {
          expect((await cancellation).statusCode).toBe(500);
          const status = await app.inject({
            url: `/v1/operations/${child.executionId}`,
            headers: { authorization: `Bearer ${token}`, "x-ops-protocol-version": "1" },
          });
          expect(status.json().result.state).toBe("termination_pending");
        }
        releaseWorker();
        await cancellation;
        return;
      }
      await expect
        .poll(
          async () =>
            (
              await app.inject({
                url: `/v1/operations/${child.executionId}`,
                headers: { authorization: `Bearer ${token}`, "x-ops-protocol-version": "1" },
              })
            ).json().result.state,
        )
        .toBe("succeeded");
      expect((await request()).statusCode).toBe(202);
      expect(calls).toBe(1);
      await app.close();
      const replacement = buildOpsAgentServer({
        ...options,
        journal: await openOpsJobJournal(journalFile),
      });
      await replacement.ready();
      expect(calls).toBe(1);
      await replacement.close();
      await control.retainControlEffectReceipt(authority, {
        outcome: "failed_without_effect",
        publication: "not_started",
        receipt: { kind: "not-started" },
      });
      await control.settleArtifactTargetLeaseChild(
        lease,
        await control.verifyControlEffectSettlement(dm, owner),
      );
      await control.releaseArtifactTargetLease(lease);
      const releasedRestart = buildOpsAgentServer({
        ...options,
        journal: await openOpsJobJournal(journalFile),
      });
      const status = await releasedRestart.inject({
        url: `/v1/operations/${child.executionId}`,
        headers: { authorization: `Bearer ${token}`, "x-ops-protocol-version": "1" },
      });
      expect(status.json().result.state).toBe("succeeded");
      await releasedRestart.close();
    } finally {
      releaseWorker();
      await app.close();
      control.closeArtifactTargetLeaseHandle(lease);
      control.closeControlInstallation(agent);
      control.closeControlInstallation(dm);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
