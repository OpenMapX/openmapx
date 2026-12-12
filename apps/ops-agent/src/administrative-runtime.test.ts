import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import { type OpsOperation, parseOpsResult, type ServiceBatchResult } from "@openmapx/core/ops";
import { services as coreServices, services } from "@openmapx/core/server";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import { writeRecordedRepository } from "../../../packages/core/src/services/__tests__/__fixtures__/recorded-repository";
import { testExecution } from "./__fixtures__/execution";
import {
  createAdministrativeRuntime,
  createDefaultFixedCli,
  createDefaultReleaseEffects,
  type FixedCliRunner,
  inspectBackupAuthority,
  inspectDataTypeAuthority,
  inspectRegionAuthority,
  inspectReleaseAuthority,
  loadConfiguredResourceAuthority,
  readBackupLabels,
  removeRestoreTestLeftovers,
  runScheduledBackupRetention,
} from "./administrative-runtime";
import { classify } from "./admission";
import { BACKUP_DELETE_CLAIM_WAIT_MS, BackupClaims } from "./backup-claims";
import { hashDescriptorAnchoredFileAsync } from "./descriptor-file";
import { createUnavailableRuntime, dispatchOpsOperation, OpsExecutionFailure } from "./runtime";

// The descriptor-anchored readers need `/proc/self/fd`. Elsewhere each opened
// descriptor is linked into a temporary anchor directory under its path, so
// the same readers run. The hashing reader is observed: listing must not
// read file contents.
const descriptorAnchors = vi.hoisted((): string[] => []);
const beforeList = vi.hoisted(() => vi.fn<(components: readonly string[]) => void>());
vi.mock("./descriptor-file", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./descriptor-file")>();
  const { mkdtempSync: makeAnchor, symlinkSync } = await import("node:fs");
  const { tmpdir: temporaryDirectory } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const anchored = <O extends { descriptorAnchorRoot?: string; hooks?: object }>(
    root: string,
    components: readonly string[],
    options: O,
  ): O => {
    if (process.platform === "linux" || options.descriptorAnchorRoot) return options;
    const anchor = makeAnchor(joinPath(temporaryDirectory(), "openmapx-test-anchor-"));
    descriptorAnchors.push(anchor);
    const targets = [
      root,
      ...components.map((_component, index) => joinPath(root, ...components.slice(0, index + 1))),
    ];
    let opened = 0;
    const hooks = options.hooks as { descriptorOpened?(descriptor: number): void } | undefined;
    return {
      ...options,
      descriptorAnchorRoot: anchor,
      hooks: {
        ...hooks,
        descriptorOpened: (descriptor: number) => {
          const target = targets[opened];
          opened += 1;
          if (target !== undefined) symlinkSync(target, joinPath(anchor, String(descriptor)));
          hooks?.descriptorOpened?.(descriptor);
        },
      },
    };
  };
  return {
    ...actual,
    listDescriptorAnchoredDirectory: ((root, components, options) => {
      beforeList(components);
      return actual.listDescriptorAnchoredDirectory(
        root,
        components,
        anchored(root, components, options),
      );
    }) as typeof actual.listDescriptorAnchoredDirectory,
    readDescriptorAnchoredUtf8: ((root, components, options) =>
      actual.readDescriptorAnchoredUtf8(
        root,
        components,
        anchored(root, components, options),
      )) as typeof actual.readDescriptorAnchoredUtf8,
    hashDescriptorAnchoredFileAsync: vi.fn(((root, components, options) =>
      actual.hashDescriptorAnchoredFileAsync(
        root,
        components,
        anchored(root, components, options),
      )) as typeof actual.hashDescriptorAnchoredFileAsync),
  };
});

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "openmapx-admin-runtime-"));
  temporaryRoots.push(root);
  // As the CLI creates it, whatever the umask.
  mkdirSync(join(root, "infra", "docker", "backups"), { recursive: true, mode: 0o700 });
  return root;
}

/** The committed format 1 manifest every release must read. */
const FORMAT_ONE_FIXTURE = join(
  import.meta.dirname,
  "../../../packages/core/src/services/__tests__/fixtures/backup-manifest-format-1.json",
);

/**
 * Format 1 manifest JSON with the fields a test cares about; key fingerprints,
 * service versions, the longest expiry and no components unless given.
 */
function backupManifest(fields: Record<string, unknown>): string {
  return JSON.stringify({
    formatVersion: 1,
    instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
    ...(typeof fields.createdAt === "string"
      ? { expiresAt: coreServices.backupRetentionExpiry(fields.createdAt, 36500) }
      : {}),
    scope: "instance",
    labels: {},
    release: null,
    databaseMigration: null,
    keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
    services: [],
    components: [],
    ...fields,
  });
}

/** The size Docker reports for each release image, by image name. */
const imageSizes: Record<string, number> = {
  api: 100,
  web: 200,
  "data-manager": 300,
  "ops-agent": 400,
  "transitous-runner": 500,
};

/** Commits `release` as the applied configuration with `selected` as its services. */
async function commitWithServices(
  infraDir: string,
  release: services.ReleaseManifest,
  selected: readonly string[],
) {
  await coreServices.commitConfigurationGeneration({
    infraDir,
    services: selected.map((id) => ({
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        quality: "built-in" as const,
        container: { image: `example/${id}`, tag: "1" },
      },
      directory: `/trusted/services/${id}`,
      isBuiltIn: true,
      enabled: false,
    })),
    input: {
      domain: "localhost",
      selectedRoots: [...selected],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    release,
  });
}

function context(kind: string) {
  return {
    execution: testExecution(),
    signal: new AbortController().signal,
    emitLog: vi.fn(),
    checkpointServiceBatch: vi.fn(async (_result: ServiceBatchResult) => {}),
    claim: {
      fingerprint: "f".repeat(64),
      operation: { kind } as never,
      source: "registry" as const,
      capability: { revisionId: "registry-v1", values: {} },
    },
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    [...temporaryRoots.splice(0), ...descriptorAnchors.splice(0)].map((root) =>
      rm(root, { recursive: true }),
    ),
  );
});

describe("default fixed CLI live output", () => {
  it("streams live output and drains high-volume diagnostics with bounded framing", async () => {
    const root = temporaryRoot();
    const release = join(root, "release");
    const ready = join(root, "ready");
    writeFileSync(
      join(root, "cli.mjs"),
      `
      import { existsSync, writeFileSync } from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      console.log('phase-one');
      writeFileSync(${JSON.stringify(ready)}, 'ready');
      while (!existsSync(${JSON.stringify(release)})) await setTimeout(5);
      for (let i = 0; i < 2048; i++) {
        if (!process.stdout.write('x'.repeat(1024) + '\\n'))
          await new Promise(resolve => process.stdout.once('drain', resolve));
      }
      console.log('last-diagnostic');
    `,
      { mode: 0o644 },
    );
    const seen: string[] = [];
    const completion = createDefaultFixedCli(root, join(root, "agent.mjs"))([], {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: (_stream, message) => seen.push(message),
    });
    // Attach immediately: the volume regression may reject before the assertion.
    void completion.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 2000 });
      await vi.waitFor(() => expect(seen).toContain("phase-one"), { timeout: 2000 });
      writeFileSync(release, "go", { mode: 0o644 });
      await expect(completion).resolves.toBeUndefined();
      expect(seen).toContain("last-diagnostic");
    } finally {
      writeFileSync(release, "go", { mode: 0o644 });
      await completion.catch(() => undefined);
    }
  });
});

describe("scheduled backup retention", () => {
  const checksOf = (rootDir: string) =>
    coreServices.readBackupChecks(join(rootDir, "infra", "docker"));

  it("runs the fixed CLI prune with the applied retention under the store lock", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const rootDir = temporaryRoot();
    const lock = coreServices.backupStoreLockPath(join(rootDir, "infra", "docker"));
    const calls: Array<{ args: string[]; locked: boolean; storeLockHeld?: true }> = [];
    await expect(
      runScheduledBackupRetention(rootDir, async (args, options) => {
        calls.push({
          args: [...args],
          locked: existsSync(lock),
          storeLockHeld: options.storeLockHeld,
        });
      }),
    ).resolves.toBe("done");
    expect(calls).toEqual([
      {
        args: ["backup", "prune", "--retention-days", "30"],
        locked: true,
        storeLockHeld: true,
      },
    ]);
    expect(existsSync(lock)).toBe(false);
  });

  it("returns busy and records nothing when the store is locked, without writing to stderr", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const stderr = vi.spyOn(process.stderr, "write");
    const run = vi.fn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = coreServices.withBackupStoreLock(infraDir, async () => {
      locked();
      await held;
    });
    await acquired;
    try {
      await expect(runScheduledBackupRetention(rootDir, run, { lockWaitMs: 50 })).resolves.toBe(
        "busy",
      );
      expect(run).not.toHaveBeenCalled();
      expect(checksOf(rootDir).lastPrune).toBeNull();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      release();
      await holder;
      stderr.mockRestore();
    }
  });

  it("records a failed prune the CLI could not record", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const rootDir = temporaryRoot();
    await expect(
      runScheduledBackupRetention(rootDir, async () => {
        throw new Error("Contained process failed");
      }),
    ).resolves.toBe("done");
    expect(checksOf(rootDir).lastPrune).toMatchObject({ ok: false });
  });

  it("keeps the outcome the CLI recorded for this run", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    await runScheduledBackupRetention(rootDir, async () => {
      await coreServices.updateBackupChecks(infraDir, (record) => {
        record.lastPrune = { at: new Date().toISOString(), ok: false, problems: ["old1"] };
      });
      throw new Error("Contained process failed");
    });
    expect(checksOf(rootDir).lastPrune).toEqual(expect.objectContaining({ problems: ["old1"] }));
  });

  it("does not prune with an applied retention it cannot use, and records the failure", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "0");
    const rootDir = temporaryRoot();
    const run = vi.fn();
    await expect(runScheduledBackupRetention(rootDir, run)).resolves.toBe("done");
    expect(run).not.toHaveBeenCalled();
    expect(checksOf(rootDir).lastPrune).toMatchObject({ ok: false });
  });
});

describe("restore test leftovers at agent start", () => {
  it("removes them through the fixed CLI and never fails", async () => {
    const run = vi.fn(async () => {
      throw new OpsExecutionFailure("runtime", {});
    });
    await expect(removeRestoreTestLeftovers(run)).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledWith(["backup", "remove-test-leftovers"], expect.any(Object));
    const options = (run.mock.calls[0] as unknown[])[1] as { storeLockHeld?: true };
    expect(options.storeLockHeld).toBeUndefined();
  });
});

describe("backup read claims", () => {
  function writeManifest(rootDir: string, name: string, fields: Record<string, unknown>): void {
    const backup = join(rootDir, "infra", "docker", "backups", name);
    mkdirSync(backup, { mode: 0o700, recursive: true });
    writeFileSync(join(backup, "manifest.json"), backupManifest({ name, ...fields }), {
      mode: 0o600,
    });
  }

  it("lets a delete wait for a reader to finish, then deletes under the store lock", async () => {
    const rootDir = temporaryRoot();
    const lock = coreServices.backupStoreLockPath(join(rootDir, "infra", "docker"));
    const claims = new BackupClaims();
    const calls: Array<{ args: string[]; locked: boolean }> = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      backupClaims: claims,
      runFixedCli: async (args) => {
        calls.push({ args: [...args], locked: existsSync(lock) });
      },
    });
    const claim = claims.claim("b1", "export", () => {});
    let lockedWhileWaiting: boolean | undefined;
    setTimeout(() => {
      lockedWhileWaiting = existsSync(lock);
      claim.release();
    }, 20);
    await dispatchOpsOperation(
      runtime,
      { kind: "backup.delete", backupId: "b1" },
      context("backup.delete"),
    );
    expect(lockedWhileWaiting).toBe(false);
    expect(calls).toEqual([{ args: ["backup", "delete", "b1"], locked: true }]);
  });

  it("refuses a delete as busy when a reader holds the backup for a minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rootDir = temporaryRoot();
      const claims = new BackupClaims();
      const run = vi.fn();
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, { rootDir, backupClaims: claims, runFixedCli: run });
      claims.claim("b1", "export", () => {});
      const deleted = dispatchOpsOperation(
        runtime,
        { kind: "backup.delete", backupId: "b1" },
        context("backup.delete"),
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(BACKUP_DELETE_CLAIM_WAIT_MS + 1);
      const failure = await deleted;
      expect(failure).toBeInstanceOf(OpsExecutionFailure);
      expect((failure as OpsExecutionFailure).errorClass).toBe("busy");
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves claims alone while it creates a backup", async () => {
    const rootDir = temporaryRoot();
    const claims = new BackupClaims();
    const cancel = vi.fn();
    claims.claim("b1", "export", cancel);
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      backupClaims: claims,
      runFixedCli: async () => undefined,
    });
    await dispatchOpsOperation(
      runtime,
      { kind: "backup.create", backupId: "b2" },
      context("backup.create"),
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(claims.isClaimed("b1")).toBe(true);
  });

  // Restore revalidates the manifest through the descriptor-anchored reader.
  it.runIf(process.platform === "linux")(
    "cancels every claim before the restore's CLI starts",
    async () => {
      const rootDir = temporaryRoot();
      writeManifest(rootDir, "b1", { createdAt: "2026-08-23T18:00:00.000Z" });
      const claims = new BackupClaims();
      const cancel = vi.fn();
      claims.claim("b1", "restore-test", cancel);
      claims.claim("other", "export", cancel);
      let claimedAtStart: boolean | undefined;
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir,
        backupClaims: claims,
        runFixedCli: async () => {
          claimedAtStart = claims.isClaimed("b1") || claims.isClaimed("other");
        },
      });
      await dispatchOpsOperation(
        runtime,
        { kind: "backup.restore", backupId: "b1" },
        context("backup.restore"),
      );
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenCalledWith("restore");
      expect(claimedAtStart).toBe(false);
    },
  );

  it("cancels the claims on the backups the scheduled prune deletes before it starts", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const rootDir = temporaryRoot();
    writeManifest(rootDir, "old", {
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-31T00:00:00.000Z",
    });
    writeManifest(rootDir, "new", {
      createdAt: new Date().toISOString().replace(/\.\d+Z$/, ".000Z"),
    });
    const claims = new BackupClaims();
    const old = vi.fn();
    const kept = vi.fn();
    claims.claim("old", "export", old);
    claims.claim("new", "export", kept);
    let oldClaimedAtStart: boolean | undefined;
    await expect(
      runScheduledBackupRetention(
        rootDir,
        async () => {
          oldClaimedAtStart = claims.isClaimed("old");
        },
        { claims },
      ),
    ).resolves.toBe("done");
    expect(old).toHaveBeenCalledWith("deletion");
    expect(kept).not.toHaveBeenCalled();
    expect(oldClaimedAtStart).toBe(false);
  });
});

