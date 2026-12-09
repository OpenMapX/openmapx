import {
  closeSync,
  constants,
  createReadStream,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { extract as extractTar, pack as packTar } from "tar-stream";
import { readBoundedRegularFile } from "../bounded-regular-file";
import {
  JournalChangedError,
  parseErasureJournal,
  readErasureJournalBytes,
} from "../erasure-journal";
import { readAppliedPlatformConfiguration } from "./configuration-generation";
import { DEFAULT_SELECTED_SERVICE_IDS } from "./core-service-ids";
import { serviceSelectionPath } from "./deployment";
import { ensureInstanceId, INSTANCE_ID_FILE, parseInstanceId } from "./instance-id";
import { normalizeServiceIds } from "./selection";

/**
 * The kit's paths. Every later release's `restore-instance` reads them, so a
 * path never changes meaning; new files are only ever added as optional.
 */
export const RECOVERY_KIT_PATHS = {
  env: "env",
  platform: "platform.json",
  instanceId: "instance-id",
  serviceSelection: "service-selection.json",
  secretsKey: "secrets/secrets-key",
  erasureJournalKey: "secrets/erasure-journal-key",
  offlinePackagePrincipalKey: "secrets/offline-package-principal-key",
  journal: "data/erasure/journal.jsonl",
} as const;

/** Operator-authored files the render cannot regenerate, in the kit when present. */
export const RECOVERY_KIT_OPTIONAL_PATHS = [
  "secrets/transitous-api-keys/api-keys.json",
  "secrets/transitous-feed-proxy.age",
  "artifact-transfer-policy.json",
] as const;

export interface RecoveryKitEntry {
  path: string;
  mode: number;
  bytes: Buffer;
}

export interface RecoveryKit {
  /** The required and optional paths only. */
  entries: ReadonlyMap<string, RecoveryKitEntry>;
  /** Regular files a later release added; `restore-instance` never writes them. */
  unknownPaths: string[];
  /** Parsed as JSON only; `restore-instance` applies the platform schema itself. */
  platform: Record<string, unknown> & { version: 1 };
  instanceId: string;
  journal: { coverageStartedAt: string; requests: number };
}

export interface RecoveryKitJournalSummary {
  coverageStartedAt: string;
  requests: number;
}

const KEY_PATHS = [
  RECOVERY_KIT_PATHS.secretsKey,
  RECOVERY_KIT_PATHS.erasureJournalKey,
  RECOVERY_KIT_PATHS.offlinePackagePrincipalKey,
] as const;
const REQUIRED_PATHS: readonly string[] = Object.values(RECOVERY_KIT_PATHS);
const KNOWN_PATHS = new Set<string>([...REQUIRED_PATHS, ...RECOVERY_KIT_OPTIONAL_PATHS]);
const PATH_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PATH_LENGTH = 1024;
const MAX_KIT_ENTRIES = 1024;
const MAX_KIT_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_KIT_BYTES = 256 * 1024 * 1024;
const MAX_KEY_BYTES = 4096;
const MAX_ENV_BYTES = 1024 * 1024;
const MAX_SELECTION_BYTES = 64 * 1024;
const MAX_OPTIONAL_BYTES = 4 * 1024 * 1024;
const JOURNAL_CHANGED_MESSAGE =
  "The erasure journal kept changing while the backup was written; try again";

/**
 * The render's rule for a platform key: exactly 43 characters of canonical
 * base64url that decode to 32 bytes, with no newline.
 */
function isCanonicalPlatformKey(value: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * A key file's bytes and mode, read without following a link, from a regular
 * file with one link and at most 4 KiB, through the descriptor it checked.
 * The bytes never reach a message or a log.
 */
export function readKeyFile(path: string, label: string): { bytes: Buffer; mode: number } {
  try {
    return readBoundedRegularFile(path, { maxBytes: MAX_KEY_BYTES, label });
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error(`${label} cannot be read; render the configuration first`);
    }
    throw error;
  }
}

function readOptionalFile(path: string, label: string, maxBytes: number) {
  try {
    return readBoundedRegularFile(path, { maxBytes, label });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function readServiceSelection(infraDir: string): { bytes: Buffer; mode: number } {
  const file = readOptionalFile(
    serviceSelectionPath(infraDir),
    "The service selection file",
    MAX_SELECTION_BYTES,
  );
  if (file !== null) return file;
  // Without the file the default selection applies; the kit records it in the file's own form.
  const selected = normalizeServiceIds(DEFAULT_SELECTED_SERVICE_IDS);
  return { bytes: Buffer.from(`${JSON.stringify({ selected }, null, 2)}\n`), mode: 0o600 };
}

function readJournalWithRetries(path: string, attempts: number): Buffer {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return readErasureJournalBytes(path);
    } catch (error) {
      if (!(error instanceof JournalChangedError)) throw error;
      if (attempt >= attempts) throw new Error(JOURNAL_CHANGED_MESSAGE, { cause: error });
    }
  }
}

async function packEntries(entries: readonly RecoveryKitEntry[]): Promise<Buffer> {
  const tar = packTar();
  const chunks: Buffer[] = [];
  const collected = (async () => {
    for await (const chunk of tar) chunks.push(chunk as Buffer);
  })();
  const mtime = new Date();
  for (const entry of entries) {
    await new Promise<void>((resolve, reject) => {
      tar.entry(
        {
          name: entry.path,
          type: "file",
          mode: entry.mode,
          size: entry.bytes.length,
          mtime,
          uid: 0,
          gid: 0,
        },
        entry.bytes,
        (error) => (error ? reject(error) : resolve()),
      );
    });
  }
  tar.finalize();
  await collected;
  return Buffer.concat(chunks);
}

function writeNewFile(path: string, bytes: Buffer, mode: number): void {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    fchmodSync(fd, mode);
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes `recovery-kit.tar`: what an instance needs beyond its database to
 * read its own data, with each file's mode as read. The journal is read
 * last, without its lock, so a concurrent erasure never fails; a journal
 * that changed during the read is read again, up to `readAttempts` times.
 * The written journal must be bound to the written key.
 */
export async function writeRecoveryKit(
  infraDir: string,
  outFile: string,
  options: { readAttempts?: number } = {},
): Promise<{ journal: RecoveryKitJournalSummary }> {
  const attempts = options.readAttempts ?? 3;
  const entries: RecoveryKitEntry[] = [];
  const add = (path: string, file: { bytes: Buffer; mode: number }) =>
    entries.push({ path, mode: file.mode & 0o7777, bytes: file.bytes });

  let env: { bytes: Buffer; mode: number };
  try {
    env = readBoundedRegularFile(join(infraDir, ".env"), {
      maxBytes: MAX_ENV_BYTES,
      label: "The deployment environment infra/docker/.env",
    });
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error("The deployment environment infra/docker/.env cannot be read");
    }
    throw error;
  }
  add(RECOVERY_KIT_PATHS.env, env);

  const platform = readAppliedPlatformConfiguration(infraDir) ?? { version: 1 };
  add(RECOVERY_KIT_PATHS.platform, {
    bytes: Buffer.from(`${JSON.stringify(platform, null, 2)}\n`),
    mode: 0o600,
  });

  const instanceId = ensureInstanceId(infraDir);
  const instanceFile = readBoundedRegularFile(join(infraDir, INSTANCE_ID_FILE), {
    maxBytes: 64,
    label: "The instance id file",
  });
  if (parseInstanceId(instanceFile.bytes.toString("utf8")) !== instanceId) {
    throw new Error(`${INSTANCE_ID_FILE} changed while the backup was written`);
  }
  add(RECOVERY_KIT_PATHS.instanceId, instanceFile);

  add(RECOVERY_KIT_PATHS.serviceSelection, readServiceSelection(infraDir));

  let erasureKey: Buffer | undefined;
  for (const path of KEY_PATHS) {
    const label = `The key file ${path}`;
    const file = readKeyFile(join(infraDir, path), label);
    const encoded = file.bytes.toString("utf8");
    if (!isCanonicalPlatformKey(encoded)) {
      throw new Error(`${label} is not canonical base64url-encoded 32-byte data`);
    }
    if (path === RECOVERY_KIT_PATHS.erasureJournalKey) {
      erasureKey = Buffer.from(encoded, "base64url");
    }
    add(path, file);
  }
  if (erasureKey === undefined) throw new Error("The erasure journal key was not read");

  const optional: RecoveryKitEntry[] = [];
  for (const path of RECOVERY_KIT_OPTIONAL_PATHS) {
    const file = readOptionalFile(join(infraDir, path), `The file ${path}`, MAX_OPTIONAL_BYTES);
    if (file !== null) optional.push({ path, mode: file.mode & 0o7777, bytes: file.bytes });
  }

  // Last, after every dump and archive: an erasure appended before now is in the kit.
  const journalBytes = readJournalWithRetries(join(infraDir, RECOVERY_KIT_PATHS.journal), attempts);
  const journal = parseErasureJournal(journalBytes, erasureKey);
  add(RECOVERY_KIT_PATHS.journal, { bytes: journalBytes, mode: 0o600 });

  writeNewFile(outFile, await packEntries([...entries, ...optional]), 0o600);
  return {
    journal: {
      coverageStartedAt: journal.coverageStartedAt.toISOString(),
      requests: journal.requests.length,
    },
  };
}

function assertKitPath(path: string): void {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) {
    throw new Error("The recovery kit holds a path that is empty or too long");
  }
  if (!path.split("/").every((component) => PATH_COMPONENT.test(component))) {
    throw new Error(`The recovery kit holds an unsafe path ${JSON.stringify(path)}`);
  }
}

