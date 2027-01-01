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
import { BackupImportInterruptedError, importBackup } from "../src/commands/backup-transfer";

/** Every store lock the export takes, and whether the file was written while one was held. */
const storeLock = vi.hoisted(() => ({ calls: 0, depth: 0 }));
/** Called once the extraction has received the file's first bytes, when set. */
const extraction = vi.hoisted(() => ({ afterFirstChunk: null as null | (() => void) }));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  const services = actual.services;
  return {
    ...actual,
    services: {
      ...services,
      extractPortable: (
        input: ReadableStream<Uint8Array>,
        targetDirectory: string,
        options?: { maxManifestBytes?: number },
      ) => {
        const hook = extraction.afterFirstChunk;
        if (!hook) return services.extractPortable(input, targetDirectory, options);
        const reader = input.getReader();
        let first = true;
        const observed = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            controller.enqueue(value);
            if (first) {
              first = false;
              hook();
            }
          },
          cancel: (reason) => reader.cancel(reason),
        });
        return services.extractPortable(observed, targetDirectory, options);
      },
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
  extraction.afterFirstChunk = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

function setHostRecipients(value: string) {
  writeFileSync(join(cwd, "infra", "docker", ".env"), "BACKUP_RECIPIENTS=" + value + "\n", {
    mode: 0o600,
  });
}

it.each([undefined, "", "PRIVATE_SENTINEL", "age1" + "q".repeat(70)])(
  "refuses export without usable host keys even with a process key (%s)",
  async (value) => {
    vi.stubEnv("BACKUP_RECIPIENTS", RECIPIENT);
    if (value !== undefined) setHostRecipients(value);
    const out = join(cwd, "b1.omxbackup.age");
    const result = await runCli(["backup", "export", NAME, "--out", out]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("BACKUP_RECIPIENTS");
    expect(result.stderr + result.stdout).not.toContain("PRIVATE_SENTINEL");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(cwd).filter((entry) => entry.includes(".partial-"))).toEqual([]);
  },
);