describe("administrative backup runtime", () => {
  it("maps typed backup effects to exact fixed CLI argv without a path or general runner", async () => {
    const rootDir = temporaryRoot();
    // Restore revalidates the exact manifest bytes before dispatch, so the
    // backup must really exist and declare the requested services.
    const backup = join(rootDir, "infra", "docker", "backups", "nightly-20260823");
    mkdirSync(backup, { mode: 0o700, recursive: true });
    writeFileSync(
      join(backup, "manifest.json"),
      backupManifest({
        name: "nightly-20260823",
        createdAt: "2026-08-23T18:00:00.000Z",
        services: [
          { id: "postgis", version: "1.0.0" },
          { id: "redis", version: "1.0.0" },
        ],
      }),
      { mode: 0o600 },
    );
    const calls: string[][] = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      runFixedCli: async (args, options) => {
        calls.push([...args]);
        options.emitLog("stdout", "bounded progress");
      },
    });

    await dispatchOpsOperation(
      runtime,
      { kind: "backup.create", backupId: "nightly-20260823" },
      context("backup.create"),
    );
    // Restore revalidates the manifest through the descriptor-anchored reader,
    // which needs `/proc/self/fd`. Its authority gate already required Linux.
    if (process.platform === "linux") {
      await dispatchOpsOperation(
        runtime,
        {
          kind: "backup.restore",
          backupId: "nightly-20260823",
          serviceIds: ["postgis", "redis"],
          stopRunning: true,
        },
        context("backup.restore"),
      );
    }
    await dispatchOpsOperation(
      runtime,
      { kind: "backup.delete", backupId: "nightly-20260823" },
      context("backup.delete"),
    );

    expect(calls).toEqual([
      ["backup", "create", "--name", "nightly-20260823"],
      ...(process.platform === "linux"
        ? [
            [
              "backup",
              "restore",
              "nightly-20260823",
              "--services",
              "postgis",
              "redis",
              "--stop-running",
            ],
          ]
        : []),
      ["backup", "delete", "nightly-20260823"],
    ]);
  });

  it("says it holds the store lock only for calls made under the agent's store lock", async () => {
    const rootDir = temporaryRoot();
    const lock = coreServices.backupStoreLockPath(join(rootDir, "infra", "docker"));
    const backup = join(rootDir, "infra", "docker", "backups", "b1");
    mkdirSync(backup, { mode: 0o700, recursive: true });
    writeFileSync(
      join(backup, "manifest.json"),
      backupManifest({
        name: "b1",
        createdAt: "2026-08-23T18:00:00.000Z",
        services: [{ id: "postgis", version: "1.0.0" }],
      }),
      { mode: 0o600 },
    );
    const calls: Array<{ command: string; locked: boolean; storeLockHeld?: true }> = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      runFixedCli: async (args, options) => {
        calls.push({
          command: args.slice(0, 2).join(" "),
          locked: existsSync(lock),
          storeLockHeld: options.storeLockHeld,
        });
      },
    });

    await dispatchOpsOperation(
      runtime,
      { kind: "backup.create", backupId: "b2" },
      context("backup.create"),
    );
    if (process.platform === "linux")
      await dispatchOpsOperation(
        runtime,
        { kind: "backup.restore", backupId: "b1" },
        context("backup.restore"),
      );
    await dispatchOpsOperation(
      runtime,
      { kind: "backup.delete", backupId: "b1" },
      context("backup.delete"),
    );
    await dispatchOpsOperation(runtime, { kind: "data.link" }, context("data.link"));

    expect(calls).toEqual([
      { command: "backup create", locked: true, storeLockHeld: true },
      ...(process.platform === "linux"
        ? [{ command: "backup restore", locked: true, storeLockHeld: true }]
        : []),
      { command: "backup delete", locked: true, storeLockHeld: true },
      { command: "data link", locked: false, storeLockHeld: undefined },
    ]);
  });

  it("passes scope and labels to the fixed CLI", async () => {
    const rootDir = temporaryRoot();
    const fixedCli = vi.fn(async () => {});
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      runFixedCli: fixedCli,
    });

    await dispatchOpsOperation(
      runtime,
      {
        kind: "backup.create",
        backupId: "pre-update-1",
        scope: { serviceIds: ["postgis"] },
        labels: { "openmapx.purpose": "pre-update" },
      },
      context("backup.create"),
    );

    expect(fixedCli).toHaveBeenCalledWith(
      [
        "backup",
        "create",
        "--name",
        "pre-update-1",
        "--services",
        "postgis",
        "--labels-json",
        '{"openmapx.purpose":"pre-update"}',
      ],
      expect.anything(),
    );
  });

  it.runIf(process.platform === "linux")(
    "passes --leave-stopped to the fixed CLI when backup.restore sets leaveStopped",
    async () => {
      const rootDir = temporaryRoot();
      const backup = join(rootDir, "infra", "docker", "backups", "pre-update-1");
      mkdirSync(backup, { mode: 0o700, recursive: true });
      writeFileSync(
        join(backup, "manifest.json"),
        backupManifest({
          name: "pre-update-1",
          createdAt: "2026-08-23T18:00:00.000Z",
          scope: "services",
          labels: { "openmapx.purpose": "pre-update" },
          services: [{ id: "postgis", version: "1.0.0" }],
        }),
        { mode: 0o600 },
      );
      const fixedCli = vi.fn(async () => {});
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir,
        runFixedCli: fixedCli,
      });

      await dispatchOpsOperation(
        runtime,
        {
          kind: "backup.restore",
          backupId: "pre-update-1",
          serviceIds: ["postgis"],
          stopRunning: true,
          leaveStopped: true,
        },
        context("backup.restore"),
      );

      expect(fixedCli).toHaveBeenCalledWith(
        [
          "backup",
          "restore",
          "pre-update-1",
          "--services",
          "postgis",
          "--stop-running",
          "--leave-stopped",
        ],
        expect.anything(),
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "lists backups in a checkout whose own directories a umask of 002 left group-writable",
    async () => {
      const rootDir = temporaryRoot();
      const backups = join(rootDir, "infra", "docker", "backups");
      // Rendering creates the backups directory owner-only; git created the rest.
      chmodSync(backups, 0o700);
      for (const path of [rootDir, join(rootDir, "infra"), join(rootDir, "infra", "docker")]) {
        chmodSync(path, 0o775);
      }
      const backup = join(backups, "nightly-20260823");
      mkdirSync(backup, { mode: 0o700 });
      writeFileSync(
        join(backup, "manifest.json"),
        backupManifest({ name: "nightly-20260823", createdAt: "2026-08-23T18:00:00.000Z" }),
        { mode: 0o600 },
      );
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, { rootDir, runFixedCli: async () => undefined });
      await expect(
        dispatchOpsOperation(runtime, { kind: "backup.list" }, context("backup.list")),
      ).resolves.toMatchObject({
        backups: [expect.objectContaining({ backupId: "nightly-20260823", serviceCount: 0 })],
        warningCount: 0,
      });
      // A backups directory others can write is still refused.
      chmodSync(backups, 0o777);
      const refused = (await dispatchOpsOperation(
        runtime,
        { kind: "backup.list" },
        context("backup.list"),
      ).catch((error: Error) => error)) as { backups?: unknown[] } | Error;
      expect(refused instanceof Error || (refused.backups ?? []).length === 0).toBe(true);
    },
  );

  it.runIf(process.platform === "linux")(
    "loads a bounded agent-owned inventory in name order and never returns a host path",
    async () => {
      const rootDir = temporaryRoot();
      const valid = join(rootDir, "infra", "docker", "backups", "nightly-20260823");
      mkdirSync(valid, { mode: 0o700 });
      writeFileSync(
        join(valid, "manifest.json"),
        backupManifest({
          name: "nightly-20260823",
          createdAt: "2026-08-23T18:00:00.000Z",
          release: { release: "2026.11.0", manifestDigest: "b".repeat(64), ociDigest: null },
          databaseMigration: { tag: "0001_database_objects", when: 1795494877369 },
          services: [{ id: "postgis", version: "1.0.0" }],
          components: [
            {
              kind: "database",
              service: "postgis",
              volume: "db",
              file: "postgis__db.dump",
              sizeBytes: 42,
              sha256: "a".repeat(64),
              postgresUser: "postgres",
              postgresDb: "openmapx",
            },
            {
              kind: "search-index",
              file: "search-index.bin",
              sizeBytes: 8,
              sha256: "c".repeat(64),
            },
          ],
        }),
        { mode: 0o600 },
      );
      const older = join(rootDir, "infra", "docker", "backups", "nightly-20260822");
      mkdirSync(older, { mode: 0o700 });
      writeFileSync(
        join(older, "manifest.json"),
        backupManifest({
          name: "nightly-20260822",
          createdAt: "2026-08-22T18:00:00.000Z",
          // A migration neither the release nor the journal names keeps only its time.
          databaseMigration: { tag: null, when: 1795494877369 },
        }),
        { mode: 0o600 },
      );
      const corrupt = join(rootDir, "infra", "docker", "backups", "corrupt-entry");
      mkdirSync(corrupt, { mode: 0o700 });

      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir,
        runFixedCli: async () => undefined,
      });
      const result = await dispatchOpsOperation(
        runtime,
        { kind: "backup.list" },
        context("backup.list"),
      );
      expect(result).toMatchObject({
        backups: [
          expect.objectContaining({
            backupId: "corrupt-entry",
            corrupt: true,
            corruptReason: "missing_manifest",
          }),
          expect.objectContaining({
            backupId: "nightly-20260822",
            release: null,
            serviceCount: 0,
            volumeCount: 0,
            totalBytes: 0,
          }),
          expect.objectContaining({
            backupId: "nightly-20260823",
            release: "2026.11.0",
            components: [
              {
                kind: "database",
                serviceId: "postgis",
                volumeId: "db",
                sizeBytes: 42,
                sha256: "a".repeat(64),
              },
              { kind: "search-index", sizeBytes: 8, sha256: "c".repeat(64) },
            ],
            restorable: false,
            // Its files were never written.
            corrupt: true,
            corruptReason: "missing_file",
            serviceCount: 1,
            volumeCount: 1,
            totalBytes: 50,
          }),
        ],
        nextCursor: null,
        // Each corrupt backup says so itself; the count is of entries that are no backup.
        warningCount: 0,
      });
      expect(JSON.stringify(result)).not.toContain(rootDir);
    },
  );

  it.runIf(process.platform === "linux")(
    "authorizes create only for an absent ID and restore/delete only for a valid present ID",
    async () => {
      const rootDir = temporaryRoot();
      const backup = join(rootDir, "infra", "docker", "backups", "present");
      mkdirSync(backup, { mode: 0o700 });
      writeFileSync(
        join(backup, "manifest.json"),
        backupManifest({ name: "present", createdAt: "2026-08-23T18:00:00.000Z" }),
        { mode: 0o600 },
      );

      await expect(inspectBackupAuthority(rootDir, "backup.create", "fresh")).resolves.toBe(true);
      await expect(inspectBackupAuthority(rootDir, "backup.create", "present")).resolves.toBe(
        false,
      );
      await expect(inspectBackupAuthority(rootDir, "backup.restore", "present")).resolves.toBe(
        true,
      );
      await expect(inspectBackupAuthority(rootDir, "backup.delete", "present")).resolves.toBe(true);
      await expect(inspectBackupAuthority(rootDir, "backup.restore", "fresh")).resolves.toBe(false);
      await expect(inspectBackupAuthority(rootDir, "backup.export.open", "present")).resolves.toBe(
        true,
      );
      await expect(inspectBackupAuthority(rootDir, "backup.export.open", "fresh")).resolves.toBe(
        false,
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "flags omitted and unknown backup formats as invalid inventory",
    async () => {
      const rootDir = temporaryRoot();
      for (const [backupId, formatVersion] of [
        ["omitted", undefined],
        ["zero", 0],
        ["unknown", 2],
      ] as const) {
        const backup = join(rootDir, "infra", "docker", "backups", backupId);
        mkdirSync(backup, { mode: 0o700 });
        writeFileSync(
          join(backup, "manifest.json"),
          backupManifest({
            formatVersion,
            name: backupId,
            createdAt: "2026-08-23T18:00:00.000Z",
          }),
          { mode: 0o600 },
        );
      }
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir,
        runFixedCli: async () => undefined,
      });

      const result = await dispatchOpsOperation(
        runtime,
        { kind: "backup.list" },
        context("backup.list"),
      );

      expect(result.warningCount).toBe(0);
      expect(result.backups).toEqual(
        expect.arrayContaining(
          ["omitted", "zero", "unknown"].map((backupId) =>
            expect.objectContaining({ backupId, corrupt: true, corruptReason: "invalid_manifest" }),
          ),
        ),
      );
    },
  );

  describe("a store with two instance backups", () => {
    const DUMP = "postgis__openmapx-pgdata.dump";
    const ARCHIVE = "traefik__openmapx-traefik-acme.tar.gz";

    function writeBackup(rootDir: string, name: string, createdAt: string): void {
      const directory = join(rootDir, "infra", "docker", "backups", name);
      mkdirSync(directory, { mode: 0o700 });
      const component = (file: string, contents: string) => {
        writeFileSync(join(directory, file), contents, { mode: 0o400 });
        return {
          file,
          sizeBytes: Buffer.byteLength(contents),
          sha256: createHash("sha256").update(contents).digest("hex"),
        };
      };
      writeFileSync(
        join(directory, "manifest.json"),
        backupManifest({
          name,
          createdAt,
          labels: { "openmapx.purpose": "scheduled" },
          services: [
            { id: "postgis", version: "1.0.0" },
            { id: "traefik", version: "1.0.0" },
          ],
          components: [
            {
              kind: "database",
              service: "postgis",
              volume: "openmapx-pgdata",
              ...component(DUMP, `dump of ${name}`),
              postgresUser: "postgres",
              postgresDb: "openmapx",
            },
            {
              kind: "volume",
              service: "traefik",
              volume: "openmapx-traefik-acme",
              resolvedName: "openmapx_openmapx-traefik-acme",
              ...component(ARCHIVE, `archive of ${name}`),
            },
          ],
        }),
        { mode: 0o400 },
      );
    }

    function manifestOf(rootDir: string, name: string): coreServices.BackupManifest {
      return coreServices.parseBackupManifest(
        JSON.parse(
          readFileSync(join(rootDir, "infra", "docker", "backups", name, "manifest.json"), "utf8"),
        ),
        name,
      );
    }

    /** b1 (newer, its integrity recorded) and b2, with an instance id and a 30-day retention. */
    async function store(
      runtimeOptions: Omit<Parameters<typeof createAdministrativeRuntime>[1], "rootDir"> = {},
    ) {
      vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
      const rootDir = temporaryRoot();
      const infraDir = join(rootDir, "infra", "docker");
      const backupsRoot = join(infraDir, "backups");
      writeBackup(rootDir, "b1", "2026-12-02T04:23:00.000Z");
      writeBackup(rootDir, "b2", "2026-12-01T04:23:00.000Z");
      coreServices.ensureInstanceId(infraDir);
      await coreServices.updateBackupChecks(infraDir, (record) => {
        record.backups.b1 = {
          components: coreServices.componentDigests(manifestOf(rootDir, "b1")),
          integrity: { at: "2026-12-02T04:30:00.000Z", ok: true },
          restoreTest: null,
        };
      });
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir,
        runFixedCli: async () => undefined,
        ...runtimeOptions,
      });
      const list = (page: { cursor?: string; limit?: number } = {}) =>
        dispatchOpsOperation(runtime, { kind: "backup.list", ...page }, context("backup.list"));
      const digest = (id: string) =>
        coreServices.backupManifestWithoutExpirySha256(
          JSON.parse(readFileSync(join(backupsRoot, id, "manifest.json"), "utf8")),
        );
      const verify = (
        backupId: string,
        level: "integrity" | "restore" = "integrity",
        signal = new AbortController().signal,
        selected = digest(backupId),
      ) =>
        dispatchOpsOperation(
          runtime,
          {
            kind: "backup.verify",
            backupId,
            level,
            ...(level === "restore" ? { manifestWithoutExpirySha256: selected } : {}),
          },
          { ...context("backup.verify"), signal },
        );
      return { rootDir, infraDir, backupsRoot, list, verify, digest };
    }

    it.runIf(process.platform === "linux")("classifies imports after configuration", async () => {
      const { list, infraDir, backupsRoot } = await store();
      const secrets = join(infraDir, "secrets");
      mkdirSync(secrets, { recursive: true });
      const path = join(backupsRoot, "b1", "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.instanceId = coreServices.readInstanceId(infraDir);
      manifest.keys.secretsKey = createHash("sha256").update("first").digest("hex");
      manifest.keys.erasureJournalKey = createHash("sha256").update("second").digest("hex");
      chmodSync(path, 0o600);
      writeFileSync(path, JSON.stringify(manifest));
      await expect(list()).resolves.toMatchObject({
        backups: [{ foreign: false, incompatibleKeys: true }, { foreign: true }],
      });
      writeFileSync(join(secrets, "secrets-key"), "first");
      writeFileSync(join(secrets, "erasure-journal-key"), "second");
      await expect(list()).resolves.toMatchObject({
        backups: [{ foreign: false, incompatibleKeys: false }, { foreign: true }],
      });
    });

    it.runIf(process.platform === "linux")("lists without reading file contents", async () => {
      const { list } = await store();
      vi.mocked(hashDescriptorAnchoredFileAsync).mockClear();
      const result = await list();
      expect(result.backups.map((backup) => backup.backupId)).toEqual(["b1", "b2"]);
      expect(hashDescriptorAnchoredFileAsync).not.toHaveBeenCalled();
      expect(parseOpsResult("backup.list", result)).toEqual(result);
    });

    it.runIf(process.platform === "linux")(
      "lists while the backup-store lock is held",
      async () => {
        const { rootDir, backupsRoot, list } = await store();
        writeFileSync(join(backupsRoot, ".backup-store.lock"), "{}", { mode: 0o600 });
        writeFileSync(join(backupsRoot, ".backup-store.lock.reclaim"), "", { mode: 0o600 });
        await expect(list()).resolves.toMatchObject({
          backups: [{ backupId: "b1" }, { backupId: "b2" }],
          warningCount: 0,
          importLeftovers: [],
        });
        await expect(inspectBackupAuthority(rootDir, "backup.create", "b3")).resolves.toBe(true);
        await expect(inspectBackupAuthority(rootDir, "backup.create", "b1")).resolves.toBe(false);
        await expect(inspectBackupAuthority(rootDir, "backup.verify", "b1")).resolves.toBe(true);
      },
    );

    it.runIf(process.platform === "linux")(
      "lists an import leftover instead of failing and counts an odd name",
      async () => {
        const { backupsRoot, list } = await store();
        mkdirSync(join(backupsRoot, ".import-0123456789abcdef"), { mode: 0o700 });
        mkdirSync(join(backupsRoot, "has space"), { mode: 0o700 });
        await expect(list()).resolves.toMatchObject({
          backups: [{ backupId: "b1" }, { backupId: "b2" }],
          importLeftovers: [".import-0123456789abcdef"],
          warningCount: 1,
        });
      },
    );

    it.runIf(process.platform === "linux")(
      "reports a backup whose file is missing as corrupt and lists the rest",
      async () => {
        const { backupsRoot, list } = await store();
        rmSync(join(backupsRoot, "b1", DUMP));
        const { backups, warningCount } = await list();
        expect(backups.find((backup) => backup.backupId === "b1")).toMatchObject({
          corrupt: true,
          corruptReason: "missing_file",
          scope: "instance",
        });
        expect(backups.find((backup) => backup.backupId === "b2")?.corrupt).toBeUndefined();
        expect(warningCount).toBe(0);
      },
    );

    it.runIf(process.platform === "linux")(
      "reports a backup whose file has another size as corrupt",
      async () => {
        const { backupsRoot, list } = await store();
        chmodSync(join(backupsRoot, "b2", ARCHIVE), 0o600);
        writeFileSync(join(backupsRoot, "b2", ARCHIVE), "a longer archive than recorded");
        const { backups } = await list();
        expect(backups.find((backup) => backup.backupId === "b2")).toMatchObject({
          corrupt: true,
          corruptReason: "missing_file",
        });
      },
    );

    it.runIf(process.platform === "linux")(
      "reports labels, scope, recorded checks, retention and the instance id",
      async () => {
        const { list } = await store();
        const { backups, retentionDays, recipients, instanceId, lastPrune, verifying } =
          await list();
        expect(backups[0]).toMatchObject({
          backupId: "b1",
          scope: "instance",
          labels: { "openmapx.purpose": "scheduled" },
          manifestWithoutExpirySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          checks: { integrity: { at: "2026-12-02T04:30:00.000Z", ok: true }, restoreTest: null },
          // This dump and volume alone do not form a finished instance.
          restorable: false,
          extensions: [],
        });
        expect(backups[1]).toMatchObject({
          backupId: "b2",
          checks: { integrity: null, restoreTest: null },
        });
        expect(retentionDays).toBe(30);
        expect(recipients).toEqual([]);
        expect(instanceId).toMatch(/^[0-9a-f-]{36}$/);
        expect(lastPrune).toBeNull();
        expect(verifying).toBe(false);
      },
    );

    it.runIf(process.platform === "linux")(
      "reports the last prune with its times to the millisecond",
      async () => {
        const { infraDir, list } = await store();
        await coreServices.updateBackupChecks(infraDir, (record) => {
          record.lastPrune = { at: "2026-12-02T05:00:00.123456Z", ok: false, problems: ["b2"] };
        });
        await expect(list()).resolves.toMatchObject({
          lastPrune: { at: "2026-12-02T05:00:00.123Z", ok: false, problems: ["b2"] },
        });
      },
    );

    it.runIf(process.platform === "linux")(
      "verifies integrity on demand under a read claim, not the store lock, and records the result",
      async () => {
        const claims = new BackupClaims();
        const { rootDir, infraDir, verify } = await store({ backupClaims: claims });
        const lock = coreServices.backupStoreLockPath(infraDir);
        const duringHash: Array<{ locked: boolean; claimed: boolean }> = [];
        const hash = vi.mocked(hashDescriptorAnchoredFileAsync);
        const original = hash.getMockImplementation();
        assert(original);
        hash.mockImplementation(async (...args) => {
          duringHash.push({ locked: existsSync(lock), claimed: claims.isClaimed("b2") });
          return original(...args);
        });
        try {
          const result = await verify("b2");
          expect(result).toEqual({ integrity: { at: expect.any(String), ok: true } });
          expect(parseOpsResult("backup.verify", result)).toEqual(result);
          expect(duringHash).toEqual([
            { locked: false, claimed: true },
            { locked: false, claimed: true },
          ]);
          expect(claims.isClaimed("b2")).toBe(false);
          const recorded = coreServices.readBackupChecks(infraDir).backups.b2;
          expect(recorded).toEqual({
            components: coreServices.componentDigests(manifestOf(rootDir, "b2")),
            integrity: result.integrity,
            restoreTest: null,
          });
        } finally {
          hash.mockImplementation(original);
        }
      },
    );

    it.runIf(process.platform === "linux")(
      "records a failed verification of a changed file and keeps the other checks",
      async () => {
        const { infraDir, backupsRoot, verify, list } = await store();
        const archive = join(backupsRoot, "b1", ARCHIVE);
        const bytes = readFileSync(archive);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        chmodSync(archive, 0o600);
        writeFileSync(archive, bytes);
        chmodSync(archive, 0o400);
        await expect(verify("b1")).resolves.toMatchObject({ integrity: { ok: false } });
        expect(coreServices.readBackupChecks(infraDir).backups.b1?.integrity?.ok).toBe(false);
        expect((await list()).backups[0]).toMatchObject({
          backupId: "b1",
          checks: { integrity: { ok: false } },
        });
      },
    );

    it.runIf(process.platform === "linux")(
      "fails the integrity of a recovery kit that does not read as a kit",
      async () => {
        const { rootDir, infraDir, backupsRoot, verify } = await store();
        const directory = join(backupsRoot, "b2");
        const kit = "not a tar archive";
        writeFileSync(join(directory, "recovery-kit.tar"), kit, { mode: 0o400 });
        const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
        manifest.components.push({
          kind: "recovery-kit",
          file: "recovery-kit.tar",
          sizeBytes: Buffer.byteLength(kit),
          sha256: createHash("sha256").update(kit).digest("hex"),
          journal: { coverageStartedAt: "2026-10-01T00:00:00.000Z", requests: 0 },
        });
        chmodSync(join(directory, "manifest.json"), 0o600);
        writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
        expect(manifestOf(rootDir, "b2").components).toHaveLength(3);
        await expect(verify("b2")).resolves.toMatchObject({ integrity: { ok: false } });
        expect(coreServices.readBackupChecks(infraDir).backups.b2?.integrity?.ok).toBe(false);
      },
    );

    /** Holds every hash until `release`, so a test can act while integrity is checked. */
    function holdHashing() {
      const hash = vi.mocked(hashDescriptorAnchoredFileAsync);
      const original = hash.getMockImplementation();
      assert(original);
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = () => {};
      const hashing = new Promise<void>((resolve) => {
        started = resolve;
      });
      hash.mockImplementation(async (root, components, options) => {
        started();
        await Promise.race([
          released,
          new Promise((_resolve, reject) =>
            options.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
              once: true,
            }),
          ),
        ]);
        return original(root, components, options);
      });
      return { hashing, release, restore: () => hash.mockImplementation(original) };
    }

    it("ends an integrity verification as busy when a restore cancels its read claim", async () => {
      const claims = new BackupClaims();
      const { verify } = await store({ backupClaims: claims });
      const held = holdHashing();
      try {
        const pending = verify("b2").catch((error: unknown) => error);
        await held.hashing;
        claims.cancel("all", "restore");
        const failure = await pending;
        expect(failure).toBeInstanceOf(OpsExecutionFailure);
        expect((failure as OpsExecutionFailure).errorClass).toBe("busy");
      } finally {
        held.restore();
      }
    });

    /** A fixed CLI that records a restore test of `name` the way the CLI does. */
    function recordingCli(infraDir: string, rootDir: string, ok = true) {
      const calls: Array<{ args: string[]; signal: AbortSignal; killGraceMs?: number }> = [];
      const run = vi.fn(async (args: readonly string[], options: Parameters<FixedCliRunner>[1]) => {
        calls.push({
          args: [...args],
          signal: options.signal,
          ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
        });
        const name = args[2] as string;
        const at = new Date().toISOString();
        await coreServices.updateBackupChecks(infraDir, (record) => {
          record.backups[name] = {
            components: coreServices.componentDigests(manifestOf(rootDir, name)),
            integrity: record.backups[name]?.integrity ?? null,
            restoreTest: { at, ok, durationMs: 7, skipped: null },
          };
          record.restoreTests.unshift({
            at,
            backup: name,
            ok,
            durationMs: 7,
            skipped: null,
            message: ok ? null : "pg_restore exited with code 1",
            ...(ok ? {} : { reason: "restore_failed" as const }),
          });
        });
        if (!ok) throw new OpsExecutionFailure("runtime", {});
      });
      return { run, calls };
    }

    it("checks integrity, then runs the fixed CLI's restore test and reports what it recorded", async () => {
      const claims = new BackupClaims();
      let verifyingDuringTest: boolean | undefined;
      let claimedDuringTest: boolean | undefined;
      const cli = { run: vi.fn() as unknown as FixedCliRunner };
      const { rootDir, infraDir, verify, list } = await store({
        backupClaims: claims,
        runFixedCli: (args, options) => cli.run(args, options),
      });
      const recording = recordingCli(infraDir, rootDir);
      cli.run = async (args, options) => {
        verifyingDuringTest = (await list()).verifying;
        claimedDuringTest = claims.isClaimed("b2");
        return recording.run(args, options);
      };
      const result = await verify("b2", "restore");
      expect(result).toEqual({
        integrity: { at: expect.any(String), ok: true },
        restoreTest: { at: expect.any(String), ok: true, durationMs: 7, skipped: null },
      });
      expect(parseOpsResult("backup.verify", result)).toEqual(result);
      expect(recording.calls[0]?.args).toEqual(["backup", "verify", "b2", "--restore-test"]);
      expect(recording.calls[0]?.killGraceMs).toBeGreaterThanOrEqual(30_000);
      expect(verifyingDuringTest).toBe(true);
      expect(claimedDuringTest).toBe(true);
      const after = await list();
      expect(after.verifying).toBe(false);
      expect(after.restoreTests).toEqual([
        expect.objectContaining({ backup: "b2", ok: true, message: null }),
      ]);
      expect(parseOpsResult("backup.list", after)).toEqual(after);
      expect(coreServices.readBackupChecks(infraDir).backups.b2?.integrity?.ok).toBe(true);
    });

    it("reports a failed restore test the CLI recorded although the CLI exited with an error", async () => {
      const cli = { run: vi.fn() as unknown as FixedCliRunner };
      const { rootDir, infraDir, verify, list } = await store({
        runFixedCli: (args, options) => cli.run(args, options),
      });
      cli.run = recordingCli(infraDir, rootDir, false).run;
      await expect(verify("b2", "restore")).resolves.toMatchObject({
        integrity: { ok: true },
        restoreTest: { ok: false, skipped: null },
      });
      // The recorded reason is carried to the inventory.
      const after = await list();
      expect(after.restoreTests).toEqual([
        expect.objectContaining({ backup: "b2", ok: false, reason: "restore_failed" }),
      ]);
      expect(parseOpsResult("backup.list", after)).toEqual(after);
    });

    it("finishes an excluded manual test without publishing it as local history", async () => {
      const { infraDir, verify, list } = await store({
        runFixedCli: async () => {
          await coreServices.updateBackupChecks(infraDir, (record) => {
            record.lastExcludedRestoreTest = {
              backup: "b2",
              at: new Date().toISOString(),
              ok: true,
              durationMs: 9,
              skipped: null,
              message: null,
            };
          });
        },
      });
      await expect(verify("b2", "restore")).resolves.toMatchObject({
        restoreTest: { ok: true, durationMs: 9 },
      });
      expect((await list()).restoreTests).toEqual([]);
    });

    it("fails a restore test the CLI did not record", async () => {
      const run = vi.fn(async () => {
        throw new OpsExecutionFailure("runtime", {});
      });
      const { verify } = await store({ runFixedCli: run });
      const failure = await verify("b2", "restore").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(OpsExecutionFailure);
      expect(run).toHaveBeenCalledOnce();
    });

    it("aborts the fixed CLI and reports the reason when an update cancels the claim", async () => {
      const claims = new BackupClaims();
      let cliSignal: AbortSignal | undefined;
      let cliStarted = () => {};
      const started = new Promise<void>((resolve) => {
        cliStarted = resolve;
      });
      const { infraDir, verify } = await store({
        backupClaims: claims,
        runFixedCli: async (_args, options) => {
          cliSignal = options.signal;
          cliStarted();
          await new Promise((_resolve, reject) =>
            options.signal.addEventListener(
              "abort",
              () => reject(new OpsExecutionFailure("runtime", {})),
              { once: true },
            ),
          );
        },
      });
      const pending = verify("b2", "restore");
      await started;
      claims.cancel("all", "update");
      const result = await pending;
      expect(result).toEqual({
        integrity: { at: expect.any(String), ok: true },
        restoreTestCancelled: "update",
      });
      expect(parseOpsResult("backup.verify", result)).toEqual(result);
      expect(cliSignal?.aborted).toBe(true);
      expect(coreServices.readBackupChecks(infraDir).restoreTests).toEqual([]);
    });

    it("reports the recorded integrity when a deletion cancels the claim during the integrity check", async () => {
      const claims = new BackupClaims();
      const run = vi.fn();
      const { verify } = await store({ backupClaims: claims, runFixedCli: run });
      const held = holdHashing();
      try {
        const pending = verify("b1", "restore");
        await held.hashing;
        claims.cancel(["b1"], "deletion");
        await expect(pending).resolves.toEqual({
          integrity: { at: "2026-12-02T04:30:00.000Z", ok: true },
          restoreTestCancelled: "deletion",
        });
        expect(run).not.toHaveBeenCalled();
      } finally {
        held.restore();
      }
    });

    it("reports no integrity, never a made-up pass, when cancelled before any was read or recorded", async () => {
      const claims = new BackupClaims();
      const run = vi.fn();
      const { infraDir, verify } = await store({ backupClaims: claims, runFixedCli: run });
      const held = holdHashing();
      try {
        const pending = verify("b2", "restore");
        await held.hashing;
        claims.cancel(["b2"], "restore");
        const result = await pending;
        expect(result).toEqual({ integrity: null, restoreTestCancelled: "restore" });
        expect(parseOpsResult("backup.verify", result)).toEqual(result);
        expect(run).not.toHaveBeenCalled();
        expect(coreServices.readBackupChecks(infraDir).backups.b2).toBeUndefined();
      } finally {
        held.restore();
      }
    });

    it.each([true, false])(
      "interrupts a replaced restore test before integrity (damaged %s)",
      async (damaged) => {
        const run = vi.fn();
        const { backupsRoot, infraDir, verify, digest } = await store({ runFixedCli: run });
        const selected = digest("b2");
        const path = join(backupsRoot, "b2", "manifest.json");
        const manifest = JSON.parse(readFileSync(path, "utf8"));
        chmodSync(path, 0o600);
        writeFileSync(
          path,
          JSON.stringify({ ...manifest, instanceId: "22222222-2222-4222-8222-222222222222" }),
        );
        chmodSync(path, 0o400);
        if (damaged) rmSync(join(backupsRoot, "b2", ARCHIVE));
        const result = await verify("b2", "restore", undefined, selected);
        expect(result).toEqual({ integrity: null, restoreTestCancelled: "replacement" });
        expect(parseOpsResult("backup.verify", result)).toEqual(result);
        expect(coreServices.readBackupChecks(infraDir).backups.b2).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
      },
    );

    it("runs no restore test of a backup that fails its integrity check", async () => {
      const run = vi.fn();
      const { backupsRoot, verify } = await store({ runFixedCli: run });
      const archive = join(backupsRoot, "b2", ARCHIVE);
      chmodSync(archive, 0o600);
      writeFileSync(archive, "archive of b3");
      chmodSync(archive, 0o400);
      await expect(verify("b2", "restore")).resolves.toEqual({
        integrity: { at: expect.any(String), ok: false },
      });
      expect(run).not.toHaveBeenCalled();
    });

    it("refuses a restore test as busy while a release update is unsettled, one runs or another holds the lock", async () => {
      let pending = true;
      const run = vi.fn();
      const { infraDir, verify } = await store({
        runFixedCli: run,
        releaseUpdatePending: () => pending,
      });
      const busy = async () => {
        const failure = await verify("b2", "restore").catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(OpsExecutionFailure);
        expect((failure as OpsExecutionFailure).errorClass).toBe("busy");
      };
      await busy();
      pending = false;
      const lock = join(infraDir, coreServices.BACKUP_RESTORE_TEST_LOCK_FILE);
      mkdirSync(dirname(lock), { recursive: true });
      await coreServices.withRecoverableLock(lock, { purpose: "host restore test" }, busy);
      expect(run).not.toHaveBeenCalled();
    });

    it("refuses a second restore test while one runs", async () => {
      let release = () => {};
      let cliStarted = () => {};
      const started = new Promise<void>((resolve) => {
        cliStarted = resolve;
      });
      const { verify } = await store({
        runFixedCli: async () => {
          cliStarted();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          throw new OpsExecutionFailure("runtime", {});
        },
      });
      const first = verify("b2", "restore").catch(() => undefined);
      await started;
      const failure = await verify("b1", "restore").catch((error: unknown) => error);
      expect((failure as OpsExecutionFailure).errorClass).toBe("busy");
      release();
      await first;
    });

    it("pages by an exclusive cursor and carries the store-wide fields on every page", async () => {
      const { backupsRoot, list } = await store();
      mkdirSync(join(backupsRoot, ".import-0123456789abcdef"), { mode: 0o700 });
      const first = await list({ limit: 1 });
      expect(first.backups.map(({ backupId }) => backupId)).toEqual(["b1"]);
      expect(first.nextCursor).toBe("b1");
      const second = await list({ cursor: "b1", limit: 1 });
      expect(second.backups.map(({ backupId }) => backupId)).toEqual(["b2"]);
      expect(second.nextCursor).toBeNull();
      await expect(list({ cursor: "b2" })).resolves.toMatchObject({
        backups: [],
        nextCursor: null,
      });
      // A cursor need not name a backup that exists.
      expect((await list({ cursor: "a" })).backups.map(({ backupId }) => backupId)).toEqual([
        "b1",
        "b2",
      ]);
      const { backups: _first, nextCursor: _next, ...store1 } = first;
      const { backups: _second, nextCursor: _none, ...store2 } = second;
      expect(store2).toEqual(store1);
      expect(store1).toMatchObject({
        importLeftovers: [".import-0123456789abcdef"],
        retentionDays: 30,
        verifying: false,
      });
      for (const page of [first, second]) expect(parseOpsResult("backup.list", page)).toEqual(page);
    });

    it("pages a store that changes between pages without repeating a backup", async () => {
      const { rootDir, backupsRoot, list } = await store();
      const first = await list({ limit: 1 });
      expect(first.backups.map(({ backupId }) => backupId)).toEqual(["b1"]);
      writeBackup(rootDir, "a0", "2026-12-03T04:23:00.000Z");
      writeBackup(rootDir, "b3", "2026-12-03T04:23:00.000Z");
      rmSync(join(backupsRoot, "b2"), { recursive: true, force: true });
      const second = await list({ cursor: first.nextCursor ?? undefined });
      // A backup created before the cursor appears on the next full read.
      expect(second.backups.map(({ backupId }) => backupId)).toEqual(["b3"]);
      expect(second.nextCursor).toBeNull();
    });

    it("lists a link or file with a backup's name as unsafe and counts other strays", async () => {
      const { rootDir, backupsRoot, list } = await store();
      writeFileSync(join(backupsRoot, "notes.txt"), "not a backup", { mode: 0o600 });
      writeFileSync(join(backupsRoot, "has space"), "", { mode: 0o600 });
      const { symlinkSync } = await import("node:fs");
      symlinkSync(join(backupsRoot, "b1"), join(backupsRoot, "b1-link"));
      symlinkSync(join(backupsRoot, "missing"), join(backupsRoot, "dangling"));
      const result = await list();
      expect(result).toMatchObject({
        backups: [
          { backupId: "b1" },
          { backupId: "b1-link", corrupt: true, corruptReason: "unsafe_entry" },
          { backupId: "b2" },
          { backupId: "dangling", corrupt: true, corruptReason: "unsafe_entry" },
          { backupId: "notes.txt", corrupt: true, corruptReason: "unsafe_entry" },
        ],
        nextCursor: null,
        warningCount: 1,
      });
      expect(result.backups[0]?.corrupt).toBeUndefined();
      expect(parseOpsResult("backup.list", result)).toEqual(result);
      // An unsafe entry still holds its name against a new backup and is not deleted.
      for (const name of ["notes.txt", "b1-link", "dangling"]) {
        await expect(inspectBackupAuthority(rootDir, "backup.create", name)).resolves.toBe(false);
        await expect(inspectBackupAuthority(rootDir, "backup.delete", name)).resolves.toBe(false);
      }
    });

    it("omits a backup deleted between listing names and reading its manifest", async () => {
      const { backupsRoot, list } = await store();
      beforeList.mockImplementation(([name]) => {
        if (name === "b1") rmSync(join(backupsRoot, name), { recursive: true });
      });
      try {
        const page = await list({});
        expect(page.backups.map((entry) => entry.backupId)).toEqual(["b2"]);
        expect(page.nextCursor).toBeNull();
      } finally {
        beforeList.mockReset();
      }
    });

    it("pages unsafe entries among the backups by name", async () => {
      const { backupsRoot, list } = await store();
      writeFileSync(join(backupsRoot, "b10"), "", { mode: 0o600 });
      const first = await list({ limit: 2 });
      expect(first.backups.map(({ backupId }) => backupId)).toEqual(["b1", "b10"]);
      expect(first.nextCursor).toBe("b10");
      const second = await list({ cursor: "b10" });
      expect(second.backups.map(({ backupId }) => backupId)).toEqual(["b2"]);
      expect(second.nextCursor).toBeNull();
    });

    it("lists every backup of a store past its bound with strays beside them", async () => {
      const { backupsRoot, list } = await store();
      const names = Array.from({ length: 512 }, (_, index) => `c${String(index).padStart(3, "0")}`);
      for (const name of names) mkdirSync(join(backupsRoot, name), { mode: 0o700 });
      writeFileSync(join(backupsRoot, "has space"), "", { mode: 0o600 });
      const listed: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 4; page += 1) {
        const result = await list(cursor === undefined ? {} : { cursor });
        expect(result.backups.length).toBeLessThanOrEqual(512);
        expect(result.warningCount).toBe(1);
        listed.push(...result.backups.map(({ backupId }) => backupId));
        if (result.nextCursor === null) break;
        cursor = result.nextCursor;
      }
      expect(listed).toEqual(["b1", "b2", ...names]);
    });

    it("fills each page by bytes within the result budget", async () => {
      const { rootDir, backupsRoot, list } = await store();
      // Ten backups of 1,024 components each list about 1.2 MiB in all.
      const names = Array.from({ length: 10 }, (_, index) => `wide-${index}`);
      for (const name of names) {
        mkdirSync(join(backupsRoot, name), { mode: 0o700 });
        writeFileSync(
          join(backupsRoot, name, "manifest.json"),
          backupManifest({
            name,
            createdAt: "2026-12-01T04:23:00.000Z",
            components: Array.from({ length: 1_024 }, (_, index) => ({
              kind: "later-kind",
              file: `part-${index}.bin`,
              sizeBytes: 1_000_000_000_000,
              sha256: "d".repeat(64),
            })),
          }),
          { mode: 0o600 },
        );
      }
      const pages: Array<Awaited<ReturnType<typeof list>>> = [];
      let cursor: string | undefined;
      do {
        const page = await list(cursor === undefined ? {} : { cursor });
        pages.push(page);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined && pages.length < 20);
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages) {
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
        expect(page.backups.length).toBeGreaterThan(0);
      }
      expect(pages.flatMap((page) => page.backups.map(({ backupId }) => backupId))).toEqual([
        "b1",
        "b2",
        ...names,
      ]);
      expect(JSON.stringify(pages)).not.toContain(rootDir);
    });

    it("reports no retention when the platform configuration cannot be read", async () => {
      const { list } = await store();
      vi.stubEnv("RETENTION_BACKUP_DAYS", "0");
      await expect(list()).resolves.toMatchObject({
        backups: [{ backupId: "b1" }, { backupId: "b2" }],
        retentionDays: null,
      });
      expect(await list()).not.toHaveProperty("recipients");
    });

    it("reports the applied backup recipients", async () => {
      const { list } = await store();
      const recipients = [
        "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz",
        "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9",
      ];
      vi.stubEnv("BACKUP_RECIPIENTS", recipients.join(", "));
      const page = await list();
      expect(page.recipients).toEqual(recipients);
      expect(parseOpsResult("backup.list", page)).toEqual(page);
    });

    it("reports recipients of a kind it cannot encrypt to, and a mix, as they are applied", async () => {
      const { list } = await store();
      const recipients = [
        "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj",
        "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz",
      ];
      vi.stubEnv("BACKUP_RECIPIENTS", recipients.join(","));
      const page = await list();
      expect(page.recipients).toEqual(recipients);
      expect(page.retentionDays).toBe(30);
      expect(parseOpsResult("backup.list", page)).toEqual(page);
    });

    it("answers a listing while a verification is hashing", async () => {
      const { list, verify } = await store();
      const hash = vi.mocked(hashDescriptorAnchoredFileAsync);
      const original = hash.getMockImplementation();
      assert(original);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const hashing = new Promise<void>((resolve) => {
        started = resolve;
      });
      hash.mockImplementationOnce(async (...args) => {
        started();
        await gate;
        return original(...args);
      });
      let verified = false;
      const verification = verify("b2").finally(() => {
        verified = true;
      });
      await hashing;
      await expect(list()).resolves.toMatchObject({
        backups: [{ backupId: "b1" }, { backupId: "b2" }],
      });
      expect(verified).toBe(false);
      release();
      await expect(verification).resolves.toMatchObject({ integrity: { ok: true } });
    });

    it("ends a verification cancelled mid-hash without recording or keeping the lock", async () => {
      const { infraDir, verify } = await store();
      const hash = vi.mocked(hashDescriptorAnchoredFileAsync);
      const original = hash.getMockImplementation();
      assert(original);
      const controller = new AbortController();
      const reason = new Error("cancelled");
      hash.mockImplementationOnce((root, components, options) =>
        original(root, components, {
          ...options,
          hooks: { ...options.hooks, afterRead: () => controller.abort(reason) },
        }),
      );
      await expect(verify("b2", "integrity", controller.signal)).rejects.toBe(reason);
      expect(coreServices.readBackupChecks(infraDir).backups.b2).toBeUndefined();
      expect(existsSync(coreServices.backupStoreLockPath(infraDir))).toBe(false);
    });
  });

  describe("the committed format 1 manifest, which every later release must read", () => {
    const fixture = JSON.parse(readFileSync(FORMAT_ONE_FIXTURE, "utf8")) as Record<string, unknown>;
    const backupId = String(fixture.name);

    function copyFixture(change: Record<string, unknown> = {}): string {
      const rootDir = temporaryRoot();
      const backup = join(rootDir, "infra", "docker", "backups", backupId);
      mkdirSync(backup, { mode: 0o700 });
      writeFileSync(join(backup, "manifest.json"), JSON.stringify({ ...fixture, ...change }), {
        mode: 0o600,
      });
      return rootDir;
    }

    it.runIf(process.platform === "linux")(
      "reads its labels and refuses the same manifest as format 2",
      () => {
        expect(readBackupLabels(copyFixture(), backupId)).toMatchObject({
          "openmapx.purpose": "pre-update",
          "openmapx.targetRelease": "v1.1.0",
        });
        expect(readBackupLabels(copyFixture({ formatVersion: 2 }), backupId)).toBeNull();
      },
    );

    it.runIf(process.platform === "linux")(
      "has no labels when its labels break the label rules or it names another backup",
      () => {
        expect(readBackupLabels(copyFixture({ labels: { purpose: "x" } }), backupId)).toBeNull();
        expect(readBackupLabels(copyFixture({ name: "another" }), backupId)).toBeNull();
      },
    );

    it.runIf(process.platform === "linux")(
      "lists it with its components, extensions, labels and scope",
      async () => {
        const rootDir = copyFixture();
        const runtime = createUnavailableRuntime();
        createAdministrativeRuntime(runtime, { rootDir, runFixedCli: async () => undefined });
        const result = await dispatchOpsOperation(
          runtime,
          { kind: "backup.list" },
          context("backup.list"),
        );
        expect(result.backups).toEqual([
          expect.objectContaining({
            backupId,
            release: "v1.0.0",
            formatVersion: 1,
            scope: "instance",
            labels: expect.objectContaining({ "openmapx.purpose": "pre-update" }),
            serviceCount: 2,
            components: [
              expect.objectContaining({ kind: "database", serviceId: "postgis" }),
              expect.objectContaining({ kind: "volume", serviceId: "traefik" }),
              expect.objectContaining({ kind: "recovery-kit" }),
              expect.objectContaining({ kind: "extension-state" }),
            ],
            extensions: [{ id: "openconditions", version: "0.9.0" }],
            checks: { integrity: null, restoreTest: null },
            restorable: true,
            // The fixture is a manifest without its files.
            corruptReason: "missing_file",
          }),
        ]);
        expect(parseOpsResult("backup.list", result)).toEqual(result);
        const newer = copyFixture({ formatVersion: 2 });
        const refusedRuntime = createUnavailableRuntime();
        createAdministrativeRuntime(refusedRuntime, {
          rootDir: newer,
          runFixedCli: async () => undefined,
        });
        await expect(
          dispatchOpsOperation(refusedRuntime, { kind: "backup.list" }, context("backup.list")),
        ).resolves.toMatchObject({
          backups: [{ backupId, corrupt: true, corruptReason: "invalid_manifest" }],
        });
      },
    );
  });
});

