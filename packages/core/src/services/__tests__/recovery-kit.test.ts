import { randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack as packTar } from "tar-stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as journalModule from "../../erasure-journal";
import { appendErasureRequest, initializeErasureJournal } from "../../erasure-journal";
import { commitConfigurationGeneration } from "../configuration-generation";
import { ensureInstanceId, readInstanceId } from "../instance-id";
import {
  RECOVERY_KIT_OPTIONAL_PATHS,
  RECOVERY_KIT_PATHS,
  readKeyFile,
  readRecoveryKit,
  writeRecoveryKit,
} from "../recovery-kit";
import type { LoadedService } from "../types";

vi.mock("../../erasure-journal", async (original) => {
  const actual = await original<typeof import("../../erasure-journal")>();
  return { ...actual, readErasureJournalBytes: vi.fn(actual.readErasureJournalBytes) };
});

// Frozen once released: every later release must read this kit. Never edit
// the fixture; a new kit file is added as an optional path instead.
interface FixtureEntry {
  path: string;
  mode: number;
  base64: string;
}

const fixture = (name: string): FixtureEntry[] =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const fixturePaths = (name: string) => fixture(name).map((entry) => entry.path);

const KEYS = {
  secrets: Buffer.alloc(32, 7).toString("base64url"),
  journal: Buffer.alloc(32, 9).toString("base64url"),
  offline: Buffer.alloc(32, 11).toString("base64url"),
};

let actualReadJournalBytes: typeof journalModule.readErasureJournalBytes;
let tmp: string;
beforeAll(async () => {
  actualReadJournalBytes = (
    await vi.importActual<typeof import("../../erasure-journal")>("../../erasure-journal")
  ).readErasureJournalBytes;
});
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-recovery-kit-"));
});
afterEach(() => {
  vi.mocked(journalModule.readErasureJournalBytes).mockImplementation(actualReadJournalBytes);
  rmSync(tmp, { recursive: true, force: true });
});

type TarEntry =
  | { path: string; mode: number; bytes: Buffer }
  | { path: string; mode: number; link: string }
  | { path: string; mode: number; directory: true };

class TarBuilder {
  entries: TarEntry[];
  constructor(entries: TarEntry[]) {
    this.entries = entries;
  }
  drop(path: string) {
    this.entries = this.entries.filter((entry) => entry.path !== path);
    return this;
  }
  replace(path: string, contents: string | Buffer) {
    this.entries = this.entries.map((entry) =>
      entry.path === path ? { path, mode: entry.mode, bytes: Buffer.from(contents) } : entry,
    );
    return this;
  }
  add(path: string, contents: string | Buffer, mode = 0o600) {
    this.entries.push({ path, mode, bytes: Buffer.from(contents) });
    return this;
  }
  link(path: string, target: string) {
    this.drop(path);
    this.entries.push({ path, mode: 0o777, link: target });
    return this;
  }
  directory(path: string) {
    this.entries.push({ path, mode: 0o700, directory: true });
    return this;
  }
  async write(file: string): Promise<string> {
    const tar = packTar();
    const chunks: Buffer[] = [];
    const collected = (async () => {
      for await (const chunk of tar) chunks.push(chunk as Buffer);
    })();
    for (const entry of this.entries) {
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error | null) => (error ? reject(error) : resolve());
        if ("link" in entry) {
          tar.entry(
            { name: entry.path, mode: entry.mode, type: "symlink", linkname: entry.link },
            done,
          );
        } else if ("directory" in entry) {
          tar.entry({ name: entry.path, mode: entry.mode, type: "directory" }, done);
        } else {
          tar.entry(
            { name: entry.path, mode: entry.mode, type: "file", size: entry.bytes.length },
            entry.bytes,
            done,
          );
        }
      });
    }
    tar.finalize();
    await collected;
    writeFileSync(file, Buffer.concat(chunks), { mode: 0o600 });
    return file;
  }
}

const fixtureBuilder = (name: string) =>
  new TarBuilder(
    fixture(name).map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      bytes: Buffer.from(entry.base64, "base64"),
    })),
  );

async function kitFromFixture(
  name: string,
  change: { add?: Record<string, string>; platform?: Record<string, unknown> } = {},
): Promise<string> {
  const builder = fixtureBuilder(name);
  for (const [path, contents] of Object.entries(change.add ?? {})) builder.add(path, contents);
  if (change.platform) builder.replace("platform.json", JSON.stringify(change.platform));
  return builder.write(join(tmp, `kit-${randomUUID()}.tar`));
}

async function buildKit(change: (kit: TarBuilder) => unknown): Promise<string> {
  const builder = fixtureBuilder("recovery-kit-v1.json");
  change(builder);
  return builder.write(join(tmp, `kit-${randomUUID()}.tar`));
}

/** A journal valid under a key other than the fixture's. */
function journalForOtherKey(): Buffer {
  const directory = join(tmp, `other-${randomUUID()}`);
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, "journal.jsonl");
  initializeErasureJournal(path, Buffer.alloc(32, 3));
  return readFileSync(path);
}

