import type { MobileNavigationSession, MobileTerminalAck } from "@openmapx/core/navigation";
import type { Database } from "./database";
import {
  encodeSessionState,
  type KnownStartPackage,
  SessionParseMemo,
  type StoredSession,
} from "./sessionParseMemo";
import {
  CURRENT_INSTANCE,
  DELETE_ACTIVE,
  DELETE_ALL_DIAGNOSTICS,
  DELETE_EXPIRED_COMMANDS,
  DELETE_OLDEST_DIAGNOSTICS,
  DELETE_SESSION_ALERTS,
  DELETE_SESSION_COMMANDS,
  DELETE_UNUSED_START_PACKAGES,
  DIAGNOSTIC_USAGE,
  HAS_FOREIGN_TRIP,
  INSERT_DIAGNOSTIC,
  INSERT_PROCESSED_COMMAND,
  INSERT_QUARANTINE,
  INSERT_SCHEDULED_ALERT,
  INSERT_START_PACKAGE,
  SELECT_ACTIVE,
  SELECT_ACTIVE_IDENTITY,
  SELECT_DATA_VERSION,
  SELECT_DIAGNOSTICS,
  SELECT_PROCESSED_COMMAND,
  SELECT_QUARANTINE,
  SELECT_SCHEDULED_ALERTS,
  SELECT_TERMINAL_ACK,
  SESSION_TABLES,
  TRIM_PROCESSED_COMMANDS,
  TRIM_QUARANTINE,
  UPSERT_ACTIVE,
  UPSERT_TERMINAL_ACK,
} from "./sql";

/**
 * The single writer of native session authority.
 *
 * Two rules give everything above it its guarantees:
 *
 *  - **Compare and swap.** Every mutation names the revision it was computed
 *    from. A command derived from stale state loses instead of overwriting newer
 *    progress, which is what makes a late web command and a concurrent location
 *    callback safe to race.
 *  - **Persist before effects.** A mutation returns typed post-commit intents;
 *    it never speaks, notifies or publishes. If the process dies between commit
 *    and effect, a prompt is lost rather than repeated.
 */

/**
 * Post-commit intents. Data only — a serialised closure could not survive the
 * process recreation these records exist to tolerate.
 */
export type SessionEffect =
  | { kind: "reconcile-surface" }
  | { kind: "start-location"; permissionMode: "background" | "foreground-only" }
  | { kind: "stop-location" }
  | { kind: "update-location-profile"; profile: string }
  | { kind: "speak"; cueId: string; text: string; locale: "en" | "de" }
  | { kind: "stop-audio" }
  | { kind: "reconcile-alerts"; sessionId: string }
  | { kind: "cancel-session-alerts"; sessionId: string }
  | { kind: "publish-snapshot"; immediate: boolean }
  | { kind: "request-reroute"; requestId: string }
  /** Fetch voice references for the route with this fingerprint. */
  | { kind: "request-references"; requestId: string }
  | { kind: "request-transit-refresh"; requestId: string };

interface ScheduledAlertInput {
  alertId: string;
  legIndex: number;
  triggerAtMs: number;
}

export interface RepositoryMutation {
  session: MobileNavigationSession;
  effects?: SessionEffect[];
}

export type CommitFailure =
  "revision-conflict" | "no-active-session" | "session-active" | "corrupt-session";

export type CommitResult =
  | { ok: true; session: MobileNavigationSession; effects: SessionEffect[] }
  | { ok: false; code: CommitFailure };

export interface QuarantineRecord {
  quarantinedAtMs: number;
  reason: string;
  sessionId: string | null;
  schemaVersion: number | null;
}

export type ActiveSessionInspection =
  { kind: "none" } | { kind: "quarantined" } | { kind: "active"; session: MobileNavigationSession };

export interface DiagnosticRow {
  id: number;
  createdAtMs: number;
  type: string;
  fields: Record<string, unknown>;
}

export const MAX_PROCESSED_COMMANDS = 1_024;
export const PROCESSED_COMMAND_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DIAGNOSTIC_ROWS = 5_000;
export const MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
/** Must match the per-row fixed overhead summed in `DIAGNOSTIC_USAGE`. */
const DIAGNOSTIC_ROW_OVERHEAD_BYTES = 32;
export const MAX_QUARANTINE_RECORDS = 3;
/** A quarantine reason is a short code; anything longer risks carrying content. */
const MAX_QUARANTINE_REASON_LENGTH = 64;

