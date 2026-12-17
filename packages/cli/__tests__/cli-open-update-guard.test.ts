import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseOutcome, ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";
import { registerComposeCommands, renderComposeForRepo } from "../src/commands/compose";
import { registerControlCommands } from "../src/commands/control";
import { registerDataCommands } from "../src/commands/data";
import { registerExtCommands } from "../src/commands/ext";
import { registerIntegrationsCommands } from "../src/commands/integrations";
import { registerServicesCommands } from "../src/commands/services";
import { registerSystemCommands } from "../src/commands/system";
import { registerUpdateCommands } from "../src/commands/update";
import { installOpenUpdateGuard } from "../src/lib/open-update-guard";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A1 = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const G0 = `cfg1_${"0".repeat(43)}`;
const G1 = `cfg1_${"1".repeat(43)}`;

let root: string;
let infraDir: string;
let printed: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-open-update-guard-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  printed = [];
  for (const stream of ["log", "error", "warn"] as const)
    vi.spyOn(console, stream).mockImplementation((line: string) => {
      printed.push(String(line));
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

/** An update from v1.0.1 to v1.0.2 whose apply attempt ended with `outcome`. */
function update(outcome: ReleaseOutcome, backupId: string | null = "pre-update-0193") {
  const record: ReleaseUpdateRecord = {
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
    backupId,
    createdAt: new Date().toISOString(),
  };
  write("update.json", record);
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
    outcome,
    phase: outcome,
    fingerprintBefore: null,
    committedRevisionId: G1,
    failedService: null,
    message: null,
    services: [],
    updatedAt: new Date().toISOString(),
  });
}

/** A revert of the open update that was killed after it restored the backup. */
function interruptedRevert() {
  const attemptId = randomUUID();
  write("attempt-2.json", {
    version: 1,
    updateId: U,
    attemptId,
    mode: "revert",
    leaseId: randomUUID(),
    leaseChild: null,
    deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
    launchedBy: "host-cli",
    launcherContainerId: null,
  });
  write("progress.json", {
    ...services.readReleaseProgress(infraDir, U),
    attemptId,
    outcome: null,
    phase: "revert-restored",
  });
}

function unreadable() {
  update("partial");
  writeFileSync(join(services.releaseUpdateDirectory(infraDir, U), "update.json"), "{", {
    mode: 0o600,
  });
}

/**
 * Every host command with the guard installed and each action replaced by a
 * recorder, so a test sees which commands the guard let through.
 */
function guardedProgram() {
  const ran: string[] = [];
  const errors: string[] = [];
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeErr: (text) => errors.push(text), writeOut: () => undefined });
  for (const register of [
    registerServicesCommands,
    registerUpdateCommands,
    registerSystemCommands,
    registerIntegrationsCommands,
    registerExtCommands,
    registerComposeCommands,
    registerControlCommands,
    registerDataCommands,
    registerBackupCommands,
  ])
    register(program);
  const leaves = (command: Command): Command[] =>
    command.commands.length ? command.commands.flatMap(leaves) : [command];
  for (const leaf of leaves(program))
    leaf.action(() => {
      const names: string[] = [];
      for (let current: Command | null = leaf; current?.parent; current = current.parent)
        names.unshift(current.name());
      ran.push(names.join(" "));
    });
  installOpenUpdateGuard(program);
  const run = async (args: string[]) => {
    try {
      await program.parseAsync(["node", "openmapx", ...args]);
      return { ran: ran.splice(0), error: null };
    } catch (error) {
      return { ran: ran.splice(0), error: `${errors.splice(0).join("")}${String(error)}` };
    }
  };
  return run;
}

const refused = [
  ["extensions", "disable", "example", "--offline"],
  ["ext", "disable", "example"],
  ["ext", "enable", "example"],
  ["ext", "remove", "example"],
  ["ext", "settings", "example", "--set", "color=red"],
  ["ext", "recover", "example"],
  ["ext", "purge", "example", "--yes"],
  ["ext", "preview", "example"],
  ["ext", "install", "example", "--confirmation", "a".repeat(64)],
  ["ext", "update", "example", "--confirmation", "a".repeat(64)],
  ["compose", "render"],
  ["compose", "up"],
  ["compose", "pull"],
  ["compose", "release"],
  ["compose", "release", "--clear"],
  ["control", "rollback", "--yes"],
  ["system", "converge"],
  ["update", "apply", "--release-id", "v1.0.3", "--digest", "a".repeat(64)],
  ["services", "enable", "alpha"],
  ["services", "disable", "alpha"],
  ["services", "start", "alpha"],
  ["services", "update", "alpha"],
  ["services", "build", "alpha"],
  ["services", "build-all"],
  ["integrations", "install", "./community"],
  ["integrations", "remove", "community"],
  ["data", "openfreemap", "download"],
  ["data", "openfreemap", "refresh"],
  ["data", "openfreemap", "activate"],
  ["data", "openfreemap", "rollback"],
  ["data", "openfreemap", "recover"],
  ["data", "openfreemap", "prune"],
  ["data", "tachyon", "download", "de"],
  ["data", "tachyon", "rollback", "de"],
  ["data", "tachyon", "refresh"],
  ["data", "import", "-"],
  ["data", "update"],
  ["data", "link"],
  ["backup", "create"],
  ["backup", "restore", "pre-update-0193"],
  ["backup", "delete", "pre-update-0193"],
  ["backup", "prune"],
];