it("encrypts the portable bytes to the host file despite a conflicting process key", async () => {
  vi.stubEnv("BACKUP_RECIPIENTS", "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9");
  setHostRecipients(RECIPIENT);
  const out = join(cwd, "b1.omxbackup.age");
  const result = await runCli(["backup", "export", NAME, "--out", out]);
  expect(result.code).toBe(0);
  expect(statSync(out).mode & 0o777).toBe(0o600);
  expect(storeLock.calls).toBe(1);
  expect(readdirSync(cwd).filter((entry) => entry.includes(".partial-"))).toEqual([]);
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
  setHostRecipients(RECIPIENT);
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
  async function portableOf(change: Record<string, unknown>, kit?: Buffer): Promise<string> {
    const source = join(cwd, "source");
    rmSync(source, { recursive: true, force: true });
    cpSync(join(FIXTURES, "fixture-backup"), source, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8"));
    if (kit) {
      writeFileSync(join(source, coreServices.RECOVERY_KIT_FILE), kit);
      const entry = manifest.components.find(
        (item: { kind: string }) => item.kind === "recovery-kit",
      );
      entry.sizeBytes = kit.length;
      entry.sha256 = createHash("sha256").update(kit).digest("hex");
    }
    writeFileSync(join(source, "manifest.json"), JSON.stringify({ ...manifest, ...change }));
    const out = join(cwd, `${String(change.name ?? NAME)}.omxbackup`);
    writeFileSync(
      out,
      await collect(coreServices.portableStream(coreServices.openPortableSource(source))),
    );
    return out;
  }

  const leftovers = () => readdirSync(backupsRoot).filter(coreServices.isBackupImportEntry);

  /** Every secret key line of a fixture identity file. */
  const secretsOf = (identityFile: string) =>
    readFileSync(identityFile, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("AGE-SECRET-KEY-"));

  /** The error an import is refused with. */
  async function refusal(running: Promise<unknown>): Promise<Error> {
    const error = await running.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }

  beforeEach(() => {
    infraDir = join(cwd, "infra", "docker");
    backupsRoot = join(infraDir, "backups");
    rmSync(backupDir(NAME), { recursive: true, force: true });
  });

  it("refuses plaintext when given an identity", async () => {
    await expect(
      importBackup({
        infraDir,
        file: fixture("fixture-backup.omxbackup"),
        identityFile: fixture("fixture-identity.txt"),
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow(/plaintext/);
  });

  it("refuses to publish an instance missing extension-state despite valid member digests", async () => {
    const { components } = JSON.parse(
      readFileSync(join(FIXTURES, "fixture-backup", "manifest.json"), "utf8"),
    ) as { components: { kind: string }[] };
    const file = await portableOf({
      components: components.filter((entry) => entry.kind !== "extension-state"),
    });
    await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow(
      /extension-state/,
    );
    expect(existsSync(backupDir(NAME))).toBe(false);
  });

  it.each(["", "-pq"])("imports the stock-age fixture %s", async (suffix) => {
    await expect(
      importBackup({
        infraDir,
        file: fixture(`fixture-backup${suffix}.omxbackup.age`),
        identityFile: fixture(`fixture-identity${suffix}.txt`),
        now: FIXTURE_NOW,
      }),
    ).resolves.toMatchObject({ name: NAME, release: "v1.0.0" });
    expect(statSync(backupDir(NAME)).mode & 0o777).toBe(0o700);
    for (const entry of readdirSync(join(FIXTURES, "fixture-backup")))
      expect(readFileSync(join(backupDir(NAME), entry))).toEqual(
        readFileSync(join(FIXTURES, "fixture-backup", entry)),
      );
    expect(storeLock.calls).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  it("imports a plain portable file and hashes the bytes it read", async () => {
    const file = fixture("fixture-backup.omxbackup");
    const result = await importBackup({ infraDir, file, now: FIXTURE_NOW });
    expect(result).toMatchObject({ name: NAME, release: "v1.0.0" });
    expect(result.fileSha256).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
    expect(existsSync(join(backupDir(NAME), "manifest.json"))).toBe(true);
  });

  /** The committed version 1 sidecar, which describes the encrypted fixture. */
  type SidecarJson = Record<string, unknown> & { payload: Record<string, unknown> };
  const fixtureSidecar = (): SidecarJson =>
    JSON.parse(readFileSync(join(FIXTURES, "..", "backup-sidecar-v1.json"), "utf8"));

  /** Writes a sidecar where a copy's download puts it: the file name without `.age`, plus `.json`. */
  function writeSidecarBeside(file: string, sidecar: unknown): void {
    writeFileSync(`${file.replace(/\.age$/, "")}.json`, JSON.stringify(sidecar));
  }

  it("accepts a foreign kit only under its own instance id", async () => {
    const wrong = await portableOf({ instanceId: coreServices.ensureInstanceId(infraDir) });
    await expect(importBackup({ infraDir, file: wrong, now: FIXTURE_NOW })).rejects.toThrow(
      /different instances/,
    );
    const file = fixture("fixture-backup.omxbackup");
    await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).resolves.toMatchObject({
      name: NAME,
    });
  });

  it.each(["secretsKey", "erasureJournalKey"])(
    "rejects a kit with a different %s before rename",
    async (key) => {
      const { keys } = JSON.parse(
        readFileSync(join(FIXTURES, "fixture-backup", "manifest.json"), "utf8"),
      );
      const file = await portableOf({ keys: { ...keys, [key]: "0".repeat(64) } });
      await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow(
        /key fingerprints/,
      );
      expect(existsSync(backupDir(NAME))).toBe(false);
      expect(leftovers()).toEqual([]);
    },
  );

  it("refuses a declared instance identity that the kit cannot confirm", async () => {
    const file = await portableOf({}, Buffer.from("invalid kit"));
    await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow(
      /recovery kit/i,
    );
    expect(existsSync(backupDir(NAME))).toBe(false);
  });

  it("checks the frozen encrypted fixture against its sidecar", async () => {
    const file = fixture("fixture-backup.omxbackup.age");
    writeSidecarBeside(file, fixtureSidecar());
    await expect(
      importBackup({
        infraDir,
        file,
        identityFile: fixture("fixture-identity.txt"),
        now: FIXTURE_NOW,
      }),
    ).resolves.toMatchObject({ name: NAME, fileSha256: fixtureSidecar().payload.sha256 });
    expect(statSync(file).size).toBe(fixtureSidecar().payload.sizeBytes);

    rmSync(backupDir(NAME), { recursive: true, force: true });
    const sidecar = fixtureSidecar();
    const sha256 = String(sidecar.payload.sha256);
    writeSidecarBeside(file, {
      ...sidecar,
      payload: { ...sidecar.payload, sha256: `${sha256[0] === "0" ? "1" : "0"}${sha256.slice(1)}` },
    });
    await expect(
      importBackup({
        infraDir,
        file,
        identityFile: fixture("fixture-identity.txt"),
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow("This file does not match its sidecar");
    expect(leftovers()).toEqual([]);
  });

  it("refuses an imported file that does not match its sidecar", async () => {
    const file = fixture("fixture-backup.omxbackup.age");
    writeSidecarBeside(file, { ...fixtureSidecar(), manifestSha256: "0".repeat(64) });
    await expect(
      importBackup({
        infraDir,
        file,
        identityFile: fixture("fixture-identity.txt"),
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow("This file does not match its sidecar");
    expect(readdirSync(backupsRoot).some(coreServices.isBackupImportEntry)).toBe(false);
    expect(readdirSync(backupsRoot)).not.toContain(NAME);
  });

  it("refuses a file whose bytes differ from its sidecar's digest", async () => {
    const file = fixture("fixture-backup.omxbackup");
    const sidecar = fixtureSidecar();
    writeSidecarBeside(file, {
      ...sidecar,
      payload: {
        ...sidecar.payload,
        encrypted: false,
        recipients: [],
        file: `${sidecar.instance}.${NAME}.omxbackup`,
      },
    });
    await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow(
      "This file does not match its sidecar",
    );
    expect(leftovers()).toEqual([]);
    expect(readdirSync(backupsRoot)).not.toContain(NAME);
  });

  it.each(["unsupported", "invalid JSON", "oversized", "directory"])(
    "refuses a present %s sidecar",
    async (kind) => {
      const file = fixture("fixture-backup.omxbackup");
      const path = `${file}.json`;
      if (kind === "directory") mkdirSync(path);
      else if (kind === "unsupported")
        writeSidecarBeside(file, { ...fixtureSidecar(), version: 2 });
      else writeFileSync(path, kind === "oversized" ? "x".repeat(256 * 1024 + 1) : "{");
      await expect(importBackup({ infraDir, file, now: FIXTURE_NOW })).rejects.toThrow(/sidecar/);
      expect(existsSync(backupDir(NAME))).toBe(false);
    },
  );

  it("reports a verified pair on import", async ({ onTestFinished }) => {
    vi.setSystemTime(FIXTURE_NOW);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const file = fixture("fixture-backup.omxbackup.age");
    const sidecar = fixtureSidecar();
    writeSidecarBeside(file, sidecar);
    const result = await runCli([
      "backup",
      "import",
      file,
      "--identity",
      fixture("fixture-identity.txt"),
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Sidecar verified");
  });

  it("refuses an encrypted file without an identity before writing", async () => {
    await expect(
      importBackup({ infraDir, file: fixture("fixture-backup.omxbackup.age") }),
    ).rejects.toThrow("This file is encrypted; pass --identity <age identity file>");
    expect(readdirSync(backupsRoot)).toEqual([]);
    expect(storeLock.calls).toBe(0);
  });

  it("refuses an identity that does not open the file and leaves no leftover", async () => {
    const identityFile = fixture("fixture-identity-pq.txt");
    const error = await refusal(
      importBackup({
        infraDir,
        file: fixture("fixture-backup.omxbackup.age"),
        identityFile,
        now: FIXTURE_NOW,
      }),
    );
    expect(error.message).toBe("no identity matched any of the file's recipients");
    for (const secret of secretsOf(identityFile)) expect(error.message).not.toContain(secret);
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

  it("uses the current host limit after waiting for the import lock", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "90");
    const policy = join(infraDir, ".env");
    writeFileSync(policy, "RETENTION_BACKUP_DAYS=60\n", { mode: 0o600 });
    await coreServices.commitConfigurationGeneration({
      infraDir,
      services: [],
      input: {
        domain: "maps.example.test",
        selectedRoots: [],
        serviceConfigs: [],
        serviceSecrets: [],
      },
    });
    const file = await portableOf({
      createdAt: DAY(0).toISOString(),
      expiresAt: DAY(90).toISOString(),
    });
    let pending: ReturnType<typeof importBackup> | undefined;
    await coreServices.withBackupStoreLock(infraDir, async () => {
      pending = importBackup({ infraDir, file, now: DAY(45) });
      await vi.waitFor(() => expect(storeLock.calls).toBe(2));
      writeFileSync(policy, "RETENTION_BACKUP_DAYS=21\n");
    });
    await expect(pending).rejects.toThrow(
      `This backup expired on ${DAY(21).toISOString()} and cannot be imported`,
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
    [
      "a truncated file",
      (bytes: Buffer) => bytes.subarray(0, bytes.length - 2048),
      "The portable backup file is truncated",
    ],
    [
      "a changed component byte",
      (bytes: Buffer) => {
        const changed = Buffer.from(bytes);
        const at = changed.indexOf("PaxHeader/search__index.bin") + 3 * 512;
        changed[at] = (changed[at] ?? 0) ^ 0xff;
        return changed;
      },
      "Component search__index.bin does not match its manifest digest",
    ],
    [
      "data after the end blocks",
      (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(512, 1)]),
      "The portable backup file has data after its end blocks",
    ],
    [
      "a file without its manifest first",
      // The manifest member: extended header, its records, the ustar header
      // and the manifest padded to 2,560 bytes.
      (bytes: Buffer) => bytes.subarray(3 * 512 + 2560),
      "The portable backup file must begin with manifest.json",
    ],
    [
      "a file that is not a tar archive",
      () => Buffer.alloc(1024, "not a backup\n"),
      "The portable backup file has an invalid header",
    ],
  ])("refuses %s and leaves nothing behind", async (_label, change, message) => {
    const plain = readFileSync(fixture("fixture-backup.omxbackup"));
    const file = join(cwd, "changed.omxbackup");
    writeFileSync(file, change(plain));
    expect((await refusal(importBackup({ infraDir, file, now: FIXTURE_NOW }))).message).toBe(
      message,
    );
    expect(readdirSync(backupsRoot).filter((name) => !name.startsWith(".backup-store"))).toEqual(
      [],
    );
  });

  it("refuses a truncated encrypted file and leaves nothing behind", async () => {
    const cipher = readFileSync(fixture("fixture-backup.omxbackup.age"));
    const file = join(cwd, "cut.omxbackup.age");
    writeFileSync(file, cipher.subarray(0, cipher.length - 100));
    const identityFile = fixture("fixture-identity.txt");
    const error = await refusal(importBackup({ infraDir, file, identityFile, now: FIXTURE_NOW }));
    // The age STREAM refusal: the cut chunk fails its authentication tag.
    expect(error.message).toBe("invalid tag");
    for (const secret of secretsOf(identityFile)) expect(error.message).not.toContain(secret);
    expect(readdirSync(backupsRoot).filter((name) => !name.startsWith(".backup-store"))).toEqual(
      [],
    );
  });

  it.each([
    ["a plain file", "fixture-backup.omxbackup", undefined],
    ["an encrypted file", "fixture-backup.omxbackup.age", "fixture-identity.txt"],
  ])(
    "stops %s mid-extraction, leaves nothing behind and releases the lock",
    async (_label, name, identity) => {
      const file = fixture(name);
      const identityFile = identity === undefined ? undefined : fixture(identity);
      const interrupt = new AbortController();
      let stagedWhenStopped: string[] = [];
      let lockHeldWhenStopped = 0;
      extraction.afterFirstChunk = () => {
        stagedWhenStopped = leftovers();
        lockHeldWhenStopped = storeLock.depth;
        interrupt.abort(new BackupImportInterruptedError());
      };
      const input = {
        infraDir,
        file,
        ...(identityFile === undefined ? {} : { identityFile }),
        now: FIXTURE_NOW,
      };
      const error = await refusal(importBackup({ ...input, signal: interrupt.signal }));
      expect(error).toBeInstanceOf(BackupImportInterruptedError);
      expect(error.message).toBe("The import was interrupted; nothing was imported");
      expect(stagedWhenStopped).toHaveLength(1);
      expect(lockHeldWhenStopped).toBe(1);
      expect(leftovers()).toEqual([]);
      expect(existsSync(backupDir(NAME))).toBe(false);
      extraction.afterFirstChunk = null;
      await expect(importBackup(input)).resolves.toMatchObject({ name: NAME });
      expect(storeLock.depth).toBe(0);
    },
  );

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

  it("prints the backup's name, time and release", async ({ onTestFinished }) => {
    vi.setSystemTime(FIXTURE_NOW);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const result = await runCli([
      "backup",
      "import",
      fixture("fixture-backup.omxbackup.age"),
      "--identity",
      fixture("fixture-identity.txt"),
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(NAME);
    expect(result.stdout).toContain("2026-12-01T04:23:00.000Z");
    expect(result.stdout).toContain("v1.0.0");
    expect(result.stdout).toContain("No sidecar");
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