async function readKitEntries(file: string): Promise<Map<string, RecoveryKitEntry>> {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stats = fstatSync(fd);
  if (!stats.isFile()) {
    closeSync(fd);
    throw new Error("The recovery kit must be a regular file");
  }
  if (stats.size > MAX_KIT_BYTES) {
    closeSync(fd);
    throw new Error("The recovery kit exceeds the size limit");
  }
  const source = createReadStream("", { fd, autoClose: true });
  const tar = extractTar();
  source.on("error", (error) => tar.destroy(error));
  source.pipe(tar);
  const entries = new Map<string, RecoveryKitEntry>();
  let total = 0;
  try {
    for await (const entry of tar) {
      const { name, type, mode, size } = entry.header;
      if (entries.size >= MAX_KIT_ENTRIES) throw new Error("The recovery kit has too many entries");
      assertKitPath(name);
      if (type !== "file") {
        throw new Error(`The recovery kit entry ${name} is not a regular file`);
      }
      if (entries.has(name)) throw new Error(`The recovery kit holds ${name} twice`);
      if (size === undefined || size > MAX_KIT_ENTRY_BYTES) {
        throw new Error(`The recovery kit entry ${name} exceeds the size limit`);
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const data of entry) {
        const chunk = data as Buffer;
        length += chunk.length;
        total += chunk.length;
        if (length > MAX_KIT_ENTRY_BYTES || total > MAX_KIT_BYTES) {
          throw new Error("The recovery kit exceeds the size limit");
        }
        chunks.push(chunk);
      }
      entries.set(name, { path: name, mode: (mode ?? 0) & 0o7777, bytes: Buffer.concat(chunks) });
    }
  } finally {
    source.destroy();
  }
  return entries;
}

