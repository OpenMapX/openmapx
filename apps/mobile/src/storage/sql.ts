/**
 * Every SQL statement the app issues, in one place.
 *
 * Keeping the text here rather than inline at each call site makes two things
 * checkable by reading a single file: that no statement interpolates a value
 * instead of binding it, and that the schema a migration creates is the schema
 * the queries actually use.
 *
 * Every value is bound; nothing here interpolates.
 */

/**
 * Records which ordered migrations have been applied, and when. It is the one
 * table created before the ledger is read, so it is the one created only if
 * it does not exist yet.
 */
export const CREATE_SCHEMA_MIGRATIONS = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at_ms INTEGER NOT NULL
)`;

/**
 * Feasibility probe state from the qualification build.
 *
 * Not part of the versioned schema: release builds refuse feasibility mode, so
 * the probe creates its table itself, in feasibility builds only.
 *
 * Deliberately has no latitude/longitude column: proving the background path
 * works must not create a location history.
 */
export const CREATE_FEASIBILITY_PROBE = `CREATE TABLE IF NOT EXISTS feasibility_probe (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  callback_count INTEGER NOT NULL,
  accepted_fix_count INTEGER NOT NULL,
  rejected_fix_count INTEGER NOT NULL,
  last_timestamp_ms INTEGER,
  last_accuracy_bucket TEXT,
  last_callback_gap_ms INTEGER,
  max_callback_gap_ms INTEGER,
  last_error_code TEXT,
  pending_audio_probe INTEGER NOT NULL DEFAULT 0,
  audio_result_code TEXT,
  updated_at_ms INTEGER NOT NULL
)`;

/**
 * The one active session.
 *
 * Singleton by primary key rather than by convention: two rows would mean two
 * authorities, and a `CHECK` catches that at the engine instead of in review.
 */
export const CREATE_ACTIVE_NAVIGATION = `CREATE TABLE active_navigation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('ground','transit')),
  status TEXT NOT NULL CHECK (status IN ('preparing','active','arrived','stopped','expired','error')),
  started_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  session_json TEXT NOT NULL
)`;

export const CREATE_ACTIVE_NAVIGATION_INDEX = `CREATE INDEX idx_active_navigation_session
  ON active_navigation (session_id)`;

/**
 * The only record that outlives a finished session. Carries no route, fix, stop
 * name, cue text or token, so it is safe to keep after cleanup.
 */
export const CREATE_TERMINAL_ACK = `CREATE TABLE terminal_ack (
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ground','transit')),
  final_status TEXT NOT NULL CHECK (final_status IN ('arrived','stopped','expired','error')),
  final_revision INTEGER NOT NULL CHECK (final_revision >= 0),
  completed_at_ms INTEGER NOT NULL
)`;

/**
 * Command dedupe. Stores the message ID, the exact response envelope and an
 * expiry — never the command payload, which may carry a route.
 */
export const CREATE_PROCESSED_COMMANDS = `CREATE TABLE processed_commands (
  message_id TEXT PRIMARY KEY,
  session_id TEXT,
  response_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
)`;

export const CREATE_PROCESSED_COMMANDS_INDEX = `CREATE INDEX idx_processed_commands_expiry
  ON processed_commands (expires_at_ms)`;

/**
 * Scheduled local alerts by stable identity, so a restart can reconcile the
 * rows against what the operating system actually still holds.
 */
export const CREATE_SCHEDULED_ALERTS = `CREATE TABLE scheduled_alerts (
  alert_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  leg_index INTEGER NOT NULL CHECK (leg_index >= 0),
  trigger_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('scheduled','fired','cancelled')),
  updated_at_ms INTEGER NOT NULL
)`;

export const CREATE_SCHEDULED_ALERTS_INDEX = `CREATE INDEX idx_scheduled_alerts_session
  ON scheduled_alerts (session_id)`;

/** Bounded local ring of redacted events. Never uploaded; export is user-initiated. */
export const CREATE_DIAGNOSTIC_EVENTS = `CREATE TABLE diagnostic_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at_ms INTEGER NOT NULL,
  type TEXT NOT NULL,
  fields_json TEXT NOT NULL
)`;

export const CREATE_DIAGNOSTIC_EVENTS_INDEX = `CREATE INDEX idx_diagnostic_events_created
  ON diagnostic_events (created_at_ms)`;

/**
 * A record that could not be parsed. Stores a reason and identity only — never
 * the original session JSON, which may hold a route, a fix or a refresh token,
 * and which would otherwise outlive the session it came from.
 */
export const CREATE_QUARANTINED_SESSIONS = `CREATE TABLE quarantined_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quarantined_at_ms INTEGER NOT NULL,
  reason TEXT NOT NULL,
  session_id TEXT,
  schema_version INTEGER
)`;

/**
 * The places the car offers, as the page last published them for one web
 * origin. One row: a new scope replaces the previous one, account included.
 */
export const CREATE_CAR_DESTINATIONS = `CREATE TABLE car_destinations (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  instance TEXT NOT NULL,
  payload TEXT NOT NULL
)`;

/** Tables the session authority owns, used by migration tests and the dev dump. */
export const SESSION_TABLES = [
  "schema_migrations",
  "active_navigation",
  "terminal_ack",
  "processed_commands",
  "scheduled_alerts",
  "diagnostic_events",
  "quarantined_sessions",
] as const;

/** Every table a release database holds. */
export const RELEASE_TABLES = [
  ...SESSION_TABLES,
  "car_destinations",
  "instances",
  "selected_instance",
] as const;

export const SELECT_APPLIED_MIGRATIONS =
  "SELECT version FROM schema_migrations ORDER BY version ASC";
export const INSERT_APPLIED_MIGRATION =
  "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?, ?) ON CONFLICT(version) DO NOTHING";

export const CREATE_INSTANCES = `CREATE TABLE instances (
  origin TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  added_at_ms INTEGER NOT NULL,
  last_used_at_ms INTEGER NOT NULL
)`;
export const CREATE_SELECTION = `CREATE TABLE selected_instance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  origin TEXT NOT NULL REFERENCES instances(origin)
)`;
export const USE_INSTANCE = `INSERT INTO instances (origin, label, added_at_ms, last_used_at_ms)
  VALUES (?, ?, ?, ?) ON CONFLICT(origin) DO UPDATE SET last_used_at_ms = excluded.last_used_at_ms`;
export const SELECT_INSTANCE = `INSERT INTO selected_instance (id, origin) VALUES (1, ?)
  ON CONFLICT(id) DO UPDATE SET origin = excluded.origin`;
export const CURRENT_INSTANCE = "SELECT origin FROM selected_instance WHERE id = 1";
export const LIST_INSTANCES =
  "SELECT origin, label FROM instances ORDER BY last_used_at_ms DESC, origin";
export const ADD_INSTANCE_COLUMNS = `
  ALTER TABLE active_navigation ADD COLUMN instance TEXT;
  ALTER TABLE scheduled_alerts ADD COLUMN instance TEXT;
  UPDATE active_navigation SET instance = (SELECT origin FROM selected_instance);
  UPDATE scheduled_alerts SET instance = (SELECT origin FROM selected_instance);
  CREATE TABLE instance_commands (
    instance TEXT NOT NULL,
    message_id TEXT NOT NULL,
    session_id TEXT,
    response_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (instance, message_id)
  );
  INSERT INTO instance_commands SELECT (SELECT origin FROM selected_instance), * FROM processed_commands;
  DROP TABLE processed_commands;
  ALTER TABLE instance_commands RENAME TO processed_commands;
