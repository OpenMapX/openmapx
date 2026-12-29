import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ATTENTION_DETAIL_MAX_LENGTH,
  ATTENTION_TITLE_MAX_LENGTH,
  type AttentionInput,
  attentionInputSchema,
} from "@openmapx/core/api-contracts";
import { attentionUpsertStatement } from "@openmapx/core/attention";
import {
  assertErasureJournalKey,
  isErasedSubject,
  readErasureJournal,
  readErasureJournalKeyFile,
} from "@openmapx/core/erasure-journal";
import { failRestoredJobsSql } from "@openmapx/core/jobs";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import kleur from "kleur";
import {
  type ComposeContext,
  ctxFromRepo,
  dockerCompose,
  isValidBackupName,
  listRunningServices,
  readBackupManifest,
  resolveBackupDir,
} from "./backup-common";
import { databaseClientExec } from "./database-session";
import { cliProcessOptions } from "./execution-deadline";
import { withHostTargets } from "./host-effect";
import { log } from "./output";
import { repoPaths } from "./paths";

const { API_DATABASE_ROLE, CORE_SERVICE_ID } = coreServices;

/** The platform database, which holds the accounts the erasure journal names. */
export const PLATFORM_DATABASE = "openmapx";

/** The link of the `backup-restored` item; equal to the API's `BACKUPS_ACTION`. */
const BACKUPS_ACTION = { label: "Open Backups", href: "/admin/system/backups" } as const;

/** Reads the replay marker: its backup and its `restored_at` as ISO time to the microsecond. */
export const RESTORE_REPLAY_MARKER_QUERY = `SELECT json_build_object(
  'backup', backup,
  'restoredAt', to_char(restored_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
)::text FROM restore_replay_pending`;

/** Lists the restored accounts' ids, one JSON object per line. */
export const RESTORED_USERS_QUERY = `SELECT json_build_object('id', id)::text FROM "user"`;

/** psql exits with 3 when a statement of an `ON_ERROR_STOP` script fails. */
const PSQL_SCRIPT_ERROR = 3;

/**
 * A psql meta-command argument that psql reads back as exactly `value`:
 * single-quoted, with `'` and `\` doubled. Inside quotes psql neither
 * interpolates variables nor runs backquotes. A newline would end the
 * meta-command and NUL cannot be sent, so both are refused.
 */
export function psqlMetaArgument(value: string): string {
  if (value.includes("\n") || value.includes("\0"))
    throw new Error("A psql argument cannot contain a newline or NUL");
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** `\bind` with each value as a psql argument, then `\g` to run the statement. */
function bindAndRun(values: readonly string[]): string {
  return ` \\bind ${values.map(psqlMetaArgument).join(" ")} \\g`;
}

/**
 * Sets the replay marker in a restored database. Run in the scratch database
 * as the API's role, the last step of loading it, so the marker arrives with
 * the data in the swap's transaction. A dump taken while a marker existed
 * restores too: its marker is replaced.
 */
export function insertReplayMarkerScript(backup: string): string {
  return `INSERT INTO restore_replay_pending (id, backup, restored_at) VALUES (1, $1, now())
ON CONFLICT (id) DO UPDATE SET backup = EXCLUDED.backup, restored_at = EXCLUDED.restored_at${bindAndRun([backup])}
`;
}

/**
 * Cuts `text` to `max` characters, ending in `…` when it cuts, without
 * splitting a surrogate pair: as the API's `raiseAttention` shortens.
 */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = text.slice(0, max - 1);
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
  return `${kept}…`;
}

/** Control characters become spaces: the text reaches psql as one argument line. */
function oneLine(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it replaces
  return text.replace(/[\u0000-\u001f\u007f]/g, " ");
}

/**
 * The `backup-restored` attention item: which backup, taken when, restored
 * when, the extension differences, and that every later change is gone. The
 * texts are shortened as `raiseAttention` shortens them, since the
 * differences are unbounded; the table checks no lengths, so the parse here
 * is the only guard.
 */