const TERMINAL_STATUSES = new Set(["arrived", "stopped", "expired", "error"]);

interface ActiveIdentityRow {
  session_id: string;
  revision: number;
  kind: MobileNavigationSession["kind"];
}

interface ActiveRow extends StoredSession {
  session_id: string;
}

interface DiagnosticUsageCache {
  rows: number;
  bytes: number;
  lastId: number;
  dataVersion: number | null;
}

export class SessionRepository {
  /** Skips re-reading and re-validating what is unchanged since the last read. */
  private readonly parseMemo = new SessionParseMemo();
  /**
   * Tracks `diagnostic_events` usage across consecutive writes so steady-state
   * inserts stay O(1) instead of scanning the full ring on every write.
   *
   * Any concurrent insert from another repository or connection advances the
   * `AUTOINCREMENT` sequence past `lastId + 1` or increments `PRAGMA data_version`,
   * triggering a full resync. Crossing a ceiling also re-reads exact SQLite
   * usage before deleting so an unseen clear or delete never trims early.
   */
  private diagnosticUsage: DiagnosticUsageCache | null = null;

  constructor(
    private readonly database: Database,
    readonly instance: string,
  ) {}

  /** An empty scoped read does not authorize stopping another server's device work. */
  async ownsDeviceWork(): Promise<boolean> {
    const row = await this.database.getFirstAsync<{ origin: string }>(CURRENT_INSTANCE);
    return row?.origin === this.instance;
  }

  /* ------------------------------------------------------------- reading --- */

  /**
   * Loads the active session, quarantining a record that cannot be parsed.
   *
   * Quarantine removes the row, so a corrupt record cannot crash-loop task
   * startup by failing identically on every background wake.
   */
  async loadActive(nowMs: number): Promise<MobileNavigationSession | null> {
    const inspected = await this.inspectActive(nowMs);
    return inspected.kind === "active" ? inspected.session : null;
  }

  /**
   * Reads the current authority while preserving whether this read had to
   * quarantine it. The ordinary `loadActive` API intentionally collapses both
   * empty outcomes; recovery UI needs the distinction exactly once so it can
   * explain why tracking stopped without replaying old quarantine history.
   */
  async inspectActive(nowMs: number): Promise<ActiveSessionInspection> {
    const stored = await this.readActive(this.database);
    if (!stored) {
      this.parseMemo.clear();
      return { kind: "none" };
    }

    const { sessionId, parsed } = stored;
    if (parsed.ok) return { kind: "active", session: parsed.session };

    await this.quarantineCorruptSession(sessionId, parsed.code, nowMs);
    return { kind: "quarantined" };
  }

  private async readActive(source: Database) {
    const known = this.parseMemo.startPackage;
    const row = await source.getFirstAsync<ActiveRow>(SELECT_ACTIVE, [
      known?.id ?? null,
      this.instance,
    ]);
    if (!row) return null;
    const parsed = this.parseMemo.parse(row, known);
    return { sessionId: row.session_id, parsed, storedPackage: this.parseMemo.startPackage };
  }

  async readTerminalAck(sessionId: string): Promise<MobileTerminalAck | null> {
    const row = await this.database.getFirstAsync<{
      session_id: string;
      kind: MobileTerminalAck["kind"];
      final_status: MobileTerminalAck["finalStatus"];
      final_revision: number;
      completed_at_ms: number;
    }>(SELECT_TERMINAL_ACK, [this.instance, sessionId]);
    if (!row) return null;
    return {
      sessionId: row.session_id,
      kind: row.kind,
      finalStatus: row.final_status,
      finalRevision: row.final_revision,
      completedAtMs: row.completed_at_ms,
    };
  }

  /* ------------------------------------------------------------- writing --- */