/** A command the guard admits, and the arguments it is given. */
const admitted: [string, string[]][] = [
  ["update status", []],
  ["update finish", []],
  ["update revert", []],
  ["control status", []],
  ["control resolve", ["--op", "opk1_x", "--as", "failed"]],
  ["control safe-mode", ["on"]],
  ["compose release", ["--status"]],
  ["compose release", ["--check"]],
  ["compose down", []],
  ["services stop", ["alpha"]],
  ["services restart", ["alpha"]],
  ["services list", []],
  ["backup list", []],
  ["backup list", ["--json"]],
  ["backup verify", ["pre-update-0193"]],
  ["backup export", ["pre-update-0193", "--out", "b.omxbackup"]],
  ["backup import", ["b.omxbackup", "--identity", "key.txt"]],
];

describe("host commands while an update is open", () => {
  it("only offers finish without a pre-update backup", async () => {
    update("unknown", null);
    const result = await guardedProgram()(["compose", "up"]);
    expect(result.error).toContain("openmapx update finish");
    expect(result.error).not.toContain("openmapx update revert");
  });

  it("only offers revert once a revert of the update was interrupted", async () => {
    update("partial");
    interruptedRevert();
    const result = await guardedProgram()(["compose", "up"]);
    expect(result.ran).toEqual([]);
    expect(result.error).toContain(
      `openmapx compose up is refused: update ${U} to v1.0.2 is open and its revert was interrupted. Run openmapx update status, then continue the return to v1.0.1 with openmapx update revert.`,
    );
    expect(result.error).not.toContain("openmapx update finish");
  });

  it.each(refused)(
    "refuses %s %s before it runs, naming the update and both ways out",
    async (...args) => {
      update("partial");
      const result = await guardedProgram()(args);
      expect(result.ran).toEqual([]);
      expect(result.error).toContain(`update ${U} to v1.0.2 is open`);
      expect(result.error).toContain("openmapx update status");
      expect(result.error).toContain("openmapx update finish");
      expect(result.error).toContain("return to v1.0.1 with openmapx update revert");
    },
  );

  it.each(admitted)("lets %s run", async (command, args) => {
    update("unknown");
    const result = await guardedProgram()([...command.split(" "), ...args]);
    expect(result).toEqual({ ran: [command], error: null });
  });

  it("refuses when the update records cannot be read", async () => {
    unreadable();
    const result = await guardedProgram()(["compose", "up"]);
    expect(result.ran).toEqual([]);
    expect(result.error).toContain("the release update records cannot be read");
    expect(result.error).toContain("openmapx update finish or openmapx update revert");
  });

  it("lets every command run once the update has ended", async () => {
    update("committed");
    const run = guardedProgram();
    for (const args of refused) expect((await run(args)).error).toBeNull();
  });
});

describe("control rollback", () => {
  async function rollback(): Promise<string> {
    const program = new Command().exitOverride();
    registerControlCommands(program);
    await expect(
      program.parseAsync(["node", "openmapx", "control", "rollback", "--yes"]),
    ).rejects.toThrow("exit:1");
    return printed.join("\n");
  }

  it("refuses while an update is open, before it plans anything", async () => {
    update("unknown");
    const text = await rollback();
    expect(text).toContain(`openmapx control rollback is refused: update ${U} to v1.0.2 is open`);
    expect(text).not.toContain("Applied configuration");
  });

  it("refuses when the update records cannot be read", async () => {
    unreadable();
    expect(await rollback()).toContain("the release update records cannot be read");
  });
});

describe("a host render", () => {
  it("commits no generation while an update is open", async () => {
    update("partial");
    await expect(renderComposeForRepo({ rootDir: root, domain: "example.test" })).rejects.toThrow(
      `update ${U} to v1.0.2 is open`,
    );
    expect(existsSync(join(infraDir, services.CONFIGURATION_GENERATIONS))).toBe(false);
  });

  it("commits no generation when the update records cannot be read", async () => {
    unreadable();
    await expect(renderComposeForRepo({ rootDir: root, domain: "example.test" })).rejects.toThrow(
      "the release update records cannot be read",
    );
  });
});
