import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionRef } from "../ops/execution-ref";
import {
  releaseLeaseSettlement,
  releaseLeaseTree,
  releaseStepKey,
} from "../ops/release-helper-launch";
import { heldTargets } from "./__fixtures__/held-targets";
import { controlDigest } from "./control-records";
import { fixedChildAddress } from "./fixed-configuration-maintenance";
import {
  abandonUnstartedLease,
  type LeaseRecord,
  type LeaseSettlement,
  leasedUntilByService,
  leaseNodeForward,
  leaseRules,
  leaseStoreDirectory,
  localLeaseBackend,
  openLeaseStore,
  rootLeaseId,
  TargetBusyError,
  verifyFiniteControlEdge,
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
    principal: executor === "ops-agent" ? "api" : executor,
    executionId:
      executor === "ops-agent" ? `job1_${randomUUID().replaceAll("-", "")}` : randomUUID(),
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

describe("the agent's lease store", () => {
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
      first = execution("ops-agent");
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
    const { leases } = backend(),
      owner = execution("ops-agent"),
      child = execution("data-manager");
    const lease = await leases.acquire({
      owner,
      ownerKind: "configurationMaintenance.prepare",
      targets: ["osrm"],
    });
    const key = randomUUID();
    await leases.delegate({
      leaseId: lease.leaseId,
      child: {
        key,
        parentKey: null,
        parent: owner,
        execution: child,
        kind: "configuration-maintenance.prepare",
        phase: "configuration-fence",
        recipient: "data-manager",
        targets: ["osrm"],
      },
    });
    // A widened target subset and a replayed child key are refused.
    await expect(
      leases.delegate({
        leaseId: lease.leaseId,
        child: {
          key: randomUUID(),
          parentKey: null,
          parent: owner,
          execution: execution("data-manager"),
          kind: "configuration-maintenance.prepare",
          phase: "configuration-fence",
          recipient: "data-manager",
          targets: ["motis"],
        },
      }),
    ).rejects.toThrow(/Widened/);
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
      owner: { ...execution("ops-agent"), deadlineAt },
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
    const owner = { ...execution("ops-agent"), deadlineAt: 1_800_000_000_000 };
    const child = (phase: string, recipient: string) => ({
      key: randomUUID(),
      parentKey: null,
      parent: owner,
      execution: execution("ops-agent"),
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
    expect(leasedUntilByService([lease([child("release-handoff", "ops-agent")])]).size).toBe(0);
    expect(
      Object.fromEntries(leasedUntilByService([lease([child("later-phase", "ops-agent")])])),
    ).toEqual({ api: new Date(owner.deadlineAt).toISOString() });
    expect(
      Object.fromEntries(leasedUntilByService([lease([child("release-helper", "later-helper")])])),
    ).toEqual({ api: new Date(owner.deadlineAt).toISOString() });
  });

  it("counts a lease, or a child, in a state this release does not know as leased", () => {
    const owner = { ...execution("ops-agent"), deadlineAt: 1_800_000_000_000 };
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
          execution: execution("ops-agent"),
          kind: "release-helper",
          phase: "release-handoff",
          recipient: "ops-agent",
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
  const everyService = ["api", "data-manager", "ops-agent", "postgis", "web"];
  const owner: ExecutionRef = { ...execution("ops-agent"), deadlineAt: T0 + 26 * h };
  const leaseId = rootLeaseId(owner);
  const stepAddress = fixedChildAddress(owner.operationKey, "release-handoff", 0, "ops-agent");
  const stepExecution: ExecutionRef = {
    ...stepAddress,
    operationFingerprint: "d".repeat(64),
    deadlineAt: owner.deadlineAt,
    fingerprint: "e".repeat(64),
  };
  const attempts = [randomUUID(), randomUUID()];
  const attempt = (number: number) => ({
    updateId: U,
    attemptId: attempts[number - 1] ?? randomUUID(),
    mode: number === 1 ? ("apply" as const) : ("resolve" as const),
    number,
  });
  const treeInput = {
    root: {
      owner,
      ownerKind: "configurationMaintenance.prepare" as const,
      targets: everyService,
    },
    step: { execution: stepExecution },
  };
  const tree = (number: number, childDeadlineAt: number) =>
    releaseLeaseTree({ ...treeInput, attempt: attempt(number), childDeadlineAt });
  const releaseRoot = (): LeaseRecord => ({
    leaseId,
    owner,
    ownerKind: "configurationMaintenance.prepare",
    targets: everyService,
    state: "held",
    children: [],
    createdAt: T0,
  });
  const settledBy = (identity: ExecutionRef, outcome: "unknown" | "committed", number = 1) =>
    releaseLeaseSettlement(identity, {
      updateId: U,
      attemptId: attempt(number).attemptId,
      outcome,
    });
  function treeWithAdoptedHelper() {
    const leases = [releaseRoot()];
    const { step, helper } = tree(1, T0 + 24 * h + 5 * 60_000);
    leaseRules.delegate(leases, { leaseId, child: step }, T0 + 5 * 60_000);
    leaseRules.delegate(leases, { leaseId, child: helper }, T0 + 5 * 60_000);
    leaseRules.adopt(
      leases,
      { leaseId, key: helper.key, execution: helper.execution },
      T0 + 6 * 60_000,
    );
    return { leases, step, helper };
  }

  it("admits the release edges and nothing else for that recipient", () => {
    for (const kind of ["configurationMaintenance.prepare", "release.finish", "release.revert"])
      expect(verifyFiniteControlEdge("ops-agent", kind, "release-handoff", "ops-agent")).toEqual([
        "release-helper",
      ]);
    expect(
      verifyFiniteControlEdge("ops-agent", "release-helper", "release-helper", "release-helper"),
    ).toEqual([]);
    for (const [role, kind, phase, recipient] of [
      ["ops-agent", "configurationMaintenance.prepare", "release-helper", "release-helper"],
      ["ops-agent", "release-helper", "configuration-handoff", "release-helper"],
      ["ops-agent", "service.update", "release-handoff", "ops-agent"],
      ["data-manager", "release.finish", "release-handoff", "ops-agent"],
      ["host-cli", "release.revert", "release-handoff", "ops-agent"],
      ["ops-agent", "release.finish", "release-handoff", "release-helper"],
      ["ops-agent", "release-helper", "release-helper", "ops-agent"],
      ["ops-agent", "configurationMaintenance.prepare", "lifecycle", "release-helper"],
    ] as const)
      expect(() => verifyFiniteControlEdge(role, kind, phase, recipient)).toThrow(
        "Unauthorized finite control edge",
      );
  });

  it("records the step and helper children the tree derives", () => {
    const { step, helper } = tree(1, T0 + 24 * h);
    expect(step).toMatchObject({
      key: releaseStepKey(owner.operationKey),
      parentKey: null,
      parent: owner,
      execution: stepExecution,
      kind: "release-helper",
      phase: "release-handoff",
      recipient: "ops-agent",
      targets: everyService,
    });
    expect(helper).toMatchObject({
      key: attempt(1).attemptId,
      parentKey: step.key,
      parent: stepExecution,
      kind: "release-helper",
      phase: "release-helper",
      recipient: "release-helper",
      targets: everyService,
    });
    const operationFingerprint = controlDigest({
      kind: "release-helper",
      updateId: U,
      attemptId: attempt(1).attemptId,
      mode: "apply",
    });
    expect(helper.execution).toEqual({
      ...fixedChildAddress(stepExecution.operationKey, "release-helper", 0, "host-cli"),
      operationFingerprint,
      deadlineAt: T0 + 24 * h,
      fingerprint: controlDigest({
        kind: "release-helper",
        operationFingerprint,
        deadlineAt: T0 + 24 * h,
      }),
    });
    expect(tree(2, T0 + 25 * h).helper.execution.operationKey).toBe(
      fixedChildAddress(stepExecution.operationKey, "release-helper", 1, "host-cli").operationKey,
    );
    const finishOwner: ExecutionRef = { ...execution("ops-agent"), deadlineAt: T0 + 26 * h };
    const finish = releaseLeaseTree({
      root: { owner: finishOwner, ownerKind: "release.finish", targets: everyService },
      step: null,
      attempt: { updateId: U, attemptId: randomUUID(), mode: "finish", number: 1 },
      childDeadlineAt: T0 + 24 * h,
    });
    const stepFingerprint = controlDigest({ kind: "release-helper", updateId: U });
    expect(finish.step.execution).toEqual({
      ...fixedChildAddress(finishOwner.operationKey, "release-handoff", 0, "ops-agent"),
      operationFingerprint: stepFingerprint,
      deadlineAt: finishOwner.deadlineAt,
      fingerprint: controlDigest({
        kind: "release-helper",
        operationFingerprint: stepFingerprint,
        deadlineAt: finishOwner.deadlineAt,
      }),
    });
    expect(() => tree(1, T0 + 25 * h + 1)).toThrow();
    expect(() =>
      releaseLeaseTree({ ...treeInput, step: null, attempt: attempt(1), childDeadlineAt: T0 + h }),
    ).toThrow();
  });

  it.each(["cancel_pending", "parked"])(
    "refuses to adopt a child whose own state is %s",
    (state) => {
      const leases = [releaseRoot()];
      const { step, helper } = tree(1, T0 + 24 * h + 5 * 60_000);
      leaseRules.delegate(leases, { leaseId, child: step }, T0 + 5 * 60_000);
      leaseRules.delegate(leases, { leaseId, child: helper }, T0 + 5 * 60_000);
      const child = leases[0]?.children.find((c) => c.key === helper.key);
      if (!child) throw Error("Delegated child missing");
      child.state = state as never;
      expect(() =>
        leaseRules.adopt(
          leases,
          { leaseId, key: helper.key, execution: helper.execution },
          T0 + 6 * 60_000,
        ),
      ).toThrow("Stale or canceled delegation");
      expect(child.adopted).toBe(false);
    },
  );

  it("a release-mode root admitted for 26 hours lets a release-helper grandchild be delegated and adopted 20 hours after prepare", () => {
    const { leases, helper: first } = treeWithAdoptedHelper();
    leaseRules.settle(leases, {
      leaseId,
      key: first.key,
      settlement: settledBy(first.execution, "unknown"),
    });
    const { helper } = tree(2, T0 + 25 * h);
    expect(() =>
      leaseRules.delegate(leases, { leaseId, child: helper }, T0 + 20 * h),
    ).not.toThrow();
    expect(() =>
      leaseRules.adopt(
        leases,
        { leaseId, key: helper.key, execution: helper.execution },
        T0 + 20 * h,
      ),
    ).not.toThrow();
    expect(leases[0]?.children.find((c) => c.key === helper.key)?.adopted).toBe(true);
  });

  it("a release-helper child settled after an unknown release outcome lets its parents settle and the root release", () => {
    const { leases, step, helper } = treeWithAdoptedHelper();
    leaseRules.settle(leases, {
      leaseId,
      key: helper.key,
      settlement: settledBy(helper.execution, "unknown"),
    });
    leaseRules.settle(leases, {
      leaseId,
      key: step.key,
      settlement: settledBy(step.execution, "unknown"),
    });
    leaseRules.settle(leases, { leaseId, key: null, settlement: settled(owner) });
    leaseRules.release(leases, { leaseId });
    expect(leases).toEqual([]);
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

  it("never releases a held release-helper child at its deadline", () => {
    const { leases, helper } = treeWithAdoptedHelper();
    expect(
      leaseNodeForward(leases[0] as LeaseRecord, helper.key, helper.execution.deadlineAt),
    ).toBe(false);
    expect(leases[0]?.children.find((c) => c.key === helper.key)?.state).toBe("held");
    expect(() => leaseRules.release(leases, { leaseId })).toThrow(
      "Durable own-effect settlement is required",
    );
  });
});