describe("the fixed CLI", () => {
  it("reaches data-manager on the private network, not the host's loopback port", async () => {
    const entryDirectory = mkdtempSync(join(tmpdir(), "openmapx-fixed-cli-"));
    temporaryRoots.push(entryDirectory);
    // Stands in for the bundled CLI beside the agent's entry.
    writeFileSync(
      join(entryDirectory, "cli.mjs"),
      'const { argv, env } = process;\nconsole.log([...argv.slice(2), env.DATA_MANAGER_URL, env.OPENMAPX_FIXED_CLI_PROBE].join(" "));\n',
      { mode: 0o644 },
    );
    vi.stubEnv("DATA_MANAGER_URL", "http://localhost:4000");
    vi.stubEnv("OPENMAPX_FIXED_CLI_PROBE", "inherited");
    const lines: string[] = [];
    try {
      await createDefaultFixedCli("/unused", join(entryDirectory, "index.mjs"))(["data", "link"], {
        signal: AbortSignal.timeout(10_000),
        emitLog: (stream, message) => lines.push(`${stream}: ${message}`),
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(lines).toEqual(["stdout: data link http://openmapx-data-manager:4000/ inherited"]);
  });

  it("sets the lock-held flag only when the caller holds the store lock, never inheriting it", async () => {
    const entryDirectory = mkdtempSync(join(tmpdir(), "openmapx-fixed-cli-"));
    temporaryRoots.push(entryDirectory);
    writeFileSync(
      join(entryDirectory, "cli.mjs"),
      'console.log("held=" + (process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD ?? "unset"));\n',
      { mode: 0o644 },
    );
    vi.stubEnv("OPENMAPX_BACKUP_STORE_LOCK_HELD", "1");
    const lines: string[] = [];
    const run = createDefaultFixedCli("/unused", join(entryDirectory, "index.mjs"));
    const options = {
      signal: AbortSignal.timeout(10_000),
      emitLog: (_stream: "stdout" | "stderr", message: string) => lines.push(message),
    };
    try {
      await run(["data", "link"], options);
      await run(["backup", "delete", "b1"], { ...options, storeLockHeld: true });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(lines).toEqual(["held=unset", "held=1"]);
  });

  it("returns stdout when asked to capture it, and emits only stderr", async () => {
    const entryDirectory = mkdtempSync(join(tmpdir(), "openmapx-fixed-cli-"));
    temporaryRoots.push(entryDirectory);
    writeFileSync(
      join(entryDirectory, "cli.mjs"),
      'console.error("checking");\nconsole.log(JSON.stringify({ args: process.argv.slice(2) }));\n',
      { mode: 0o644 },
    );
    const lines: string[] = [];
    const run = createDefaultFixedCli("/unused", join(entryDirectory, "index.mjs"));
    const options = {
      signal: AbortSignal.timeout(10_000),
      emitLog: (stream: "stdout" | "stderr", message: string) =>
        lines.push(`${stream}: ${message}`),
    };
    await expect(run(["check", "--json"], { ...options, captureStdout: true })).resolves.toEqual({
      stdout: '{"args":["check","--json"]}\n',
    });
    expect(lines).toEqual(["stderr: checking"]);
    await expect(run(["check"], options)).resolves.toBeUndefined();
  });
});

describe("administrative data runtime", () => {
  it("validates region and data-type IDs against agent-owned authority", () => {
    expect(inspectRegionAuthority("europe/germany")).toBe(true);
    expect(inspectRegionAuthority("europe/invented")).toBe(false);
    expect(inspectRegionAuthority("../etc")).toBe(false);
    expect(inspectRegionAuthority("--region")).toBe(false);
    const services = [
      {
        manifest: {
          produces: [{ type: "osm-pbf" }],
          consumes: [{ type: "tile-fonts" }],
        },
      },
    ];
    expect(inspectDataTypeAuthority(services, "osm-pbf")).toBe(true);
    expect(inspectDataTypeAuthority(services, "osm")).toBe(true);
    expect(inspectDataTypeAuthority(services, "all")).toBe(true);
    expect(inspectDataTypeAuthority(services, "unknown")).toBe(false);
    expect(inspectDataTypeAuthority(services, "--all")).toBe(false);
  });

  it("loads exact canonical region/country authority with a revision that changes on refresh", () => {
    const first = loadConfiguredResourceAuthority({
      OPENMAPX_ALLOWED_REGIONS: "europe/germany,planet",
      OPENMAPX_ALLOWED_COUNTRIES: "DE,AT",
    });
    expect([...first.regions]).toEqual(["europe/germany", "planet"]);
    expect([...first.countries]).toEqual(["AT", "DE"]);
    expect(first.regions.has("Europe/Germany")).toBe(false);
    expect(first.countries.has("de")).toBe(false);
    const refreshed = loadConfiguredResourceAuthority({
      OPENMAPX_ALLOWED_REGIONS: "europe/france",
      OPENMAPX_ALLOWED_COUNTRIES: "FR",
    });
    expect(refreshed.revisionId).not.toBe(first.revisionId);
    expect(refreshed.regions.has("europe/germany")).toBe(false);
    expect(() =>
      loadConfiguredResourceAuthority({
        OPENMAPX_ALLOWED_REGIONS: "europe/germany,europe/germany",
      }),
    ).toThrow("Resource authority configuration rejected");
  });

  it("requires owned data workflows and maps only the remaining legacy CLI leaves", async () => {
    const rootDir = temporaryRoot();
    const calls: string[][] = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      runFixedCli: async (args) => {
        calls.push([...args]);
      },
    });
    const operations: OpsOperation[] = [
      { kind: "data.downloadOsm", regionId: "europe/germany" },
      { kind: "data.downloadFonts" },
      {
        kind: "data.update",
        regionId: "europe/germany",
        countryCodes: ["DE", "AT"],
        failFast: true,
      },
      { kind: "data.convertOverpass", regionId: "europe/germany" },
      { kind: "data.link" },
      { kind: "data.clean", dataTypeId: "osm" },
      { kind: "data.generateApiKeys", catalogRevisionId: "transitous-fixed-v1" },
      { kind: "data.overtureSync", regionId: "europe/germany" },
      { kind: "data.overturePull", regionId: "europe/germany" },
      { kind: "data.overtureIngest", regionId: "europe/germany" },
      { kind: "data.overtureExtract", regionId: "europe/germany" },
      { kind: "data.overtureConflate", regionId: "europe/germany", restart: true },
      { kind: "data.searchIndexBuild", regionId: "europe/germany" },
    ];
    const owned = new Set([
      "data.downloadOsm",
      "data.downloadFonts",
      "data.update",
      "data.convertOverpass",
      "data.overtureSync",
      "data.overturePull",
      "data.overtureIngest",
      "data.overtureExtract",
      "data.overtureConflate",
      "data.searchIndexBuild",
    ]);
    for (const operation of operations) {
      if (owned.has(operation.kind))
        await expect(
          dispatchOpsOperation(runtime, operation, context(operation.kind)),
        ).rejects.toThrow("Host update required");
      else if (operation.kind === "data.generateApiKeys")
        await expect(
          dispatchOpsOperation(runtime, operation, context(operation.kind)),
        ).rejects.toThrow("Typed adapter is not wired");
      else await dispatchOpsOperation(runtime, operation, context(operation.kind));
    }
    expect(calls).toEqual([
      ["data", "link"],
      ["data", "clean", "osm"],
    ]);
    expect(calls.flat()).not.toContain("transitous-fixed-v1");
  });

  it("returns bounded data inventory from the agent-owned root without a host path", async () => {
    const rootDir = temporaryRoot();
    const dataRoot = join(rootDir, "infra", "docker", "data");
    mkdirSync(join(dataRoot, "osm"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dataRoot, "valhalla"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataRoot, "osm", "germany-latest.osm.pbf"), "pbf", { mode: 0o600 });
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir,
      runFixedCli: async () => undefined,
    });

    const result = await dispatchOpsOperation(
      runtime,
      { kind: "data.inspect" },
      context("data.inspect"),
    );
    expect(result.osm).toMatchObject({
      items: [
        {
          filename: "germany-latest.osm.pbf",
          sizeBytes: 3,
          region: null,
          fingerprintState: "missing",
        },
      ],
      total: 1,
      unavailable: false,
    });
    expect(result.builds).toContainEqual(
      expect.objectContaining({ target: "valhalla", built: false, readiness: "unknown" }),
    );
    expect(result.motisTransitous).toMatchObject({
      configFound: false,
      capabilityState: "missing",
    });
    expect(JSON.stringify(result)).not.toContain(rootDir);
  });
});

