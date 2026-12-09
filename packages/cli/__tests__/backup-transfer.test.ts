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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";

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
