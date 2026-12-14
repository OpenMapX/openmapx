import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { closeControlInstallation, openControlInstallation } from "@openmapx/core/build-artifacts";
import { createControlRootOperationKey, OpsClient } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, expect, it, vi } from "vitest";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { assertBackupPrunePreview } from "./backup-prune-runtime";
import { openOpsJobJournal } from "./journal";
import { productionBackupReads } from "./production-runtime";
import { buildOpsAgentServer } from "./server";

const removal = vi.hoisted(() => ({
  active: false,
  entered: () => {},
  held: Promise.resolve(),
  refusing: false,
}));
// Deletion goes through the directory's descriptor path, so the member that
// cannot be deleted is recognized by its name alone.
const REFUSED_MEMBER = "undeletable.bin";
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      if (removal.refusing && String(args[0]).endsWith(`/${REFUSED_MEMBER}`))
        throw Object.assign(Error("operation not permitted"), { code: "EPERM" });
      if (removal.active && String(args[0]).endsWith("/manifest.json")) {
        removal.active = false;
        removal.entered();
        await removal.held;
      }
      return actual.unlink(...args);
    },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  removal.refusing = false;
});

/** A production agent over an owned host whose store holds the given archives. */
async function pruningAgent(archives: Array<{ name: string; ageDays: number }>) {
  vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
  const host = await ownedServiceHost(),
    root = join(host.infraDir, "backups");
  for (const { name, ageDays } of archives) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        name,
        createdAt: new Date(Date.now() - ageDays * 86400000).toISOString(),
        scope: "instance",
        labels: {},
        services: [],
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(dir, "archive.tar.gz"), "synthetic prepared backup", { mode: 0o600 });
  }
  const tokenFile = join(host.root, "api-token");
  writeFileSync(tokenFile, host.token, { mode: 0o600 });
  const installation = openControlInstallation({
      infraDir: host.infraDir,
      role: "ops-agent",
      serviceIds: ["motis"],
    }),
    journal = await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal),
    app = buildOpsAgentServer({
      runtime: host.runtime,
      resourceClaimer: host.claimer,
      journal,
      controlInstallation: installation,
      tokens: { api: host.token, "data-manager": "d".repeat(43) },
    });
  const client = new OpsClient({
    baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }),
    tokenFile,
  });
  const previewAndPrune = async () => {
    const preview = await client.execute({ kind: "backup.prune.preview" });
    if (preview.execution !== "sync") throw Error("Preview must be synchronous");
    const deadline = Date.now() + 30000,
      submitted = await client.execute(
        { kind: "backup.prune", proof: preview.value.proof },
        {
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          execution: { requestedDeadlineAt: deadline },
        },
      );
    if (submitted.execution !== "async") throw Error("Prune must retain an execution");
    await vi.waitFor(
      async () =>
        expect(["succeeded", "failed"]).toContain(
          (await client.status("backup.prune", submitted.operationId)).state,
        ),
      { timeout: 10000 },
    );
    return client.status("backup.prune", submitted.operationId);
  };
  const close = async () => {
    await app.close();
    closeControlInstallation(installation);
    rmSync(host.cleanupRoot, { recursive: true, force: true });
  };
  return { host, root, previewAndPrune, close };
}

it("goes on past a backup it cannot delete, records it and fails naming it", async () => {
  const agent = await pruningAgent([
    { name: "a-refused", ageDays: 40 },
    { name: "b-expired", ageDays: 40 },
    { name: "c-fresh", ageDays: 2 },
  ]);
  try {
    writeFileSync(join(agent.root, "a-refused", REFUSED_MEMBER), "", { mode: 0o600 });
    removal.refusing = true;
    const status = await agent.previewAndPrune();
    expect(status.state).toBe("failed");
    expect(JSON.stringify(status)).toContain("Could not prune backup a-refused");
    expect(existsSync(join(agent.root, "a-refused"))).toBe(true);
    expect(existsSync(join(agent.root, "b-expired"))).toBe(false);
    expect(existsSync(join(agent.root, "c-fresh"))).toBe(true);
    expect(services.readBackupChecks(agent.host.infraDir).lastPrune).toMatchObject({
      ok: false,
      problems: ["a-refused"],
    });
  } finally {
    await agent.close();
  }
}, 60000);

