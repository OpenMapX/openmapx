import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DATABASE_SESSION_TIME_ZONE } from "../database-session";
import {
  composeEnvironment,
  currentConfigurationFile,
  GENERATED_COMPOSE_FILE,
  stackComposeArgs,
} from "./deployment";
import type { ReleaseDatabaseMigrationHead } from "./release-manifest";

const DEFAULT_RETRY_FOR_MS = 300_000;
const RETRY_INTERVAL_MS = 5_000;

/**
 * Single-query read of Drizzle's newest applied migration (`created_at` is a
 * `bigint` of epoch milliseconds) and `public.extension_migration`'s row count
 * and newest `applied_at` (`timestamptz`, converted to epoch milliseconds).
 * When `public.extension_migration` does not exist, `CASE` short-circuits
 * before `query_to_xml` evaluates, returning `0|`.
 */
const DATABASE_FINGERPRINT_SQL = [
  "SELECT",
  "(SELECT coalesce(max(created_at), 0) FROM drizzle.__drizzle_migrations),",
  "CASE",
  "WHEN to_regclass('public.extension_migration') IS NULL THEN '0|'",
  "ELSE substring(query_to_xml('SELECT count(*)::bigint || ''|'' || coalesce(((extract(epoch from max(applied_at)) * 1000)::bigint)::text, '''') AS v FROM public.extension_migration', false, true, '')::text from '<v>([^<]*)</v>')",
  "END",
].join(" ");

/** The installed extensions as hex `<id>:<version>` pairs, or `''` without the table. */
const INSTALLED_EXTENSIONS_COLUMN = [
  "CASE",
  "WHEN to_regclass('public.installed_extension') IS NULL THEN ''",
  "ELSE coalesce(substring(query_to_xml('SELECT string_agg(encode(convert_to(left(id, 65), ''UTF8''), ''hex'') || '':'' || encode(convert_to(left(installed_version, 257), ''UTF8''), ''hex''), '','' ORDER BY id) AS v FROM (SELECT id, installed_version FROM public.installed_extension ORDER BY id LIMIT 513) e', false, true, '')::text from '<v>([^<]*)</v>'), '')",
  "END",
];

/**
 * Single-query read a backup makes before it stops or dumps anything: the
 * newest applied migration's `created_at`, whether a configuration maintenance
 * holds data-manager's fence (a `prepared` row), and whether a restored
 * database still waits for its erasure replay (a row in
 * `public.restore_replay_pending`), and every installed extension's id and
 * `installed_version`, hex-encoded as `<id>:<version>` pairs joined by
 * commas, so no value can break the row. The read stops one past every
 * bound a manifest records (513 rows, ids of 65 and versions of 257
 * characters), so an over-long list or value still refuses without
 * inflating the output. Each table is read through
 * `query_to_xml` only once `to_regclass` finds it, so a database without one
 * answers `f` (or no extensions) for it. Read-only, as `psql -At` with `|`
 * between columns.
 */
export const BACKUP_DATABASE_STATE_SQL = [
  "SELECT",
  "(SELECT coalesce(max(created_at), 0) FROM drizzle.__drizzle_migrations),",
  "CASE",
  "WHEN to_regclass('data_manager.configuration_fence') IS NULL THEN false",
  "ELSE coalesce(substring(query_to_xml('SELECT EXISTS (SELECT 1 FROM data_manager.configuration_fence WHERE status = ''prepared'') AS v', false, true, '')::text from '<v>([^<]*)</v>') = 'true', false)",
  "END,",
  "CASE",
  "WHEN to_regclass('public.restore_replay_pending') IS NULL THEN false",
  "ELSE coalesce(substring(query_to_xml('SELECT EXISTS (SELECT 1 FROM public.restore_replay_pending) AS v', false, true, '')::text from '<v>([^<]*)</v>') = 'true', false)",
  "END,",
  ...INSTALLED_EXTENSIONS_COLUMN,
].join(" ");

/**
 * At most two prepared rows of `data_manager.configuration_fence`, with what
 * names their owner, as hex of a JSON array; an empty value when there are
 * none or no such table.
 */