describe("administrative build runtime", () => {
  const buildAuthority = [
    { serviceId: "valhalla", enabled: true, isBuiltIn: true, buildCommand: "valhalla" },
    { serviceId: "nominatim", enabled: true, isBuiltIn: true, buildCommand: "nominatim" },
    { serviceId: "redis", enabled: true, isBuiltIn: true },
    { serviceId: "disabled", enabled: false, isBuiltIn: true, buildCommand: "disabled" },
    { serviceId: "community", enabled: true, isBuiltIn: false, buildCommand: "community" },
  ] as const;

  it("wires selected builds to one fixed independently-authorized CLI effect", async () => {
    const calls: string[][] = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      loadBuildAuthority: async () => buildAuthority,
      runFixedCli: async (args) => {
        calls.push([...args]);
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        { kind: "service.build", serviceId: "valhalla", regionId: "europe/germany" },
        context("service.build"),
      ),
    ).resolves.toEqual({ completed: true });
    expect(calls).toEqual([["services", "build", "valhalla", "--region", "europe/germany"]]);
  });

  it("refuses a service without a build command, such as transit-synced MOTIS, before effects", async () => {
    const calls: string[][] = [],
      runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      loadBuildAuthority: async () => [
        ...buildAuthority,
        { serviceId: "motis", enabled: true, isBuiltIn: true },
      ],
      runFixedCli: async (args) => {
        calls.push([...args]);
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        { kind: "service.build", serviceId: "motis" },
        context("service.build"),
      ),
    ).rejects.toThrow("Build authority rejected");
    await dispatchOpsOperation(
      runtime,
      { kind: "services.buildAll", regionId: "europe/germany" },
      context("services.buildAll"),
    );
    expect(calls).toEqual([
      ["services", "build", "nominatim", "--region", "europe/germany"],
      ["services", "build", "valhalla", "--region", "europe/germany"],
    ]);
  });

  it("derives build-all IDs inside the agent and preserves continue semantics", async () => {
    const calls: string[][] = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      loadBuildAuthority: async () => buildAuthority,
      runFixedCli: async (args) => {
        calls.push([...args]);
        if (args.includes("valhalla")) throw new Error("injected build failure");
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        { kind: "services.buildAll", regionId: "europe/germany" },
        context("services.buildAll"),
      ),
    ).rejects.toMatchObject({
      name: "OpsExecutionFailure",
      failureResult: {
        serviceBatch: {
          outcome: "partial",
          completedServiceIds: ["nominatim"],
          failedServiceIds: ["valhalla"],
          skippedServiceIds: [],
        },
      },
    });
    expect(calls).toEqual([
      ["services", "build", "nominatim", "--region", "europe/germany"],
      ["services", "build", "valhalla", "--region", "europe/germany"],
    ]);
  });

  it("fails fast, returns empty for no build handlers, and rejects disabled/custom/nonbuild IDs", async () => {
    const calls: string[][] = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      loadBuildAuthority: async () => buildAuthority,
      runFixedCli: async (args) => {
        calls.push([...args]);
        throw new Error("injected build failure");
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        { kind: "services.buildAll", failFast: true },
        context("services.buildAll"),
      ),
    ).rejects.toMatchObject({
      name: "OpsExecutionFailure",
      failureResult: {
        serviceBatch: {
          outcome: "failed",
          completedServiceIds: [],
          failedServiceIds: ["nominatim"],
          skippedServiceIds: ["valhalla"],
        },
      },
    });
    expect(calls).toHaveLength(1);
    for (const serviceId of ["redis", "disabled", "community", "unknown"]) {
      await expect(
        dispatchOpsOperation(
          runtime,
          { kind: "service.build", serviceId },
          context("service.build"),
        ),
      ).rejects.toThrow("Build authority rejected");
    }
    const empty = createUnavailableRuntime();
    createAdministrativeRuntime(empty, {
      rootDir: temporaryRoot(),
      loadBuildAuthority: async () => [],
      runFixedCli: async () => undefined,
    });
    await expect(
      dispatchOpsOperation(empty, { kind: "services.buildAll" }, context("services.buildAll")),
    ).rejects.toMatchObject({
      failureResult: {
        serviceBatch: {
          outcome: "failed",
          completedServiceIds: [],
          failedServiceIds: [],
          skippedServiceIds: [],
        },
      },
    });
  });
  it.each(["continue", "fail-fast", "all-failed", "unknown", "cancel"] as const)(
    "retains ordered batch evidence and stops uncertain work: %s",
    async (mode) => {
      const calls: string[] = [];
      const controller = new AbortController();
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir: temporaryRoot(),
        loadBuildAuthority: async () =>
          ["gamma", "beta", "alpha"].map((serviceId) => ({
            serviceId,
            enabled: true,
            isBuiltIn: true,
            buildCommand: serviceId,
          })),
        runFixedCli: async (args) => {
          const [, , id] = args;
          assert.isDefined(id);
          calls.push(id);
          if (mode === "all-failed") throw Error("build failed");
          if (id === "beta") {
            if (mode === "unknown") throw new OpsExecutionFailure("recovery_required", {});
            if (mode === "cancel") {
              controller.abort();
              throw new DOMException("Aborted", "AbortError");
            }
            throw Error("build failed");
          }
        },
      });
      const ctx = { ...context("services.buildAll"), signal: controller.signal };
      const failure = await dispatchOpsOperation(
        runtime,
        { kind: "services.buildAll", ...(mode === "fail-fast" ? { failFast: true } : {}) },
        ctx,
      ).catch((error) => error);
      expect(failure).toBeInstanceOf(OpsExecutionFailure);
      expect(failure.failureResult.serviceBatch).toEqual({
        outcome: mode === "all-failed" ? "failed" : "partial",
        completedServiceIds:
          mode === "all-failed" ? [] : mode === "continue" ? ["alpha", "gamma"] : ["alpha"],
        failedServiceIds:
          mode === "all-failed"
            ? ["alpha", "beta", "gamma"]
            : mode === "unknown" || mode === "cancel"
              ? []
              : ["beta"],
        skippedServiceIds:
          mode === "unknown" || mode === "cancel"
            ? ["gamma"]
            : mode === "fail-fast"
              ? ["gamma"]
              : [],
      });
      expect(calls).toEqual(
        mode === "continue" || mode === "all-failed"
          ? ["alpha", "beta", "gamma"]
          : ["alpha", "beta"],
      );
      expect(ctx.checkpointServiceBatch).toHaveBeenCalledTimes(calls.length);
      expect(ctx.checkpointServiceBatch.mock.calls.at(-1)?.[0]).toEqual(
        failure.failureResult.serviceBatch,
      );
    },
  );

  it("does not start another build when its completed prefix cannot be journaled", async () => {
    const runtime = createUnavailableRuntime();
    const calls: string[] = [];
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      loadBuildAuthority: async () =>
        ["alpha", "beta"].map((serviceId) => ({
          serviceId,
          enabled: true,
          isBuiltIn: true,
          buildCommand: serviceId,
        })),
      runFixedCli: async (args) => {
        const [, , id] = args;
        assert.isDefined(id);
        calls.push(id);
      },
    });
    const ctx = context("services.buildAll");
    ctx.checkpointServiceBatch.mockRejectedValueOnce(Error("journal unavailable"));
    await expect(
      dispatchOpsOperation(runtime, { kind: "services.buildAll" }, ctx),
    ).rejects.toMatchObject({
      errorClass: "recovery_required",
      failureResult: {
        serviceBatch: {
          completedServiceIds: ["alpha"],
          failedServiceIds: [],
          skippedServiceIds: ["beta"],
        },
      },
    });
    expect(calls).toEqual(["alpha"]);
  });
});