it("cancels the read claims on the backups it deletes and leaves the others", async () => {
  const agent = await pruningAgent([
    { name: "old", ageDays: 40 },
    { name: "fresh", ageDays: 2 },
  ]);
  try {
    const { claims } = productionBackupReads(agent.host.runtime);
    const old = vi.fn();
    const fresh = vi.fn();
    claims.claim("old", "export", old);
    claims.claim("fresh", "restore-test", fresh);
    const status = await agent.previewAndPrune();
    expect(status.state).toBe("succeeded");
    expect(status.result).toMatchObject({ deleted: ["old"] });
    expect(old).toHaveBeenCalledWith("deletion");
    expect(fresh).not.toHaveBeenCalled();
    expect(claims.isClaimed("old")).toBe(false);
    expect(claims.isClaimed("fresh")).toBe(true);
  } finally {
    await agent.close();
  }
}, 60000);

it("keeps reporting an import leftover the scheduled prune has not removed", async () => {
  const agent = await pruningAgent([{ name: "old", ageDays: 40 }]);
  try {
    mkdirSync(join(agent.root, ".import-0123456789abcdef"), { mode: 0o700 });
    await services.updateBackupChecks(agent.host.infraDir, (record) => {
      record.lastPrune = {
        at: new Date().toISOString(),
        ok: false,
        problems: ["unlisted entry"],
      };
    });
    const status = await agent.previewAndPrune();
    expect(status.state).toBe("succeeded");
    expect(status.result).toMatchObject({ deleted: ["old"] });
    expect(existsSync(join(agent.root, ".import-0123456789abcdef"))).toBe(true);
    expect(services.readBackupChecks(agent.host.infraDir).lastPrune).toMatchObject({
      ok: false,
      problems: ["unlisted entry"],
    });
  } finally {
    await agent.close();
  }
}, 60000);
it.each([7, 30, 365])(
  "uses host retention %i while awaiting held deletion and preserving completed cancellation",
  async (retentionDays) => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", String(retentionDays));
    const host = await ownedServiceHost(),
      old = join(host.infraDir, "backups", "old");
    mkdirSync(old, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(old, "manifest.json"),
      JSON.stringify({
        name: "old",
        formatVersion: 1,
        createdAt: new Date(Date.now() - (retentionDays + 10) * 86400000).toISOString(),
        scope: "instance",
        labels: {},
        services: [],
      }),
      { mode: 0o600 },
    );
    const kept = ["legacy-kept", "stamped-kept"].map((name) => {
      const directory = join(host.infraDir, "backups", name),
        created = Date.now() - Math.min(retentionDays - 1, 40) * 86400000;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(directory, "manifest.json"),
        JSON.stringify({
          name,
          formatVersion: 1,
          createdAt: new Date(created).toISOString(),
          scope: "instance",
          labels: {},
          services: [],
          ...(name === "stamped-kept"
            ? { expiresAt: new Date(created + 365 * 86400000).toISOString() }
            : {}),
        }),
        { mode: 0o600 },
      );
      return directory;
    });
    const installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: ["motis"],
      }),
      journal = await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal),
      app = buildOpsAgentServer({
        runtime: host.runtime,
        journal,
        resourceClaimer: host.claimer,
        controlInstallation: installation,
        tokens: { api: host.token, "data-manager": "d".repeat(43) },
      });
    const tokenFile = join(host.root, "api-token");
    writeFileSync(tokenFile, host.token, { mode: 0o600 });
    const client = new OpsClient({
      baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }),
      tokenFile,
    });
    let release = () => {};
    const entered = new Promise<void>((resolve) => {
      removal.entered = resolve;
    });
    removal.held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const preview = await client.execute({ kind: "backup.prune.preview" });
      if (preview.execution !== "sync") throw Error("Preview missing");
      expect(preview.value).toMatchObject({
        retentionDays,
        policySource: "host",
        retainedCount: 2,
      });
      expect(preview.value.candidates.map((entry) => entry.backupId)).toEqual(["old"]);
      removal.active = true;
      const deadline = Date.now() + 30000,
        admitted = await client.execute(
          { kind: "backup.prune", proof: preview.value.proof },
          {
            operationKey: createControlRootOperationKey({
              notAfter: deadline,
              nonce: randomBytes(16),
            }),
            execution: { requestedDeadlineAt: deadline },
          },
        );
      if (admitted.execution !== "async") throw Error("Prune execution missing");
      await entered;
      const running = await client.status("backup.prune", admitted.operationId);
      await client.cancel(admitted.operationId, { fingerprint: running.fingerprint });
      const pending = await client.status("backup.prune", admitted.operationId);
      expect(pending.state).toBe("termination_pending");
      expect(
        journal.records().find((job) => job.operationId === admitted.operationId)?.terminalAt,
      ).toBeUndefined();
      expect(existsSync(old)).toBe(true);
      release();
      await vi.waitFor(
        async () => {
          const terminal = await client.status("backup.prune", admitted.operationId);
          expect(terminal.state).toBe("succeeded");
          expect(terminal.result).toMatchObject({ deleted: ["old"] });
        },
        { timeout: 10000 },
      );
      expect(existsSync(old)).toBe(false);
      for (const directory of kept) expect(existsSync(directory)).toBe(true);
    } finally {
      release();
      removal.active = false;
      await app.close();
      closeControlInstallation(installation);
      rmSync(host.cleanupRoot, { recursive: true, force: true });
    }
  },
  30000,
);
it("previews and prunes only the unchanged original eligible set through the production agent", async () => {
  vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
  const host = await ownedServiceHost(),
    root = join(host.infraDir, "backups");
  function archive(name: string, ageDays: number) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        name,
        createdAt: new Date(Date.now() - ageDays * 86400000).toISOString(),
        scope: "instance",
        labels: {},
        release: null,
        databaseMigration: null,
        services: [],
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(dir, "archive.tar.gz"), "synthetic prepared backup", { mode: 0o600 });
    return dir;
  }
  const old = archive("old", 40),
    fresh = archive("fresh", 2),
    original = readFileSync(join(old, "manifest.json")),
    tokenFile = join(host.root, "api-token");
  writeFileSync(tokenFile, host.token, { mode: 0o600 });
  const installation = openControlInstallation({
      infraDir: host.infraDir,
      role: "ops-agent",
      serviceIds: ["motis"],
    }),
    journal = await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal),
    app = buildOpsAgentServer({
      runtime: host.runtime,
      resourceClaimer: host.claimer,
      journal,
      controlInstallation: installation,
      tokens: { api: host.token, "data-manager": "d".repeat(43) },
    });
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 }),
    client = new OpsClient({ baseUrl, tokenFile });
  const preview = async () => {
    const result = await client.execute({ kind: "backup.prune.preview" });
    if (result.execution !== "sync") throw Error("Preview must be synchronous");
    return result.value;
  };
  const prune = async (proof: Awaited<ReturnType<typeof preview>>["proof"]) => {
    const deadline = Date.now() + 30000,
      submitted = await client.execute(
        { kind: "backup.prune", proof },
        {
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          execution: { requestedDeadlineAt: deadline },
        },
      );
    if (submitted.execution !== "async") throw Error("Prune must retain an execution");
    await vi.waitFor(
      async () =>
        expect(["succeeded", "failed"]).toContain(
          (await client.status("backup.prune", submitted.operationId)).state,
        ),
      { timeout: 10000 },
    );
    return client.status("backup.prune", submitted.operationId);
  };
  try {
    const initial = await preview();
    expect(() =>
      assertBackupPrunePreview(host.token, initial.proof, Date.parse(initial.proof.expiresAt)),
    ).toThrow();
    expect(initial.candidates.map((entry) => entry.backupId)).toEqual(["old"]);
    expect(readFileSync(join(old, "manifest.json"))).toEqual(original);
    const path = join(old, "manifest.json");
    writeFileSync(`${path}.new`, original, { mode: 0o600 });
    renameSync(`${path}.new`, path);
    expect((await prune(initial.proof)).state).toBe("failed");
    expect(existsSync(old)).toBe(true);
    const changed = await preview(),
      newcomer = archive("newcomer", 40);
    expect((await prune(changed.proof)).state).toBe("failed");
    expect(existsSync(newcomer)).toBe(true);
    const priorPolicy = await preview();
    vi.stubEnv("RETENTION_BACKUP_DAYS", "60");
    writeFileSync(join(host.infraDir, ".env"), "RETENTION_BACKUP_DAYS=60\n", { mode: 0o600 });
    await services.commitConfigurationGeneration({
      infraDir: host.infraDir,
      services: host.loaded,
      input: {
        ...services.readAppliedConfiguration(host.infraDir),
        domain: "example.test",
        selectedRoots: ["motis"],
      },
    });
    expect((await prune(priorPolicy.proof)).state).toBe("failed");
    expect(existsSync(old)).toBe(true);
    const current = await preview();
    expect(current).toMatchObject({ retentionDays: 60, policySource: "host" });
    expect((await prune({ ...current.proof, authenticator: "0".repeat(64) })).state).toBe("failed");
    const completed = await prune(current.proof);
    expect(completed.state).toBe("succeeded");
    expect(completed.result).toMatchObject({ deleted: ["newcomer", "old"], retainedCount: 1 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(newcomer)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(
      host.calls.some(
        (args) => args.includes("up") || args.includes("stop") || args.includes("pull"),
      ),
    ).toBe(false);
  } finally {
    await app.close();
    closeControlInstallation(installation);
    rmSync(host.cleanupRoot, { recursive: true, force: true });
  }
}, 60000);
it("prunes past entries it cannot trust, binds them into the proof and records the prune", async () => {
  vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
  const host = await ownedServiceHost(),
    root = join(host.infraDir, "backups");
  function archive(name: string, ageDays: number) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        name,
        createdAt: new Date(Date.now() - ageDays * 86400000).toISOString(),
        scope: "instance",
        labels: {},
        services: [],
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(dir, "archive.tar.gz"), "synthetic prepared backup", { mode: 0o600 });
    return dir;
  }
  const old = archive("old", 40),
    unsafe = archive("unsafe", 40),
    leftover = join(root, ".import-0123456789abcdef"),
    odd = join(root, "has space");
  chmodSync(join(unsafe, "archive.tar.gz"), 0o666);
  mkdirSync(leftover, { mode: 0o700 });
  mkdirSync(odd, { mode: 0o700 });
  writeFileSync(join(root, ".backup-store.lock.reclaim"), "", { mode: 0o600 });
  const tokenFile = join(host.root, "api-token");
  writeFileSync(tokenFile, host.token, { mode: 0o600 });
  const installation = openControlInstallation({
      infraDir: host.infraDir,
      role: "ops-agent",
      serviceIds: ["motis"],
    }),
    journal = await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal),
    app = buildOpsAgentServer({
      runtime: host.runtime,
      resourceClaimer: host.claimer,
      journal,
      controlInstallation: installation,
      tokens: { api: host.token, "data-manager": "d".repeat(43) },
    });
  const client = new OpsClient({
    baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }),
    tokenFile,
  });
  const preview = async () => {
    const result = await client.execute({ kind: "backup.prune.preview" });
    if (result.execution !== "sync") throw Error("Preview must be synchronous");
    return result.value;
  };
  const prune = async (proof: Awaited<ReturnType<typeof preview>>["proof"]) => {
    const deadline = Date.now() + 30000,
      submitted = await client.execute(
        { kind: "backup.prune", proof },
        {
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          execution: { requestedDeadlineAt: deadline },
        },
      );
    if (submitted.execution !== "async") throw Error("Prune must retain an execution");
    await vi.waitFor(
      async () =>
        expect(["succeeded", "failed"]).toContain(
          (await client.status("backup.prune", submitted.operationId)).state,
        ),
      { timeout: 10000 },
    );
    return client.status("backup.prune", submitted.operationId);
  };
  try {
    const stale = await preview();
    expect(stale.candidates.map((entry) => entry.backupId)).toEqual(["old"]);
    mkdirSync(join(root, "another odd"), { mode: 0o700 });
    expect((await prune(stale.proof)).state).toBe("failed");
    expect(services.readBackupChecks(host.infraDir).lastPrune).toBeNull();
    const current = await preview();
    const completed = await prune(current.proof);
    expect(completed.state).toBe("succeeded");
    expect(completed.result).toMatchObject({ deleted: ["old"] });
    expect(existsSync(old)).toBe(false);
    for (const kept of [unsafe, leftover, odd]) expect(existsSync(kept)).toBe(true);
    expect(services.readBackupChecks(host.infraDir).lastPrune).toMatchObject({
      ok: false,
      problems: ["unlisted entry", "unsafe"],
    });
  } finally {
    await app.close();
    closeControlInstallation(installation);
    rmSync(host.cleanupRoot, { recursive: true, force: true });
  }
}, 60000);