const PREPARED_FENCES_COLUMN = [
  "CASE",
  "WHEN to_regclass('data_manager.configuration_fence') IS NULL THEN ''",
  "ELSE coalesce(substring(query_to_xml('SELECT encode(convert_to(json_agg(json_build_object(''maintenanceId'', maintenance_id, ''candidateId'', candidate_id, ''fenceId'', fence_id, ''operationKey'', operation_key, ''executor'', input->''ownerPrepare''->>''executor'', ''principal'', input->''ownerPrepare''->>''principal''))::text, ''UTF8''), ''hex'') AS v FROM (SELECT maintenance_id, candidate_id, fence_id, operation_key, input FROM data_manager.configuration_fence WHERE status = ''prepared'' LIMIT 2) f', false, true, '')::text from '<v>([^<]*)</v>'), '')",
  "END",
].join(" ");

/**
 * The read a host update's pre-update backup makes instead of
 * `BACKUP_DATABASE_STATE_SQL`: the same columns in the same query, then the
 * prepared fences, so the backup can tell the update's own fence from any
 * other. Read-only, as `psql -At` with `|` between columns.
 */
export const HOST_UPDATE_BACKUP_DATABASE_STATE_SQL = `${BACKUP_DATABASE_STATE_SQL}, ${PREPARED_FENCES_COLUMN}`;

/**
 * `installed_extension (id, installed_version)` alone, as the last column of
 * {@link BACKUP_DATABASE_STATE_SQL} reads it: a database without the table
 * answers an empty line. Parse it with {@link parseInstalledExtensionsOutput}.
 */
export const INSTALLED_EXTENSIONS_SQL = ["SELECT", ...INSTALLED_EXTENSIONS_COLUMN].join(" ");

export interface BackupDatabaseState {
  /** `max(created_at)` of `drizzle.__drizzle_migrations`, or null when empty. */
  readonly newestMigrationAt: number | null;
  readonly fenceHeld: boolean;
  readonly replayPending: boolean;
  /**
   * `installed_extension (id, installed_version)` by id, as stored: whether
   * a manifest can record them is the backup's own check.
   */
  readonly installedExtensions: ReadonlyArray<{ id: string; version: string }>;
}

const INSTALLED_EXTENSION_PAIR = /^((?:[0-9a-f]{2})+):((?:[0-9a-f]{2})*)$/;

function parseInstalledExtensions(
  raw: string,
  line: string,
): BackupDatabaseState["installedExtensions"] {
  if (raw === "") return [];
  return raw.split(",").map((pair) => {
    const match = INSTALLED_EXTENSION_PAIR.exec(pair);
    if (!match) throw new Error(`Unexpected backup database state output: ${JSON.stringify(line)}`);
    const decode = (hex: string) => Buffer.from(hex, "hex").toString("utf8");
    return { id: decode(match[1] ?? ""), version: decode(match[2] ?? "") };
  });
}

/** Parses the one row {@link INSTALLED_EXTENSIONS_SQL} returns. */
export function parseInstalledExtensionsOutput(
  stdout: string,
): BackupDatabaseState["installedExtensions"] {
  const line = stdout.trim();
  return parseInstalledExtensions(line, line);
}

/** Parses the one row {@link BACKUP_DATABASE_STATE_SQL} returns. */
export function parseBackupDatabaseState(stdout: string): BackupDatabaseState {
  const line = stdout.trim();
  const parts = line.split("|");
  const flag = (raw: string | undefined) => {
    if (raw === "t") return true;
    if (raw === "f") return false;
    throw new Error(`Unexpected backup database state output: ${JSON.stringify(line)}`);
  };
  if (parts.length !== 4)
    throw new Error(`Unexpected backup database state output: ${JSON.stringify(line)}`);
  const newest = parseSafeNonNegativeInt(
    parts[0] ?? "",
    "migration timestamp",
    "backup database state",
  );
  return {
    newestMigrationAt: newest === 0 ? null : newest,
    fenceHeld: flag(parts[1]),
    replayPending: flag(parts[2]),
    installedExtensions: parseInstalledExtensions(parts[3] ?? "", line),
  };
}

export interface DatabaseFingerprint {
  /** `max(created_at)` of `drizzle.__drizzle_migrations`, or null when empty. */
  readonly newestMigrationAt: number | null;
  readonly extensionMigrations: {
    readonly count: number;
    /** Epoch milliseconds of `max(applied_at)` on `extension_migration`, or null when empty/absent. */
    readonly newestAppliedAt: number | null;
  };
}

