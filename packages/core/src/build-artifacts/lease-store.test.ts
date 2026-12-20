import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionRef } from "../ops/execution-ref";
import { releaseLeaseSettlement } from "../ops/release-helper-launch";
import { heldTargets } from "./__fixtures__/held-targets";
import {
  abandonUnstartedLease,
  type LeaseRecord,
  type LeaseSettlement,
  leasedUntilByService,
  leaseRules,
  leaseStoreDirectory,
  localLeaseBackend,
  openLeaseStore,
  rootLeaseId,
  TargetBusyError,
} from "./lease-store";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function backend() {
  const infraDir = mkdtempSync(join(tmpdir(), "omx-lease-store-"));
  roots.push(infraDir);
  const store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "test" });
  return { infraDir, store, leases: localLeaseBackend(store) };
}
function execution(executor: ExecutionRef["executor"] = "host-cli"): ExecutionRef {
  return {
    executor,
    principal: executor,
    executionId: randomUUID(),
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
}
const settled = (identity: ExecutionRef): LeaseSettlement => ({
  identity,
  outcome: "committed",
  publication: "committed",
  terminalReceiptDigest: "c".repeat(64),
});

describe("the host lease store", () => {
  it("holds targets until the owner settles, then drops the released row", async () => {
    const { infraDir, leases } = backend(),
      owner = execution();
    const lease = await leases.acquire({
      owner,
      ownerKind: "service.restart",
      targets: ["motis", "alpha"],
    });
    expect(lease.targets).toEqual(["alpha", "motis"]);
    expect(heldTargets(infraDir)).toEqual(["alpha", "motis"]);
    await expect(leases.release({ leaseId: lease.leaseId })).rejects.toThrow(/settlement/);
    await leases.settle({ leaseId: lease.leaseId, key: null, settlement: settled(owner) });
    await leases.release({ leaseId: lease.leaseId });
    expect(heldTargets(infraDir)).toEqual([]);
  });

  it("refuses a held target and names the holder's operation", async () => {
    const { leases } = backend(),
      first = execution("host-cli");
    await leases.acquire({ owner: first, ownerKind: "service.stop", targets: ["redis"] });
    const refusal = leases.acquire({
      owner: execution(),
      ownerKind: "service.restart",
      targets: ["osrm", "redis"],
    });
    await expect(refusal).rejects.toBeInstanceOf(TargetBusyError);
    await expect(refusal).rejects.toThrow(first.operationKey);
    await expect(refusal).rejects.toThrow("openmapx control status");
  });

  it("returns the same lease to a repeated acquire of the same owner", async () => {
    const { leases } = backend(),
      owner = execution();
    const first = await leases.acquire({ owner, ownerKind: "backup.create", targets: ["postgis"] });
    const again = await leases.acquire({ owner, ownerKind: "backup.create", targets: ["postgis"] });
    expect(again.leaseId).toBe(first.leaseId);
    await expect(
      leases.acquire({ owner, ownerKind: "backup.create", targets: ["redis"] }),
    ).rejects.toThrow(/different root lease/);
  });

  it("keeps the targets held while a delegated child is unsettled", async () => {
    const { leases, store } = backend(),
      owner = execution("host-cli"),
      child = execution("data-manager");
    const lease = await leases.acquire({
      owner,
      ownerKind: "configurationMaintenance.prepare",
      targets: ["osrm"],
    });
    const key = randomUUID();
    await store.update((records) =>
      records[0]?.children.push({
        state: "held",
        adopted: true,
        key,
        parentKey: null,
        parent: owner,
        execution: child,
        kind: "configuration-maintenance.prepare",
        phase: "configuration-fence",
        recipient: "data-manager",
        targets: ["osrm"],
      }),
    );
    await expect(
      leases.settle({ leaseId: lease.leaseId, key: null, settlement: settled(owner) }),
    ).rejects.toThrow(/Unsettled attempted child/);
    await leases.settle({ leaseId: lease.leaseId, key, settlement: settled(child) });
    await leases.settle({ leaseId: lease.leaseId, key: null, settlement: settled(owner) });
    await leases.release({ leaseId: lease.leaseId });
    expect(leases.listSync()).toEqual([]);
  });

  it("marks an unknown outcome as needing recovery and keeps the lease", async () => {
    const { infraDir, leases } = backend(),
      owner = execution();
    const lease = await leases.acquire({ owner, ownerKind: "service.stop", targets: ["alpha"] });
    const record = await leases.settle({
      leaseId: lease.leaseId,
      key: null,
      settlement: { ...settled(owner), outcome: "unknown", publication: "unknown" },
    });
    expect(record.state).toBe("recovery_required");
    await expect(leases.release({ leaseId: lease.leaseId })).rejects.toThrow();
    expect(heldTargets(infraDir)).toEqual(["alpha"]);
  });

  it("writes the store as plain, schema-checked JSON", async () => {
    const { store, leases } = backend(),
      owner = execution();
    await leases.acquire({ owner, ownerKind: "service.stop", targets: ["alpha"] });
    const file = JSON.parse(readFileSync(join(store.directory, "leases.json"), "utf8"));
    expect(file).toMatchObject({ version: 1, leases: [{ owner, targets: ["alpha"] }] });
    expect(JSON.stringify(file)).not.toContain("signature");
  });

  it("serializes concurrent writers on the store lock", async () => {
    const { leases } = backend();
    const owners = Array.from({ length: 8 }, () => execution());
    const results = await Promise.allSettled(
      owners.map((owner) =>
        leases.acquire({ owner, ownerKind: "service.stop", targets: ["shared"] }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(leases.listSync().map((lease) => lease.targets)).toEqual([["shared"]]);
  });
  it("refuses a state directory that its group or others can reach", async () => {
    const { infraDir, leases } = backend();
    mkdirSync(leaseStoreDirectory(infraDir), { recursive: true, mode: 0o755 });
    chmodSync(leaseStoreDirectory(infraDir), 0o755);
    await expect(
      leases.acquire({ owner: execution(), ownerKind: "service.stop", targets: ["redis"] }),
    ).rejects.toThrow(/must be a directory owned by uid/);
  });

  it("gives each leased service the latest owner deadline of its non-settled leases", () => {
    const lease = (
      targets: string[],
      deadlineAt: number,
      state: LeaseRecord["state"] = "held",
    ): LeaseRecord => ({
      leaseId: randomUUID(),
      owner: { ...execution("host-cli"), deadlineAt },
      ownerKind: "service.restart",
      targets,
      state,
      children: [],
      createdAt: deadlineAt - 60_000,
    });
    const leases = [
      lease(["api", "web"], 1_800_000_000_000),
      lease(["api"], 1_800_000_600_000, "cancel_pending"),
      lease(["motis"], 1_700_000_000_000, "recovery_required"),
      lease(["api", "redis"], 1_900_000_000_000, "settled"),
    ];
    expect(Object.fromEntries(leasedUntilByService(leases))).toEqual({
      api: new Date(1_800_000_600_000).toISOString(),
      web: new Date(1_800_000_000_000).toISOString(),
      motis: new Date(1_700_000_000_000).toISOString(),
    });
  });

  it("counts a settled lease with a child this release does not recognise as leased", () => {
    const owner = { ...execution("host-cli"), deadlineAt: 1_800_000_000_000 };
    const child = (phase: string, recipient: string) => ({
      key: randomUUID(),
      parentKey: null,
      parent: owner,
      execution: execution("host-cli"),
      kind: "later-kind",
      phase,
      recipient,
      targets: ["api"],
      adopted: true,
      state: "settled",
      settlement: settled(owner),
    });
    const lease = (children: unknown[]): LeaseRecord =>
      ({
        leaseId: randomUUID(),
        owner,
        ownerKind: "release.finish",
        targets: ["api"],
        state: "settled",
        settlement: settled(owner),
        children,
        createdAt: 0,
      }) as LeaseRecord;
    expect(leasedUntilByService([lease([child("release-handoff", "fixed-cli")])]).size).toBe(0);
    expect(
      Object.fromEntries(leasedUntilByService([lease([child("later-phase", "fixed-cli")])])),
    ).toEqual({ api: new Date(owner.deadlineAt).toISOString() });
    expect(
      Object.fromEntries(leasedUntilByService([lease([child("release-helper", "later-helper")])])),
    ).toEqual({ api: new Date(owner.deadlineAt).toISOString() });
  });

  it("counts a lease, or a child, in a state this release does not know as leased", () => {
    const owner = { ...execution("host-cli"), deadlineAt: 1_800_000_000_000 };
    const leased = { api: new Date(owner.deadlineAt).toISOString() };
    const parked = {
      leaseId: randomUUID(),
      owner,
      ownerKind: "release.revert",
      targets: ["api"],
      state: "parked",
      children: [],
      createdAt: 0,
    };
    expect(Object.fromEntries(leasedUntilByService([parked]))).toEqual(leased);
    const settledWithParkedChild = {
      ...parked,
      state: "settled",
      settlement: settled(owner),
      children: [
        {
          key: randomUUID(),
          parentKey: null,
          parent: owner,
          execution: execution("host-cli"),
          kind: "release-helper",
          phase: "release-handoff",
          recipient: "fixed-cli",
          targets: ["api"],
          adopted: true,
          state: "parked",
        },
      ],
    };
    expect(Object.fromEntries(leasedUntilByService([settledWithParkedChild]))).toEqual(leased);
  });

  it("never abandons a lease in a state this release does not know", async () => {
    const { store } = backend(),
      owner = execution(),
      held = execution();
    const record = (by: ExecutionRef, state: string) => ({
      leaseId: rootLeaseId(by),
      owner: by,
      ownerKind: "service.restart",
      targets: [state === "held" ? "alpha" : "beta"],
      state,
      children: [],
      createdAt: 0,
    });
    await store.update((leases) => {
      leases.push(record(owner, "parked"), record(held, "held"));
    });
    await abandonUnstartedLease(store, rootLeaseId(owner), owner);
    await abandonUnstartedLease(store, rootLeaseId(held), held);
    expect(store.list().map((lease) => lease.state)).toEqual(["parked"]);
  });
});

describe("the release lease tree", () => {
  const T0 = 1_800_000_000_000;
  const h = 3_600_000;
  const U = "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
  const everyService = ["api", "data-manager", "postgis", "web"];
  const attempts = [randomUUID(), randomUUID()];
  const attempt = (number: number) => ({
    updateId: U,
    attemptId: attempts[number - 1] ?? randomUUID(),
    mode: number === 1 ? ("apply" as const) : ("resolve" as const),
    number,
  });
  const settledBy = (identity: ExecutionRef, outcome: "unknown" | "committed", number = 1) =>
    releaseLeaseSettlement(identity, {
      updateId: U,
      attemptId: attempt(number).attemptId,
      outcome,
    });
  it("a dead host-CLI release root settled by the next attempt is released, and a new root on every service is then acquired", () => {
    const now = T0 + h;
    const hostRoot = (): LeaseRecord => {
      const hostOwner: ExecutionRef = { ...execution("host-cli"), deadlineAt: T0 + 24 * h };
      return {
        leaseId: rootLeaseId(hostOwner),
        owner: hostOwner,
        ownerKind: "release.revert",
        targets: everyService,
        state: "held",
        children: [],
        createdAt: T0,
      };
    };
    const leases = [hostRoot()];
    const dead = leases[0] as LeaseRecord;
    leaseRules.settle(leases, {
      leaseId: dead.leaseId,
      key: null,
      settlement: settledBy(dead.owner, "unknown"),
    });
    leaseRules.release(leases, { leaseId: dead.leaseId });
    const nextHostOwner: ExecutionRef = { ...execution("host-cli"), deadlineAt: T0 + 25 * h };
    expect(
      leaseRules.acquire(
        leases,
        { owner: nextHostOwner, ownerKind: "release.revert", targets: everyService },
        now,
      ).state,
    ).toBe("held");
  });
});
