import type { Database } from "./database";
import { LATEST_SCHEMA_VERSION, migrateSessionSchema, SESSION_MIGRATIONS } from "./migrations";
import { RELEASE_TABLES } from "./sql";
import { openTestDatabase } from "./testing/nodeSqliteDatabase";

/**
 * These run against a real in-memory SQLite engine rather than a mock: a mock
 * cannot enforce a `CHECK`, reject a duplicate primary key or roll back a failed
 * transaction, and those are exactly the properties under test.
 */

async function schemaSnapshot(database: Database): Promise<string> {
  const rows = await database.getAllAsync<{ type: string; name: string; sql: string | null }>(
    "SELECT type, name, sql FROM sqlite_schema ORDER BY type, name",
  );
  return JSON.stringify(rows);
}

describe("migrateSessionSchema", () => {
  it("declares strictly increasing versions with no gaps", () => {
    const versions = SESSION_MIGRATIONS.map((migration) => migration.version);
    expect(versions).toEqual(
      Array.from({ length: LATEST_SCHEMA_VERSION }, (_, index) => index + 1),
    );
  });

  it("appends instance support to the original baseline", () => {
    expect(SESSION_MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3]);
  });

  it("creates exactly the tables the release uses from an empty database", async () => {
    const database = openTestDatabase();
    const applied = await migrateSessionSchema(database, 1_000);

    expect(applied).toEqual([1, 2, 3]);
    expect(
      await database.getAllAsync(
        "SELECT version, applied_at_ms FROM schema_migrations ORDER BY version",
      ),
    ).toEqual([
      { version: 1, applied_at_ms: 1_000 },
      { version: 2, applied_at_ms: 1_000 },
      { version: 3, applied_at_ms: 1_000 },
    ]);
    const tables = await database.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    expect(tables.map((table) => table.name)).toEqual([...RELEASE_TABLES].sort());
    await database.closeAsync();
  });

  it("creates every table only once, so it never runs over an unexpected one", async () => {
    const database = openTestDatabase();
    await database.execAsync(
      "CREATE TABLE car_destinations (id INTEGER PRIMARY KEY, instance TEXT, payload TEXT)",
    );

    await expect(migrateSessionSchema(database, 1_000)).rejects.toThrow();
    await expect(
      database.getFirstAsync("SELECT name FROM sqlite_schema WHERE name = 'active_navigation'"),
    ).resolves.toBeNull();
    await database.closeAsync();
  });

  it("is idempotent: a second run applies nothing and changes no schema", async () => {
    const database = openTestDatabase();
    await migrateSessionSchema(database, 1_000);
    const before = await schemaSnapshot(database);
    const beforeRows = await database.getAllAsync(
      "SELECT * FROM schema_migrations ORDER BY version",
    );

    const applied = await migrateSessionSchema(database, 9_999);

    expect(applied).toEqual([]);
    expect(await schemaSnapshot(database)).toBe(before);
    // Re-running must not restamp the original application times either.
    expect(await database.getAllAsync("SELECT * FROM schema_migrations ORDER BY version")).toEqual(
      beforeRows,
    );
    await database.closeAsync();
  });

  it("leaves no partial migration behind when a statement fails", async () => {
    const database = openTestDatabase();
    await database.execAsync("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY)");
    // The real insert names `applied_at_ms`, which this stand-in table lacks, so
    // migration 1 fails after its DDL has already run inside the transaction.
    await expect(migrateSessionSchema(database, 1_000)).rejects.toThrow();

    const created = await database.getFirstAsync(
      "SELECT name FROM sqlite_schema WHERE name = 'active_navigation'",
    );
    expect(created).toBeNull();
    await database.closeAsync();
  });

  it("constrains the singleton active session row", async () => {
    const database = openTestDatabase();
    await migrateSessionSchema(database, 1_000);
    const insert = (id: number) =>
      database.runAsync(
        `INSERT INTO active_navigation (
           id, session_id, revision, kind, status, started_at_ms, updated_at_ms, expires_at_ms, session_json
         ) VALUES (?, 's', 1, 'ground', 'active', 1, 1, 2, '{}')`,
        [id],
      );

    await insert(1);
    await expect(insert(2)).rejects.toThrow();
    await database.closeAsync();
  });

  it("rejects an out-of-vocabulary status or kind", async () => {
    const database = openTestDatabase();
    await migrateSessionSchema(database, 1_000);
    await expect(
      database.runAsync(
        `INSERT INTO active_navigation (
           id, session_id, revision, kind, status, started_at_ms, updated_at_ms, expires_at_ms, session_json
         ) VALUES (1, 's', 1, 'flying', 'active', 1, 1, 2, '{}')`,
      ),
    ).rejects.toThrow();
    await expect(
      database.runAsync(
        `INSERT INTO active_navigation (
           id, session_id, revision, kind, status, started_at_ms, updated_at_ms, expires_at_ms, session_json
         ) VALUES (1, 's', 1, 'ground', 'cruising', 1, 1, 2, '{}')`,
      ),
    ).rejects.toThrow();
    await database.closeAsync();
  });

  it("keeps the terminal acknowledgement free of location-bearing columns", async () => {
    const database = openTestDatabase();
    await migrateSessionSchema(database, 1_000);
    const columns = await database.getAllAsync<{ name: string }>("PRAGMA table_info(terminal_ack)");
    const names = columns.map((column) => column.name.toLowerCase());

    expect(names).toEqual([
      "instance",
      "session_id",
      "kind",
      "final_status",
      "final_revision",
      "completed_at_ms",
    ]);
    await database.closeAsync();
  });
});