describe("administrative diagnostics runtime", () => {
  const document = JSON.stringify({
    checks: [
      {
        id: "service.health:valhalla",
        service: "valhalla",
        status: "fail",
        message: "token=abc unhealthy",
      },
      { id: "storage:data", status: "pass", message: "80 GB free" },
    ],
  });
  const expected = {
    ok: false,
    checks: [
      {
        id: "service.health:valhalla",
        service: "valhalla",
        status: "fail",
        message: "token=[redacted] unhealthy",
      },
      { id: "storage:data", status: "pass", message: "80 GB free" },
    ],
  };

  it("returns the checks the fixed CLI printed", async () => {
    const calls: Array<{ args: string[]; capture?: boolean }> = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      runFixedCli: async (args, options) => {
        calls.push({ args: [...args], capture: options.captureStdout });
        return { stdout: document };
      },
    });
    const result = await dispatchOpsOperation(
      runtime,
      { kind: "system.diagnostics" },
      context("system.diagnostics"),
    );
    expect(calls).toEqual([{ args: ["check", "--json"], capture: true }]);
    expect(result).toEqual(expected);
  });

  it("parses the last non-empty line of what the CLI printed", async () => {
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      runFixedCli: async () => ({ stdout: `note\n${document}\n` }),
    });
    await expect(
      dispatchOpsOperation(runtime, { kind: "system.diagnostics" }, context("system.diagnostics")),
    ).resolves.toEqual(expected);
  });

  it("passes when no check fails and keeps a redacted message within its bound", async () => {
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      runFixedCli: async () => ({
        stdout: JSON.stringify({
          checks: [{ id: "env.mode", status: "warn", message: `password=x ${"y".repeat(488)}` }],
        }),
      }),
    });
    const result = (await dispatchOpsOperation(
      runtime,
      { kind: "system.diagnostics" },
      context("system.diagnostics"),
    )) as { ok: boolean; checks: Array<{ message: string }> };
    expect(result.ok).toBe(true);
    expect(result.checks[0]?.message).toMatch(/^password=\[redacted\]/);
    expect(result.checks[0]?.message.length).toBeLessThanOrEqual(500);
  });

  it.each([
    ["no document", "not json"],
    ["nothing", ""],
    [
      "a document the agent refuses",
      JSON.stringify({ checks: [{ id: "Service:x", status: "pass", message: "" }] }),
    ],
  ])("fails the operation when the CLI printed %s", async (_name, stdout) => {
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      runFixedCli: async () => ({ stdout }),
    });
    await expect(
      dispatchOpsOperation(runtime, { kind: "system.diagnostics" }, context("system.diagnostics")),
    ).rejects.toMatchObject({ errorClass: "runtime" });
  });
});