  /**
   * Writes the first revision of a session.
   *
   * A live session is never displaced implicitly — that would be a silent way to
   * lose an in-progress route. A finished one is cleared first, because leaving
   * it would block every subsequent start.
   */
  async createPreparing(session: MobileNavigationSession): Promise<CommitResult> {
    let result: CommitResult = { ok: false, code: "session-active" };
    await this.database.withExclusiveTransactionAsync(async (tx) => {
      // A delayed prepare (including a car start) cannot claim the singleton
      // after selection changed, or overwrite another instance's hidden row.
      const selected = await tx.getFirstAsync<{ origin: string }>(CURRENT_INSTANCE);
      if (
        selected?.origin !== this.instance ||
        (await tx.getFirstAsync(HAS_FOREIGN_TRIP, [this.instance]))
      )
        return;
      const existing = await this.readActive(tx);
      if (existing) {
        const { sessionId, parsed } = existing;
        if (parsed.ok && !TERMINAL_STATUSES.has(parsed.session.status)) {
          result = { ok: false, code: "session-active" };
          return;
        }
        await deleteSessionRows(tx, this.instance, sessionId);
        this.parseMemo.clear();
      }
      await writeActive(tx, this.instance, session);
      result = { ok: true, session, effects: [] };
    });
    return result;
  }

  /** The old trip and its commands remain usable until the authorized
   * replacement and the old acknowledgement commit in the same transaction. */
  async commitCarStart(
    previous: MobileNavigationSession | null,
    active: MobileNavigationSession,
    valid: () => boolean,
    nowMs: number,
  ): Promise<boolean> {
    const revoked = new Error("car start no longer authorized");
    let committed = false;
    try {
      await this.database.withExclusiveTransactionAsync(async (tx) => {
        const selected = await tx.getFirstAsync<{ origin: string }>(CURRENT_INSTANCE);
        if (
          selected?.origin !== this.instance ||
          (await tx.getFirstAsync(HAS_FOREIGN_TRIP, [this.instance]))
        )
          return;
        const row = await tx.getFirstAsync<ActiveIdentityRow>(SELECT_ACTIVE_IDENTITY, [
          this.instance,
        ]);
        if (
          row?.session_id !== previous?.sessionId ||
          row?.revision !== previous?.revision ||
          !valid()
        )
          return;
        if (previous) {
          if (!TERMINAL_STATUSES.has(previous.status)) {
            await tx.runAsync(UPSERT_TERMINAL_ACK, [
              this.instance,
              previous.sessionId,
              previous.kind,
              "stopped",
              previous.revision,
              nowMs,
            ]);
          }
          await deleteSessionRows(tx, this.instance, previous.sessionId);
        }
        await writeActive(tx, this.instance, active);
        // Throw to roll back *all* writes if a resize or disconnect arrived
        // while SQLite was working. No device effects have run at this point.
        if (!valid()) throw revoked;
        committed = true;
      });
    } catch (error) {
      if (error !== revoked) throw error;
      return false;
    }
    if (committed) this.parseMemo.clear();
    return committed;
  }

  /**
   * Applies a mutation only if the caller's expected revision is still current.
   *
   * The mutation must advance the revision by exactly one. Anything else means
   * two writers derived state from the same point — precisely what this guards
   * against — so it throws rather than committing an ambiguous history.
   */
  async compareAndSwap(
    sessionId: string,
    expectedRevision: number,
    mutate: (current: MobileNavigationSession) => RepositoryMutation,
  ): Promise<CommitResult> {
    let result: CommitResult = { ok: false, code: "no-active-session" };
    await this.database.withExclusiveTransactionAsync(async (tx) => {
      const stored = await this.readActive(tx);
      if (!stored) {
        result = { ok: false, code: "no-active-session" };
        return;
      }
      const { parsed, storedPackage } = stored;
      if (!parsed.ok) {
        result = { ok: false, code: "corrupt-session" };
        return;
      }
      const current = parsed.session;
      if (current.sessionId !== sessionId || current.revision !== expectedRevision) {
        result = { ok: false, code: "revision-conflict" };
        return;
      }

      const mutation = mutate(current);
      if (mutation.session.sessionId !== sessionId) {
        throw new Error("a mutation must not change the session identity");
      }
      if (mutation.session.revision !== expectedRevision + 1) {
        throw new Error("a committed mutation must advance the revision by exactly one");
      }

      await writeActive(tx, this.instance, mutation.session, storedPackage);
      result = { ok: true, session: mutation.session, effects: mutation.effects ?? [] };
    });
    return result;
  }

