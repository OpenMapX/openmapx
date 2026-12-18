import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionRef } from "../ops/execution-ref";
import {
  dataManagerLeaseBackend,
  type LeaseBackend,
  LeaseRefused,
  type LeaseSettlement,
  leaseRules,
  leaseStoreDirectory,
  localLeaseBackend,
  openLeaseStore,
  TargetBusyError,
} from "./lease-store";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-lease-data-manager-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const store = () => openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" });
const dataManager = (): LeaseBackend =>
  dataManagerLeaseBackend(store(), () => ["osrm", "redis", "data-manager"]);
function owner(executor: "data-manager" | "ops-agent" | "host-cli"): ExecutionRef {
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
  outcome: "failed_without_effect",
  publication: "not_started",
  terminalReceiptDigest: "c".repeat(64),
});
const acquire = (execution: ExecutionRef, targets: string[], ownerKind = "transit-sync") =>
  dataManager().acquire({ owner: execution, ownerKind, targets });
/** A lease the host CLI or the agent took on the same store. */
const foreign = (execution: ExecutionRef, ownerKind: string, targets: string[]) =>
  store().update(
    (leases) =>
      leaseRules.acquire(leases, { owner: execution, ownerKind, targets }, Date.now()).leaseId,
  );

describe("data-manager's leases on the shared store", () => {
  it.each([
    "release.apply",
    "release.finish",
    "release.revert",
    "configurationMaintenance.prepare",
  ])("prevents a data job from posing as %s", async (ownerKind) => {
    await expect(acquire(owner("data-manager"), ["osrm"], ownerKind)).rejects.toBeInstanceOf(
      LeaseRefused,
    );
    expect(store().list()).toEqual([]);
  });

  it("acquires for data-manager's own execution on registered targets only", async () => {
    expect(await acquire(owner("data-manager"), ["osrm"])).toMatchObject({ targets: ["osrm"] });
    await expect(acquire(owner("ops-agent"), ["redis"])).rejects.toBeInstanceOf(LeaseRefused);
    await expect(acquire(owner("host-cli"), ["redis"])).rejects.toBeInstanceOf(LeaseRefused);
    await expect(acquire(owner("data-manager"), ["unknown"])).rejects.toBeInstanceOf(LeaseRefused);
    expect(store().list()).toHaveLength(1);
  });

  it("only observes host contention and leaves the worker's later acquisition authoritative", async () => {
    const shared = store();
    const manager = dataManagerLeaseBackend(shared, () => ["osrm", "redis"]);
    await acquire(owner("data-manager"), ["redis"]);
    expect(manager.hostHoldsTarget?.(["redis"])).toBe(false);
    expect(manager.hostHoldsTarget?.(["osrm"])).toBe(false);
    // The host can still win after the scheduling check.
    await foreign(owner("host-cli"), "extension.remove", ["osrm"]);
    await expect(
      manager.acquire({ owner: owner("data-manager"), ownerKind: "clean-data", targets: ["osrm"] }),
    ).rejects.toBeInstanceOf(TargetBusyError);
    expect(manager.hostHoldsTarget?.(["osrm"])).toBe(true);
    await foreign(owner("host-cli"), "extension.remove", ["unknown"]);
    expect(manager.hostHoldsTarget?.(["unknown"])).toBe(false);
  });

  it("refuses a held target and names the holder, readable or not", async () => {
    const holder = owner("host-cli");
    await foreign(holder, "backup.create", ["osrm"]);
    await expect(acquire(owner("data-manager"), ["osrm"])).rejects.toMatchObject({
      target: "osrm",
      holder: { owner: holder, ownerKind: "backup.create", state: "held" },
    });
    const file = join(leaseStoreDirectory(root), "leases.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.leases[0].children = null;
    writeFileSync(file, JSON.stringify(raw));
    await expect(acquire(owner("data-manager"), ["osrm"])).rejects.toBeInstanceOf(TargetBusyError);
  });

  it("neither shows nor changes a lease of the agent or the host CLI", async () => {
    const agent = owner("ops-agent");
    const leaseId = await foreign(agent, "service.restart", ["redis"]);
    const before = readFileSync(join(leaseStoreDirectory(root), "leases.json"), "utf8");
    expect(await dataManager().read(leaseId)).toBeUndefined();
    await dataManager().release({ leaseId });
    expect(await dataManager().cancel({ leaseId, key: null })).toBeUndefined();
    await expect(
      dataManager().settle({ leaseId, key: null, settlement: settled(agent) }),
    ).rejects.toBeInstanceOf(LeaseRefused);
    expect(readFileSync(join(leaseStoreDirectory(root), "leases.json"), "utf8")).toBe(before);
  });

  it("shows another holder's lease on data-manager without letting data-manager change it", async () => {
    const host = owner("host-cli");
    const leaseId = await foreign(host, "control.rollback", ["data-manager", "redis"]);
    expect(await dataManager().read(leaseId)).toMatchObject({ leaseId, owner: host });
    await dataManager().release({ leaseId });
    expect(store().get(leaseId)).toMatchObject({ state: "held" });
  });

  it("settles and releases its own lease, after which the host takes the target", async () => {
    const execution = owner("data-manager");
    const lease = await acquire(execution, ["osrm"]);
    await expect(
      localLeaseBackend(store()).acquire({
        owner: owner("host-cli"),
        ownerKind: "backup.create",
        targets: ["osrm"],
      }),
    ).rejects.toBeInstanceOf(TargetBusyError);
    await dataManager().settle({
      leaseId: lease.leaseId,
      key: null,
      settlement: settled(execution),
    });
    await dataManager().release({ leaseId: lease.leaseId });
    expect(store().list()).toEqual([]);
  });
});

describe("the host CLI and data-manager contending for one store", () => {
  let fixtureRoot: string, fixture: string;
  beforeAll(async () => {
    const result = await build({
      entryPoints: [join(import.meta.dirname, "test-fixtures/lease-contention-process.ts")],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      target: "node24",
    });
    const output = result.outputFiles[0];
    if (!output) throw Error("Missing contention fixture bundle");
    fixtureRoot = mkdtempSync(join(tmpdir(), "omx-lease-contention-bundle-"));
    fixture = join(fixtureRoot, "contend.mjs");
    writeFileSync(fixture, output.text);
  });
  afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  function contend(role: "host-cli" | "data-manager", rounds: number) {
    const child = spawn(
      process.execPath,
      [
        fixture,
        JSON.stringify({ directory: leaseStoreDirectory(root), role, targets: ["motis"], rounds }),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "",
      err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    return new Promise<{ won: number[]; refusedBy: string[] }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(Error(err))));
    });
  }

  it("gives the target to one process at a time and names the other as holder", async () => {
    const rounds = 40;
    const [host, data] = await Promise.all([
      contend("host-cli", rounds),
      contend("data-manager", rounds),
    ]);
    // Every attempt either held the target alone or was refused by the other
    // process; no write was lost and nothing is left held.
    expect(host.won.length + host.refusedBy.length).toBe(rounds);
    expect(data.won.length + data.refusedBy.length).toBe(rounds);
    expect(new Set(host.refusedBy)).toEqual(new Set(host.refusedBy.length ? ["data-manager"] : []));
    expect(new Set(data.refusedBy)).toEqual(new Set(data.refusedBy.length ? ["host-cli"] : []));
    // Which process gets how many turns depends on scheduling, so only the sum is asserted.
    expect(host.won.length + data.won.length).toBeGreaterThan(0);
    expect(store().list()).toEqual([]);
  }, 60_000);
});
