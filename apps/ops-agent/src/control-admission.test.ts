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

it("admits a log reader without a lease", async () => {
  const root = mkdtempSync(join(tmpdir(), "omx-lease-admission-"));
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
    resourcePolicy: { allowService: () => true },
    leaseStore,
    dispatch: async (operation) => {
      heldWhileRunning.set(
        operation.kind,
        [...new Set(leaseStore.list().flatMap((lease) => lease.targets))].sort(),
      );
      return { lines: 1, truncated: false };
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
    const removed = await submit({
      kind: "service.logs.follow",
      serviceId: "maps",
      tail: 1,
      maxDurationSeconds: 60,
    });
    expect(removed.statusCode, removed.body).toBe(202);
    await expect.poll(() => heldWhileRunning.has("service.logs.follow")).toBe(true);
    expect(heldWhileRunning.get("service.logs.follow")).toEqual([]);
    await expect.poll(() => leaseStore.list()).toEqual([]);
  } finally {
    await app.close();
    control.closeControlInstallation(installation);
    rmSync(root, { recursive: true, force: true });
  }
});
