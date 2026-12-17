import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFingerprint } from "../ops/execution-identity";
import { opsOperationFingerprint } from "../ops/fingerprint";
import type { ControlInstallation } from "./control-records";
import {
  retainAdmittedControlExecution,
  retainControlEffectReceipt,
  verifyControlEffectSettlement,
} from "./execution-record";
import { leaseStoreDirectory, openLeaseStore } from "./lease-store";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "./private-records";

let root: string;
let installation: ControlInstallation;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "omx-target-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await provisionControlDirectories(root);
  installation = openControlInstallation({
    infraDir: root,
    role: "host-cli",
    serviceIds: ["osrm", "motis"],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  closeControlInstallation(installation);
  rmSync(root, { recursive: true, force: true });
});

/** The leases the agent's store holds now. */
function heldLeases() {
  return openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" }).list();
}
it("reconciles a settled root after a crash between settlement and release", async () => {
  const c = await import("./test-fixtures/control"),
    a = await api();
  const authority = await owner();
  const lease = await a.acquireArtifactTargetLease({ serviceIds: ["osrm"], owner: authority });
  await retainControlEffectReceipt(authority, {
    outcome: "failed_without_effect",
    publication: "not_started",
    receipt: { kind: "not-started" },
  });
  await a.settleArtifactTargetLeaseChild(
    lease,
    await verifyControlEffectSettlement(installation, authority.execution),
  );
  a.closeArtifactTargetLeaseHandle(lease);
  expect(heldLeases().map((value) => value.leaseId)).toEqual([lease.leaseId]);
  closeControlInstallation(installation);
  installation = openControlInstallation({
    infraDir: root,
    role: "host-cli",
    serviceIds: ["osrm", "motis"],
  });
  const restored = await c.restoreAdmittedControlExecution(installation, authority.execution);
  const input = { leaseId: lease.leaseId, authority: restored };
  await expect(a.reconcileArtifactTargetLease(input)).resolves.toBe("released");
  await expect(a.reconcileArtifactTargetLease(input)).resolves.toBe("released");
  expect(heldLeases()).toEqual([]);
});
function owner() {
  const operation = {
    tail: 1,
    maxDurationSeconds: 30,
    kind: "service.logs.follow" as const,
    serviceId: "osrm",
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  const deadlineAt = Date.now() + 60000;
  return retainAdmittedControlExecution(installation, {
    requestedDeadlineAt: {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint,
      fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
      deadlineAt,
    }.deadlineAt,
    execution: {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint,
      fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
      deadlineAt,
    },
    kind: operation.kind,
    operation,
    admittedAt: deadlineAt - 60000,
    serviceIds: ["osrm"],
  });
}
async function api() {
  return import("./target-lease");
}
describe("certified target leases", () => {
  it("fences unknown own effects", async () => {
    const a = await api();
    const authority = await owner();
    const lease = await a.acquireArtifactTargetLease({
      serviceIds: ["osrm"],
      owner: authority,
    });
    await expect(a.releaseArtifactTargetLease(lease)).rejects.toThrow(/settle|effect/);
    expect(heldLeases().map((value) => value.targets)).toEqual([["osrm"]]);
  });
  it("releases a certified target after durable no-effect settlement", async () => {
    const a = await api();
    const authority = await owner();
    const lease = await a.acquireArtifactTargetLease({
      serviceIds: ["osrm"],
      owner: authority,
    });
    await retainControlEffectReceipt(authority, {
      outcome: "failed_without_effect",
      publication: "not_started",
      receipt: { kind: "not-started" },
    });
    await a.settleArtifactTargetLeaseChild(
      lease,
      await verifyControlEffectSettlement(installation, authority.execution),
    );
    await a.releaseArtifactTargetLease(lease);
    expect(heldLeases()).toEqual([]);
  });
  it("refuses a second owner of a held target and names the holder", async () => {
    const a = await api();
    const first = await owner();
    await a.acquireArtifactTargetLease({ serviceIds: ["osrm"], owner: first });
    const second = await owner();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const refused = expect(
        a.acquireArtifactTargetLease({ serviceIds: ["osrm"], owner: second }),
      ).rejects.toThrow(first.execution.operationKey);
      await vi.advanceTimersByTimeAsync(6000);
      await refused;
    } finally {
      vi.useRealTimers();
    }
    expect(heldLeases()).toHaveLength(1);
  });
});
it("never reacquires or expands a retained execution's root", async () => {
  const a = await api();
  const authority = await owner();
  await a.acquireArtifactTargetLease({
    serviceIds: ["osrm"],
    owner: authority,
  });
  await expect(
    a.acquireArtifactTargetLease({
      serviceIds: ["osrm"],
      owner: authority,
    }),
  ).rejects.toThrow(/already acquired/);
  await expect(
    a.acquireArtifactTargetLease({
      serviceIds: ["motis"],
      owner: authority,
    }),
  ).rejects.toThrow(/closure/);
});
it("rejects arbitrary caller text as effect evidence", async () => {
  const authority = await owner();
  await expect(
    retainControlEffectReceipt(authority, {
      outcome: "committed",
      publication: "committed",
      receipt: "trust me",
    }),
  ).rejects.toThrow(/evidence|receipt/);
});
it("holds a target lease and the configuration writer together", async () => {
  const { acquireConfigurationOwnership, configurationWriterLockPath } = await import(
    "../services/configuration-ownership"
  );
  const a = await api();
  const c = await import("./test-fixtures/control");
  const authority = await owner();
  const lease = await a.acquireArtifactTargetLease({
    serviceIds: ["osrm"],
    owner: authority,
  });
  expect(heldLeases()).toHaveLength(1);
  const releaseWriter = await acquireConfigurationOwnership(root);
  expect(existsSync(configurationWriterLockPath(root))).toBe(true);
  releaseWriter();
  await c.retainControlEffectReceipt(authority, {
    outcome: "failed_without_effect",
    publication: "not_started",
    receipt: { kind: "not-started" },
  });
  await a.settleArtifactTargetLeaseChild(
    lease,
    await c.verifyControlEffectSettlement(installation, authority.execution),
  );
  await a.releaseArtifactTargetLease(lease);
});
it("does not turn an already-started execution into no-effect evidence", async () => {
  const c = await import("./test-fixtures/control");
  const authority = await owner();
  await c.beginControlEffect(authority);
  await expect(
    c.retainControlEffectReceipt(authority, {
      outcome: "failed_without_effect",
      publication: "not_started",
      receipt: { kind: "not-started" },
    }),
  ).rejects.toThrow(/Started/);
});
it("does not restart effects after retaining unused-execution evidence", async () => {
  const c = await import("./test-fixtures/control");
  const authority = await owner();
  await c.retainControlEffectReceipt(authority, {
    outcome: "failed_without_effect",
    publication: "not_started",
    receipt: { kind: "not-started" },
  });
  await expect(c.beginControlEffect(authority)).rejects.toThrow(/cannot restart/);
});

it("does not accumulate temporary authority records after failed atomic updates", async () => {
  const { AnchoredDirectory } = await import("./filesystem");
  const { vi } = await import("vitest");
  const { readdirSync } = await import("node:fs");
  const dir = new AnchoredDirectory(root);
  try {
    dir.write("receipt.json", "original", true);
    for (let i = 0; i < 3; i++) {
      const check = dir.check.bind(dir);
      let calls = 0;
      const fault = vi.spyOn(dir, "check").mockImplementation(() => {
        if (++calls === 3) throw Error("synthetic post-write authority failure");
        check();
      });
      try {
        expect(() => dir.write("receipt.json", "replacement")).toThrow(/synthetic/);
      } finally {
        fault.mockRestore();
      }
    }
    expect(dir.read("receipt.json", 64).toString()).toBe("original");
    expect(readdirSync(root).filter((name) => name.startsWith(".write-"))).toEqual([]);
  } finally {
    dir.close();
  }
});
