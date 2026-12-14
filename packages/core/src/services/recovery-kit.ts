import { createHash } from "node:crypto";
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
import {
  type TrustedConfigurationPayload,
  trustedConfigurationPayloadSchema,
} from "../ops/trusted-config";
import {
  currentConfigurationGeneration,
  readAppliedConfiguration,
  readAppliedPlatformConfiguration,
  savedOsmQuerySettings,
} from "./configuration-generation";
import { serviceSelectionPath } from "./deployment";
import { ensureInstanceId, INSTANCE_ID_FILE, parseInstanceId } from "./instance-id";
import {
  readRecoveryOverrides,
  recoveryOverrideEntry,
  SERVICE_OVERRIDES_PATH,
} from "./recovery-kit-services";
import {
  CATALOG_PAIR_PATH,
  FEED_OVERLAY_PATH,
  readRecoveryTransit,
  transitRecoveryEntries,
} from "./recovery-kit-transit";

/**
 * The kit's paths. Every later release's `restore-instance` reads them, so a
 * path never changes meaning; new files are only ever added as optional.
 */
export const RECOVERY_KIT_PATHS = {
  env: "env",
  platform: "platform.json",
  instanceId: "instance-id",
  secretsKey: "secrets/secrets-key",
  erasureJournalKey: "secrets/erasure-journal-key",
  offlinePackagePrincipalKey: "secrets/offline-package-principal-key",
  journal: "data/erasure/journal.jsonl",
} as const;

/**
 * Files in the kit only when the host has them. `service-selection.json` is
 * the operator's service selection; without it the restored release's
 * defaults apply. The others are operator-authored files the render cannot
 * regenerate.
 */
export const RECOVERY_KIT_OPTIONAL_PATHS = [
  "service-selection.json",
  "secrets/transitous-api-keys/api-keys.json",
  "secrets/transitous-feed-proxy.age",
  "artifact-transfer-policy.json",
] as const;

type RecoveryKitOptionalPath = (typeof RECOVERY_KIT_OPTIONAL_PATHS)[number];

/**
 * In the kit only when the host has an applied generation: the service
 * settings, integration settings and service secrets it was rendered from,
 * extensions' generated secrets among them. The database holds them too, but
 * only the API projects them into a render, and a fresh host renders before
 * the API runs. It is a secret file, mode 0600.
 * It includes the old host's provisioned database connection strings; the
 * render drops them and uses the new host's role credentials. The kit's `.env`
 * already holds the Postgres superuser password, so the kit is as sensitive
 * as the host.
 *
 * `{ "version": 1, "serviceConfigs", "serviceSecrets",
 * "osmQueryPrimaryEngine"?, "osmQueryAllowPublicOverpass"?, "transitCredentialsRevision"? }`, each field as the trusted configuration
 * payload holds it. A reader ignores other top-level fields.
 */
export const RECOVERY_KIT_CONFIGURATION_PATH = "configuration.json";

/** What the kit's `configuration.json` gives the render, in place of an applied generation's. */
export type RecoveryKitConfiguration = Pick<
  TrustedConfigurationPayload,
  | "serviceConfigs"
  | "serviceSecrets"
  | "transitCredentialsRevision"
  | "osmQueryPrimaryEngine"
  | "osmQueryAllowPublicOverpass"
>;

const CONFIGURATION_VERSION = 1;

export interface RecoveryKitEntry {
  path: string;
  mode: number;
  bytes: Buffer;
}