/**
 * Reads a recovery kit in whichever release is installed. It refuses only
 * what no release writes: a missing required path, an unsafe path, a link or
 * any other entry that is not a regular file, a key that breaks the render's
 * rule, a journal that does not parse or is not bound to the kit's key, a
 * `platform.json` that is not an object with `version: 1` and an
 * `instance-id` that is not a UUID. Other regular files are reported in
 * `unknownPaths`.
 */
export async function readRecoveryKit(file: string): Promise<RecoveryKit> {
  const all = await readKitEntries(file);
  for (const path of REQUIRED_PATHS) {
    if (!all.has(path)) throw new Error(`The recovery kit has no ${path}`);
  }
  const bytesOf = (path: string) => (all.get(path) as RecoveryKitEntry).bytes;

  for (const path of KEY_PATHS) {
    if (!isCanonicalPlatformKey(bytesOf(path).toString("utf8"))) {
      throw new Error(`The recovery kit's ${path} is not canonical base64url-encoded 32-byte data`);
    }
  }
  const erasureKey = Buffer.from(
    bytesOf(RECOVERY_KIT_PATHS.erasureJournalKey).toString("utf8"),
    "base64url",
  );
  let journal: ReturnType<typeof parseErasureJournal>;
  try {
    journal = parseErasureJournal(bytesOf(RECOVERY_KIT_PATHS.journal), erasureKey);
  } catch (error) {
    throw new Error(`The recovery kit's erasure journal is unusable: ${(error as Error).message}`);
  }

  let platform: unknown;
  try {
    platform = JSON.parse(bytesOf(RECOVERY_KIT_PATHS.platform).toString("utf8"));
  } catch {
    throw new Error("The recovery kit's platform.json is not JSON");
  }
  if (
    platform === null ||
    typeof platform !== "object" ||
    Array.isArray(platform) ||
    (platform as { version?: unknown }).version !== 1
  ) {
    throw new Error("The recovery kit's platform.json is not an object with version 1");
  }

  const instanceId = parseInstanceId(bytesOf(RECOVERY_KIT_PATHS.instanceId).toString("utf8"));
  if (instanceId === null) throw new Error("The recovery kit's instance-id is not a UUID");

  const entries = new Map<string, RecoveryKitEntry>();
  const unknownPaths: string[] = [];
  for (const [path, entry] of all) {
    if (KNOWN_PATHS.has(path)) entries.set(path, entry);
    else unknownPaths.push(path);
  }
  return {
    entries,
    unknownPaths,
    platform: platform as Record<string, unknown> & { version: 1 },
    instanceId,
    journal: {
      coverageStartedAt: journal.coverageStartedAt.toISOString(),
      requests: journal.requests.length,
    },
  };
}