async function seedVersionOne(db: Database) {
  const [baseline] = SESSION_MIGRATIONS;
  if (!baseline) throw new Error("Missing baseline");
  for (const statement of baseline.statements) await db.execAsync(statement);
  await db.execAsync(`
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL);
      INSERT INTO schema_migrations VALUES(1,10);
      INSERT INTO terminal_ack VALUES('past','ground','stopped',2,5);
      INSERT INTO processed_commands VALUES('m','s','{}',10,20);
      INSERT INTO active_navigation VALUES(1,'s',1,'ground','active',1,1,20,'{}');
      INSERT INTO scheduled_alerts VALUES('a','s',0,10,'scheduled',10);
    `);
}

it("rolls back the v2 command table replacement if recording the migration fails", async () => {
  const db = openTestDatabase();
  try {
    await seedVersionOne(db);
    await db.execAsync(`CREATE TRIGGER fail_v2 BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'ledger full'); END;`);
    const before = await schemaSnapshot(db);
    const rows = async () =>
      Promise.all(
        ["processed_commands", "active_navigation", "scheduled_alerts", "schema_migrations"].map(
          (table) => db.getAllAsync(`SELECT * FROM ${table}`),
        ),
      );
    const original = await rows();
    await expect(migrateSessionSchema(db, 15)).rejects.toThrow("ledger full");
    expect(await schemaSnapshot(db)).toBe(before);
    expect(await rows()).toEqual(original);
    await db.execAsync("DROP TRIGGER fail_v2");
    expect(await migrateSessionSchema(db, 16)).toEqual([2, 3]);
  } finally {
    await db.closeAsync();
  }
});

it("rolls back v3 on failure and discards acknowledgements with ambiguous ownership on retry", async () => {
  const db = openTestDatabase();
  try {
    await seedVersionOne(db);
    await db.execAsync(`CREATE TRIGGER fail_v3 BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 3 BEGIN SELECT RAISE(ABORT, 'ledger full'); END;`);
    await expect(migrateSessionSchema(db, 15)).rejects.toThrow("ledger full");
    expect(await db.getAllAsync("SELECT * FROM terminal_ack")).toEqual([
      expect.objectContaining({ session_id: "past" }),
    ]);
    await db.execAsync(`DROP TRIGGER fail_v3;
      INSERT INTO instances VALUES ('https://second.example','second.example',16,16);
      INSERT INTO processed_commands VALUES ('https://second.example','stop','past','{"type":"session.stopped"}',10,20);`);
    expect(await migrateSessionSchema(db, 17)).toEqual([3]);
    expect(await db.getAllAsync("SELECT * FROM terminal_ack")).toEqual([]);
    expect(await db.getAllAsync("SELECT message_id FROM processed_commands")).toEqual([
      { message_id: "m" },
    ]);
  } finally {
    await db.closeAsync();
  }
});

it("upgrades v1 in place and assigns existing commands, trips and alerts to the build default", async () => {
  const db = openTestDatabase();
  try {
    await seedVersionOne(db);
    const instance = "https://custom.example";
    expect(await migrateSessionSchema(db, 15, instance)).toEqual([2, 3]);
    expect(await db.getFirstAsync("SELECT instance, message_id FROM processed_commands")).toEqual({
      instance,
      message_id: "m",
    });
    expect(await db.getFirstAsync("SELECT instance FROM terminal_ack")).toEqual({ instance });
    expect(await db.getFirstAsync("SELECT instance FROM active_navigation")).toEqual({ instance });
    expect(await db.getFirstAsync("SELECT instance FROM scheduled_alerts")).toEqual({ instance });
    expect(await db.getFirstAsync("SELECT origin FROM selected_instance")).toEqual({
      origin: instance,
    });
  } finally {
    await db.closeAsync();
  }
});