function service(id: string): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `example/${id}`, tag: "1" },
    },
    directory: `/trusted/services/${id}`,
    isBuiltIn: true,
    enabled: false,
  };
}

/** An instance directory holding everything the kit reads, as the render leaves it. */
async function infraWithKeysJournalAndGeneration(
  options: { platform?: Record<string, unknown> } = {},
): Promise<string> {
  const infra = join(tmp, "infra", "docker");
  mkdirSync(join(infra, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(infra, ".env"), "DOMAIN=maps.example.test\n", { mode: 0o600 });
  for (const [file, value] of [
    ["secrets-key", KEYS.secrets],
    ["erasure-journal-key", KEYS.journal],
    ["offline-package-principal-key", KEYS.offline],
  ] as const) {
    writeFileSync(join(infra, "secrets", file), value, { mode: 0o444 });
    chmodSync(join(infra, "secrets", file), 0o444);
  }
  mkdirSync(join(infra, "data", "erasure"), { recursive: true });
  chmodSync(join(infra, "data", "erasure"), 0o700);
  initializeErasureJournal(
    join(infra, "data", "erasure", "journal.jsonl"),
    Buffer.from(KEYS.journal, "base64url"),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  if (options.platform) {
    await commitConfigurationGeneration({
      infraDir: infra,
      services: [service("alpha")],
      input: {
        domain: "maps.example.test",
        selectedRoots: ["alpha"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
        platform: options.platform,
      } as never,
    });
  }
  return infra;
}

const journalPath = (infra: string) => join(infra, "data", "erasure", "journal.jsonl");

/** The next `times` journal reads see the file change during the read. */
function journalChangesDuringRead(times: number) {
  let remaining = times;
  vi.mocked(journalModule.readErasureJournalBytes).mockImplementation((path: string) => {
    if (remaining > 0) {
      remaining -= 1;
      throw new journalModule.JournalChangedError("Erasure journal journal changed");
    }
    return actualReadJournalBytes(path);
  });
}

describe("the recovery kit", () => {
  it("reads the committed v1 kit that every later release must read", async () => {
    const kit = await readRecoveryKit(await kitFromFixture("recovery-kit-v1.json"));
    expect([...kit.entries.keys()].sort()).toEqual(fixturePaths("recovery-kit-v1.json").sort());
    expect(kit.unknownPaths).toEqual([]);
    expect(kit.platform.version).toBe(1);
    expect(kit.instanceId).toBe("5b0f2c3e-8a4d-4c1e-9f7a-2d6b8e1c4a90");
    expect(kit.journal).toEqual({ coverageStartedAt: "2026-12-01T00:00:00.000Z", requests: 1 });
    expect(kit.entries.get(RECOVERY_KIT_PATHS.secretsKey)?.mode).toBe(0o444);
  });

  it("pins the kit's paths, the optional files and their order", () => {
    expect(fixturePaths("recovery-kit-v1.json")).toEqual([
      ...Object.values(RECOVERY_KIT_PATHS),
      ...RECOVERY_KIT_OPTIONAL_PATHS,
    ]);
  });

  it("accepts a kit a later release extended and reports what it does not know", async () => {
    const kit = await readRecoveryKit(
      await kitFromFixture("recovery-kit-v1.json", {
        add: { "secrets/new-key": "x" },
        platform: { version: 1, futureField: { source: "database", value: 1 } },
      }),
    );
    expect(kit.unknownPaths).toEqual(["secrets/new-key"]);
    expect(kit.entries.has("secrets/new-key")).toBe(false);
    expect(kit.platform).toHaveProperty("futureField");
  });

  it("writes a kit that reads back with modes, platform, instance id and a bound journal", async () => {
    const infra = await infraWithKeysJournalAndGeneration({
      platform: { version: 1, backupRetentionDays: { source: "database", value: 14 } },
    });
    await appendErasureRequest(journalPath(infra), Buffer.from(KEYS.journal, "base64url"), "u1");
    const out = join(tmp, "recovery-kit.tar");
    const result = await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    expect((kit.entries.get("secrets/secrets-key")?.mode ?? 0) & 0o777).toBe(0o444);
    expect(kit.entries.get(RECOVERY_KIT_PATHS.journal)?.mode).toBe(0o600);
    expect(kit.entries.get(RECOVERY_KIT_PATHS.instanceId)?.mode).toBe(0o644);
    expect(kit.platform.backupRetentionDays).toEqual({ source: "database", value: 14 });
    expect(kit.instanceId).toBe(readInstanceId(infra));
    expect(result.journal).toEqual(kit.journal);
    expect(result.journal).toEqual({ coverageStartedAt: "2026-12-01T00:00:00.000Z", requests: 1 });
    expect(kit.entries.get(RECOVERY_KIT_PATHS.env)?.bytes.toString()).toBe(
      "DOMAIN=maps.example.test\n",
    );
    expect(kit.unknownPaths).toEqual([]);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it("records version 1 alone without a generation, the default selection without a file, and present optional files", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    mkdirSync(join(infra, "secrets", "transitous-api-keys"), { recursive: true });
    writeFileSync(join(infra, "secrets", "transitous-api-keys", "api-keys.json"), "{}\n", {
      mode: 0o600,
    });
    const out = join(tmp, "recovery-kit.tar");
    await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    expect(kit.platform).toEqual({ version: 1 });
    const selection = JSON.parse(
      kit.entries.get(RECOVERY_KIT_PATHS.serviceSelection)?.bytes.toString() ?? "",
    );
    expect(Array.isArray(selection.selected)).toBe(true);
    expect([...kit.entries.keys()]).toEqual([
      ...Object.values(RECOVERY_KIT_PATHS),
      "secrets/transitous-api-keys/api-keys.json",
    ]);
  });

  it("refuses to write a kit whose key the render would refuse", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    rmSync(join(infra, "secrets", "offline-package-principal-key"));
    writeFileSync(join(infra, "secrets", "offline-package-principal-key"), `${KEYS.offline}\n`, {
      mode: 0o444,
    });
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).rejects.toThrow(
      "is not canonical base64url-encoded 32-byte data",
    );
  });

  it("retries a journal that changed during the read and fails after three", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    journalChangesDuringRead(2);
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).resolves.toBeDefined();
    journalChangesDuringRead(3);
    await expect(writeRecoveryKit(infra, join(tmp, "kit2.tar"))).rejects.toThrow(
      "The erasure journal kept changing while the backup was written; try again",
    );
  });

  it("does not take the journal lock, so a concurrent erasure succeeds", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const key = Buffer.from(KEYS.journal, "base64url");
    // A journal operation holds the lock throughout the write.
    mkdirSync(`${journalPath(infra)}.lock`, { mode: 0o700 });
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).resolves.toBeDefined();
    rmSync(`${journalPath(infra)}.lock`, { recursive: true });
    const writing = writeRecoveryKit(infra, join(tmp, "kit2.tar"));
    await expect(
      appendErasureRequest(journalPath(infra), key, randomUUID()),
    ).resolves.toBeDefined();
    await writing;
  });

  it.each([
    ["a missing secrets key", (k: TarBuilder) => k.drop("secrets/secrets-key"), "has no"],
    [
      "a key with a trailing newline",
      (k: TarBuilder) => k.replace("secrets/secrets-key", `${"A".repeat(43)}\n`),
      "not canonical",
    ],
    ["a traversing path", (k: TarBuilder) => k.add("../etc/passwd", "x"), "unsafe path"],
    ["an absolute path", (k: TarBuilder) => k.add("/etc/passwd", "x"), "unsafe path"],
    ["a symbolic link", (k: TarBuilder) => k.link("env", "/etc/passwd"), "not a regular file"],
    ["a directory entry", (k: TarBuilder) => k.directory("secrets/more"), "not a regular file"],
    ["a duplicated path", (k: TarBuilder) => k.add("env", "DOMAIN=other.example.test\n"), "twice"],
    [
      "a journal bound to another key",
      (k: TarBuilder) => k.replace("data/erasure/journal.jsonl", journalForOtherKey()),
      "erasure journal is unusable",
    ],
    [
      "a platform.json of another version",
      (k: TarBuilder) => k.replace("platform.json", "{}"),
      "version 1",
    ],
    [
      "an instance-id that is not a UUID",
      (k: TarBuilder) => k.replace("instance-id", "abc\n"),
      "not a UUID",
    ],
  ])("refuses a kit with %s", async (_name, change, message) => {
    await expect(readRecoveryKit(await buildKit(change))).rejects.toThrow(message);
  });

  it("writes an instance id once and keeps it", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    expect(readInstanceId(infra)).toBeNull();
    const first = ensureInstanceId(infra);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(ensureInstanceId(infra)).toBe(first);
    expect(statSync(join(infra, "state", "instance-id")).mode & 0o777).toBe(0o644);
  });
});