  /**
   * Ends a session in one transaction: writes the non-sensitive acknowledgement
   * and removes everything location-bearing.
   *
   * Terminating an already-terminated or unknown session is a no-op rather than
   * an error, because stop must stay idempotent under retry.
   */
  async terminate(
    sessionId: string,
    finalStatus: MobileTerminalAck["finalStatus"],
    nowMs: number,
  ): Promise<{ ack: MobileTerminalAck | null; effects: SessionEffect[] }> {
    let ack: MobileTerminalAck | null = null;
    await this.database.withExclusiveTransactionAsync(async (tx) => {
      const row = await tx.getFirstAsync<ActiveIdentityRow>(SELECT_ACTIVE_IDENTITY, [
        this.instance,
      ]);
      if (!row || row.session_id !== sessionId) return;

      const next: MobileTerminalAck = {
        sessionId,
        kind: row.kind,
        finalStatus,
        finalRevision: row.revision,
        completedAtMs: nowMs,
      };
      await tx.runAsync(UPSERT_TERMINAL_ACK, [
        this.instance,
        next.sessionId,
        next.kind,
        next.finalStatus,
        next.finalRevision,
        next.completedAtMs,
      ]);
      await deleteSessionRows(tx, this.instance, sessionId);
      this.parseMemo.clear();
      ack = next;
    });

    return {
      ack,
      effects: ack
        ? [
            { kind: "stop-location" },
            { kind: "stop-audio" },
            { kind: "cancel-session-alerts", sessionId },
            { kind: "reconcile-surface" },
            { kind: "publish-snapshot", immediate: true },
          ]
        : [],
    };
  }

  /* ----------------------------------------------------- command dedupe --- */

