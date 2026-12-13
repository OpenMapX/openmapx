import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import * as control from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  createControlRootOperationKey,
  executionFingerprint,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerControlCommands } from "../src/commands/control";
import { registerUpdateCommands, withStopSignal } from "../src/commands/update";
import { describeOpenUpdate } from "../src/lib/host-release-attempt";
import { formatOneManifest } from "./helpers/backup-manifest";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A1 = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const G0 = `cfg1_${"0".repeat(43)}`;
const G1 = `cfg1_${"1".repeat(43)}`;

let root: string;
let infraDir: string;
let printed: string[];
let errors: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-cli-update-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  printed = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(String(line));
  });
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    errors.push(String(line));
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function write(name: string, value: unknown) {
  services.writeReleaseRecordAtomically(
    join(services.releaseUpdateDirectory(infraDir, U), name),
    value,
  );
}

/** An update whose apply attempt ended partial at `api`. */
function open(): ReleaseUpdateRecord {
  const update: ReleaseUpdateRecord = {
    version: 1,
    updateId: U,
    apiJobId: null,
    maintenanceId: null,
    from: {
      releaseId: "v1.0.1",
      manifestDigest: `sha256:${"2".repeat(64)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: `sha256:${"3".repeat(64)}`,
    },
    to: candidateOf(releaseWith({}, "v1.0.2")),
    backupId: "pre-update-0193",
    createdAt: new Date().toISOString(),
  };
  write("update.json", update);
  write("attempt-1.json", {
    version: 1,
    updateId: U,
    attemptId: A1,
    mode: "apply",
    leaseId: randomUUID(),
    leaseChild: A1,
    deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
    launchedBy: "ops-agent",
    launcherContainerId: null,
  });
  write("progress.json", {
    version: 1,
    updateId: U,
    attemptId: A1,
    outcome: "partial",
    phase: "replacing",
    fingerprintBefore: null,
    committedRevisionId: G1,
    failedService: "api",
    message: "api did not become healthy",
    services: [],
    updatedAt: new Date().toISOString(),
  });
  return update;
}

async function heldLease(input: { ownerKind: string; key: string }) {
  const deadlineAt = Date.now() + 3_600_000;
  const operationFingerprint = createHash("sha256")
    .update(canonicalJson({ kind: input.ownerKind, targets: ["postgis"] }))
    .digest("hex");
  await control
    .localLeaseBackend(
      control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" }),
    )
    .acquire({
      owner: {
        executor: "host-cli",
        principal: "host-cli",
        executionId: randomUUID(),
        operationKey:
          input.key ??
          createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
        operationFingerprint,
        deadlineAt,
        fingerprint: executionFingerprint({
          kind: input.ownerKind,
          operationFingerprint,
          deadlineAt,
        }),
      },
      ownerKind: input.ownerKind,
      targets: ["postgis"],
    });
}

async function output(args: string[], expectedCode = 0): Promise<string> {
  const program = new Command().exitOverride();
  registerUpdateCommands(program);
  registerControlCommands(program);
  await expect(program.parseAsync(["node", "openmapx", ...args])).rejects.toThrow(
    `exit:${expectedCode}`,
  );
  return [...printed, ...errors].join("\n");
}

const docker = { runningHelperAttempts: async () => [], agentContainerExists: async () => true };

describe("openmapx update status", () => {
  it("only offers finish without a pre-update backup", async () => {
    write("update.json", { ...open(), backupId: null });
    const status = (await describeOpenUpdate(infraDir, docker)).join("\n");
    expect(status).toContain("openmapx update finish");
    expect(status).not.toContain("openmapx update revert");
  });

  it("names a held backup lease and the command to resolve it", async () => {
    open();
    await heldLease({ ownerKind: "backup.create", key: "opk1_abcdefghijklmnop" });
    const lines = await describeOpenUpdate(infraDir, docker);
    expect(lines.join("\n")).toContain(
      "backup.create opk1_abcdefghijklmnop holds postgis: openmapx control resolve --op opk1_abcdefghijklmnop --as committed|failed",
    );
  });

  it("prints the releases, the outcome, the failed service, the backup, the agent and both commands", async () => {
    open();
    const backups = join(infraDir, "backups", "pre-update-0193");
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(backups, "manifest.json"),
      JSON.stringify(
        formatOneManifest({
          name: "pre-update-0193",
          createdAt: "2026-12-01T10:00:00.000Z",
          services: [],
        }),
      ),
      { mode: 0o600 },
    );
    const lines = await describeOpenUpdate(infraDir, {
      ...docker,
      agentContainerExists: async () => false,
    });
    expect(lines).toEqual([
      `Update ${U}: v1.0.1 to v1.0.2`,
      "Outcome: partial, phase replacing",
      "Newest attempt: apply, launched by ops-agent",
      "Failed service: api: api did not become healthy",
      "Backup: pre-update-0193, created 2026-12-01T10:00:00.000Z",
      "No operations agent container exists; update finish and update revert start it from the current configuration.",
      "Finish the update: openmapx update finish",
      "Return to v1.0.1: openmapx update revert",
    ]);
  });

  it("says no update is open", async () => {
    await expect(describeOpenUpdate(infraDir, docker)).resolves.toEqual(["No update is open."]);
  });

  it("prints the error and exits 1 when an update record cannot be read", async () => {
    open();
    writeFileSync(join(services.releaseUpdateDirectory(infraDir, U), "update.json"), "{", {
      mode: 0o600,
    });
    const text = await output(["update", "status"], 1);
    expect(text).toContain(`The record of release update ${U} cannot be read`);
  });
});

describe("the stop signal of update apply, finish and revert", () => {
  it("aborts on the first SIGINT or SIGTERM and handles every repeat until the command ends", async () => {
    const before = {
      SIGINT: process.listenerCount("SIGINT"),
      SIGTERM: process.listenerCount("SIGTERM"),
    };
    let stopped: AbortSignal | undefined;
    const code = await withStopSignal(async (signal) => {
      stopped = signal;
      process.emit("SIGTERM");
      expect(signal.aborted).toBe(true);
      // A second Ctrl-C or docker stop while a re-executed attempt settles its
      // lease is handled here: without a handler, it would end this process.
      for (const name of ["SIGINT", "SIGTERM", "SIGINT"] as const) {
        expect(process.listenerCount(name)).toBe(before[name] + 1);
        process.emit(name);
      }
      return 7;
    });
    expect(code).toBe(7);
    expect(stopped?.aborted).toBe(true);
    expect(errors.filter((line) => line.includes("Already stopping"))).toHaveLength(1);
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
  });

  it("removes its handlers when the command fails", async () => {
    const before = process.listenerCount("SIGTERM");
    await expect(
      withStopSignal(async () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });
});

describe("openmapx control status", () => {
  it("names an open update", async () => {
    open();
    expect(await output(["control", "status"])).toContain(
      `Update ${U} to v1.0.2 is open: run openmapx update status.`,
    );
  });

  it("says nothing of an update when none is open", async () => {
    expect(await output(["control", "status"])).not.toContain("update status");
  });
});

describe("the CLI entry", () => {
  const cli = async (args: string[]) => {
    const exec = promisify(execFile);
    try {
      const result = await exec(
        resolve("packages/cli/node_modules/.bin/tsx"),
        [
          "--tsconfig",
          resolve("packages/cli/tsconfig.json"),
          resolve("packages/cli/src/index.ts"),
          ...args,
        ],
        { env: { ...process.env, OPENMAPX_ROOT_DIR: root }, timeout: 30_000 },
      );
      return { code: 0, output: `${result.stdout}${result.stderr}` };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
    }
  };

  it("removes system update, keeping only system converge", async () => {
    const result = await cli(["system", "update"]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("unknown command 'update'");
    const help = await cli(["system", "--help"]);
    expect(help.output).toMatch(/^\s+converge\b/m);
    expect(help.output).not.toMatch(/^\s+update\b/m);
  });

  it("refuses a host render while an update is open", async () => {
    open();
    const result = await cli(["compose", "render"]);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`openmapx compose render is refused: update ${U} to v1.0.2`);
  });

  it("offers check, apply, status, finish and revert under update", async () => {
    const result = await cli(["update", "--help"]);
    expect(result.code).toBe(0);
    for (const command of ["check", "apply", "status", "finish", "revert"])
      expect(result.output).toMatch(new RegExp(`^\\s+${command}\\b`, "m"));
  });
});