export function backupRestoredInput(input: {
  backup: string;
  restoredAtIso: string;
  createdAt: string | null;
  extensionDrift: string[];
}): AttentionInput {
  const drift =
    input.extensionDrift.length > 0
      ? ` Extensions that differ from the backup: ${input.extensionDrift.map(oneLine).join("; ")}.`
      : "";
  return attentionInputSchema.parse({
    key: "backup-restored",
    code: "backup-restored",
    params: { backup: shorten(oneLine(input.backup), ATTENTION_TITLE_MAX_LENGTH) },
    severity: "info",
    source: "backups",
    clearance: "acknowledge",
    occurrenceRef: input.restoredAtIso,
    title: shorten(oneLine(`Restored from backup ${input.backup}`), ATTENTION_TITLE_MAX_LENGTH),
    detail: shorten(
      `Backup taken ${input.createdAt ?? "at an unknown time"}, restored ${input.restoredAtIso}. Every change after that is gone. Create new links and invitations and review provider permissions.${drift}`,
      ATTENTION_DETAIL_MAX_LENGTH,
    ),
    action: { ...BACKUPS_ACTION },
  });
}

/**
 * The transaction that closes a restore: it deletes the marker set at
 * `restoredAtIso`, writes the `backup.restored` audit row and raises the
 * `backup-restored` item with the statement `attentionUpsertStatement`
 * returned. A marker that is gone or was set by another restore deletes no
 * row, and the script fails before writing anything. The backup cannot prove
 * that sharing or provider approvals are still valid. Discard them before
 * allowing clients back in, even for an older dump or a resumed replay.
 * Every caller-supplied value is a `\bind` argument. An absent one is bound
 * as `''`, which the attention statement reads as absent.
 */
export function finalRestoreTransactionScript(input: {
  restoredAtIso: string;
  audit: { backup: string; createdAt: string | null };
  attention: { text: string; values: (string | null)[] };
}): string {
  return `BEGIN;
DELETE FROM restore_replay_pending WHERE id = 1 AND restored_at = $1::timestamptz${bindAndRun([input.restoredAtIso])}
SELECT :ROW_COUNT = 1 AS one \\gset
\\if :one
\\else
DO $$ BEGIN RAISE EXCEPTION 'the replay marker changed during replay'; END $$;
\\endif
DELETE FROM share_link;
DELETE FROM saved_list_grant;
DELETE FROM system_setting WHERE key IN (
  'dataUse.approvedSources', 'dataUse.allowNonCommercial', 'dataUse.allowGreyArea',
  'basemap.onlineApproved', 'basemap.hostedFallback', 'maptiler.satelliteProxyApproved'
);
INSERT INTO admin_audit_log (target_type, action, details)
VALUES ('system', 'backup.restored', jsonb_build_object('backup', $1::text, 'createdAt', NULLIF($2::text, ''), 'restoredAt', $3::text))${bindAndRun(
    [input.audit.backup, input.audit.createdAt ?? "", input.restoredAtIso],
  )}
${input.attention.text}${bindAndRun(input.attention.values.map((value) => value ?? ""))}
COMMIT;
`;
}

/** Statements that erase one restored account; its id travels as COPY data, never as SQL text. */
export function eraseRestoredUserScript(userId: string): string {
  // Deleting the row runs the database's erasure trigger, which clears every
  // residue it can identify; offline-package rows, keyed by a hash only the
  // API can compute, stay until their retention ends.
  return `BEGIN;
CREATE TEMP TABLE _openmapx_erasure_subject (user_id text NOT NULL) ON COMMIT DROP;
COPY _openmapx_erasure_subject (user_id) FROM STDIN;
${postgresCopyTextField(userId)}
\\.
DELETE FROM "user" restored_user
USING _openmapx_erasure_subject subject
WHERE restored_user.id = subject.user_id;
COMMIT;
`;
}

function postgresCopyTextField(value: string): string {
  if (value.includes("\0")) throw new Error("Restored user query returned invalid data");
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\t/g, "\\t")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .split("\u0008")
    .join("\\b")
    .replace(/\f/g, "\\f")
    .split("\u000b")
    .join("\\v");
}

export function erasureJournalPaths(rootDir?: string): { journalPath: string; keyPath: string } {
  const infraDir = repoPaths(rootDir).infraDir;
  return {
    journalPath: join(infraDir, "state", "api", "erasure", "journal.jsonl"),
    keyPath: join(infraDir, "secrets", "erasure-journal-key"),
  };
}

export function readErasureJournalKey(rootDir?: string): Buffer {
  const { journalPath, keyPath } = erasureJournalPaths(rootDir);
  const parent = lstatSync(dirname(journalPath));
  if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o7777) !== 0o700) {
    throw new Error("Erasure journal parent must be a protected 0700 directory");
  }
  return readErasureJournalKeyFile(keyPath, parent.uid);
}