`;

// Before v3 an acknowledgement had no owner. Only a single saved instance
// identifies its origin unambiguously. Never guess from the current selection.
export const BIND_TERMINAL_ACK = `
  ALTER TABLE terminal_ack RENAME TO unbound_terminal_ack;
  CREATE TABLE terminal_ack (
    instance TEXT NOT NULL,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('ground','transit')),
    final_status TEXT NOT NULL CHECK (final_status IN ('arrived','stopped','expired','error')),
    final_revision INTEGER NOT NULL CHECK (final_revision >= 0),
    completed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (instance, session_id)
  );
  INSERT INTO terminal_ack SELECT origin, unbound_terminal_ack.*
    FROM instances CROSS JOIN unbound_terminal_ack WHERE (SELECT COUNT(*) FROM instances) = 1;
  DROP TABLE unbound_terminal_ack;
  DELETE FROM processed_commands WHERE (SELECT COUNT(*) FROM instances) <> 1
    AND CASE WHEN json_valid(response_json) THEN json_extract(response_json, '$.type') = 'session.stopped' ELSE 1 END;
`;

// Do not silently fall back to another server for an unknown trip owner.
export const STARTUP_INSTANCE = `SELECT origin, (SELECT origin FROM selected_instance) AS selected
  FROM instances WHERE origin = CASE
  WHEN EXISTS (SELECT 1 FROM active_navigation) THEN (SELECT instance FROM active_navigation)
  ELSE (SELECT origin FROM selected_instance) END`;
export const HAS_FOREIGN_TRIP = "SELECT 1 FROM active_navigation WHERE instance IS NOT ?";
export const HAS_TRIP = "SELECT 1 FROM active_navigation WHERE id = 1";
export const SELECT_ACTIVE =
  "SELECT session_id, revision, session_json FROM active_navigation WHERE id = 1 AND instance = ?";

export const UPSERT_ACTIVE = `INSERT INTO active_navigation (
  id, session_id, revision, kind, status, started_at_ms, updated_at_ms, expires_at_ms, session_json, instance
) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  session_id = excluded.session_id,
  revision = excluded.revision,
  kind = excluded.kind,
  status = excluded.status,
  started_at_ms = excluded.started_at_ms,
  updated_at_ms = excluded.updated_at_ms,
  expires_at_ms = excluded.expires_at_ms,
  session_json = excluded.session_json WHERE active_navigation.instance = excluded.instance`;

export const DELETE_ACTIVE = "DELETE FROM active_navigation WHERE id = 1 AND instance = ?";

export const UPSERT_TERMINAL_ACK = `INSERT INTO terminal_ack (
  instance, session_id, kind, final_status, final_revision, completed_at_ms
) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(instance, session_id) DO UPDATE SET
  final_status = excluded.final_status,
  final_revision = excluded.final_revision,
  completed_at_ms = excluded.completed_at_ms`;

export const SELECT_TERMINAL_ACK =
  "SELECT * FROM terminal_ack WHERE instance = ? AND session_id = ?";

// A command or car write queued behind removal must not recreate stored data.
export const INSERT_PROCESSED_COMMAND = `INSERT INTO processed_commands (
  instance, message_id, session_id, response_json, created_at_ms, expires_at_ms
) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM instances WHERE origin = ?1)
ON CONFLICT(instance, message_id) DO NOTHING`;

export const SELECT_PROCESSED_COMMAND =
  "SELECT response_json, expires_at_ms FROM processed_commands WHERE instance = ? AND message_id = ?";
export const DELETE_EXPIRED_COMMANDS = "DELETE FROM processed_commands WHERE expires_at_ms <= ?";
export const TRIM_PROCESSED_COMMANDS = `DELETE FROM processed_commands WHERE rowid IN (
  SELECT rowid FROM processed_commands ORDER BY created_at_ms DESC, message_id DESC, instance LIMIT -1 OFFSET ?
)`;
export const DELETE_SESSION_COMMANDS =
  "DELETE FROM processed_commands WHERE instance = ? AND session_id = ?";

export const INSERT_SCHEDULED_ALERT = `INSERT INTO scheduled_alerts (
  alert_id, session_id, leg_index, trigger_at_ms, state, updated_at_ms, instance
) VALUES (?, ?, ?, ?, 'scheduled', ?, ?)`;

export const SELECT_SCHEDULED_ALERTS =
  "SELECT * FROM scheduled_alerts WHERE instance = ? AND session_id = ? ORDER BY trigger_at_ms ASC, alert_id ASC";
export const DELETE_SESSION_ALERTS =
  "DELETE FROM scheduled_alerts WHERE instance = ? AND session_id = ?";

export const INSERT_DIAGNOSTIC =
  "INSERT INTO diagnostic_events (created_at_ms, type, fields_json) VALUES (?, ?, ?)";
export const SELECT_DIAGNOSTICS =
  "SELECT id, created_at_ms, type, fields_json FROM diagnostic_events ORDER BY id ASC";
export const DIAGNOSTIC_USAGE =
  "SELECT COUNT(*) AS rows_used, COALESCE(SUM(LENGTH(fields_json) + LENGTH(type) + 32), 0) AS bytes_used FROM diagnostic_events";
export const DELETE_OLDEST_DIAGNOSTICS =
  "DELETE FROM diagnostic_events WHERE id IN (SELECT id FROM diagnostic_events ORDER BY id ASC LIMIT ?)";
export const DELETE_ALL_DIAGNOSTICS = "DELETE FROM diagnostic_events";

export const INSERT_QUARANTINE = `INSERT INTO quarantined_sessions (
  quarantined_at_ms, reason, session_id, schema_version
) VALUES (?, ?, ?, ?)`;

export const SELECT_QUARANTINE =
  "SELECT * FROM quarantined_sessions ORDER BY quarantined_at_ms DESC, id DESC";
export const TRIM_QUARANTINE = `DELETE FROM quarantined_sessions WHERE id NOT IN (
  SELECT id FROM quarantined_sessions ORDER BY quarantined_at_ms DESC, id DESC LIMIT ?
)`;

export const UPSERT_CAR_DESTINATIONS = `INSERT OR REPLACE INTO car_destinations (id, instance, payload)
  SELECT 1, ?1, ?2 WHERE EXISTS (SELECT 1 FROM selected_instance WHERE origin = ?1)`;
export const DELETE_OTHER_INSTANCE_CAR_DESTINATIONS = `DELETE FROM car_destinations WHERE instance <> ?1
  AND EXISTS (SELECT 1 FROM selected_instance WHERE origin = ?1)`;
export const SELECT_CAR_DESTINATIONS = "SELECT payload FROM car_destinations WHERE id = 1";

export const SELECT_FEASIBILITY_PROBE = "SELECT * FROM feasibility_probe WHERE id = 1";
export const UPSERT_FEASIBILITY_PROBE = `INSERT INTO feasibility_probe (
  id, callback_count, accepted_fix_count, rejected_fix_count,
  last_timestamp_ms, last_accuracy_bucket, last_callback_gap_ms,
  max_callback_gap_ms, last_error_code, pending_audio_probe,
  audio_result_code, updated_at_ms
) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  callback_count = excluded.callback_count,
  accepted_fix_count = excluded.accepted_fix_count,
  rejected_fix_count = excluded.rejected_fix_count,
  last_timestamp_ms = excluded.last_timestamp_ms,
  last_accuracy_bucket = excluded.last_accuracy_bucket,
  last_callback_gap_ms = excluded.last_callback_gap_ms,
  max_callback_gap_ms = excluded.max_callback_gap_ms,
  last_error_code = excluded.last_error_code,
  pending_audio_probe = excluded.pending_audio_probe,
  audio_result_code = excluded.audio_result_code,
  updated_at_ms = excluded.updated_at_ms`;
export const DELETE_FEASIBILITY_PROBE = "DELETE FROM feasibility_probe";

export const HAS_INSTANCE_TRIP = "SELECT 1 FROM active_navigation WHERE instance = ?";
export const REMOVE_INSTANCE = [
  "DELETE FROM scheduled_alerts WHERE instance = ?",
  "DELETE FROM terminal_ack WHERE instance = ?",
  "DELETE FROM processed_commands WHERE instance = ?",
  "DELETE FROM car_destinations WHERE instance = ?",
  "DELETE FROM instances WHERE origin = ?",
];
