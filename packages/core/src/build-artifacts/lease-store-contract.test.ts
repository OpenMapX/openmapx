import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionRef } from "../ops/execution-ref";
import { fixedChildAddress } from "./fixed-configuration-maintenance";
import {
  knownSettlement,
  LEASE_STORE_FILE,
  type LeaseSettlement,
  leasedUntilByService,
  leaseNodeForward,
  leaseRules,
  openLeaseStore,
  settledKnown,
  TargetBusyError,
} from "./lease-store";

const dir = new URL("./__fixtures__/lease-store-v1/", import.meta.url);
const PREPARE_LEASE = "b54f5401-355e-4369-8e93-ad1bf57e5009";
const FINISH_LEASE = "6a5abf8e-b5ce-43ca-86f6-40027520b477";
const SETTLED_BACKUP_LEASE = "056325cb-c257-4717-8ad2-73a5a56dd649";
const STEP_KEY = "7769e777-fa68-47cc-8cf3-5c150abadf4a";
const T0 = 1_800_000_000_000;

function sha256SumsOf(directory: URL): string {
  return readdirSync(fileURLToPath(directory))
    .filter((name) => name !== "SHA256SUMS")
    .sort()
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(new URL(name, directory)))
          .digest("hex")}  ${name}\n`,
    )
    .join("");
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** A store directory holding `text` as its `leases.json`. */
function storeWith(text: string): string {
  const directory = mkdtempSync(join(tmpdir(), "omx-lease-contract-"));
  roots.push(directory);
  writeFileSync(join(directory, LEASE_STORE_FILE), text, { mode: 0o600 });
  return directory;
}
const fixtureCopy = (name: string) => storeWith(readFileSync(new URL(name, dir), "utf8"));
const open = (directory: string) => openLeaseStore({ directory, purpose: "test" });
const written = (directory: string) =>
  JSON.parse(readFileSync(join(directory, LEASE_STORE_FILE), "utf8"));

const anotherOwner: ExecutionRef = {
  executor: "host-cli",
  principal: "host-cli",
  executionId: "b617d3d5-e2f4-4f60-8182-930415263748",
  operationKey: "opk1_hostServiceRestart0001",
  operationFingerprint: "d".repeat(64),
  fingerprint: "e".repeat(64),
  deadlineAt: T0 + 3_600_000,
};
const settlementOf = (identity: ExecutionRef): LeaseSettlement => ({
  identity,
  outcome: "committed",
  publication: "committed",
  terminalReceiptDigest: "f".repeat(64),
});

describe("lease store version 1", () => {
  it("keeps the version-1 store fixtures byte for byte", () => {
    // Frozen once released: a change here is an agent state format change.
    expect(sha256SumsOf(dir)).toBe(readFileSync(new URL("SHA256SUMS", dir), "utf8"));
  });

  it("parses the version-1 store: a release-mode tree, a finish root, a host-CLI revert root and a backup root", () => {
    const leases = open(fixtureCopy("leases.json")).list();
    expect(leases.map((lease) => lease.ownerKind)).toEqual([
      "configurationMaintenance.prepare",
      "release.finish",
      "release.revert",
      "backup.create",
    ]);
    expect(leases[0]?.children.map((child) => child.phase)).toEqual([
      "configuration-fence",
      "release-handoff",
      "release-helper",
    ]);
    expect(leases[0]?.children.map((child) => child.state)).toEqual(["settled", "held", "held"]);
    expect(leases[1]?.children.map((child) => [child.recipient, child.state])).toEqual([
      ["ops-agent", "held"],
      ["release-helper", "settled"],
    ]);
    expect(leases[1]?.children[1] && settledKnown(leases[1].children[1])).toBe(true);
    expect(leases[2]?.owner.executor).toBe("host-cli");
  });

  it("reads a store a later release wrote and keeps its unknown fields when another lease changes", async () => {
    const directory = fixtureCopy("leases-later.json");
    const store = open(directory);
    await store.update((leases) => leaseRules.release(leases, { leaseId: SETTLED_BACKUP_LEASE }));
    const file = written(directory);
    expect(file.version).toBe(1);
    expect(file.laterStoreField).toEqual({ a: 1 });
    expect(file.leases[0].laterLeaseField).toBe("kept");
    expect(file.leases[0].children[1].laterChildField).toBe(2);
    expect(file.leases[0].children[0].settlement.laterSettlementField).toBe(true);
    expect(file.leases[2].owner.laterRefField).toBe("x");
    expect(file.leases[0].children[0].origin).toEqual({
      version: 2,
      rootKey: "opk1_releasePrepareRoot0001",
      issuer: "future-issuer",
      notAfter: 1800093600000,
      laterOriginField: "kept",
    });
    expect(file.leases[1].children[2].recipient).toBe("future-helper");
    expect(file.leases.map((lease: { state: string }) => lease.state)).toEqual([
      "held",
      "held",
      "held",
      "parked",
    ]);
  });

  it("treats an unknown state as neither held nor settled, and an unknown settlement value as not known", () => {
    const leases = open(fixtureCopy("leases-later.json")).list();
    const odd = leases.find((lease) => lease.state === "parked");
    if (!odd) throw Error("Fixture lease missing");
    expect(leaseNodeForward(odd, null, T0)).toBe(false);
    expect(settledKnown(odd)).toBe(false);
    expect(() =>
      leaseRules.acquire(
        [...leases],
        { owner: anotherOwner, ownerKind: "service.restart", targets: [odd.targets[0] ?? ""] },
        T0,
      ),
    ).toThrow(TargetBusyError);
    expect(() =>
      leaseRules.settle(leases, {
        leaseId: odd.leaseId,
        key: null,
        settlement: settlementOf(odd.owner as ExecutionRef),
      }),
    ).toThrow("Lease node state is not known");
    expect(odd.state).toBe("parked");
    expect(knownSettlement({ ...settlementOf(anotherOwner), outcome: "finished" })).toBe(false);
    expect(knownSettlement({ ...settlementOf(anotherOwner), publication: "later" })).toBe(false);
  });

  it("keeps every service of a lease in an unknown state, or with an unknown child, leased", () => {
    const leased = leasedUntilByService(open(fixtureCopy("leases-later.json")).list());
    expect([...leased.keys()].sort()).toEqual(
      ["api", "data-manager", "motis", "osrm", "photon", "redis", "web"].sort(),
    );
    expect(leased.has("postgis")).toBe(false);
  });

  it("never adopts a child, nor counts it settled, when it cannot verify the child's origin", async () => {
    const directory = fixtureCopy("leases-later.json");
    const leases = open(directory).list();
    const fence = leases.find((lease) => lease.leaseId === PREPARE_LEASE)?.children[0];
    if (!fence) throw Error("Fixture child missing");
    expect(fence.state).toBe("settled");
    expect(knownSettlement(fence.settlement)).toBe(true);
    expect(settledKnown(fence)).toBe(false);
    expect(() =>
      leaseRules.adopt(
        leases,
        {
          leaseId: PREPARE_LEASE,
          key: fence.key,
          execution: fence.execution as ExecutionRef,
        },
        T0,
      ),
    ).toThrow();
  });

  it("keeps a lease record it cannot read, fenced and untouched", async () => {
    const later = JSON.parse(readFileSync(new URL("leases-later.json", dir), "utf8"));
    const unreadable = {
      leaseId: "0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6",
      owner: { executor: "future-agent", operationKey: "opk1_futureRoot000001", deadlineAt: T0 },
      ownerKind: "future.kind",
      targets: ["postgis"],
      state: "held",
      children: { later: "shape" },
      createdAt: T0,
    };
    later.leases.push(unreadable);
    const directory = storeWith(JSON.stringify(later));
    const store = open(directory);
    const leases = store.list();
    const odd = leases.find((lease) => lease.leaseId === unreadable.leaseId);
    if (!odd) throw Error("Unreadable lease missing");
    expect(leaseNodeForward(odd, null, T0 - 1)).toBe(false);
    expect(settledKnown(odd)).toBe(false);
    expect(leasedUntilByService(leases).get("postgis")).toBe(new Date(T0).toISOString());
    expect(() =>
      leaseRules.acquire(
        [...leases],
        { owner: anotherOwner, ownerKind: "service.restart", targets: ["postgis"] },
        T0 - 1,
      ),
    ).toThrow(TargetBusyError);
    await expect(
      store.update((all) => leaseRules.release(all, { leaseId: unreadable.leaseId })),
    ).rejects.toThrow();
    await store.update((all) => leaseRules.release(all, { leaseId: SETTLED_BACKUP_LEASE }));
    expect(written(directory).leases.at(-1)).toEqual(unreadable);
  });

  it("pins the store's caps, which a later release may not exceed", () => {
    // A later release that wrote more would have an older reader refuse the
    // whole store (leases) or fence the lease it cannot read (children, evidence).
    const leases = open(fixtureCopy("leases.json")).list();
    const backup = leases.find((lease) => lease.leaseId === SETTLED_BACKUP_LEASE);
    const prepare = leases.find((lease) => lease.leaseId === PREPARE_LEASE);
    if (!backup || !prepare) throw Error("Fixture lease missing");
    const store = (records: unknown[]) => JSON.stringify({ version: 1, leases: records });
    expect(open(storeWith(store(Array(256).fill(backup)))).list()).toHaveLength(256);
    expect(() => open(storeWith(store(Array(257).fill(backup)))).list()).toThrow();
    const read = (record: unknown) =>
      open(storeWith(store([record]))).list()[0] as (typeof leases)[number];
    const child = prepare.children[0];
    if (!child) throw Error("Fixture child missing");
    const withChildren = (count: number) => ({
      ...prepare,
      children: Array.from({ length: count }, () => child),
    });
    expect(read(withChildren(64)).state).toBe("held");
    expect(read(withChildren(65)).state).not.toBe("held");
    const withEvidence = (bytes: number) => ({
      ...prepare,
      children: [{ ...child, evidence: { e: "x".repeat(bytes - '{"e":""}'.length) } }],
    });
    expect(read(withEvidence(8192)).state).toBe("held");
    expect(read(withEvidence(8193)).state).not.toBe("held");
  });

  it("refuses a store of version 2", () => {
    expect(() => open(storeWith(JSON.stringify({ version: 2, leases: [] }))).list()).toThrow();
  });

  it("validates what a writer adds strictly", () => {
    const leases = open(fixtureCopy("leases.json")).list();
    const finish = leases.find((lease) => lease.leaseId === FINISH_LEASE);
    const step = finish?.children.find((child) => child.phase === "release-handoff");
    const helper = finish?.children.find((child) => child.phase === "release-helper");
    if (!finish || !step || !helper) throw Error("Fixture lease missing");
    const stepExecution = step.execution as ExecutionRef;
    const intent = {
      key: "c728e4e6-f305-4071-9293-a41526374859",
      parentKey: step.key,
      parent: stepExecution,
      execution: {
        ...(helper.execution as ExecutionRef),
        ...fixedChildAddress(stepExecution.operationKey, "release-helper", 1, "host-cli"),
      },
      kind: "release-helper",
      phase: "release-helper",
      recipient: "release-helper",
      targets: [...finish.targets],
    };
    expect(() =>
      leaseRules.delegate(
        structuredClone(leases),
        { leaseId: FINISH_LEASE, child: { ...intent, recipient: "future-helper" } as never },
        T0,
      ),
    ).toThrow();
    expect(() =>
      leaseRules.delegate(
        structuredClone(leases),
        { leaseId: FINISH_LEASE, child: intent as never },
        T0,
      ),
    ).not.toThrow();
    expect(() =>
      leaseRules.settle(leases, {
        leaseId: PREPARE_LEASE,
        key: STEP_KEY,
        settlement: { ...settlementOf(anotherOwner), outcome: "finished" } as never,
      }),
    ).toThrow();
    expect(() =>
      leaseRules.acquire(
        leases,
        {
          owner: { ...anotherOwner, laterRefField: 1 } as never,
          ownerKind: "service.restart",
          targets: ["valhalla"],
        },
        T0,
      ),
    ).toThrow();
    expect(leases).toHaveLength(4);
  });
});
