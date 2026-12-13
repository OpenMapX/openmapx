import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { settleDataConfigurationFence } from "@openmapx/core/data-manager-sdk";
import type { ExecutionRef } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { registerControlCommands } from "../src/commands/control";
import { RestoreTestBusyError, withRestoreTestLock } from "../src/lib/backup-restore-test";
import { dockerCompose } from "../src/lib/docker";
import { recordStagedApply } from "../src/lib/host-apply-staging";
import { releaseDataAdmission } from "../src/lib/release-data-admission";

vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerCompose: vi.fn(),
}));
vi.mock("@openmapx/core/data-manager-sdk", async (original) => ({
  ...(await original<typeof import("@openmapx/core/data-manager-sdk")>()),
  settleDataConfigurationFence: vi.fn(),
}));

let root: string;
let infraDir: string;
let printed: string[];
let warned: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-control-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  printed = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(String(line));
  });
  warned = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    warned.push(String(line));
  });
  vi.mocked(settleDataConfigurationFence).mockReset();
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code}`);
  });
  vi.mocked(dockerCompose)
    .mockReset()
    .mockResolvedValue({
      exitCode: 0,
      stdout: "alpha running\n",
      stderr: "",
    } as Awaited<ReturnType<typeof dockerCompose>>);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerControlCommands(program);
  await expect(program.parseAsync(["node", "openmapx", "control", ...args])).rejects.toThrow(
    "exit:0",
  );
}
function owner(): ExecutionRef {
  return {
    executor: "host-cli",
    principal: "host-cli",
    executionId: randomUUID(),
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
}
const store = () =>
  control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" });
async function held(ownerKind = "service.stop") {
  const execution = owner();
  await control
    .localLeaseBackend(store())
    .acquire({ owner: execution, ownerKind, targets: ["alpha"] });
  return execution;
}
const auditLog = () =>
  readFileSync(join(control.leaseStoreDirectory(infraDir), "control-audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("openmapx control", () => {
  it("shows held leases with their owner and targets", async () => {
    const execution = await held();
    await run("status");
    const text = printed.join("\n");
    expect(text).toContain(execution.operationKey);
    expect(text).toContain("targets: alpha");
  });

  it("lists agent operations without a final outcome until an operator ends them", async () => {
    const journal = services.agentStatePaths(infraDir).journal;
    mkdirSync(join(journal, ".."), { recursive: true });
    const job = (operationKey: string, state: string, errorClass?: string) => ({
      operationKey,
      operation: { kind: "service.restart" },
      state,
      ...(errorClass ? { errorClass } : {}),
    });
    writeFileSync(
      journal,
      JSON.stringify({
        jobs: [
          job("opk1_running", "running"),
          job("opk1_unknown", "failed", "recovery_required"),
          job("opk1_finished", "succeeded"),
        ],
      }),
    );
    await run("status");
    let text = printed.join("\n");
    expect(text).toContain("Agent operations without a final outcome:");
    expect(text).toContain("service.restart opk1_running (running)");
    expect(text).toContain("service.restart opk1_unknown (recovery_required)");
    expect(text).not.toContain("opk1_finished");
    writeFileSync(
      join(control.leaseStoreDirectory(infraDir), "control-audit.jsonl"),
      `${JSON.stringify({ action: "resolve", operationKey: "opk1_unknown", as: "failed" })}\n`,
    );
    printed = [];
    await run("status");
    text = printed.join("\n");
    expect(text).toContain("opk1_running");
    expect(text).not.toContain("opk1_unknown");
  });

  it("leaves a data-manager job's lease to data-manager and points to clear", async () => {
    const execution = {
      ...owner(),
      executor: "data-manager" as const,
      principal: "data-manager" as const,
    };
    await control
      .localLeaseBackend(store())
      .acquire({ owner: execution, ownerKind: "download-fonts", targets: ["alpha"] });
    const program = new Command().exitOverride();
    registerControlCommands(program);
    await expect(
      program.parseAsync([
        "node",
        "openmapx",
        "control",
        "resolve",
        "--op",
        execution.operationKey,
        "--as",
        "failed",
      ]),
    ).rejects.toThrow(/Data-manager settles its own jobs.*control clear --op/);
    expect(store().list()).toHaveLength(1);
  });

  it("requires resolution of a host release before its lease can be dropped", async () => {
    const execution = await held("release.apply");
    const program = new Command().exitOverride();
    registerControlCommands(program);
    await expect(
      program.parseAsync(["node", "openmapx", "control", "clear", "--op", execution.operationKey]),
    ).rejects.toThrow("control resolve");
    expect(store().list()).toHaveLength(1);
  });

  it("withdraws an unpublished host release fence before manually releasing the lease", async () => {
    const execution = await held("release.apply");
    const updateId = randomUUID();
    const dataFence = {
      fromRevisionId: `cfg1_${"F".repeat(43)}`,
      manifestDigest: `sha256:${"f".repeat(64)}`,
    };
    recordStagedApply(infraDir, {
      dataFence,
      version: 1,
      updateId,
      attemptId: randomUUID(),
      mode: "apply",
      leaseId: control.rootLeaseId(execution),
      leaseChild: null,
      deadlineAt: new Date(execution.deadlineAt).toISOString(),
      launchedBy: "host-cli",
      launcherContainerId: null,
    });
    const settle = vi
      .spyOn(releaseDataAdmission, "settle")
      .mockRejectedValueOnce(Error("database unavailable"))
      .mockResolvedValue(undefined);
    const program = new Command().exitOverride();
    registerControlCommands(program);
    await expect(
      program.parseAsync([
        "node",
        "openmapx",
        "control",
        "resolve",
        "--op",
        execution.operationKey,
        "--as",
        "failed",
      ]),
    ).rejects.toThrow("database unavailable");
    expect(store().list()).toHaveLength(1);
    await run("resolve", "--op", execution.operationKey, "--as", "failed");
    expect(settle).toHaveBeenLastCalledWith({
      rootDir: root,
      updateId,
      owner: execution,
      ...dataFence,
      outcome: "unused",
    });
    expect(store().list()).toEqual([]);
  });

  it("clears the lease of an operation, prints what runs and audits it", async () => {
    const execution = await held();
    await run("clear", "--op", execution.operationKey);
    expect(store().list()).toEqual([]);
    expect(printed.join("\n")).toContain("alpha: running");
    expect(auditLog()).toMatchObject([
      { action: "clear", operationKey: execution.operationKey, lease: { targets: ["alpha"] } },
    ]);
  });

  it("resolves an operation's unknown outcome and releases its targets", async () => {
    const execution = await held("service.restart");
    await run("resolve", "--op", execution.operationKey, "--as", "failed");
    expect(store().list()).toEqual([]);
    expect(auditLog()).toMatchObject([
      { action: "resolve", operationKey: execution.operationKey, as: "failed" },
    ]);
  });

  it("clears a lock by its file name and records the holder it removed", async () => {
    const path = join(control.leaseStoreDirectory(infraDir), "leases.lock");
    mkdirSync(control.leaseStoreDirectory(infraDir), { recursive: true });
    const holder = {
      version: 1,
      purpose: "gone writer",
      pid: 1,
      startTime: null,
      bootId: null,
      pidNamespace: "elsewhere",
      containerId: null,
      acquiredAt: Date.now(),
      nonce: "d".repeat(32),
    };
    writeFileSync(path, JSON.stringify(holder));
    expect(services.readLockHolder(path)).toEqual(holder);
    await run("clear", "--lock", "leases.lock");
    expect(services.readLockHolder(path)).toBeUndefined();
    expect(auditLog()).toMatchObject([{ action: "clear-lock", lock: "leases.lock", holder }]);
  });

  it("knows every lock name a busy message prints", async () => {
    mkdirSync(control.leaseStoreDirectory(infraDir), { recursive: true });
    const receiptDir = join(root, "receipts");
    mkdirSync(receiptDir, { mode: 0o700 });
    const locks = [
      join(control.leaseStoreDirectory(infraDir), "leases.lock"),
      services.configurationWriterLockPath(infraDir),
      services.backupStoreLockPath(infraDir),
      join(receiptDir, ".update.json.lock"),
    ];
    for (const [index, path] of locks.entries()) {
      mkdirSync(join(path, ".."), { recursive: true });
      const named = index === 3 ? { name: path } : {};
      const busy = await services.withRecoverableLock(
        path,
        { purpose: "live writer", ...named },
        () =>
          services
            .withRecoverableLock(path, { purpose: "second", waitMs: 0, ...named }, () => "")
            .catch((error: Error) => error.message),
      );
      const name = String(busy).match(/control clear --lock ([^`]+)`/)?.[1];
      assert.isDefined(name);
      writeFileSync(path, "");
      writeFileSync(`${path}.reclaim`, "");
      await run("clear", "--lock", name);
      expect(services.readLockHolder(path)).toBeUndefined();
      await run("clear", "--lock", `${name}.reclaim`);
    }
    expect(auditLog()).toHaveLength(8);
  });

  it.each(["backup-restore-test", "backup-restore"])(
    "lists a stale restore-test lock held by %s for operator recovery",
    async (purpose) => {
      const path = join(infraDir, services.BACKUP_RESTORE_TEST_LOCK_FILE);
      mkdirSync(join(path, ".."), { recursive: true });
      // A host command stopped in another PID namespace. The CLI cannot prove it ended.
      const holder = {
        version: 1,
        purpose,
        pid: 1,
        startTime: null,
        bootId: null,
        pidNamespace: "elsewhere",
        containerId: null,
        acquiredAt: Date.now(),
        nonce: "e".repeat(32),
      };
      const containerId = "0123456789abcdef".repeat(4);
      writeFileSync(path, JSON.stringify({ ...holder, containerId }));
      await run("status");
      expect(printed.join("\n")).toContain(
        `Lock restore-test held by ${purpose} (pid 1 in container 0123456789ab, since ${new Date(holder.acquiredAt).toISOString()})`,
      );
      printed.length = 0;
      writeFileSync(path, JSON.stringify(holder));
      await run("status");
      expect(printed.join("\n")).toContain(`Lock restore-test held by ${purpose} (pid 1, since`);
      const busy = await withRestoreTestLock(infraDir, async () => "ran").catch(
        (error: Error) => error,
      );
      expect(busy).toBeInstanceOf(RestoreTestBusyError);
      expect((busy as Error).message).toContain("openmapx control status");
      expect((busy as Error).message).toContain(
        "https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains",
      );
      expect((busy as Error).message).not.toContain("control clear");
      expect(services.readLockHolder(path)).toEqual(holder);
      // Only the explicit operator command can clear a lock with an unverified holder.
      await run("clear", "--lock", "restore-test");
      expect(services.readLockHolder(path)).toBeUndefined();
      expect(auditLog()).toMatchObject([{ action: "clear-lock", lock: "restore-test", holder }]);
      await expect(withRestoreTestLock(infraDir, async () => "ran")).resolves.toBe("ran");
    },
  );

  it("warns that clearing a maintenance leaves its fence, which resolve then settles", async () => {
    const agent: ExecutionRef = {
      ...owner(),
      executor: "ops-agent",
      principal: "api",
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
    };
    const evidence = {
      maintenanceId: randomUUID(),
      candidateId: randomUUID(),
      planDigest: "c".repeat(64),
    };
    await store().update((leases) => {
      const lease = control.leaseRules.acquire(
        leases,
        { owner: agent, ownerKind: "configurationMaintenance.prepare", targets: ["alpha"] },
        Date.now(),
      );
      control.leaseRules.delegate(
        leases,
        {
          leaseId: lease.leaseId,
          child: {
            key: randomUUID(),
            parentKey: null,
            parent: agent,
            execution: { ...owner(), executor: "data-manager", principal: "data-manager" },
            kind: "configuration-maintenance.prepare",
            phase: "configuration-fence",
            recipient: "data-manager",
            targets: ["alpha"],
            evidence,
          },
        },
        Date.now(),
      );
    });
    await run("clear", "--op", agent.operationKey);
    expect(store().list()).toEqual([]);
    expect(warned.join("\n")).toContain(
      `fence of this maintenance stays prepared and keeps refusing data jobs until \`openmapx control resolve --op ${agent.operationKey}`,
    );
    await run("resolve", "--op", agent.operationKey, "--as", "failed");
    expect(vi.mocked(settleDataConfigurationFence)).toHaveBeenCalledWith(
      { ...evidence, outcome: "contained" },
      expect.not.objectContaining({ controlAssertion: expect.anything() }),
    );
    expect(auditLog().map((entry) => entry.action)).toEqual(["clear", "resolve"]);
  });
});
