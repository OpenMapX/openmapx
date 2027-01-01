import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { services as coreServices } from "@openmapx/core/server";
import type { StorageStatus } from "@openmapx/core/storage";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";
import {
  BACKUP_VERIFY_LABEL,
  type DockerCallOptions,
  type DockerRunner,
  RestoreTestBusyError,
  removeRestoreTestLeftovers,
  restoreTestImage,
  runRestoreTest,
} from "../src/lib/backup-restore-test";
import { formatOneManifest } from "./helpers/backup-manifest";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

const GiB = 2 ** 30;
const DUMP = "postgis__openmapx-pgdata.dump";
const DUMP_BYTES = "custom-format dump of the platform database";
const POSTGIS_SERVICE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../services/postgis/service.json",
);

interface Call {
  args: string[];
  stdin?: string;
  cleanup: boolean;
}

/**
 * A Docker that keeps its containers and volumes like Docker does: `ps`
 * lists ids, `rm -f` of a missing id fails that id but removes the others,
 * and `volume rm -f` of a missing volume succeeds.
 */
function recordedDocker(
  options: {
    driver?: string;
    exits?: Record<string, number>;
    duringRestore?: () => void;
    /** The schemas of the loaded database that want to be told of a restore. */
    toldSchemas?: string;
    containers?: Map<string, { name: string; labels: string[] }>;
    volumes?: Map<string, string[]>;
    /** Whether the image the test runs is present; `run` never pulls it, `image pull` does. */
    imagePresent?: boolean;
    /** Whether `image pull` of it fails, as for an unreachable registry. */
    pullFails?: boolean;
    /** Whether Docker fails to answer an image inspection at all. */
    inspectFails?: boolean;
  } = {},
) {
  let present = options.imagePresent !== false;
  const calls: Call[] = [];
  const containers = options.containers ?? new Map<string, { name: string; labels: string[] }>();
  const volumes = options.volumes ?? new Map<string, string[]>();
  let ids = 0;
  const labelled = (labels: string[], filter: string | undefined) =>
    filter === undefined || labels.some((label) => label.split("=")[0] === filter.slice(6));
  const valueAfter = (args: string[], flag: string) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const consume = async (stdin: Readable | undefined) => {
    if (!stdin) return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
  const runDocker: DockerRunner = async (args, call: DockerCallOptions = {}) => {
    const record: Call = { args: [...args], cleanup: call.cleanup === true };
    calls.push(record);
    const [verb, sub] = args;
    if (verb === "info") return ok(`${options.driver ?? "overlay2"}\n`);
    if (verb === "image" && sub === "inspect") {
      if (options.inspectFails)
        return { exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\n" };
      return present
        ? ok(`[{"Id":"sha256:${"e".repeat(64)}"}]\n`)
        : {
            exitCode: 1,
            stdout: "",
            stderr: `Error response from daemon: No such image: ${args.at(-1)}\n`,
          };
    }
    if (verb === "image" && sub === "pull") {
      // Docker refuses to pull an image id, which names no repository.
      if (options.pullFails || /^sha256:/.test(args.at(-1) as string))
        return { exitCode: 1, stdout: "", stderr: "Error response from daemon: denied\n" };
      present = true;
      return ok();
    }
    if (verb === "ps") {
      const filter = valueAfter(args, "--filter");
      return ok(
        [...containers.entries()]
          .filter(([, container]) => labelled(container.labels, filter))
          .map(([id]) => `${id}\n`)
          .join(""),
      );
    }
    if (verb === "volume" && sub === "ls") {
      const filter = valueAfter(args, "--filter");
      return ok(
        [...volumes.entries()]
          .filter(([, labels]) => labelled(labels, filter))
          .map(([name]) => `${name}\n`)
          .join(""),
      );
    }
    if (verb === "volume" && sub === "create") {
      const name = args.at(-1) as string;
      volumes.set(name, [valueAfter(args, "--label") as string]);
      return ok(`${name}\n`);
    }
    if (verb === "volume" && sub === "rm") {
      for (const name of args.slice(2).filter((arg) => !arg.startsWith("-"))) volumes.delete(name);
      return ok();
    }
    if (verb === "run") {
      if (!present)
        return {
          exitCode: 125,
          stdout: "",
          stderr: `docker: Error response from daemon: No such image: ${args.at(-1)}\n`,
        };
      ids += 1;
      const id = String(ids).padStart(64, "c");
      containers.set(id, {
        name: valueAfter(args, "--name") as string,
        labels: [valueAfter(args, "--label") as string],
      });
      return ok(`${id}\n`);
    }
    if (verb === "rm") {
      let missing = false;
      for (const target of args.slice(1).filter((arg) => !arg.startsWith("-"))) {
        const id = [...containers.entries()].find(
          ([key, container]) => key === target || container.name === target,
        )?.[0];
        if (id) containers.delete(id);
        else missing = true;
      }
      return missing
        ? { exitCode: 1, stdout: "", stderr: "Error response from daemon: No such container" }
        : ok();
    }
    if (verb === "exec") {
      const program = args.find((arg) =>
        ["pg_isready", "createdb", "pg_restore", "psql"].includes(arg),
      ) as string;
      if (program === "psql") {
        const sql = (await consume(call.stdin)) ?? "";
        record.stdin = sql;
        if (sql.includes("pg_proc")) return ok(options.toldSchemas ?? "");
      }
      if (program === "pg_restore") {
        options.duringRestore?.();
        record.stdin = await consume(call.stdin);
        if (call.signal?.aborted) return { exitCode: 1, stdout: "", stderr: "" };
      }
      const exit = options.exits?.[program] ?? 0;
      return {
        exitCode: exit,
        stdout: "",
        stderr: exit === 0 ? "" : `pg_restore: error: could not execute query\nDETAIL: secret\n`,
      };
    }
    throw Error(`Unexpected docker call: ${args.join(" ")}`);
  };
  const verbOf = (call: Call) =>
    call.args[0] === "volume" || call.args[0] === "image"
      ? `${call.args[0]} ${call.args[1]}`
      : (call.args[0] as string);
  return {
    runDocker,
    calls,
    containers,
    volumes,
    verbs: () => calls.map(verbOf),
    call: (verb: string, word?: string) => {
      const found = calls.find(
        (call) => verbOf(call) === verb && (word === undefined || call.args.includes(word)),
      );
      if (!found) throw Error(`No docker ${verb} ${word ?? ""}`);
      return found;
    },
  };
}

let root: string;
let infra: string;

function measured(freeBytes: number, totalBytes = 100 * GiB): () => Promise<StorageStatus> {
  return async () => ({
    measuredAt: new Date().toISOString(),
    filesystems: [
      {
        id: "data",
        totalBytes,
        freeBytes,
        totalInodes: null,
        freeInodes: null,
        sharedWith: ["docker"],
        level: "ok",
      },
    ],
  });
}

function writeBackup(name: string, dumpBytes = DUMP_BYTES, sizeBytes?: number): void {
  const directory = join(infra, "backups", name);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, DUMP), dumpBytes, { mode: 0o400 });
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify(
      formatOneManifest({
        name,
        createdAt: "2026-12-07T04:23:00.000Z",
        services: [{ id: "postgis" }],
        components: [
          {
            kind: "database",
            service: "postgis",
            volume: "openmapx-pgdata",
            file: DUMP,
            sizeBytes: sizeBytes ?? Buffer.byteLength(dumpBytes),
            sha256: createHash("sha256").update(DUMP_BYTES).digest("hex"),
          },
        ],
      }),
    ),
    { mode: 0o600 },
  );
}

