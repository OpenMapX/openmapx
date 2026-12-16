import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { expect, it } from "vitest";
import { openOpsJobJournal } from "./journal";
import { buildOpsAgentServer } from "./server";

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