export interface RecoveryKit {
  /** Only entries recognized by this release. */
  entries: ReadonlyMap<string, RecoveryKitEntry>;
  serviceOverrides: ReturnType<typeof readRecoveryOverrides>;
  catalogPins: ReturnType<typeof readRecoveryTransit>;
  /** Regular files a later release added; `restore-instance` never writes them. */
  unknownPaths: string[];
  /** Parsed as JSON only; `restore-instance` applies the platform schema itself. */
  platform: Record<string, unknown> & { version: 1 };
  instanceId: string;
  keys: ReturnType<typeof backupKeyFingerprints>;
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
const KNOWN_PATHS = new Set<string>([
  ...REQUIRED_PATHS,
  SERVICE_OVERRIDES_PATH,
  ...RECOVERY_KIT_OPTIONAL_PATHS,
  RECOVERY_KIT_CONFIGURATION_PATH,
  CATALOG_PAIR_PATH,
  FEED_OVERLAY_PATH,
]);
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

function backupKeyFingerprints(bytesOf: (path: string) => Buffer) {
  const fingerprint = (path: string) => createHash("sha256").update(bytesOf(path)).digest("hex");
  return {
    secretsKey: fingerprint(RECOVERY_KIT_PATHS.secretsKey),
    erasureJournalKey: fingerprint(RECOVERY_KIT_PATHS.erasureJournalKey),
  };
}

export function readBackupKeyFingerprints(infraDir: string) {
  return backupKeyFingerprints(
    (path) => readKeyFile(join(infraDir, path), `The key file ${path}`).bytes,
  );
}

function readOptionalFile(path: string, label: string, maxBytes: number) {
  try {
    return readBoundedRegularFile(path, { maxBytes, label });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** Where each optional file lives on the host, below `infra/docker`, and its size bound. */
const OPTIONAL_SOURCES: Record<
  RecoveryKitOptionalPath,
  { source: (infraDir: string) => string; maxBytes: number }
> = {
  "service-selection.json": { source: serviceSelectionPath, maxBytes: MAX_SELECTION_BYTES },
  "secrets/transitous-api-keys/api-keys.json": {
    source: (infraDir) => join(infraDir, "secrets/transitous-api-keys/api-keys.json"),
    maxBytes: MAX_OPTIONAL_BYTES,
  },
  "secrets/transitous-feed-proxy.age": {
    source: (infraDir) => join(infraDir, "secrets/transitous-feed-proxy.age"),
    maxBytes: MAX_OPTIONAL_BYTES,
  },
  "artifact-transfer-policy.json": {
    source: (infraDir) => join(infraDir, "artifact-transfer-policy.json"),
    maxBytes: MAX_OPTIONAL_BYTES,
  },
};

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

interface RecoveryKitSources {
  instanceId: string;
  /** The required entries in path order, without the journal. */
  entries: RecoveryKitEntry[];
  optional: RecoveryKitEntry[];
  erasureKey: Buffer;
}

/** Every file the kit holds apart from the journal, checked as the writer checks it. */
function readRecoveryKitSources(infraDir: string): RecoveryKitSources {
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
  // It holds the sign-in secret and the database password: never wider than 0600 in the kit.
  add(RECOVERY_KIT_PATHS.env, { bytes: env.bytes, mode: env.mode & 0o600 });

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

  const optional = transitRecoveryEntries(infraDir);
  for (const path of RECOVERY_KIT_OPTIONAL_PATHS) {
    const { source, maxBytes } = OPTIONAL_SOURCES[path];
    const file = readOptionalFile(source(infraDir), `The file ${path}`, maxBytes);
    if (file !== null) optional.push({ path, mode: file.mode & 0o7777, bytes: file.bytes });
  }
  const revision = currentConfigurationGeneration(infraDir);
  const overrides = recoveryOverrideEntry(infraDir, revision);
  if (overrides) optional.push(overrides);
  if (revision !== null) {
    const applied = readAppliedConfiguration(infraDir);
    const configuration = {
      serviceConfigs: applied.serviceConfigs,
      serviceSecrets: applied.serviceSecrets,
      ...savedOsmQuerySettings(applied),
      ...(applied.transitCredentialsRevision
        ? { transitCredentialsRevision: applied.transitCredentialsRevision }
        : {}),
    };
    // A kit its own restore would refuse fails the backup instead.
    const parsed = trustedConfigurationPayloadSchema.safeParse({
      domain: "backup.invalid",
      ...configuration,
    });
    if (!parsed.success) {
      const path = parsed.error.issues[0]?.path.join(".") || "configuration";
      throw new Error(
        `The applied configuration generation cannot be recorded in the recovery kit (${path}); re-apply the configuration from the admin panel`,
      );
    }
    const bytes = Buffer.from(
      `${JSON.stringify({ version: CONFIGURATION_VERSION, ...configuration })}\n`,
    );
    optional.push({ path: RECOVERY_KIT_CONFIGURATION_PATH, mode: 0o600, bytes });
  }
  if (currentConfigurationGeneration(infraDir) !== revision)
    throw new Error("Configuration changed while reading the recovery kit. Retry the backup.");
  return { entries, optional, erasureKey, instanceId };
}

/**
 * The kit's `configuration.json`, checked as a render checks its input. The
 * message never holds a value: the file carries secrets.
 */
export function parseRecoveryKitConfiguration(bytes: Buffer): RecoveryKitConfiguration {
  const invalid = () =>
    new Error(`The recovery kit's ${RECOVERY_KIT_CONFIGURATION_PATH} is not valid in this release`);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid();
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (value as { version?: unknown }).version !== CONFIGURATION_VERSION
  )
    throw invalid();
  const {
    serviceConfigs,
    serviceSecrets,
    transitCredentialsRevision,
    osmQueryPrimaryEngine,
    osmQueryAllowPublicOverpass,
  } = value as Record<string, unknown>;
  const parsed = trustedConfigurationPayloadSchema.safeParse({
    domain: "restore.invalid",
    ...(osmQueryAllowPublicOverpass === undefined ? {} : { osmQueryAllowPublicOverpass }),
    ...(osmQueryPrimaryEngine === undefined ? {} : { osmQueryPrimaryEngine }),
    serviceConfigs,
    serviceSecrets,
    ...(transitCredentialsRevision === undefined ? {} : { transitCredentialsRevision }),
  });
  if (!parsed.success) throw invalid();
  return {
    serviceConfigs: parsed.data.serviceConfigs,
    serviceSecrets: parsed.data.serviceSecrets,
    ...savedOsmQuerySettings(parsed.data),
    ...(parsed.data.transitCredentialsRevision
      ? { transitCredentialsRevision: parsed.data.transitCredentialsRevision }
      : {}),
  };
}

/**
 * Reads every file the kit holds apart from the journal and refuses what
 * `writeRecoveryKit` would refuse, so a backup fails before it stops any
 * service rather than after.
 */
export function checkRecoveryKitSources(infraDir: string): void {
  readRecoveryKitSources(infraDir);
}

/**
 * Writes `recovery-kit.tar`: what an instance needs beyond its database to
 * read its own data, with each file's mode as read (`env` at most 0600). The
 * journal is read last, without its lock, so a concurrent erasure never
 * fails; a journal that changed during the read is read again, up to
 * `readAttempts` times. The written journal must be bound to the written key.
 */
export async function writeRecoveryKit(
  infraDir: string,
  outFile: string,
  options: { readAttempts?: number } = {},
): Promise<Pick<RecoveryKit, "instanceId" | "keys" | "journal">> {
  const attempts = options.readAttempts ?? 3;
  // The files may have changed since `checkRecoveryKitSources`, so they are read again.
  const { entries, optional, erasureKey, instanceId } = readRecoveryKitSources(infraDir);

  // Last, after every dump and archive: an erasure appended before now is in the kit.
  const journalBytes = readJournalWithRetries(join(infraDir, RECOVERY_KIT_PATHS.journal), attempts);
  const journal = parseErasureJournal(journalBytes, erasureKey);
  entries.push({ path: RECOVERY_KIT_PATHS.journal, mode: 0o600, bytes: journalBytes });

  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  const bytesOf = (path: string) => files.get(path) as Buffer;
  writeNewFile(outFile, await packEntries([...entries, ...optional]), 0o600);
  return {
    instanceId,
    keys: backupKeyFingerprints(bytesOf),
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
    catalogPins: readRecoveryTransit(entries),
    serviceOverrides: readRecoveryOverrides(entries.get(SERVICE_OVERRIDES_PATH)),
    platform: platform as Record<string, unknown> & { version: 1 },
    instanceId,
    keys: backupKeyFingerprints(bytesOf),
    journal: {
      coverageStartedAt: journal.coverageStartedAt.toISOString(),
      requests: journal.requests.length,
    },
  };
}