describe("reading a key file", () => {
  const keyPath = () => join(tmp, "secrets-key");
  beforeEach(() => {
    writeFileSync(keyPath(), KEYS.secrets, { mode: 0o444 });
  });

  it("returns the bytes and mode of a regular file", () => {
    expect(readKeyFile(keyPath(), "The key file")).toEqual({
      bytes: Buffer.from(KEYS.secrets),
      mode: statSync(keyPath()).mode & 0o7777,
    });
  });

  it("refuses a symbolic link", () => {
    symlinkSync(keyPath(), join(tmp, "linked"));
    expect(() => readKeyFile(join(tmp, "linked"), "The key file")).toThrow(
      "The key file must be a regular file",
    );
  });

  it("refuses a file with a second hard link", () => {
    linkSync(keyPath(), join(tmp, "second"));
    expect(() => readKeyFile(keyPath(), "The key file")).toThrow(
      "The key file must have exactly one link",
    );
  });

  it("refuses an oversized file", () => {
    writeFileSync(join(tmp, "large"), "A".repeat(4097));
    expect(() => readKeyFile(join(tmp, "large"), "The key file")).toThrow(
      "The key file exceeds the size limit",
    );
  });

  it("names a missing file without its contents", () => {
    expect(() => readKeyFile(join(tmp, "missing"), "The key file")).toThrow(
      "The key file cannot be read; render the configuration first",
    );
  });
});