interface RestoredUser {
  id: string;
}

export async function replayErasureRequests(opts: {
  journalPath: string;
  key: Uint8Array;
  listUsers(): Promise<RestoredUser[]>;
  eraseUser(user: RestoredUser): Promise<void>;
}): Promise<number> {
  const journal = readErasureJournal(opts.journalPath, opts.key);
  assertErasureJournalKey(journal, opts.key);
  const users = await opts.listUsers();
  let erased = 0;
  for (const user of users) {
    if (!isErasedSubject(journal, opts.key, user.id)) continue;
    await opts.eraseUser(user);
    erased += 1;
  }
  return erased;
}

/** One psql session as `role` in `database`, with `input` as its script or `command` as its one statement. */
async function runPsql(
  ctx: ComposeContext,
  serviceId: string,
  role: string,
  database: string,
  session: { input: string } | { command: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await execa(
    "docker",
    [
      ...ctx.composeArgs,
      ...databaseClientExec(serviceId),
      "psql",
      "-X",
      "-U",
      role,
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      ...("command" in session ? ["-At", "-c", session.command] : []),
    ],
    {
      ...cliProcessOptions(),
      cwd: ctx.cwd,
      env: coreServices.composeEnvironment(),
      extendEnv: false,
      reject: false,
      maxBuffer: 16 * 1024 * 1024,
      ...("input" in session ? { input: session.input } : {}),
    },
  );
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** The JSON lines a `json_build_object(...)::text` query printed, each parsed. */
function jsonLines(stdout: string, invalid: string): unknown[] {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new Error(invalid);
      }
    });
}

const NO_REPLAY_PENDING = "No restore is waiting for replay";

async function readReplayMarker(
  ctx: ComposeContext,
  serviceId: string,
  database: string,
): Promise<{ backup: string; restoredAtIso: string }> {
  const marker = await findReplayMarker(ctx, serviceId, database);
  if (!marker) throw new Error(NO_REPLAY_PENDING);
  return marker;
}

/**
 * What the live platform database says about a restore of `backup`, in a
 * database the tables may not exist in yet (a server that never ran the
 * API): the backup its replay marker names, and whether a `backup.restored`
 * audit row names `backup`.
 */
export function liveRestoreRecordScript(backup: string): string {
  return `SELECT to_regclass('public.restore_replay_pending') IS NOT NULL AS has_marker,
  to_regclass('public.admin_audit_log') IS NOT NULL AS has_audit \\gset
\\if :has_marker
SELECT 'marker ' || json_build_object('backup', backup)::text FROM restore_replay_pending;
\\endif
\\if :has_audit
SELECT 'restored ' || count(*) FROM admin_audit_log WHERE action = 'backup.restored' AND details->>'backup' = $1${bindAndRun([backup])}
\\endif
`;
}

/** Reads what {@link liveRestoreRecordScript} printed. */
export function parseLiveRestoreRecord(stdout: string): {
  marker: string | null;
  recorded: boolean;
} {
  let marker: string | null = null;
  let recorded = false;
  for (const line of stdout.split("\n").filter(Boolean)) {
    if (line.startsWith("marker ")) {
      const [parsed] = jsonLines(
        line.slice("marker ".length),
        "The replay marker query returned invalid data",
      ) as Array<{ backup?: unknown } | null>;
      if (typeof parsed?.backup !== "string" || marker !== null)
        throw new Error("The replay marker query returned invalid data");
      marker = parsed.backup;
    } else if (/^restored \d+$/.test(line)) {
      recorded = Number(line.slice("restored ".length)) > 0;
    } else {
      throw new Error("The restore record query returned invalid data");
    }
  }
  return { marker, recorded };
}

/** {@link liveRestoreRecordScript} run as the API's role in the live database. */
export async function liveRestoreRecord(
  ctx: ComposeContext,
  serviceId: string,
  database: string,
  backup: string,
): Promise<{ marker: string | null; recorded: boolean }> {
  const result = await execa(
    "docker",
    [
      ...ctx.composeArgs,
      ...databaseClientExec(serviceId),
      "psql",
      "-X",
      "-At",
      "-U",
      API_DATABASE_ROLE,
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
    ],
    {
      ...cliProcessOptions(),
      cwd: ctx.cwd,
      env: coreServices.composeEnvironment(),
      extendEnv: false,
      reject: false,
      input: liveRestoreRecordScript(backup),
    },
  );
  if ((result.exitCode ?? 1) !== 0)
    throw new Error(`Unable to read the live database's restore record: ${result.stderr ?? ""}`);
  return parseLiveRestoreRecord(String(result.stdout ?? ""));
}