  /**
   * Remembers a mutating command's response so a replayed message returns the
   * same answer instead of running the mutation twice.
   */
  async rememberCommand(
    messageId: string,
    sessionId: string | null,
    response: unknown,
    nowMs: number,
  ): Promise<void> {
    await this.database.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync(INSERT_PROCESSED_COMMAND, [
        this.instance,
        messageId,
        sessionId,
        JSON.stringify(response),
        nowMs,
        nowMs + PROCESSED_COMMAND_TTL_MS,
      ]);
      await tx.runAsync(DELETE_EXPIRED_COMMANDS, [nowMs]);
      await tx.runAsync(TRIM_PROCESSED_COMMANDS, [MAX_PROCESSED_COMMANDS]);
    });
  }

  async lookupCommand(messageId: string, nowMs: number): Promise<unknown | null> {
    const row = await this.database.getFirstAsync<{
      response_json: string;
      expires_at_ms: number;
    }>(SELECT_PROCESSED_COMMAND, [this.instance, messageId]);
    if (!row || row.expires_at_ms <= nowMs) return null;
    return JSON.parse(row.response_json);
  }

  /* -------------------------------------------------------------- alerts --- */

  /** Commit the native acknowledgement only to the trip revision that requested it. */
  async replaceScheduledAlerts(
    { sessionId, revision }: Pick<MobileNavigationSession, "sessionId" | "revision">,
    alerts: readonly ScheduledAlertInput[],
    nowMs: number,
  ): Promise<boolean> {
    let committed = false;
    await this.database.withExclusiveTransactionAsync(async (tx) => {
      const current = await tx.getFirstAsync<ActiveIdentityRow>(SELECT_ACTIVE_IDENTITY, [
        this.instance,
      ]);
      if (current?.session_id !== sessionId || current.revision !== revision) return;
      await tx.runAsync(DELETE_SESSION_ALERTS, [this.instance, sessionId]);
      for (const alert of alerts) {
        await tx.runAsync(INSERT_SCHEDULED_ALERT, [
          alert.alertId,
          sessionId,
          alert.legIndex,
          alert.triggerAtMs,
          nowMs,
          this.instance,
        ]);
      }
      committed = true;
    });
    return committed;
  }

  /** A contended native write leaves this trip's receipts untrustworthy. */
  async invalidateScheduledAlerts(sessionId: string) {
    await this.database.runAsync(DELETE_SESSION_ALERTS, [this.instance, sessionId]);
  }

  async listScheduledAlerts(sessionId: string) {
    const rows = await this.database.getAllAsync<{
      alert_id: string;
      leg_index: number;
      trigger_at_ms: number;
      state: "scheduled" | "fired" | "cancelled";
    }>(SELECT_SCHEDULED_ALERTS, [this.instance, sessionId]);
    return rows.map((row) => ({
      alertId: row.alert_id,
      legIndex: row.leg_index,
      triggerAtMs: row.trigger_at_ms,
      state: row.state,
    }));
  }

  /* --------------------------------------------------------- diagnostics --- */

  /**
   * Appends one redacted diagnostic row, then trims the ring back under both
   * ceilings. The byte ceiling matters as much as the row count: a few large
   * rows could otherwise grow the file well past what a user would expect a
   * local log to cost them.
   */
  async recordDiagnostic(
    type: string,
    fields: Record<string, unknown>,
    nowMs: number,
  ): Promise<void> {
    const fieldsJson = JSON.stringify(fields);
    const entryBytes =
      sqliteTextLength(fieldsJson) + sqliteTextLength(type) + DIAGNOSTIC_ROW_OVERHEAD_BYTES;

    try {
      await this.database.withExclusiveTransactionAsync(async (tx) => {
        const inserted = await tx.runAsync(INSERT_DIAGNOSTIC, [nowMs, type, fieldsJson]);
        const lastId = inserted.lastInsertRowId;
        const dataVersion = await readDataVersion(tx);
        const cached = this.diagnosticUsage;
        const cacheHit =
          cached !== null &&
          lastId > 0 &&
          lastId === cached.lastId + 1 &&
          cached.dataVersion === dataVersion;

        let usage = cacheHit
          ? { rows: cached.rows + 1, bytes: cached.bytes + entryBytes }
          : await readDiagnosticUsage(tx);

        if (cacheHit && (usage.rows > MAX_DIAGNOSTIC_ROWS || usage.bytes > MAX_DIAGNOSTIC_BYTES)) {
          // Verify exact SQLite totals before deleting so an unseen delete on
          // the same connection cannot trigger a premature trim.
          usage = await readDiagnosticUsage(tx);
        }

        while (usage.rows > MAX_DIAGNOSTIC_ROWS || usage.bytes > MAX_DIAGNOSTIC_BYTES) {
          // Trim proportionally rather than one row at a time, so a burst of large
          // rows does not turn into thousands of delete statements.
          const excessRows = Math.max(0, usage.rows - MAX_DIAGNOSTIC_ROWS);
          const trim = Math.min(usage.rows, Math.max(1, excessRows, Math.ceil(usage.rows * 0.1)));
          await tx.runAsync(DELETE_OLDEST_DIAGNOSTICS, [trim]);
          const next = await readDiagnosticUsage(tx);
          if (next.rows === usage.rows) break;
          usage = next;
        }

        this.diagnosticUsage =
          lastId > 0 ? { rows: usage.rows, bytes: usage.bytes, lastId, dataVersion } : null;
      });
    } catch (error) {
      this.diagnosticUsage = null;
      throw error;
    }
  }

  async listDiagnostics(): Promise<DiagnosticRow[]> {
    const rows = await this.database.getAllAsync<{
      id: number;
      created_at_ms: number;
      type: string;
      fields_json: string;
    }>(SELECT_DIAGNOSTICS);
    const diagnostics: DiagnosticRow[] = [];
    for (const row of rows) {
      // A damaged record must neither block the whole report nor cause a
      // fallback that returns the original JSON. The exporter checks values.
      let fields: unknown;
      try {
        fields = JSON.parse(row.fields_json);
      } catch {
        continue;
      }
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
      diagnostics.push({
        id: row.id,
        createdAtMs: row.created_at_ms,
        type: row.type,
        fields: fields as Record<string, unknown>,
      });
    }
    return diagnostics;
  }

  async clearDiagnostics(): Promise<void> {
    this.diagnosticUsage = null;
    try {
      await this.database.runAsync(DELETE_ALL_DIAGNOSTICS);
    } finally {
      this.diagnosticUsage = null;
    }
  }

  /* ---------------------------------------------------------- quarantine --- */

  /**
   * Records that a session could not be read, and clears the authority it came
   * from.
   *
   * The original JSON is deliberately not stored: it may contain a route, a last
   * fix or a refresh token, and this table outlives the session it describes.
   */
  async quarantineCorruptSession(
    sessionId: string | null,
    reason: string,
    nowMs: number,
  ): Promise<void> {
    this.parseMemo.clear();
    await this.database.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync(INSERT_QUARANTINE, [
        nowMs,
        reason.slice(0, MAX_QUARANTINE_REASON_LENGTH),
        sessionId,
        null,
      ]);
      await tx.runAsync(DELETE_ACTIVE, [this.instance]);
      await tx.runAsync(DELETE_UNUSED_START_PACKAGES);
      if (sessionId) {
        await tx.runAsync(DELETE_SESSION_ALERTS, [this.instance, sessionId]);
        await tx.runAsync(DELETE_SESSION_COMMANDS, [this.instance, sessionId]);
      }
      await tx.runAsync(TRIM_QUARANTINE, [MAX_QUARANTINE_RECORDS]);
    });
  }

  async listQuarantined(): Promise<QuarantineRecord[]> {
    const rows = await this.database.getAllAsync<{
      quarantined_at_ms: number;
      reason: string;
      session_id: string | null;
      schema_version: number | null;
    }>(SELECT_QUARANTINE);
    return rows.map((row) => ({
      quarantinedAtMs: row.quarantined_at_ms,
      reason: row.reason,
      sessionId: row.session_id,
      schemaVersion: row.schema_version,
    }));
  }

  /**
   * Row counts and column names only.
   *
   * Used by the developer-only storage dump to show that a stopped session left
   * nothing behind, without printing anything it might have left behind.
   */
  async describeContents(): Promise<Array<{ table: string; rows: number; columns: string[] }>> {
    const described: Array<{ table: string; rows: number; columns: string[] }> = [];
    for (const table of SESSION_TABLES) {
      // Table names come from this module's own constant list, never from input.
      const count = await this.database.getFirstAsync<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${table}`,
      );
      const columns = await this.database.getAllAsync<{ name: string }>(
        `PRAGMA table_info(${table})`,
      );
      described.push({ table, rows: count?.n ?? 0, columns: columns.map((c) => c.name) });
    }
    return described;
  }
}

/* ------------------------------------------------------------- internals --- */

/** Writes the start package only when it is not the one the row already refers to. */
async function writeActive(
  tx: Database,
  instance: string,
  session: MobileNavigationSession,
  storedPackage: KnownStartPackage | null = null,
): Promise<void> {
  const { startPackage } = session.payload;
  const unchanged = storedPackage?.startPackage === startPackage;
  const packageId = unchanged
    ? storedPackage.id
    : (await tx.runAsync(INSERT_START_PACKAGE, [JSON.stringify(startPackage)])).lastInsertRowId;
  await tx.runAsync(UPSERT_ACTIVE, [
    session.sessionId,
    session.revision,
    session.kind,
    session.status,
    session.startedAtMs,
    session.updatedAtMs,
    session.expiresAtMs,
    encodeSessionState(session),
    instance,
    packageId,
  ]);
  if (!unchanged) await tx.runAsync(DELETE_UNUSED_START_PACKAGES);
}

/** Removes every location-bearing row belonging to a session. */
async function deleteSessionRows(tx: Database, instance: string, sessionId: string): Promise<void> {
  await tx.runAsync(DELETE_ACTIVE, [instance]);
  await tx.runAsync(DELETE_UNUSED_START_PACKAGES);
  await tx.runAsync(DELETE_SESSION_ALERTS, [instance, sessionId]);
  await tx.runAsync(DELETE_SESSION_COMMANDS, [instance, sessionId]);
}

async function readDiagnosticUsage(tx: Database): Promise<{ rows: number; bytes: number }> {
  const row = await tx.getFirstAsync<{ rows_used: number; bytes_used: number }>(DIAGNOSTIC_USAGE);
  return { rows: row?.rows_used ?? 0, bytes: row?.bytes_used ?? 0 };
}

async function readDataVersion(tx: Database): Promise<number | null> {
  try {
    const row = await tx.getFirstAsync<{ data_version: number }>(SELECT_DATA_VERSION);
    return typeof row?.data_version === "number" ? row.data_version : null;
  } catch {
    return null;
  }
}

/**
 * Mirrors SQLite `LENGTH(text)`: Unicode code points prior to the first NUL.
 */
function sqliteTextLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0) break;
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}