async function appliedInspectionFixture(rootDir: string) {
  const infraDir = join(rootDir, "infra", "docker");
  await coreServices.commitConfigurationGeneration({
    infraDir,
    services: [],
    input: {
      domain: "localhost",
      selectedRoots: [],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
  });
}

describe("administrative release runtime", () => {
  it("caches each resolved manifest by its digest and reports the one checked last", async () => {
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const release = "immutable-release";
    const makeManifest = (digit: string, runAttempt = 1) => ({
      schemaVersion: 1 as const,
      release,
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
      producer: { ...releaseProvenance().producer, runAttempt },
    });
    let manifestText = JSON.stringify(makeManifest("4"));
    const docker = async (args: readonly string[]) => {
      if (args[0] === "image" && args[1] === "pull") return `Digest: sha256:${"1".repeat(64)}`;
      if (args[0] === "image") return `sha256:${"2".repeat(64)}`;
      if (args[0] === "create") {
        expect(args.slice(0, 3)).toEqual(["create", "--pull=never", `sha256:${"2".repeat(64)}`]);
        return "a".repeat(64);
      }
      if (args[0] === "cp")
        writeFileSync(itemAt(args, args.length - 1), manifestText, { mode: 0o600 });
      return "";
    };
    const context = {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
    };
    const effects = createDefaultReleaseEffects(rootDir, { runDocker: docker });
    await expect(effects.resolve(context)).resolves.toBe(release);
    await expect(effects.resolve(context)).resolves.toBe(release);
    const first = services.parseReleaseManifest(manifestText);
    expect(services.cachedReleases(infraDir, "ghcr.io/openmapx")).toHaveLength(1);
    expect(inspectReleaseAuthority(rootDir, release)).toBe(true);
    expect(inspectReleaseAuthority(rootDir, "other-release")).toBe(false);
    // Another producer attempt of the same release id is another manifest.
    manifestText = JSON.stringify(makeManifest("5", 2));
    await expect(effects.resolve(context)).resolves.toBe(release);
    const second = services.parseReleaseManifest(manifestText);
    expect(
      services.cachedReleases(infraDir, "ghcr.io/openmapx").map((entry) => entry.manifestDigest),
    ).toEqual([services.releaseManifestDigest(second), services.releaseManifestDigest(first)]);
    await expect(effects.inspect()).resolves.toMatchObject({
      configuredSelector: "main",
      checkedSelector: "main",
      availableReleaseId: release,
      availableDigest: services.releaseManifestDigest(second),
    });

    manifestText = JSON.stringify({
      ...makeManifest("4"),
      release: "oversized-release",
      producer: {
        ...releaseProvenance().producer,
        repository: `${"x".repeat(32 * 1024)}/repository`,
      },
    });
    await expect(effects.resolve(context)).rejects.toThrow();

    // A candidate of another state epoch is refused as such and never cached,
    // so neither the update preview nor the apply can select it.
    manifestText = JSON.stringify({
      ...makeManifest("6"),
      release: "next-epoch",
      stateEpoch: services.RELEASE_STATE_EPOCH + 1,
    });
    const refused = await effects.resolve(context).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(services.ReleaseStateEpochError);
    expect(classify(refused)).toEqual({ errorClass: "release_state_epoch", statusCode: 409 });
    expect(services.cachedReleases(infraDir, "ghcr.io/openmapx")).toHaveLength(2);
    expect(inspectReleaseAuthority(rootDir, "next-epoch")).toBe(false);
  });

  it("says no stable release exists when the stable tag is missing", async () => {
    const rootDir = temporaryRoot();
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async (args) => {
        if (args[0] === "image" && args[1] === "pull") {
          // As the contained runner fails: the daemon's answer is only in its stderr.
          throw Object.assign(new Error("Contained process failed"), {
            stderr:
              "Error response from daemon: manifest for ghcr.io/openmapx/release-manifest:stable not found: manifest unknown",
          });
        }
        return "";
      },
    });
    const ctx = {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
    };
    const refused = await effects.resolve(ctx).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(services.StableReleaseUnpublishedError);
    expect((refused as Error).message).toBe(services.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
    expect(classify(refused)).toEqual({ errorClass: "release_unpublished", statusCode: 409 });
    expect(ctx.emitLog).toHaveBeenCalledWith("stderr", services.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
  });

  it("reads the daemon's missing stable manifest from the default runner's stderr", async () => {
    const rootDir = temporaryRoot();
    const bin = join(rootDir, "bin");
    mkdirSync(bin, { mode: 0o700 });
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/bin/sh",
        'echo "Error response from daemon: manifest for ghcr.io/openmapx/release-manifest:stable not found: manifest unknown: manifest unknown" >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    vi.stubEnv("OPENMAPX_RELEASE", "stable");
    const effects = createDefaultReleaseEffects(rootDir);
    const ctx = {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
    };
    const refused = await effects.resolve(ctx).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(services.StableReleaseUnpublishedError);
    expect(classify(refused)).toEqual({ errorClass: "release_unpublished", statusCode: 409 });
    expect(ctx.emitLog).toHaveBeenCalledWith("stderr", services.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
  });

  it("keeps the generic failure of a missing manifest on another channel", async () => {
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    const rootDir = temporaryRoot();
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async () => {
        throw Object.assign(new Error("Contained process failed"), {
          stderr: "Error response from daemon: manifest unknown",
        });
      },
    });
    const ctx = {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
    };
    const refused = await effects.resolve(ctx).catch((error: unknown) => error);
    expect(refused).not.toBeInstanceOf(services.StableReleaseUnpublishedError);
    expect(ctx.emitLog).not.toHaveBeenCalledWith(
      "stderr",
      services.STABLE_RELEASE_UNPUBLISHED_MESSAGE,
    );
  });

  it("records the canonical and the registry digest of a check", async () => {
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const manifestObj = {
      schemaVersion: 1 as const,
      release: "v1.0.0",
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${"4".repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
      product: { version: "1.0.0" },
    };
    const manifestText = JSON.stringify(manifestObj);
    const ociDigest = `sha256:${"e".repeat(64)}`;
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async (args) => {
        if (args[0] === "image" && args[1] === "pull") return `Digest: ${ociDigest}`;
        if (args[0] === "image") return `sha256:${"2".repeat(64)}`;
        if (args[0] === "create") return "a".repeat(64);
        if (args[0] === "cp") {
          writeFileSync(itemAt(args, args.length - 1), manifestText, { mode: 0o600 });
        }
        return "";
      },
    });
    const ctx = {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
    };
    await expect(effects.resolve(ctx)).resolves.toBe("v1.0.0");
    expect(services.checkedRelease(infraDir, "stable")).toMatchObject({
      selector: "stable",
      ociDigest,
      manifestDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const canonicalDigest = services.checkedRelease(infraDir, "stable")?.manifestDigest;
    assert.isDefined(canonicalDigest);
    expect(services.readCachedReleaseOciDigest(infraDir, canonicalDigest)).toBe(ociDigest);
  });

  it("hides the candidate of another selector after a channel change", async () => {
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const manifestObj = services.parseReleaseManifest(
      JSON.stringify({
        schemaVersion: 1,
        release: "main-build-1",
        images: Object.fromEntries(
          services.RELEASE_IMAGE_NAMES.map((name) => [
            name,
            `ghcr.io/openmapx/${name}@sha256:${"5".repeat(64)}`,
          ]),
        ),
        ...releaseProvenance(),
      }),
    );
    const cached = services.cacheReleaseManifest(infraDir, manifestObj, {
      ociDigest: `sha256:${"f".repeat(64)}`,
    });
    services.recordReleaseCheck(infraDir, {
      selector: "main",
      manifestDigest: cached.manifestDigest,
      ociDigest: cached.ociDigest,
      checkedAt: "2026-12-01T00:00:00.000Z",
    });
    vi.stubEnv("OPENMAPX_RELEASE", "stable");
    const effects = createDefaultReleaseEffects(rootDir);
    const inspected = await effects.inspect();
    expect(inspected.configuredSelector).toBe("stable");
    expect(inspected.availableDigest).toBeUndefined();
    expect(inspected.availableReleaseId).toBeUndefined();
  });

  it("reports relation, refusal, sequences, migratesDatabase, impacts, releases and image bytes", async () => {
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const makeRelease = (opts: {
      version: string;
      digit: string;
      sourceSequence: number;
      createdAt: string;
      migrationWhen: number;
      impacts?: string[];
    }) =>
      services.parseReleaseManifest(
        JSON.stringify({
          schemaVersion: 1,
          release: `v${opts.version}`,
          images: Object.fromEntries(
            services.RELEASE_IMAGE_NAMES.map((name) => [
              name,
              `ghcr.io/openmapx/${name}@sha256:${opts.digit.repeat(64)}`,
            ]),
          ),
          ...releaseProvenance(),
          sourceSequence: opts.sourceSequence,
          createdAt: opts.createdAt,
          databaseMigrationHead: { tag: "0001_init", when: opts.migrationWhen },
          product: {
            version: opts.version,
            ...(opts.impacts ? { impacts: opts.impacts } : {}),
          },
        }),
      );

    const running = makeRelease({
      version: "1.2.0",
      digit: "1",
      sourceSequence: 12,
      createdAt: "2026-12-01T00:00:00.000Z",
      migrationWhen: 1_700_000_000_000,
    });
    await commitWithServices(infraDir, running, ["api", "web", "data-manager", "ops-agent"]);

    const older = makeRelease({
      version: "1.1.0",
      digit: "2",
      sourceSequence: 11,
      createdAt: "2026-11-20T00:00:00.000Z",
      migrationWhen: 1_700_000_000_000,
    });
    const olderCached = services.cacheReleaseManifest(infraDir, older, {
      ociDigest: `sha256:${"a".repeat(64)}`,
    });
    services.recordReleaseCheck(infraDir, {
      selector: "stable",
      manifestDigest: olderCached.manifestDigest,
      ociDigest: olderCached.ociDigest,
      checkedAt: "2026-12-02T00:00:00.000Z",
    });

    const inspected: string[] = [];
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async (args) => {
        if (args.includes("psql")) return "1700000000000|0|\n";
        if (args[0] === "image" && args[1] === "inspect" && args.includes("{{.Size}}")) {
          const reference = args.at(-1) ?? "";
          inspected.push(reference);
          return `${imageSizes[reference.split("@")[0]?.split("/").at(-1) ?? ""]}\n`;
        }
        throw new Error(`Unexpected docker: ${args.join(" ")}`);
      },
    });
    const olderInspect = await effects.inspect();
    // The transit runner is not selected, so its image is not counted.
    expect(olderInspect).toMatchObject({
      relation: "older",
      refusal: { code: "older" },
      currentSequence: 12,
      availableSequence: 11,
      migratesDatabase: false,
      currentImagesBytes: 1000,
    });
    expect(inspected.some((reference) => reference.includes("transitous-runner"))).toBe(false);
    expect(() => parseOpsResult("release.inspect", olderInspect)).not.toThrow();

    const middle = makeRelease({
      version: "1.3.0",
      digit: "3",
      sourceSequence: 13,
      createdAt: "2026-12-03T00:00:00.000Z",
      migrationWhen: 1_700_000_001_000,
    });
    services.cacheReleaseManifest(infraDir, middle, { ociDigest: null });
    const newer = makeRelease({
      version: "1.4.0",
      digit: "4",
      sourceSequence: 14,
      createdAt: "2026-12-04T00:00:00.000Z",
      migrationWhen: 1_700_000_002_000,
      impacts: ["migration", "security"],
    });
    const newerCached = services.cacheReleaseManifest(infraDir, newer, {
      ociDigest: `sha256:${"b".repeat(64)}`,
    });
    services.recordReleaseCheck(infraDir, {
      selector: "stable",
      manifestDigest: newerCached.manifestDigest,
      ociDigest: newerCached.ociDigest,
      checkedAt: "2026-12-05T00:00:00.000Z",
    });
    const newerInspect = await effects.inspect();
    expect(newerInspect).toMatchObject({
      relation: "newer",
      currentSequence: 12,
      availableSequence: 14,
      migratesDatabase: true,
      availableImpacts: ["migration", "security"],
      availableReleases: ["1.3.0", "1.4.0"],
      availableCreatedAt: "2026-12-04T00:00:00.000Z",
      availableSourceRevision: "a".repeat(40),
      currentSourceRevision: "a".repeat(40),
      currentCreatedAt: "2026-12-01T00:00:00.000Z",
      currentImagesBytes: 1000,
    });
    expect(newerInspect.refusal).toBeUndefined();
    expect(() => parseOpsResult("release.inspect", newerInspect)).not.toThrow();
  });

  it("leaves an absent image out of the running images' size, and reports none when Docker answers for none", async () => {
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const release = (version: string, digit: string, sourceSequence: number) =>
      services.parseReleaseManifest(
        JSON.stringify({
          schemaVersion: 1,
          release: `v${version}`,
          images: Object.fromEntries(
            services.RELEASE_IMAGE_NAMES.map((name) => [
              name,
              `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
            ]),
          ),
          ...releaseProvenance(),
          sourceSequence,
          createdAt: "2026-12-01T00:00:00.000Z",
          databaseMigrationHead: { tag: "0001_init", when: 1_700_000_000_000 },
          product: { version },
        }),
      );
    await commitWithServices(infraDir, release("1.2.0", "1", 12), [
      "api",
      "web",
      "data-manager",
      "ops-agent",
    ]);
    const candidate = services.cacheReleaseManifest(infraDir, release("1.3.0", "3", 13), {
      ociDigest: `sha256:${"b".repeat(64)}`,
    });
    services.recordReleaseCheck(infraDir, {
      selector: "stable",
      manifestDigest: candidate.manifestDigest,
      ociDigest: candidate.ociDigest,
      checkedAt: "2026-12-02T00:00:00.000Z",
    });
    let absent = new Set(["web"]);
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async (args) => {
        if (args.includes("psql")) return "1700000000000|0|\n";
        if (args[0] === "image" && args[1] === "inspect" && args.includes("{{.Size}}")) {
          const name = (args.at(-1) ?? "").split("@")[0]?.split("/").at(-1) ?? "";
          if (absent.has(name)) throw new Error("Contained process failed");
          return `${imageSizes[name]}\n`;
        }
        throw new Error(`Unexpected docker: ${args.join(" ")}`);
      },
    });
    expect((await effects.inspect()).currentImagesBytes).toBe(800);
    absent = new Set(["api", "web", "data-manager", "ops-agent"]);
    expect((await effects.inspect()).currentImagesBytes).toBeUndefined();
  });

  it("lists a promoted candidate's own version", async () => {
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const makeRelease = (version: string, createdAt: string) =>
      services.parseReleaseManifest(
        JSON.stringify({
          schemaVersion: 1,
          release: `v${version}`,
          images: Object.fromEntries(
            services.RELEASE_IMAGE_NAMES.map((name) => [
              name,
              `ghcr.io/openmapx/${name}@sha256:${"1".repeat(64)}`,
            ]),
          ),
          ...releaseProvenance(),
          sourceSequence: 12,
          createdAt,
          databaseMigrationHead: { tag: "0001_init", when: 1_700_000_000_000 },
          product: { version },
        }),
      );
    await coreServices.commitConfigurationGeneration({
      infraDir,
      services: [],
      input: {
        domain: "localhost",
        selectedRoots: [],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
      release: makeRelease("1.4.0-rc.2", "2026-12-01T00:00:00.000Z"),
    });
    const promoted = services.cacheReleaseManifest(
      infraDir,
      makeRelease("1.4.0", "2026-12-02T00:00:00.000Z"),
      { ociDigest: `sha256:${"a".repeat(64)}` },
    );
    services.recordReleaseCheck(infraDir, {
      selector: "stable",
      manifestDigest: promoted.manifestDigest,
      ociDigest: promoted.ociDigest,
      checkedAt: "2026-12-02T00:00:00.000Z",
    });
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async (args) => {
        if (args[0] === "image" && args[1] === "inspect" && args.includes("{{.Size}}")) {
          return "100\n200\n300\n400\n500\n";
        }
        throw new Error(`Unexpected docker: ${args.join(" ")}`);
      },
    });
    const inspected = await effects.inspect();
    expect(inspected).toMatchObject({ relation: "promoted", availableReleases: ["1.4.0"] });
    expect(() => parseOpsResult("release.inspect", inspected)).not.toThrow();
  });

  it("names the installed extensions a checked named release cannot run, and nothing for a channel build", async () => {
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const effects = createDefaultReleaseEffects(rootDir);
    writeRecordedRepository(rootDir, {
      extensionId: "maps",
      services: [
        {
          id: "tiles",
          manifest: {
            id: "tiles",
            name: "Tiles",
            version: "1.0.0",
            platform: "1.0",
            quality: "community",
            container: {
              image: "registry.example.test/tiles",
              tag: "1",
              digest: `sha256:${"a".repeat(64)}`,
              memory: "256m",
            },
          },
        },
      ],
    });
    const manifest = (digit: string, product?: Record<string, unknown>) =>
      services.parseReleaseManifest(
        JSON.stringify({
          schemaVersion: 1,
          release: product ? `v${product.version}` : "channel-build",
          images: Object.fromEntries(
            services.RELEASE_IMAGE_NAMES.map((name) => [
              name,
              `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
            ]),
          ),
          ...releaseProvenance(),
          ...(product ? { product } : {}),
        }),
      );
    const none = await effects.inspect();
    expect(none).not.toHaveProperty("availableExtensionProtocols");
    expect(none).not.toHaveProperty("availableIncompatibleExtensions");

    const channelManifest = manifest("3");
    const channelCached = services.cacheReleaseManifest(infraDir, channelManifest, {
      ociDigest: null,
    });
    services.recordReleaseCheck(infraDir, {
      selector: "main",
      manifestDigest: channelCached.manifestDigest,
      ociDigest: null,
      checkedAt: "2026-12-01T00:00:00.000Z",
    });
    const channel = await effects.inspect();
    expect(channel.availableReleaseId).toBe("channel-build");
    expect(channel).not.toHaveProperty("availableExtensionProtocols");
    expect(channel).not.toHaveProperty("availableIncompatibleExtensions");

    const namedCached = services.cacheReleaseManifest(
      infraDir,
      manifest("4", {
        version: "2.0.0",
        compatibility: {
          extensionProtocol: "2.0",
          webExtensionProtocol: "1.0",
          platforms: ["linux/amd64"],
        },
      }),
      { ociDigest: null },
    );
    services.recordReleaseCheck(infraDir, {
      selector: "main",
      manifestDigest: namedCached.manifestDigest,
      ociDigest: null,
      checkedAt: "2026-12-01T01:00:00.000Z",
    });
    await expect(effects.inspect()).resolves.toMatchObject({
      availableReleaseId: "v2.0.0",
      availableExtensionProtocols: { platform: "2.0", webPlatform: "1.0" },
      availableIncompatibleExtensions: [
        { extensionId: "maps", kind: "service", id: "tiles", reason: "platform", required: "1.0" },
      ],
    });
  });

  it("answers with long protocol numbers it can state and as unknown for numbers it cannot", async () => {
    const rootDir = temporaryRoot();
    const infraDir = join(rootDir, "infra", "docker");
    const effects = createDefaultReleaseEffects(rootDir);
    const named = (digit: string, extensionProtocol: string) =>
      services.parseReleaseManifest(
        JSON.stringify({
          schemaVersion: 1,
          release: `v2.0.${digit}`,
          images: Object.fromEntries(
            services.RELEASE_IMAGE_NAMES.map((name) => [
              name,
              `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
            ]),
          ),
          ...releaseProvenance(),
          product: {
            version: `2.0.${digit}`,
            compatibility: {
              extensionProtocol,
              webExtensionProtocol: "1.0",
              platforms: ["linux/amd64"],
            },
          },
        }),
      );
    const longest = `${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}`;
    for (const [digit, protocol] of [
      ["5", "12345678901234.56"],
      ["6", longest],
    ] as const) {
      const cached = services.cacheReleaseManifest(infraDir, named(digit, protocol), {
        ociDigest: null,
      });
      services.recordReleaseCheck(infraDir, {
        selector: "stable",
        manifestDigest: cached.manifestDigest,
        ociDigest: null,
        checkedAt: "2026-12-01T00:00:00.000Z",
      });
      const inspected = await effects.inspect();
      expect(inspected.availableExtensionProtocols).toEqual({
        platform: protocol,
        webPlatform: "1.0",
      });
      expect(() => parseOpsResult("release.inspect", inspected)).not.toThrow();
    }
    // Numbers no comparison can use (a component beyond the safe integers, or
    // padded) leave the answer unknown rather than refusing the inspection.
    for (const [digit, protocol] of [
      ["7", `1.${"9".repeat(17)}`],
      ["9", `1.${"0".repeat(40)}`],
    ] as const) {
      const cached = services.cacheReleaseManifest(infraDir, named(digit, protocol), {
        ociDigest: null,
      });
      services.recordReleaseCheck(infraDir, {
        selector: "stable",
        manifestDigest: cached.manifestDigest,
        ociDigest: null,
        checkedAt: "2026-12-01T00:00:00.000Z",
      });
    }
    const unusable = await effects.inspect();
    expect(unusable.availableReleaseId).toBe("v2.0.9");
    expect(unusable).not.toHaveProperty("availableExtensionProtocols");
    expect(unusable).not.toHaveProperty("availableIncompatibleExtensions");
    expect(() => parseOpsResult("release.inspect", unusable)).not.toThrow();
  });

  it("refuses a release cache its group or others could reach", async () => {
    const rootDir = temporaryRoot();
    const directory = services.releaseCacheDirectory(join(rootDir, "infra", "docker"));
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o750);
    expect(inspectReleaseAuthority(rootDir, "release-1")).toBe(false);
    await expect(createDefaultReleaseEffects(rootDir).initialize?.()).rejects.toThrow(
      /Unsafe release cache/,
    );
  });

  it("refuses a release cache of another user", async () => {
    const rootDir = temporaryRoot();
    mkdirSync(services.releaseCacheDirectory(join(rootDir, "infra", "docker")), {
      recursive: true,
      mode: 0o700,
    });
    // Tests cannot chown: inject the uid the cache must belong to instead.
    const uid = (process.geteuid?.() ?? 0) + 1;
    await expect(createDefaultReleaseEffects(rootDir, { uid }).initialize?.()).rejects.toThrow(
      /Unsafe release cache/,
    );
  });

  it("inspects old, current, missing, and partial core images from fixed Docker targets", async () => {
    const rootDir = temporaryRoot();
    await appliedInspectionFixture(rootDir);
    writeFileSync(
      join(
        rootDir,
        "infra",
        "docker",
        services.CURRENT_CONFIGURATION,
        "docker-compose.generated.yml",
      ),
      "services:{}\n",
      { mode: 0o644 },
    );
    const releaseId = "release-123";
    const manifest = {
      schemaVersion: 1,
      release: releaseId,
      images: Object.fromEntries(
        ["api", "web", "data-manager", "ops-agent", "transitous-runner"].map((name, index) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${String(index + 1).repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
    };
    const cached = services.cacheReleaseManifest(
      join(rootDir, "infra", "docker"),
      services.parseReleaseManifest(JSON.stringify(manifest)),
      { ociDigest: null },
    );
    services.recordReleaseCheck(join(rootDir, "infra", "docker"), {
      selector: "stable",
      manifestDigest: cached.manifestDigest,
      ociDigest: null,
      checkedAt: "2026-12-01T00:00:00.000Z",
    });
    const calls: string[][] = [];
    const effects = createDefaultReleaseEffects(rootDir, {
      runDocker: async (args) => {
        calls.push([...args]);
        const joined = args.join(" ");
        if (joined.startsWith("info ")) return "28.0.0\n";
        if (joined.endsWith(" config -q")) return "";
        if (joined.endsWith("ps -q api")) return "a".repeat(64);
        if (joined.endsWith("ps -q web")) return "b".repeat(64);
        if (joined.includes("ps -q data-manager")) return "";
        if (joined.includes(`container inspect`) && joined.endsWith("a".repeat(64))) {
          return `sha256:${"9".repeat(64)}`;
        }
        if (joined.includes(`container inspect`) && joined.endsWith("b".repeat(64))) {
          return `sha256:${"2".repeat(64)}`;
        }
        if (joined.includes("image inspect") && joined.includes("/api@")) {
          return `sha256:${"1".repeat(64)}`;
        }
        if (joined.includes("image inspect") && joined.includes("/web@")) {
          return `sha256:${"2".repeat(64)}`;
        }
        throw new Error("missing image");
      },
    });

    await expect(
      effects.inspectSystem({
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
      }),
    ).resolves.toMatchObject({
      dockerReachable: true,
      services: [
        { serviceId: "api", state: "update_available", releaseMember: true },
        { serviceId: "web", state: "current", releaseMember: true },
        { serviceId: "data-manager", state: "not_running", releaseMember: true },
        { serviceId: "ops-agent", state: "unknown", releaseMember: true },
        { serviceId: "transitous-runner", state: "unknown", releaseMember: true },
      ],
    });
  });

  describe("system inspection fails closed on unusable observations", () => {
    async function systemFixture(
      compose: "file" | "directory" | "missing",
      runDocker: (args: readonly string[]) => Promise<string>,
    ) {
      const rootDir = temporaryRoot();
      await appliedInspectionFixture(rootDir);
      const composePath = join(
        rootDir,
        "infra",
        "docker",
        services.CURRENT_CONFIGURATION,
        "docker-compose.generated.yml",
      );
      rmSync(composePath);
      if (compose === "file") writeFileSync(composePath, "services:{}\n", { mode: 0o600 });
      if (compose === "directory") mkdirSync(composePath, { mode: 0o700 });
      const releaseId = "release-123";
      const cached = services.cacheReleaseManifest(
        join(rootDir, "infra", "docker"),
        services.parseReleaseManifest(
          JSON.stringify({
            schemaVersion: 1,
            release: releaseId,
            images: Object.fromEntries(
              ["api", "web", "data-manager", "ops-agent", "transitous-runner"].map(
                (name, index) => [
                  name,
                  `ghcr.io/openmapx/${name}@sha256:${String(index + 1).repeat(64)}`,
                ],
              ),
            ),
            ...releaseProvenance(),
          }),
        ),
        { ociDigest: null },
      );
      services.recordReleaseCheck(join(rootDir, "infra", "docker"), {
        selector: "stable",
        manifestDigest: cached.manifestDigest,
        ociDigest: null,
        checkedAt: "2026-12-01T00:00:00.000Z",
      });
      return createDefaultReleaseEffects(rootDir, { runDocker });
    }

    const context = () => ({
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
    });

    it("reports unknown rather than stopped when a per-service observation throws", async () => {
      const effects = await systemFixture("file", async (args) => {
        const joined = args.join(" ");
        if (joined.startsWith("info ")) return "28.0.0\n";
        if (joined.endsWith(" config -q")) return "";
        if (joined.endsWith("ps -q api")) throw new Error("compose ps failed");
        if (joined.includes("ps -q")) return "";
        throw new Error("missing image");
      });

      const result = await effects.inspectSystem(context());
      const api = result.services.find((service) => service.serviceId === "api");
      expect(api).toMatchObject({ state: "unknown", containerState: "unknown" });
      // A service that was actually observed as absent stays distinguishable.
      expect(result.services.find((service) => service.serviceId === "web")).toMatchObject({
        state: "not_running",
        containerState: "stopped",
      });
    });

    it("compares running images with release pins by repository digest without downloading", async () => {
      const pin = (name: string, digit: number) =>
        `ghcr.io/openmapx/${name}@sha256:${String(digit).repeat(64)}`;
      const running: Record<string, string> = {
        [`sha256:${"a".repeat(64)}`]: JSON.stringify([pin("api", 1)]),
        [`sha256:${"b".repeat(64)}`]: JSON.stringify([
          `ghcr.io/openmapx/web@sha256:${"e".repeat(64)}`,
        ]),
        [`sha256:${"d".repeat(64)}`]: JSON.stringify([pin("ops-agent", 4)]),
        [`sha256:${"f".repeat(64)}`]: "[]",
      };
      const containers: Record<string, string> = {
        api: "a",
        web: "b",
        "data-manager": "c",
        "ops-agent": "d",
        "transitous-runner": "f",
      };
      const calls: string[][] = [];
      const effects = await systemFixture("file", async (args) => {
        calls.push([...args]);
        const joined = args.join(" ");
        if (joined.startsWith("info ")) return "28.0.0\n";
        if (joined.endsWith(" config -q")) return "";
        const [, psService] = /ps -q ([a-z-]+)$/.exec(joined) ?? [];
        if (psService !== undefined) {
          const container = containers[psService];
          assert.isDefined(container, `no fixture container for ${psService}`);
          return container.repeat(64);
        }
        if (args.includes("{{.Image}}"))
          return `sha256:${String(args.at(-1)).slice(0, 1).repeat(64)}`;
        if (args.includes("{{json .RepoDigests}}")) {
          const digests = running[String(args.at(-1))];
          if (digests !== undefined) return digests;
        }
        throw new Error("No such image");
      });

      const result = await effects.inspectSystem(context());
      expect(result.services).toEqual([
        expect.objectContaining({ serviceId: "api", state: "current" }),
        expect.objectContaining({ serviceId: "web", state: "update_available" }),
        expect.objectContaining({ serviceId: "data-manager", state: "unknown" }),
        expect.objectContaining({ serviceId: "ops-agent", state: "current" }),
        expect.objectContaining({ serviceId: "transitous-runner", state: "update_available" }),
      ]);
      for (const service of result.services) expect(service.localImageId).toBeUndefined();
      expect(
        calls.some((args) => args[0] === "pull" || (args[0] === "image" && args[1] === "pull")),
      ).toBe(false);
      // The agent is current from its own image pin alone; no helper image is
      // read from its container environment.
      expect(calls.some((args) => args.some((arg) => arg.includes(".Config.Env")))).toBe(false);
    });

    it("rejects a non-file Compose path instead of reporting it ready", async () => {
      const effects = await systemFixture("directory", async (args) => {
        const joined = args.join(" ");
        if (joined.startsWith("info ")) return "28.0.0\n";
        return "";
      });

      const result = await effects.inspectSystem(context());
      expect(result).toMatchObject({ composeReady: false, maintenanceReady: false });
      for (const service of result.services) expect(service.state).toBe("unknown");
    });

    it("rejects a Compose document the Compose boundary cannot parse", async () => {
      const effects = await systemFixture("file", async (args) => {
        const joined = args.join(" ");
        if (joined.startsWith("info ")) return "28.0.0\n";
        if (joined.endsWith(" config -q")) throw new Error("invalid compose project");
        return "";
      });

      const result = await effects.inspectSystem(context());
      expect(result).toMatchObject({ composeReady: false, maintenanceReady: false });
      for (const service of result.services) expect(service.state).toBe("unknown");
    });
  });

  it("owns release resolution, release inspection and system inspection", async () => {
    const calls: string[] = [];
    const cli: string[][] = [];
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: temporaryRoot(),
      runFixedCli: async (args) => {
        cli.push([...args]);
      },
      releaseEffects: {
        resolve: async () => {
          calls.push("resolve");
          return "release-123";
        },
        inspect: async () => ({
          currentReleaseId: "release-old",
          availableReleaseId: "release-123",
        }),
        inspectSystem: async () => ({
          dockerReachable: true,
          composeReady: true,
          maintenanceReady: true,
          release: { currentReleaseId: "release-old", availableReleaseId: "release-123" },
          services: [
            {
              serviceId: "api",
              containerState: "running",
              pinnedImage: `ghcr.io/openmapx/api@sha256:${"a".repeat(64)}`,
              runningImageId: `sha256:${"b".repeat(64)}`,
              localImageId: `sha256:${"a".repeat(64)}`,
              releaseMember: true,
              state: "update_available",
            },
          ],
        }),
      },
    });

    await expect(
      dispatchOpsOperation(runtime, { kind: "release.resolve" }, context("release.resolve")),
    ).resolves.toEqual({ releaseId: "release-123" });
    await expect(
      dispatchOpsOperation(runtime, { kind: "release.inspect" }, context("release.inspect")),
    ).resolves.toEqual({
      currentReleaseId: "release-old",
      availableReleaseId: "release-123",
    });
    await expect(
      dispatchOpsOperation(runtime, { kind: "system.inspect" }, context("system.inspect")),
    ).resolves.toMatchObject({
      dockerReachable: true,
      services: [{ serviceId: "api", state: "update_available" }],
    });
    expect(calls).toEqual(["resolve"]);
    expect(cli).toEqual([]);
  });
});

describe("fixed CLI execution context", () => {
  it("uses the original long deadline and clears inherited control authority", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const root = temporaryRoot();
    const ready = join(root, "ready");
    const release = join(root, "release");
    const execution = testExecution();
    execution.deadlineAt = Date.now() + 12 * 3600_000;
    writeFileSync(
      join(root, "cli.mjs"),
      `import{writeFileSync,existsSync}from'node:fs';import{setTimeout}from'node:timers/promises';if(process.env.OPENMAPX_CONTROL_CHILD)process.exit(2);const execution=JSON.parse(process.env.OPENMAPX_CONTROL_EXECUTION);writeFileSync(${JSON.stringify(ready)},JSON.stringify(execution));while(!existsSync(${JSON.stringify(release)}))await setTimeout(5);console.log('completed');`,
      { mode: 0o644 },
    );
    vi.stubEnv("OPENMAPX_CONTROL_CHILD", "untrusted-inherited");
    let settled = false;
    const completion = createDefaultFixedCli(root, join(root, "agent.mjs"))([], {
      execution,
      operationKind: "service.build",
      signal: new AbortController().signal,
      emitLog: () => undefined,
    });
    void completion
      .finally(() => {
        settled = true;
      })
      .catch(() => undefined);
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 2000 });
      expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual(execution);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(settled).toBe(false);
      writeFileSync(release, "go", { mode: 0o644 });
      await expect(completion).resolves.toBeUndefined();
      await expect(
        createDefaultFixedCli(root, join(root, "agent.mjs"))([], {
          execution: { ...execution, deadlineAt: Date.now() - 1 },
          signal: new AbortController().signal,
          emitLog: () => undefined,
        }),
      ).rejects.toMatchObject({ errorClass: "timeout" });
    } finally {
      writeFileSync(release, "go", { mode: 0o644 });
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await completion.catch(() => undefined);
    }
  });
});