/** A current generation that recorded `id` as the image of its postgis container. */
async function recordPostgisImage(id: string) {
  const directory = join(root, "services", "postgis");
  const manifest = JSON.parse(readFileSync(join(directory, "service.json"), "utf8"));
  await coreServices.commitConfigurationGeneration({
    infraDir: infra,
    services: [{ manifest, directory, isBuiltIn: true, enabled: true }],
    input: {
      domain: "maps.example.test",
      selectedRoots: ["postgis"],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    imageIds: async () => ({ postgis: id }),
  });
}

function test(
  docker: ReturnType<typeof recordedDocker>,
  extra: Partial<Parameters<typeof runRestoreTest>[0]> = {},
) {
  return runRestoreTest({
    infraDir: infra,
    backupId: "b1",
    runDocker: docker.runDocker,
    measure: measured(80 * GiB),
    signal: new AbortController().signal,
    ...extra,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-restore-test-"));
  infra = join(root, "infra", "docker");
  mkdirSync(join(root, "services", "postgis"), { recursive: true });
  copyFileSync(POSTGIS_SERVICE, join(root, "services", "postgis", "service.json"));
  writeBackup("b1");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the restore test", () => {
  it("preserves a local pass through a full window of excluded manual tests", async () => {
    writeRecoveryKitSources(infra);
    const path = join(infra, "backups/b1/manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({
        ...manifest,
        instanceId: coreServices.ensureInstanceId(infra),
        keys: coreServices.readBackupKeyFingerprints(infra),
      }),
    );
    const local = await test(recordedDocker());
    expect(local?.ok).toBe(true);
    writeBackup("import");
    let last: coreServices.RestoreTestResult | null = null;
    for (let i = 0; i < coreServices.BACKUP_RESTORE_TESTS_MAX; i++) {
      last = await test(recordedDocker(), { backupId: "import" });
    }
    const record = coreServices.readBackupChecks(infra);
    expect(record.restoreTests).toEqual([local]);
    expect(record.backups.import?.restoreTest).toMatchObject({ at: last?.at, ok: true });
  });

  it("restores the platform dump into a throwaway container without network or secrets", async () => {
    const docker = recordedDocker();
    const result = await test(docker);
    expect(result).toMatchObject({ backup: "b1", ok: true, skipped: null, message: null });
    const run = docker.call("run").args;
    expect(run.slice(0, 3)).toEqual(["run", "--pull=never", "-d"]);
    // Its image's presence is read first, and nothing is pulled when it is there.
    expect(docker.calls.findIndex((call) => call.args[1] === "inspect")).toBeLessThan(
      docker.calls.findIndex((call) => call.args[0] === "run"),
    );
    expect(docker.verbs()).not.toContain("image pull");
    expect(run).toEqual(
      expect.arrayContaining([
        "--network",
        "none",
        "--shm-size",
        "1g",
        "--label",
        expect.stringMatching(/^openmapx\.backup-verify=[a-f0-9]{16}$/),
      ]),
    );
    expect(docker.call("image inspect").args.at(-1)).toBe(run.at(-1));
    expect(docker.call("exec", "createdb").args).toEqual(
      expect.arrayContaining(["createdb", "-T", "template0", "verify"]),
    );
    expect(run.filter((arg) => arg === "-v")).toHaveLength(1);
    expect(run.filter((arg) => arg === "-e")).toEqual(["-e"]);
    expect(run).toContain("POSTGRES_HOST_AUTH_METHOD=trust");
    const name = run[run.indexOf("--name") + 1] as string;
    expect(name).toMatch(/^openmapx-backup-verify-[a-f0-9]{16}$/);
    expect(run).toContain(`${name}:/var/lib/postgresql`);
    expect(run.at(-1)).toMatch(/^ghcr\.io\/baosystems\/postgis@sha256:[a-f0-9]{64}$/);
    const restore = docker.call("exec", "pg_restore");
    expect(restore.args).toEqual(
      expect.arrayContaining(["-i", "--exit-on-error", "--no-owner", "--no-privileges"]),
    );
    expect(restore.stdin).toBe(DUMP_BYTES);
    expect(docker.verbs().slice(-2)).toEqual(["rm", "volume rm"]);
    expect(docker.calls.slice(-2).every((call) => call.cleanup)).toBe(true);
    expect(docker.containers.size).toBe(0);
    expect(docker.volumes.size).toBe(0);
    const record = coreServices.readBackupChecks(infra);
    expect(record.backups.b1?.restoreTest).toMatchObject({ ok: true, skipped: null });
  });

  it("skips when three times the dump would leave docker below the warning level", async () => {
    // A sparse 4 GiB dump: on a 100 GiB filesystem with 20 GiB free it leaves 8 GiB, below the 10 GiB warning.
    writeBackup("b1", DUMP_BYTES, 4 * GiB);
    const dump = join(infra, "backups", "b1", DUMP);
    chmodSync(dump, 0o600);
    truncateSync(dump, 4 * GiB);
    const docker = recordedDocker({ driver: "overlay2" });
    const roots: Array<Record<string, string>> = [];
    const result = await test(docker, {
      measure: async (measuredRoots) => {
        roots.push({ ...measuredRoots } as Record<string, string>);
        return measured(20 * GiB)();
      },
    });
    expect(result).toMatchObject({ ok: false, skipped: "disk" });
    expect(result?.message).toContain("20.0 GiB free on the Docker filesystem");
    expect(roots[0]?.docker).toBe("/");
    expect(docker.verbs()).not.toContain("run");
    expect(docker.verbs()).not.toContain("volume create");
    expect(coreServices.readBackupChecks(infra).backups.b1?.restoreTest).toMatchObject({
      ok: false,
      skipped: "disk",
    });
  });

  it("runs when three times the dump leaves docker at least at the warning level", async () => {
    const docker = recordedDocker({ driver: "overlay2" });
    await expect(test(docker, { measure: measured(20 * GiB) })).resolves.toMatchObject({
      ok: true,
      skipped: null,
      message: null,
    });
  });

  it("runs with a note when the storage driver cannot be measured", async () => {
    const docker = recordedDocker({ driver: "btrfs" });
    const measure = vi.fn(measured(0));
    await expect(test(docker, { measure })).resolves.toMatchObject({
      ok: true,
      message: "Free space on the Docker filesystem could not be measured",
    });
    expect(measure).not.toHaveBeenCalled();
  });

  it("records a failed pg_restore and still removes the container", async () => {
    const docker = recordedDocker({ exits: { pg_restore: 1 } });
    const lines: string[] = [];
    await expect(test(docker, { log: (line) => lines.push(line) })).resolves.toMatchObject({
      ok: false,
      skipped: null,
      message: "pg_restore exited with code 1",
      reason: "restore_failed",
    });
    expect(docker.verbs()).toContain("volume rm");
    expect(docker.verbs().slice(-2)).toEqual(["rm", "volume rm"]);
    expect(coreServices.readBackupChecks(infra).backups.b1?.restoreTest?.ok).toBe(false);
    expect(lines.join("\n")).toContain("pg_restore: error: could not execute query");
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("tells the rehearsed database of the restore too, and fails where the restore would", async () => {
    const toldSchemas = `${JSON.stringify({ schema: "conditions", role: "postgres" })}\n`;
    const docker = recordedDocker({ toldSchemas });
    await expect(test(docker)).resolves.toMatchObject({ ok: true });
    const told = docker.calls.filter(({ args }) => args.includes("psql")).at(-1);
    expect(told?.stdin).toMatch(
      /^SELECT "conditions"\.after_restore\('b1', '20.+'::timestamptz\);/,
    );
    expect(told?.args).toEqual(
      expect.arrayContaining(["-d", "verify", "PGOPTIONS=-c search_path=pg_catalog,pg_temp"]),
    );

    const failing = recordedDocker({ toldSchemas, exits: { psql: 3 } });
    await expect(test(failing)).resolves.toMatchObject({
      ok: false,
      message: "A schema of the restored database could not be told of the restore",
      reason: "restore_failed",
    });
    expect(failing.verbs().slice(-2)).toEqual(["rm", "volume rm"]);
  });

  it("records a throwaway database Docker could not prepare as a Docker failure", async () => {
    const docker = recordedDocker({ exits: { createdb: 1 } });
    await expect(test(docker)).resolves.toMatchObject({
      ok: false,
      message: "The empty database could not be created",
      reason: "docker_error",
    });
    expect(docker.verbs().slice(-2)).toEqual(["rm", "volume rm"]);
  });

  it("pulls the reference the postgis service file pins when it is missing, then runs", async () => {
    const docker = recordedDocker({ imagePresent: false });
    await expect(test(docker)).resolves.toMatchObject({ ok: true, skipped: null });
    const reference = restoreTestImage(infra);
    expect(
      docker.calls.filter((call) => call.args[0] === "image").map((call) => call.args),
    ).toEqual([
      ["image", "inspect", reference],
      ["image", "pull", reference],
    ]);
    expect(docker.verbs().indexOf("image pull")).toBeLessThan(docker.verbs().indexOf("run"));
  });

  it("records a missing image it cannot pull without creating anything", async () => {
    const docker = recordedDocker({ imagePresent: false, pullFails: true });
    await expect(test(docker)).resolves.toMatchObject({
      ok: false,
      skipped: null,
      message: "The postgis image is not present on this host",
      reason: "image_missing",
    });
    expect(docker.verbs()).not.toContain("volume create");
    expect(docker.verbs()).not.toContain("run");
    expect(coreServices.readBackupChecks(infra).backups.b1?.restoreTest).toMatchObject({
      ok: false,
      skipped: null,
    });
  });

  it("records a missing image id as missing without trying to pull it", async () => {
    const id = `sha256:${"f".repeat(64)}`;
    await recordPostgisImage(id);
    expect(restoreTestImage(infra)).toBe(id);
    const docker = recordedDocker({ imagePresent: false });
    await expect(test(docker)).resolves.toMatchObject({
      ok: false,
      message: "The postgis image is not present on this host",
      reason: "image_missing",
    });
    expect(
      docker.calls.filter((call) => call.args[0] === "image").map((call) => call.args),
    ).toEqual([["image", "inspect", id]]);
    expect(docker.verbs()).not.toContain("run");
  });

  it("records an image Docker could not inspect as a Docker failure", async () => {
    const docker = recordedDocker({ inspectFails: true, pullFails: true });
    await expect(test(docker)).resolves.toMatchObject({
      ok: false,
      message: "Docker could not inspect the postgis image",
      reason: "docker_error",
    });
    expect(docker.verbs()).not.toContain("run");
  });

  it("fails a dump whose bytes differ from its manifest even when it loads", async () => {
    writeBackup("b1", DUMP_BYTES.replace("dump", "pump"));
    const docker = recordedDocker();
    await expect(test(docker)).resolves.toMatchObject({
      ok: false,
      message: "The platform database dump does not match its manifest",
      reason: "digest_mismatch",
    });
  });

  it("removes the container and records nothing when aborted", async () => {
    const controller = new AbortController();
    const docker = recordedDocker({ duringRestore: () => controller.abort() });
    await expect(test(docker, { signal: controller.signal })).resolves.toBeNull();
    expect(docker.verbs().slice(-2)).toEqual(["rm", "volume rm"]);
    expect(docker.containers.size).toBe(0);
    expect(docker.volumes.size).toBe(0);
    const record = coreServices.readBackupChecks(infra);
    expect(record.restoreTests).toEqual([]);
    expect(record.backups.b1).toBeUndefined();
  });

  it("removes labelled leftovers first", async () => {
    const containers = new Map([
      [
        "a".repeat(64),
        {
          name: "openmapx-backup-verify-0000000000000000",
          labels: [`${BACKUP_VERIFY_LABEL}=0000000000000000`],
        },
      ],
      [
        "b".repeat(64),
        { name: "openmapx-postgis", labels: ["com.docker.compose.service=postgis"] },
      ],
    ]);
    const volumes = new Map([
      ["openmapx-backup-verify-0000000000000000", [`${BACKUP_VERIFY_LABEL}=0000000000000000`]],
      ["openmapx_openmapx-pgdata", ["com.docker.compose.volume=openmapx-pgdata"]],
    ]);
    const docker = recordedDocker({ containers, volumes });
    await expect(test(docker)).resolves.toMatchObject({ ok: true });
    const verbs = docker.verbs();
    expect(verbs.indexOf("rm")).toBeLessThan(verbs.indexOf("volume create"));
    expect(docker.call("rm").args).toEqual(["rm", "-f", "-v", "a".repeat(64)]);
    expect([...containers.keys()]).toEqual(["b".repeat(64)]);
    expect([...volumes.keys()]).toEqual(["openmapx_openmapx-pgdata"]);
  });

  it("refuses as busy while another run holds the lock", async () => {
    const docker = recordedDocker();
    const lock = join(infra, coreServices.BACKUP_RESTORE_TEST_LOCK_FILE);
    mkdirSync(dirname(lock), { recursive: true });
    await coreServices.withRecoverableLock(lock, { purpose: "other restore test" }, async () => {
      await expect(test(docker)).rejects.toBeInstanceOf(RestoreTestBusyError);
    });
    expect(docker.calls).toEqual([]);
  });
});

describe("removing restore test leftovers", () => {
  it("tolerates a container already gone and fails when one stays", async () => {
    const docker = recordedDocker({
      containers: new Map([["a".repeat(64), { name: "x", labels: [`${BACKUP_VERIFY_LABEL}=1`] }]]),
      volumes: new Map([["v", [`${BACKUP_VERIFY_LABEL}=1`]]]),
    });
    await expect(removeRestoreTestLeftovers(docker.runDocker)).resolves.toBe(2);
    const stuck: DockerRunner = async (args) => {
      if (args[0] === "ps") return { exitCode: 0, stdout: `${"d".repeat(64)}\n`, stderr: "" };
      if (args[0] === "volume") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "permission denied" };
    };
    await expect(removeRestoreTestLeftovers(stuck)).rejects.toThrow(
      "Docker could not remove a container an earlier restore test left",
    );
  });
});

describe("the restore test image", () => {
  it("falls back to the digest the postgis service file pins", () => {
    expect(restoreTestImage(infra)).toBe(
      "ghcr.io/baosystems/postgis@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731",
    );
  });
});

describe("backup verify --restore-test", () => {
  async function runCli(args: string[]): Promise<number> {
    const program = new Command();
    program.exitOverride();
    registerBackupCommands(program);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw Object.assign(Error("exit"), { exitCodeValue: code ?? 0 });
    }) as never);
    const silence = [vi.spyOn(console, "log"), vi.spyOn(console, "error")].map((spy) =>
      spy.mockImplementation(() => {}),
    );
    try {
      await program.parseAsync(["node", "openmapx", ...args]);
      return 0;
    } catch (error) {
      const code = (error as { exitCodeValue?: number }).exitCodeValue;
      if (code === undefined) throw error;
      return code;
    } finally {
      exit.mockRestore();
      for (const spy of silence) spy.mockRestore();
    }
  }

  it("exits 75 without taking the store lock while another restore test runs", async () => {
    vi.stubEnv("OPENMAPX_ROOT_DIR", root);
    const storeLock = vi.spyOn(coreServices, "withBackupStoreLock");
    try {
      const lock = join(infra, coreServices.BACKUP_RESTORE_TEST_LOCK_FILE);
      mkdirSync(dirname(lock), { recursive: true });
      await coreServices.withRecoverableLock(lock, { purpose: "other restore test" }, async () => {
        expect(await runCli(["backup", "verify", "b1", "--restore-test"])).toBe(75);
      });
      expect(storeLock).not.toHaveBeenCalled();
    } finally {
      storeLock.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