/** The marker in the live database, or null when no restore is waiting. */
async function findReplayMarker(
  ctx: ComposeContext,
  serviceId: string,
  database: string,
): Promise<{ backup: string; restoredAtIso: string } | null> {
  const result = await runPsql(ctx, serviceId, API_DATABASE_ROLE, database, {
    command: RESTORE_REPLAY_MARKER_QUERY,
  });
  if (result.exitCode !== 0)
    throw new Error(`Unable to read the restore's replay marker: ${result.stderr}`);
  const rows = jsonLines(result.stdout, "The replay marker query returned invalid data");
  if (rows.length === 0) return null;
  const [row] = rows as Array<{ backup?: unknown; restoredAt?: unknown }>;
  if (rows.length !== 1 || !row) throw new Error("The replay marker query returned invalid data");
  if (
    typeof row.backup !== "string" ||
    typeof row.restoredAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.restoredAt)
  )
    throw new Error("The replay marker query returned invalid data");
  return { backup: row.backup, restoredAtIso: row.restoredAt };
}

async function listRestoredUsers(
  ctx: ComposeContext,
  serviceId: string,
  database: string,
): Promise<RestoredUser[]> {
  const result = await runPsql(ctx, serviceId, API_DATABASE_ROLE, database, {
    command: RESTORED_USERS_QUERY,
  });
  if (result.exitCode !== 0)
    throw new Error(`Unable to enumerate restored users: ${result.stderr}`);
  return jsonLines(result.stdout, "Restored user query returned invalid data").map((line) => {
    const parsed = line as Partial<RestoredUser> | null;
    if (typeof parsed?.id !== "string")
      throw new Error("Restored user query returned invalid data");
    return { id: parsed.id };
  });
}

/**
 * Replays the retained erasure requests into a restored platform database,
 * closes the jobs its backup caught in progress, then clears the replay
 * marker in one transaction with the audit row and the `backup-restored`
 * item. Every step runs as the API's role, which owns the tables involved, so
 * their triggers run with its rights, never a superuser's. Each erasure is
 * its own transaction and replay is idempotent: a failure anywhere leaves the
 * marker, and running this again finishes the work. Nothing about the
 * erasure requests is logged beyond their count.
 */
export async function replayAndClose(
  ctx: ComposeContext,
  input: {
    infraDir: string;
    serviceId: string;
    database: string;
    backup: string;
    createdAt: string | null;
    extensionDrift: string[];
  },
): Promise<{ erased: number }> {
  const rootDir = resolve(input.infraDir, "..", "..");
  const marker = await readReplayMarker(ctx, input.serviceId, input.database);

  const { journalPath } = erasureJournalPaths(rootDir);
  const erased = await replayErasureRequests({
    journalPath,
    key: readErasureJournalKey(rootDir),
    listUsers: () => listRestoredUsers(ctx, input.serviceId, input.database),
    eraseUser: async (restoredUser) => {
      const result = await runPsql(ctx, input.serviceId, API_DATABASE_ROLE, input.database, {
        input: eraseRestoredUserScript(restoredUser.id),
      });
      if (result.exitCode !== 0)
        throw new Error(`Unable to replay user erasure (psql exit ${result.exitCode})`);
    },
  });
  log.dim(`  replayed ${erased} retained user-erasure request(s)`);

  const jobs = await runPsql(ctx, input.serviceId, API_DATABASE_ROLE, input.database, {
    input: failRestoredJobsSql(),
  });
  if (jobs.exitCode !== 0)
    throw new Error(`Unable to close jobs restored as in progress (psql exit ${jobs.exitCode})`);
  log.dim("  closed jobs that were in progress when the backup was taken");

  const attention = attentionUpsertStatement(
    backupRestoredInput({
      backup: input.backup,
      restoredAtIso: marker.restoredAtIso,
      createdAt: input.createdAt,
      extensionDrift: input.extensionDrift,
    }),
  );
  const closed = await runPsql(ctx, input.serviceId, API_DATABASE_ROLE, input.database, {
    input: finalRestoreTransactionScript({
      restoredAtIso: marker.restoredAtIso,
      audit: { backup: input.backup, createdAt: input.createdAt },
      attention,
    }),
  });
  if (closed.exitCode !== 0)
    throw new Error(
      closed.exitCode === PSQL_SCRIPT_ERROR && closed.stderr.includes("the replay marker changed")
        ? "The replay marker changed while replay ran; run `openmapx backup replay-erasures` again"
        : `Unable to clear the restore's replay marker (psql exit ${closed.exitCode}): ${closed.stderr}`,
    );
  log.dim("  cleared the replay marker and recorded the restore");
  log.info(
    "Sharing and stored provider approvals were reset. Review provider permissions and any environment overrides before reconnecting.",
  );
  return { erased };
}

