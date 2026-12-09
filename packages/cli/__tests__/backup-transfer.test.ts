import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";
import { importBackup } from "../src/commands/backup-transfer";

/** Every store lock the export takes, and whether the file was written while one was held. */
const storeLock = vi.hoisted(() => ({ calls: 0, depth: 0 }));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  const services = actual.services;
  return {
    ...actual,
    services: {
      ...services,
      withBackupStoreLock: <T>(
        infraDir: string,
        run: () => Promise<T> | T,
        signal?: AbortSignal,
        waitMs?: number,
      ) => {
        storeLock.calls += 1;
        return services.withBackupStoreLock(
          infraDir,
          async () => {
            storeLock.depth += 1;
            try {
              return await run();
            } finally {
              storeLock.depth -= 1;
            }
          },
          signal,
          waitMs,
        );
      },
    },
  };
});

const FIXTURES = join(import.meta.dirname, "../../core/src/services/__tests__/fixtures/portable");
const NAME = "pre-update-0193a8f2-7c4e-7d21-9b3f-5e8a1c2d4f60";
// The X25519 recipient of the test-only `fixture-identity.txt`.
const RECIPIENT = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";

let cwd: string;
const backupDir = (name: string) => join(cwd, "infra", "docker", "backups", name);

class CliExit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeOut: (text) => {
      stdout.push(text);
    },
    writeErr: (text) => {
      stderr.push(text);
    },
  });
  registerBackupCommands(program);
  const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    stdout.push(`${parts.map(String).join(" ")}\n`);
  });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    stderr.push(`${parts.map(String).join(" ")}\n`);
  });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new CliExit(code ?? 0);
  }) as never);
  try {
    await program.parseAsync(["node", "openmapx", ...args]);
    return { code: 0, stdout: stdout.join(""), stderr: stderr.join("") };
  } catch (error) {
    if (error instanceof CliExit)
      return { code: error.code, stdout: stdout.join(""), stderr: stderr.join("") };
    throw error;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "backup-transfer-"));
  writeFileSync(join(cwd, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(cwd, "services"), { recursive: true });
  mkdirSync(join(cwd, "infra", "docker", "backups"), { recursive: true, mode: 0o700 });
  cpSync(join(FIXTURES, "fixture-backup"), backupDir(NAME), { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", cwd);
  vi.stubEnv("INIT_CWD", cwd);
  vi.stubEnv("BACKUP_RECIPIENTS", "");
  storeLock.calls = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

it("exports the same bytes the agent streams", async () => {
  const out = join(cwd, "b1.omxbackup");
  const result = await runCli(["backup", "export", NAME, "--out", out]);
  expect(result.code).toBe(0);
  expect(readFileSync(out)).toEqual(
    await collect(coreServices.portableStream(coreServices.openPortableSource(backupDir(NAME)))),
  );
  expect(statSync(out).mode & 0o777).toBe(0o600);
  expect(storeLock.calls).toBe(1);
  expect(readdirSync(cwd).filter((entry) => entry.includes(".partial-"))).toEqual([]);
  expect(result.stderr).toContain("not encrypted");
});

it("encrypts to the applied recipients", async () => {
  vi.stubEnv("BACKUP_RECIPIENTS", RECIPIENT);
  const out = join(cwd, "b1.omxbackup.age");
  const result = await runCli(["backup", "export", NAME, "--out", out]);
  expect(result.code).toBe(0);
  const cipher = readFileSync(out);
  expect(coreServices.isAgeEncrypted(cipher.subarray(0, 32))).toBe(true);
  const plain = await collect(
    await coreServices.decryptStream(
      new Blob([cipher]).stream(),
      readFileSync(join(FIXTURES, "fixture-identity.txt"), "utf8"),
    ),
  );
  expect(plain).toEqual(
    await collect(coreServices.portableStream(coreServices.openPortableSource(backupDir(NAME)))),
  );
});

it("refuses to overwrite", async () => {
  const out = join(cwd, "b1.omxbackup");
  writeFileSync(out, "keep me");
  const result = await runCli(["backup", "export", NAME, "--out", out]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`${out} already exists`);
  expect(readFileSync(out, "utf8")).toBe("keep me");
  expect(storeLock.calls).toBe(0);
});

it("removes the partial file when a component does not match its digest", async () => {
  const component = join(backupDir(NAME), "search__index.bin");
  const original = readFileSync(component);
  original[0] = (original[0] ?? 0) ^ 0xff;
  writeFileSync(component, original);
  const out = join(cwd, "b1.omxbackup");
  const result = await runCli(["backup", "export", NAME, "--out", out]);
  expect(result.code).toBe(1);
  expect(existsSync(out)).toBe(false);
  expect(readdirSync(cwd).filter((entry) => entry.includes(".partial-"))).toEqual([]);
});

it("stops waiting for the store lock on Ctrl-C and exits 130", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding = () => {};
  const acquired = new Promise<void>((resolve) => {
    holding = resolve;
  });
  const holder = coreServices.withBackupStoreLock(join(cwd, "infra", "docker"), async () => {
    holding();
    await held;
  });
  await acquired;
  try {
    const out = join(cwd, "b1.omxbackup");
    const started = Date.now();
    const running = runCli(["backup", "export", NAME, "--out", out]);
    await vi.waitFor(() => expect(storeLock.calls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.emit("SIGINT");
    const result = await running;
    expect(result.code).toBe(130);
    expect(result.stderr).toContain("The export was interrupted");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(out)).toBe(false);
  } finally {
    release();
    await holder;
  }
});

it("refuses an unknown backup", async () => {
  const result = await runCli(["backup", "export", "missing", "--out", join(cwd, "x.omxbackup")]);
  expect(result.code).toBe(1);
  expect(existsSync(join(cwd, "x.omxbackup"))).toBe(false);
});

it("refuses an output path the launcher does not mount", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
  const result = await runCli(["backup", "export", NAME, "--out", "/elsewhere/b1.omxbackup"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("outside the instance directory and the current directory");
  expect(storeLock.calls).toBe(0);
});

describe("backup import", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DAY = (days: number) => new Date(Date.parse("2026-11-01T00:00:00.000Z") + days * DAY_MS);
  // A day after the fixture backup was made, well before its stamped expiry.
  const FIXTURE_NOW = new Date("2026-12-02T00:00:00.000Z");
  const ENCRYPTED_FIXTURE_SHA256 =
    "3c4bcb06517ce3817f779af5c14ce91b2dd8b03aec6f7160250b257568a77982";
  let infraDir: string;
  let backupsRoot: string;

  /** Decodes a frozen base64 fixture into the instance directory and returns its path. */
  function fixture(name: string): string {
    if (name.endsWith(".txt")) return join(FIXTURES, name);
    const out = join(cwd, name);
    writeFileSync(
      out,
      Buffer.from(
        readFileSync(join(FIXTURES, `${name}.b64`), "utf8").replace(/\s+/g, ""),
        "base64",
      ),
    );
    return out;
  }

  /** The fixture backup with its manifest changed by `change`, as a portable file. */
  async function portableOf(change: Record<string, unknown>): Promise<string> {
    const source = join(cwd, "source");
    rmSync(source, { recursive: true, force: true });
    cpSync(join(FIXTURES, "fixture-backup"), source, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8"));
    writeFileSync(join(source, "manifest.json"), JSON.stringify({ ...manifest, ...change }));
    const out = join(cwd, `${String(change.name ?? NAME)}.omxbackup`);
    writeFileSync(
      out,
      await collect(coreServices.portableStream(coreServices.openPortableSource(source))),
    );
    return out;
  }

  const leftovers = () => readdirSync(backupsRoot).filter(coreServices.isBackupImportEntry);

  beforeEach(() => {
    infraDir = join(cwd, "infra", "docker");
    backupsRoot = join(infraDir, "backups");
    rmSync(backupDir(NAME), { recursive: true, force: true });
  });

  it("imports the stock-age fixture with its identity", async () => {
    const file = fixture("fixture-backup.omxbackup.age");
    await expect(
      importBackup({
        infraDir,
        file,
        identityFile: fixture("fixture-identity.txt"),
        now: FIXTURE_NOW,
      }),
    ).resolves.toEqual({
      name: NAME,
      createdAt: "2026-12-01T04:23:00.000Z",
      release: "v1.0.0",
      fileSha256: ENCRYPTED_FIXTURE_SHA256,
    });
    expect(readdirSync(backupsRoot)).toContain(NAME);
    expect(statSync(backupDir(NAME)).mode & 0o777).toBe(0o700);
    for (const entry of readdirSync(join(FIXTURES, "fixture-backup")))
      expect(readFileSync(join(backupDir(NAME), entry))).toEqual(
        readFileSync(join(FIXTURES, "fixture-backup", entry)),
      );
    expect(leftovers()).toEqual([]);
    expect(storeLock.calls).toBe(1);
  });

  it("imports the stock-age fixture encrypted to a hybrid recipient", async () => {
    await expect(
      importBackup({
        infraDir,
        file: fixture("fixture-backup-pq.omxbackup.age"),
        identityFile: fixture("fixture-identity-pq.txt"),
        now: FIXTURE_NOW,
      }),
    ).resolves.toMatchObject({ name: NAME });
  });

  it("imports a plain portable file and hashes the bytes it read", async () => {
    const file = fixture("fixture-backup.omxbackup");
    const result = await importBackup({ infraDir, file, now: FIXTURE_NOW });
    expect(result).toMatchObject({ name: NAME, release: "v1.0.0" });
    expect(result.fileSha256).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
    expect(existsSync(join(backupDir(NAME), "manifest.json"))).toBe(true);
  });

  it("refuses an encrypted file without an identity before writing", async () => {
    await expect(
      importBackup({ infraDir, file: fixture("fixture-backup.omxbackup.age") }),
    ).rejects.toThrow("This file is encrypted; pass --identity <age identity file>");
    expect(readdirSync(backupsRoot)).toEqual([]);
    expect(storeLock.calls).toBe(0);
  });

  it("refuses an identity that does not open the file and leaves no leftover", async () => {
    await expect(
      importBackup({
        infraDir,
        file: fixture("fixture-backup.omxbackup.age"),
        identityFile: fixture("fixture-identity-pq.txt"),
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow();
    expect(readdirSync(backupsRoot).filter((name) => !name.startsWith(".backup-store"))).toEqual(
      [],
    );
  });

  it("refuses a malformed identity without printing its secret", async () => {
    const identityFile = join(cwd, "identity.txt");
    writeFileSync(identityFile, "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQSECRETXYZ\n");
    const result = await runCli([
      "backup",
      "import",
      fixture("fixture-backup.omxbackup.age"),
      "--identity",
      identityFile,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Line 1 of the identity file is not a valid age secret key");
    expect(`${result.stdout}${result.stderr}`).not.toContain("SECRETXYZ");
    expect(leftovers()).toEqual([]);
  });

  it("refuses an expired backup and leaves no leftover", async () => {
    await expect(
      importBackup({
        infraDir,
        file: fixture("fixture-backup.omxbackup"),
        now: new Date("2100-01-01T00:00:00Z"),
      }),
    ).rejects.toThrow("This backup expired on 2026-12-31T04:23:00.000Z and cannot be imported");
    expect(readdirSync(backupsRoot).some(coreServices.isBackupImportEntry)).toBe(false);
    expect(existsSync(backupDir(NAME))).toBe(false);
  });

  it("accepts a backup within its own ceiling on a fresh host", async () => {
    const file = await portableOf({
      createdAt: DAY(0).toISOString(),
      expiresAt: DAY(90).toISOString(),
    });
    await expect(importBackup({ infraDir, file, now: DAY(45) })).resolves.toMatchObject({
      name: NAME,
    });
  });

  it("applies the retention of a generation that sets one", async () => {
    await coreServices.commitConfigurationGeneration({
      infraDir,
      services: [],
      input: {
        domain: "maps.example.test",
        selectedRoots: [],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
        platform: { version: 1, backupRetentionDays: { source: "database", value: 30 } },
      },
    });
    const file = await portableOf({
      createdAt: DAY(0).toISOString(),
      expiresAt: DAY(90).toISOString(),
    });
    await expect(importBackup({ infraDir, file, now: DAY(45) })).rejects.toThrow(
      `This backup expired on ${DAY(30).toISOString()} and cannot be imported`,
    );
    expect(leftovers()).toEqual([]);
    await expect(
      importBackup({ infraDir, file, now: DAY(45), retentionDays: 60 }),
    ).resolves.toMatchObject({ name: NAME });
  });

  it("refuses a name that exists", async () => {
    const file = fixture("fixture-backup.omxbackup");
    await importBackup({ infraDir, file, now: FIXTURE_NOW });
    const marker = join(backupDir(NAME), "keep");
    writeFileSync(marker, "x");
    await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow(
      `A backup named ${NAME} already exists`,
    );
    expect(existsSync(marker)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("removes an earlier leftover", async () => {
    mkdirSync(join(backupsRoot, ".import-0123456789abcdef"), { mode: 0o700 });
    writeFileSync(join(backupsRoot, ".import-0123456789abcdef", "partial"), "x");
    await importBackup({ infraDir, file: fixture("fixture-backup.omxbackup"), now: FIXTURE_NOW });
    expect(existsSync(join(backupsRoot, ".import-0123456789abcdef"))).toBe(false);
  });

  it("refuses when the store already holds its most backups", async () => {
    for (let index = 0; index < 512; index++)
      mkdirSync(join(backupsRoot, `b${String(index).padStart(3, "0")}`));
    await expect(
      importBackup({ infraDir, file: fixture("fixture-backup.omxbackup"), now: FIXTURE_NOW }),
    ).rejects.toThrow("already holds 512 backups");
    expect(leftovers()).toEqual([]);
    expect(existsSync(backupDir(NAME))).toBe(false);
  });

  it.each([
    ["a truncated file", (bytes: Buffer) => bytes.subarray(0, bytes.length - 2048)],
    [
      "a changed component byte",
      (bytes: Buffer) => {
        const changed = Buffer.from(bytes);
        const at = changed.indexOf("PaxHeader/search__index.bin") + 3 * 512;
        changed[at] = (changed[at] ?? 0) ^ 0xff;
        return changed;
      },
    ],
    ["data after the end blocks", (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(512, 1)])],
    ["a file that is not a portable backup", () => Buffer.from("not a backup\n")],
  ])("refuses %s and leaves nothing behind", async (_label, change) => {
    const plain = readFileSync(fixture("fixture-backup.omxbackup"));
    const file = join(cwd, "changed.omxbackup");
    writeFileSync(file, change(plain));
    await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow();
    expect(readdirSync(backupsRoot).filter((name) => !name.startsWith(".backup-store"))).toEqual(
      [],
    );
  });

  it("refuses a truncated encrypted file and leaves nothing behind", async () => {
    const cipher = readFileSync(fixture("fixture-backup.omxbackup.age"));
    const file = join(cwd, "cut.omxbackup.age");
    writeFileSync(file, cipher.subarray(0, cipher.length - 100));
    await expect(
      importBackup({
        infraDir,
        file,
        identityFile: fixture("fixture-identity.txt"),
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow();
    expect(readdirSync(backupsRoot).filter((name) => !name.startsWith(".backup-store"))).toEqual(
      [],
    );
  });

  it("refuses a directory in place of the file", async () => {
    await expect(importBackup({ infraDir, file: cwd, now: FIXTURE_NOW })).rejects.toThrow(
      `${cwd} is not a regular file`,
    );
    expect(storeLock.calls).toBe(0);
  });

  it("refuses files the launcher does not mount", async () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    await expect(
      importBackup({ infraDir, file: "/elsewhere/b1.omxbackup", now: FIXTURE_NOW }),
    ).rejects.toThrow("outside the instance directory and the current directory");
    await expect(
      importBackup({
        infraDir,
        file: fixture("fixture-backup.omxbackup.age"),
        identityFile: "/elsewhere/key.txt",
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow("outside the instance directory and the current directory");
    expect(storeLock.calls).toBe(0);
  });

  it("prints the backup's name, time and release", async () => {
    const result = await runCli([
      "backup",
      "import",
      fixture("fixture-backup.omxbackup.age"),
      "--identity",
      fixture("fixture-identity.txt"),
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(NAME);
    expect(result.stdout).toContain("2026-12-01T04:23:00.000Z");
    expect(result.stdout).toContain("v1.0.0");
    expect(readdirSync(backupsRoot)).toContain(NAME);
  });

  it("stops waiting for the store lock on Ctrl-C, exits 130 and leaves nothing behind", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = () => {};
    const acquired = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const holder = coreServices.withBackupStoreLock(infraDir, async () => {
      holding();
      await held;
    });
    await acquired;
    try {
      const running = runCli(["backup", "import", fixture("fixture-backup.omxbackup")]);
      await vi.waitFor(() => expect(storeLock.calls).toBe(2));
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.emit("SIGINT");
      const result = await running;
      expect(result.code).toBe(130);
      expect(result.stderr).toContain("The import was interrupted");
      expect(existsSync(backupDir(NAME))).toBe(false);
      expect(leftovers()).toEqual([]);
    } finally {
      release();
      await holder;
    }
  });
});