export type ComposeRunner = (
  args: readonly string[],
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function parseSafeNonNegativeInt(
  raw: string,
  label: string,
  source = "database fingerprint",
): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${label} in ${source}: ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Unsafe ${label} in ${source}: ${raw}`);
  }
  return value;
}

function parseDatabaseFingerprint(stdout: string): DatabaseFingerprint {
  const line = stdout.trim();
  const parts = line.split("|");
  if (parts.length !== 3) {
    throw new Error(`Unexpected database fingerprint output: ${JSON.stringify(line)}`);
  }
  const [rawNewest, rawCount, rawAppliedAt] = parts as [string, string, string];
  const newest = parseSafeNonNegativeInt(rawNewest, "migration timestamp");
  const count = parseSafeNonNegativeInt(rawCount, "extension migration count");
  const newestAppliedAt =
    rawAppliedAt === "" ? null : parseSafeNonNegativeInt(rawAppliedAt, "extension applied_at");
  return {
    newestMigrationAt: newest === 0 ? null : newest,
    extensionMigrations: { count, newestAppliedAt },
  };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const DATABASE_FINGERPRINT_EXEC_ARGS = [
  "exec",
  "-T",
  "-e",
  `PGTZ=${DATABASE_SESSION_TIME_ZONE}`,
  "postgis",
  "psql",
  "-U",
  "postgres",
  "-d",
  "openmapx",
  "-v",
  "ON_ERROR_STOP=1",
  "-At",
  "-F",
  "|",
  "-c",
  DATABASE_FINGERPRINT_SQL,
] as const;

function unavailableError(error: unknown): Error {
  return new Error(
    `Database fingerprint unavailable: ${errorMessage(error)}; postgis must be running`,
    error instanceof Error ? { cause: error } : undefined,
  );
}

/**
 * Reads the database's migration fingerprint through `docker compose exec`,
 * retrying every five seconds while PostgreSQL restarts until `retryForMs`
 * (default five minutes) elapses.
 */
export async function readDatabaseFingerprint(
  infraDir: string,
  options?: {
    run?: ComposeRunner;
    signal?: AbortSignal;
    retryForMs?: number;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): Promise<DatabaseFingerprint> {
  const runner: ComposeRunner =
    options?.run ??
    (async (args, runOptions) => {
      const composePrefix = stackComposeArgs({
        infraDir,
        composePath: currentConfigurationFile(infraDir, GENERATED_COMPOSE_FILE),
      });
      const { stdout } = await promisify(execFile)("docker", [...composePrefix, ...args], {
        cwd: infraDir,
        signal: runOptions.signal,
        env: runOptions.env,
        encoding: "utf8",
      });
      return { stdout };
    });
  const retryForMs = options?.retryForMs ?? DEFAULT_RETRY_FOR_MS;
  const now = options?.now ?? Date.now;
  const sleep = options?.sleep ?? sleepWithAbort;
  const signal = options?.signal;
  const startedAt = now();

  while (true) {
    if (signal?.aborted) {
      throw unavailableError(signal.reason ?? "aborted");
    }
    try {
      const { stdout } = await runner(DATABASE_FINGERPRINT_EXEC_ARGS, {
        signal,
        env: composeEnvironment(),
      });
      return parseDatabaseFingerprint(stdout);
    } catch (error) {
      if (signal?.aborted || retryForMs <= 0) {
        throw unavailableError(error);
      }
      const elapsed = now() - startedAt;
      if (elapsed >= retryForMs) {
        throw unavailableError(error);
      }
      try {
        await sleep(Math.min(RETRY_INTERVAL_MS, retryForMs - elapsed), signal);
      } catch (abortError) {
        throw unavailableError(abortError);
      }
    }
  }
}

export function sameFingerprint(a: DatabaseFingerprint, b: DatabaseFingerprint): boolean {
  return (
    a.newestMigrationAt === b.newestMigrationAt &&
    a.extensionMigrations.count === b.extensionMigrations.count &&
    a.extensionMigrations.newestAppliedAt === b.extensionMigrations.newestAppliedAt
  );
}

export function fingerprintAtHead(
  fingerprint: DatabaseFingerprint,
  head: ReleaseDatabaseMigrationHead,
): boolean {
  return fingerprint.newestMigrationAt === head.when;
}