export async function waitForPostgres(
  ctx: ComposeContext,
  serviceId: string,
  user: string,
  database: string,
): Promise<void> {
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    const result = await execa(
      "docker",
      [
        ...ctx.composeArgs,
        "exec",
        "-T",
        serviceId,
        "pg_isready",
        "-U",
        user,
        "-d",
        database,
        "-t",
        "1",
      ],
      {
        ...cliProcessOptions(5_000),
        cwd: ctx.cwd,
        env: coreServices.composeEnvironment(),
        extendEnv: false,
        reject: false,
      },
    );
    if (result.exitCode === 0) return;
    if (attempt < 30) await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`PostgreSQL did not become ready (${serviceId})`);
}

/** When the backup the marker names was taken, or null when the store no longer holds it. */
function backupCreatedAt(rootDir: string, backup: string): string | null {
  if (!isValidBackupName(backup)) return null;
  try {
    return readBackupManifest(join(resolveBackupDir(rootDir, backup), "manifest.json")).createdAt;
  } catch {
    return null;
  }
}

/**
 * Refuses while a `restore-instance` run is open: its resume restores the
 * services after the platform database before it replays, and a replay run
 * by hand first would make that resume take the restore as finished. The
 * run's own replay calls {@link replayAndClose} and is not refused.
 */
function assertNoOpenRestoreInstance(infraDir: string): void {
  try {
    coreServices.assertNoRestoreInProgress(infraDir);
  } catch (error) {
    if (!(error instanceof coreServices.RestoreInProgressError)) throw error;
    let backup = "<name>";
    try {
      backup = coreServices.readRestoreInstanceState(infraDir)?.backup ?? backup;
    } catch {
      // An unreadable progress file names no backup.
    }
    throw new Error(
      `A restore-instance run is open on this host; run \`openmapx backup restore-instance ${backup} --resume\`, which restores the rest of the backup before it replays`,
    );
  }
}

/**
 * `openmapx backup replay-erasures`: finishes a restore whose replay did not
 * complete. It reads the marker's backup from the live platform database
 * and, only when a restore is waiting, stops the API and data-manager while
 * it replays and leaves them stopped. With no marker it stops nothing.
 */
export async function replayErasuresCommand(): Promise<void> {
  const paths = repoPaths();
  const rootDir = paths.root;
  const infraDir = paths.infraDir;
  assertNoOpenRestoreInstance(infraDir);
  const ctx = ctxFromRepo(rootDir);
  const serviceId = CORE_SERVICE_ID.postgis;
  const clients = [CORE_SERVICE_ID.api, CORE_SERVICE_ID.dataManager];
  await withHostTargets({ kind: "backup.restore", targets: [...clients, serviceId] }, async () => {
    const running = await listRunningServices(ctx);
    if (!running.has(serviceId)) {
      log.dim(`  starting ${serviceId} for erasure replay…`);
      await dockerCompose(ctx, ["start", serviceId]);
    }
    await waitForPostgres(ctx, serviceId, API_DATABASE_ROLE, PLATFORM_DATABASE);
    const marker = await findReplayMarker(ctx, serviceId, PLATFORM_DATABASE);
    if (!marker) {
      log.info(NO_REPLAY_PENDING);
      return;
    }
    for (const id of clients) {
      if (!running.has(id)) continue;
      log.dim(`  stopping ${id} for erasure replay…`);
      await dockerCompose(ctx, ["stop", id]);
    }
    await replayAndClose(ctx, {
      infraDir,
      serviceId,
      database: PLATFORM_DATABASE,
      backup: marker.backup,
      createdAt: backupCreatedAt(rootDir, marker.backup),
      extensionDrift: [],
    });
    log.ok(`Replayed the erasure journal into the restore of ${kleur.bold(marker.backup)}`);
    log.info(`Start the API with ${kleur.bold(`openmapx services start ${clients.join(" ")}`)}`);
  });
}
