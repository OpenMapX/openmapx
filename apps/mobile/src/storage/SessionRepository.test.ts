import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MobileNavigationSession,
  parseMobileSession,
  parseMobileSessionState,
} from "@openmapx/core/navigation";
import type { SessionMutation } from "@openmapx/navigation-session";
import { groundSessionFixture, nextRevision } from "@openmapx/navigation-session/testing";
import { selectInstance } from "../instances/instances";
import type { Database } from "./database";
import { migrateSessionSchema } from "./migrations";
import {
  MAX_DIAGNOSTIC_BYTES,
  MAX_DIAGNOSTIC_ROWS,
  MAX_PROCESSED_COMMANDS,
  MAX_QUARANTINE_RECORDS,
  SessionRepository,
} from "./SessionRepository";
import { encodeSessionState, SessionParseMemo } from "./sessionParseMemo";
import {
  DELETE_ACTIVE,
  DIAGNOSTIC_USAGE,
  INSERT_DIAGNOSTIC,
  INSERT_SCHEDULED_ALERT,
  INSERT_START_PACKAGE,
  UPSERT_ACTIVE,
} from "./sql";
import { openTestDatabase } from "./testing/nodeSqliteDatabase";

jest.mock("@openmapx/core/navigation", () => {
  const actual = jest.requireActual("@openmapx/core/navigation");
  return {
    ...actual,
    parseMobileSession: jest.fn(actual.parseMobileSession),
    parseMobileSessionState: jest.fn(actual.parseMobileSessionState),
  };
});
const completeParse = jest.mocked(parseMobileSession);
const stateParse = jest.mocked(parseMobileSessionState);

const INSTANCE = "https://openmapx.com";
const NOW = 1_700_000_100_000;
const databases: Database[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) await database.closeAsync();
});

async function freshRepository(): Promise<{ database: Database; repository: SessionRepository }> {
  const database = openTestDatabase();
  databases.push(database);
  await migrateSessionSchema(database, 1_000);
  return { database, repository: new SessionRepository(database, INSTANCE) };
}

/** Writes the active row as another context would, without this repository knowing. */
async function writeRow(
  database: Database,
  text: string,
  { sessionId, revision, packageId }: { sessionId: string; revision: number; packageId?: number },
): Promise<void> {
  await database.runAsync(UPSERT_ACTIVE, [
    sessionId,
    revision,
    "ground",
    "active",
    1,
    1,
    2,
    text,
    INSTANCE,
    packageId ?? null,
  ]);
}

/** Bumps the revision and marks the session active, the common committed shape. */
const activate = (current: MobileNavigationSession): SessionMutation => ({
  session: nextRevision(current, { status: "active" }),
  effects: [{ kind: "publish-snapshot", immediate: true }],
});

describe("SessionRepository", () => {
  it("isolates trip mutations and acknowledgements even if two servers use the same session ID", async () => {
    const { database, repository: a } = await freshRepository();
    const b = new SessionRepository(database, "https://b.example");
    const trip = groundSessionFixture({ status: "active" });
    const id = trip.sessionId;
    await a.createPreparing(trip);
    expect(await b.loadActive(NOW)).toBeNull();
    expect((await b.compareAndSwap(id, trip.revision, activate)).ok).toBe(false);
    expect((await b.terminate(id, "arrived", NOW)).ack).toBeNull();
    expect(await a.loadActive(NOW)).toEqual(trip);
    await a.terminate(id, "stopped", NOW);
    expect(await b.readTerminalAck(id)).toBeNull();
    expect(await selectInstance(database, b.instance, NOW)).toBe("selected");
    expect((await a.createPreparing(trip)).ok).toBe(false);
    expect((await b.createPreparing(trip)).ok).toBe(true);
    await b.terminate(id, "arrived", NOW);
    expect((await a.readTerminalAck(id))?.finalStatus).toBe("stopped");
    expect((await b.readTerminalAck(id))?.finalStatus).toBe("arrived");
  });

  describe("createPreparing", () => {
    it("refuses to displace a live session", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));

      const result = await repository.createPreparing(
        groundSessionFixture({ sessionId: "session-2" }),
      );

      expect(result).toEqual({ ok: false, code: "session-active" });
      expect((await repository.loadActive(NOW))?.sessionId).toBe("session-1");
    });

    it("replaces a finished session and clears its rows", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "stopped" }));
      await repository.replaceScheduledAlerts(
        groundSessionFixture(),
        [{ alertId: "a1", legIndex: 0, triggerAtMs: NOW }],
        NOW,
      );

      const result = await repository.createPreparing(
        groundSessionFixture({ sessionId: "session-2" }),
      );

      expect(result.ok).toBe(true);
      expect(await repository.listScheduledAlerts("session-1")).toEqual([]);
    });
  });

  describe("compareAndSwap", () => {
    it("commits when the expected revision is current", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      expect(await repository.loadActive(NOW)).toMatchObject({
        sessionId: "session-1",
        revision: 1,
      });
      const result = await repository.compareAndSwap("session-1", 1, activate);

      expect(result.ok && result.session.revision).toBe(2);
      expect(result.ok && result.effects).toEqual([{ kind: "publish-snapshot", immediate: true }]);
    });

    it("lets exactly one of two competing writers win", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      const [first, second] = await Promise.all([
        repository.compareAndSwap("session-1", 1, (current) => ({
          session: nextRevision(current, { status: "active" }),
        })),
        repository.compareAndSwap("session-1", 1, (current) => ({
          session: nextRevision(current, { status: "error" }),
        })),
      ]);

      const outcomes = [first, second];
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([
        { ok: false, code: "revision-conflict" },
      ]);

      const loaded = await repository.loadActive(NOW);
      expect(loaded?.revision).toBe(2);

      expect(loaded?.status).toBe(first.ok ? "active" : "error");
    });

    it("reports a conflict for another session's revision", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      const other = await repository.compareAndSwap("session-9", 1, activate);

      expect(other).toEqual({ ok: false, code: "revision-conflict" });
    });

    it("reports no active session when authority is empty", async () => {
      const { repository, database } = await freshRepository();

      const result = await repository.compareAndSwap("session-1", 1, activate);

      expect(result).toEqual({ ok: false, code: "no-active-session" });
    });

    it.each([1, 5])("refuses a mutation whose next revision is %s", async (revision) => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      await expect(
        repository.compareAndSwap("session-1", 1, (current) => ({
          session: { ...current, revision },
        })),
      ).rejects.toThrow(/exactly one/);
      expect((await repository.loadActive(NOW))?.revision).toBe(1);
    });

    it("refuses a mutation that changes the session identity", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      await expect(
        repository.compareAndSwap("session-1", 1, (current) => ({
          session: nextRevision(current, { sessionId: "hijacked" }),
        })),
      ).rejects.toThrow(/session identity/);
      expect((await repository.loadActive(NOW))?.sessionId).toBe("session-1");
    });
  });

  describe("crash boundaries", () => {
    it("rolls back completely when the mutation throws mid-transaction", async () => {
      const { repository, database } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      await expect(
        repository.compareAndSwap("session-1", 1, () => {
          throw new Error("processor exploded");
        }),
      ).rejects.toThrow("processor exploded");

      const loaded = await repository.loadActive(NOW);
      expect(loaded?.revision).toBe(1);
      expect(loaded?.status).toBe("preparing");
      expect(await repository.listScheduledAlerts("session-1")).toEqual([]);
    });

    it("retains committed progress without inventing receipts when effects never ran", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      const committed = await repository.compareAndSwap("session-1", 1, (current) => ({
        session: nextRevision(current, { status: "active" }),
        effects: [{ kind: "start-location", permissionMode: "background" }],
      }));
      expect(committed.ok).toBe(true);

      // Nothing runs the effects: this models the process dying between commit
      // and side effect. A restart must still see the complete new state.
      const restarted = new SessionRepository(database, INSTANCE);
      expect((await restarted.loadActive(NOW))?.status).toBe("active");
      expect(await restarted.listScheduledAlerts("session-1")).toEqual([]);
    });

    it("rolls receipt replacement back completely when the second write fails", async () => {
      const { repository } = await freshRepository();
      const existing = { alertId: "old", legIndex: 0, triggerAtMs: NOW };
      await repository.createPreparing(groundSessionFixture());
      await repository.replaceScheduledAlerts(groundSessionFixture(), [existing], NOW);

      await expect(
        repository.replaceScheduledAlerts(
          groundSessionFixture(),
          [
            { alertId: "a1", legIndex: 0, triggerAtMs: NOW },
            { alertId: "a2", legIndex: -1, triggerAtMs: NOW },
          ],
          NOW,
        ),
      ).rejects.toThrow();

      expect(await repository.listScheduledAlerts("session-1")).toEqual([
        { ...existing, state: "scheduled" },
      ]);
    });
  });

  describe("corruption", () => {
    async function withCorruptRow(json: string) {
      const { database, repository } = await freshRepository();
      await writeRow(database, json, { sessionId: "session-1", revision: 3 });
      return { database, repository };
    }

    it("quarantines malformed JSON once and clears authority", async () => {
      const { database, repository } = await withCorruptRow("{not json");

      expect(await repository.loadActive(NOW)).toBeNull();

      const quarantined = await repository.listQuarantined();
      expect(quarantined).toHaveLength(1);
      expect(quarantined[0]).toMatchObject({ sessionId: "session-1", reason: "invalid-session" });

      // The second load finds nothing to quarantine, so it cannot crash-loop.
      expect(await repository.loadActive(NOW)).toBeNull();
      expect(await repository.listQuarantined()).toHaveLength(1);
    });

    it("distinguishes a record quarantined by this read from an empty store", async () => {
      const { database, repository } = await withCorruptRow("{not json");

      await expect(repository.inspectActive(NOW)).resolves.toEqual({ kind: "quarantined" });
      await expect(repository.inspectActive(NOW)).resolves.toEqual({ kind: "none" });
    });

    it("quarantines an unsupported schema version separately", async () => {
      const { database, repository } = await withCorruptRow(
        JSON.stringify({ ...groundSessionFixture(), schemaVersion: 99 }),
      );

      expect(await repository.loadActive(NOW)).toBeNull();
      expect((await repository.listQuarantined())[0]?.reason).toBe("unsupported-schema");
    });

    it("never stores the original session JSON", async () => {
      const secret = JSON.stringify({
        schemaVersion: 1,
        sessionId: "session-1",
        refreshToken: "tok_should_never_persist",
        coords: [8.68, 50.11],
      });
      const { database, repository } = await withCorruptRow(secret);

      await repository.loadActive(NOW);

      const rows = await database.getAllAsync<Record<string, unknown>>(
        "SELECT * FROM quarantined_sessions",
      );
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("tok_should_never_persist");
      expect(JSON.stringify(rows)).not.toContain("50.11");
    });

    it("keeps at most three quarantine records", async () => {
      const { database, repository } = await freshRepository();
      for (let index = 0; index < MAX_QUARANTINE_RECORDS + 3; index += 1) {
        await repository.quarantineCorruptSession(`s${index}`, "invalid-session", NOW + index);
      }

      const quarantined = await repository.listQuarantined();
      expect(quarantined).toHaveLength(MAX_QUARANTINE_RECORDS);
      expect(quarantined.map((record) => record.sessionId)).toEqual(["s5", "s4", "s3"]);
    });

    it("truncates an over-long quarantine reason", async () => {
      const { database, repository } = await freshRepository();
      await repository.quarantineCorruptSession("s", "x".repeat(500), NOW);

      expect((await repository.listQuarantined())[0]?.reason).toHaveLength(64);
    });
  });

  describe("command dedupe", () => {
    it("does not overwrite a remembered response on replay", async () => {
      const { database, repository } = await freshRepository();
      const response = { type: "native.ack", status: "accepted", revision: 2 };
      await repository.rememberCommand("m1", "session-1", response, NOW);
      expect(await repository.lookupCommand("m1", NOW + 1000)).toEqual(response);
      await repository.rememberCommand("m1", "session-1", { first: false }, NOW + 10);

      expect(await repository.lookupCommand("m1", NOW + 20)).toEqual(response);
      expect(await repository.lookupCommand("m1", NOW + 86_400_000)).toBeNull();
    });

    it("evicts expired rows and caps the table by count", async () => {
      const { database, repository } = await freshRepository();
      await repository.rememberCommand("old", "session-1", {}, NOW - 86_400_000 * 2);
      for (let index = 0; index < MAX_PROCESSED_COMMANDS + 5; index += 1) {
        await repository.rememberCommand(`m${index}`, "session-1", { index }, NOW + index);
      }

      const count = await database.getFirstAsync<{ n: number }>(
        "SELECT COUNT(*) AS n FROM processed_commands",
      );
      expect(count?.n).toBe(MAX_PROCESSED_COMMANDS);
      expect(await repository.lookupCommand("old", NOW)).toBeNull();
      // The oldest survivors are evicted before the newest.
      expect(await repository.lookupCommand("m0", NOW + 10_000)).toBeNull();
      expect(await repository.lookupCommand(`m${MAX_PROCESSED_COMMANDS + 4}`, NOW)).toEqual({
        index: MAX_PROCESSED_COMMANDS + 4,
      });
    });
  });

  describe("scheduled alerts", () => {
    it("refuses a detached receipt and a stale cancellation", async () => {
      const { repository } = await freshRepository();
      const session = groundSessionFixture();
      const alarm = { alertId: "a1", legIndex: 0, triggerAtMs: NOW };
      expect(await repository.replaceScheduledAlerts(session, [alarm], NOW)).toBe(false);
      await repository.createPreparing(session);
      expect(await repository.replaceScheduledAlerts(session, [alarm], NOW)).toBe(true);
      expect(await repository.replaceScheduledAlerts(nextRevision(session, {}), [], NOW)).toBe(
        false,
      );
      expect(await repository.listScheduledAlerts(session.sessionId)).toEqual([
        { ...alarm, state: "scheduled" },
      ]);
    });

    it("replaces the whole set for a session", async () => {
      const { repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());
      await repository.replaceScheduledAlerts(
        groundSessionFixture(),
        [
          { alertId: "a1", legIndex: 0, triggerAtMs: NOW + 1_000 },
          { alertId: "a2", legIndex: 1, triggerAtMs: NOW + 2_000 },
        ],
        NOW,
      );

      await repository.replaceScheduledAlerts(
        groundSessionFixture(),
        [{ alertId: "a3", legIndex: 2, triggerAtMs: NOW + 3_000 }],
        NOW,
      );

      expect((await repository.listScheduledAlerts("session-1")).map((a) => a.alertId)).toEqual([
        "a3",
      ]);
    });

    it("does not overwrite a different session's receipt on an ID conflict", async () => {
      const { database, repository } = await freshRepository();
      const first = { alertId: "a1", legIndex: 0, triggerAtMs: NOW };
      const successor = groundSessionFixture({ sessionId: "session-2" });
      await repository.createPreparing(successor);
      await database.runAsync(INSERT_SCHEDULED_ALERT, [
        first.alertId,
        "session-1",
        0,
        NOW,
        NOW,
        INSTANCE,
      ]);

      await expect(
        repository.replaceScheduledAlerts(successor, [{ ...first, legIndex: 1 }], NOW),
      ).rejects.toThrow();
      expect(await repository.listScheduledAlerts("session-1")).toEqual([
        { ...first, state: "scheduled" },
      ]);
      expect(await repository.listScheduledAlerts("session-2")).toEqual([]);
    });
  });

  describe("terminate", () => {
    it("writes a non-sensitive acknowledgement and removes everything else", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active", revision: 4 }));
      await repository.replaceScheduledAlerts(
        groundSessionFixture({ revision: 4 }),
        [{ alertId: "a1", legIndex: 0, triggerAtMs: NOW }],
        NOW,
      );
      await repository.rememberCommand("m1", "session-1", { ok: true }, NOW);

      const { ack, effects } = await repository.terminate("session-1", "arrived", NOW);

      expect(ack).toEqual({
        sessionId: "session-1",
        kind: "ground",
        finalStatus: "arrived",
        finalRevision: 4,
        completedAtMs: NOW,
      });
      expect(effects).toEqual([
        { kind: "stop-location" },
        { kind: "stop-audio" },
        { kind: "cancel-session-alerts", sessionId: "session-1" },
        { kind: "reconcile-surface" },
        { kind: "publish-snapshot", immediate: true },
      ]);
      expect(await repository.loadActive(NOW)).toBeNull();
      expect(await repository.listScheduledAlerts("session-1")).toEqual([]);
      expect(await repository.lookupCommand("m1", NOW)).toBeNull();
    });

    it("is idempotent and ignores an unknown session", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));
      await repository.terminate("session-1", "stopped", NOW);

      const second = await repository.terminate("session-1", "stopped", NOW + 10);
      const other = await repository.terminate("session-9", "stopped", NOW + 10);

      expect(second.ack).toBeNull();
      expect(second.effects).toEqual([]);
      expect(other.ack).toBeNull();
      // The first acknowledgement is preserved rather than overwritten by a retry.
      expect((await repository.readTerminalAck("session-1"))?.completedAtMs).toBe(NOW);
    });

    it("allows a new session after termination", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));
      await repository.terminate("session-1", "arrived", NOW);

      const result = await repository.createPreparing(
        groundSessionFixture({ sessionId: "session-2" }),
      );

      expect(result.ok).toBe(true);
    });
  });

  describe("diagnostics", () => {
    function countDiagnosticUsageScans(database: Database): () => number {
      let scans = 0;
      const runTx = database.withExclusiveTransactionAsync.bind(database);
      database.withExclusiveTransactionAsync = (task) =>
        runTx(async (tx) => {
          const readFirst = tx.getFirstAsync.bind(tx);
          tx.getFirstAsync = async <T>(source: string, params?: readonly unknown[]) => {
            if (source === DIAGNOSTIC_USAGE) scans += 1;
            return readFirst<T>(source, params);
          };
          await task(tx);
        });
      return () => scans;
    }

    it("keeps the ring under the row ceiling", async () => {
      const { database, repository } = await freshRepository();
      for (let index = 0; index < MAX_DIAGNOSTIC_ROWS + 50; index += 1) {
        await repository.recordDiagnostic("engine.timing", { bucket: index % 5 }, NOW + index);
      }

      const rows = await repository.listDiagnostics();
      expect(rows.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_ROWS);
      // Trimming takes the oldest, so the newest event must still be present.
      expect(rows.at(-1)?.fields).toEqual({ bucket: (MAX_DIAGNOSTIC_ROWS + 49) % 5 });
    });

    it("keeps the ring under the byte ceiling even with few rows", async () => {
      const { database, repository } = await freshRepository();
      const large = { blob: "d".repeat(200_000) };
      for (let index = 0; index < 12; index += 1) {
        await repository.recordDiagnostic("typed.error", large, NOW + index);
      }

      const usage = await database.getFirstAsync<{ bytes: number }>(
        "SELECT SUM(LENGTH(fields_json)) AS bytes FROM diagnostic_events",
      );
      expect(usage?.bytes).toBeGreaterThan(0);
      expect(usage?.bytes).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
      expect((await repository.listDiagnostics()).at(-1)?.createdAtMs).toBe(NOW + 11);
    });

    it("avoids scanning diagnostic usage on steady-state writes below the ceiling", async () => {
      const { database, repository } = await freshRepository();
      const usageScans = countDiagnosticUsageScans(database);

      for (let index = 0; index < 100; index += 1) {
        await repository.recordDiagnostic("location.batch", { accepted: 1, index }, NOW + index);
      }

      // One scan warms the counter on the first write; the remaining 99 stay O(1).
      expect(usageScans()).toBe(1);
      expect(await repository.listDiagnostics()).toHaveLength(100);
    });

    it("matches SQLite LENGTH() for multi-byte UTF-8, emoji surrogate pairs and NUL bytes", async () => {
      const { database, repository } = await freshRepository();
      const usageScans = countDiagnosticUsageScans(database);
      // 100,000 emoji = 200,000 UTF-16 units / 400,000 UTF-8 bytes, but 100,000 SQLite LENGTH() chars.
      const emojiPayload = { text: "🚀".repeat(100_000) };

      // 10 rows stay just under 1 MiB in SQLite LENGTH() characters; UTF-16 or UTF-8 counting
      // would miscount and trigger unnecessary scans/trims well before row 10.
      for (let index = 0; index < 10; index += 1) {
        await repository.recordDiagnostic("utf8\0ignored", emojiPayload, NOW + index);
      }
      expect(usageScans()).toBe(1);
      expect(await repository.listDiagnostics()).toHaveLength(10);

      // The 11th row crosses MAX_DIAGNOSTIC_BYTES (~1.1M chars) and must trim under the ceiling.
      await repository.recordDiagnostic("utf8.👨‍👩‍👧‍👦", emojiPayload, NOW + 10);
      const usage = await database.getFirstAsync<{ rows_used: number; bytes_used: number }>(
        DIAGNOSTIC_USAGE,
      );
      expect(usage?.rows_used).toBeLessThan(11);
      expect(usage?.bytes_used).toBeGreaterThan(0);
      expect(usage?.bytes_used).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
    });

    it("stays exact when two repositories share one connection or separate connections", async () => {
      // Same connection: sibling writes advance the AUTOINCREMENT ID and force a resync.
      const { database, repository: repoA } = await freshRepository();
      const repoB = new SessionRepository(database, INSTANCE);
      await database.withExclusiveTransactionAsync(async (tx) => {
        for (let index = 0; index < MAX_DIAGNOSTIC_ROWS - 3; index += 1) {
          await tx.runAsync(INSERT_DIAGNOSTIC, [NOW + index, "seed", "{}"]);
        }
      });

      await repoA.recordDiagnostic("a", { step: 1 }, NOW + 10_000);
      for (let index = 0; index < 4; index += 1) {
        await repoB.recordDiagnostic("b", { step: index }, NOW + 10_001 + index);
      }
      await repoA.recordDiagnostic("a", { step: 2 }, NOW + 10_010);

      const sameConnUsage = await database.getFirstAsync<{ rows_used: number; bytes_used: number }>(
        DIAGNOSTIC_USAGE,
      );
      expect(sameConnUsage?.rows_used).toBeLessThanOrEqual(MAX_DIAGNOSTIC_ROWS);
      expect(sameConnUsage?.bytes_used).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);

      // Same connection clear by sibling: repoA must verify before trimming so it never drops
      // rows that are actually far below the ceiling.
      const beforeClearCount = sameConnUsage?.rows_used ?? 0;
      for (let index = beforeClearCount; index < MAX_DIAGNOSTIC_ROWS; index += 1) {
        await repoA.recordDiagnostic("a", { fill: index }, NOW + 20_000 + index);
      }
      await repoB.clearDiagnostics();
      await repoA.recordDiagnostic("a", { survivor: true }, NOW + 30_000);
      expect(await repoA.listDiagnostics()).toMatchObject([
        { type: "a", fields: { survivor: true } },
      ]);

      // Separate file-backed SQLite connections: PRAGMA data_version catches external updates
      // even when no new row ID is allocated.
      const dir = mkdtempSync(join(tmpdir(), "openmapx-diag-"));
      try {
        const filePath = join(dir, "session.db");
        const db1 = openTestDatabase(filePath);
        const db2 = openTestDatabase(filePath);
        databases.push(db1, db2);
        await db1.execAsync("PRAGMA journal_mode = WAL");
        await db1.execAsync("PRAGMA busy_timeout = 5000");
        await db2.execAsync("PRAGMA busy_timeout = 5000");
        await migrateSessionSchema(db1, 1_000);

        const writer1 = new SessionRepository(db1, INSTANCE);
        const writer2 = new SessionRepository(db2, INSTANCE);
        await writer1.recordDiagnostic("c1", { n: 1 }, NOW + 1);
        await writer1.recordDiagnostic("c1", { n: 2 }, NOW + 2);
        // External connection mutates stored size without inserting a row.
        await db2.runAsync("UPDATE diagnostic_events SET fields_json = ? WHERE id = 1", [
          JSON.stringify({ huge: "x".repeat(MAX_DIAGNOSTIC_BYTES) }),
        ]);
        await writer1.recordDiagnostic("c1", { n: 3 }, NOW + 3);

        const multiConnUsage = await db1.getFirstAsync<{ rows_used: number; bytes_used: number }>(
          DIAGNOSTIC_USAGE,
        );
        expect(multiConnUsage?.bytes_used).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
        // Also verify normal cross-connection inserts resync cleanly.
        await writer2.recordDiagnostic("c2", { n: 4 }, NOW + 4);
        await writer1.recordDiagnostic("c1", { n: 5 }, NOW + 5);
        expect((await writer1.listDiagnostics()).at(-1)?.fields).toEqual({ n: 5 });
      } finally {
        // Close file-backed handles before removing the temporary directory.
        for (const handle of databases.splice(-2)) await handle.closeAsync();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("resets tracked usage on clearDiagnostics and does not drift after a rolled-back write", async () => {
      const { database, repository } = await freshRepository();
      await repository.recordDiagnostic("ok", { n: 1 }, NOW + 1);
      await repository.recordDiagnostic("ok", { n: 2 }, NOW + 2);
      await repository.clearDiagnostics();

      const usageScans = countDiagnosticUsageScans(database);
      await repository.recordDiagnostic("after-clear", { n: 3 }, NOW + 3);
      await repository.recordDiagnostic("after-clear", { n: 4 }, NOW + 4);
      expect(usageScans()).toBe(1);
      expect(await repository.listDiagnostics()).toHaveLength(2);

      // Force an insert failure so the exclusive transaction rolls back.
      await database.execAsync(
        "CREATE TRIGGER refuse_diag BEFORE INSERT ON diagnostic_events WHEN NEW.type = 'boom' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      );
      await expect(repository.recordDiagnostic("boom", { n: 5 }, NOW + 5)).rejects.toThrow(
        "disk full",
      );

      // The next write must resync from SQLite instead of relying on pre-failure state.
      await repository.recordDiagnostic("after-rollback", { n: 6 }, NOW + 6);
      expect(usageScans()).toBe(2);
      expect((await repository.listDiagnostics()).map((row) => row.type)).toEqual([
        "after-clear",
        "after-clear",
        "after-rollback",
      ]);
    });
  });

  describe("start package", () => {
    async function storedPackages(database: Database): Promise<string[]> {
      const rows = await database.getAllAsync<{ id: number; package_json: string }>(
        "SELECT id, package_json FROM start_packages",
      );
      return rows.map((row) => `${row.id}:${row.package_json}`);
    }

    it("is written once and left alone by every commit that keeps it", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());
      const written = await storedPackages(database);
      expect(written).toEqual([`1:${JSON.stringify(groundSessionFixture().payload.startPackage)}`]);

      for (let revision = 1; revision < 4; revision += 1) {
        expect((await repository.compareAndSwap("session-1", revision, activate)).ok).toBe(true);
      }

      expect(await storedPackages(database)).toEqual(written);
      const row = await database.getFirstAsync<{ session_json: string }>(
        "SELECT session_json FROM active_navigation",
      );
      expect(row?.session_json).not.toContain("startPackage");
      const session = await repository.loadActive(NOW);
      expect(session).toMatchObject({ revision: 4, status: "active" });
      expect(await new SessionRepository(database, INSTANCE).loadActive(NOW)).toEqual(session);
    });

    it("is replaced when the route changes, for every context that reads the trip", async () => {
      const { database, repository } = await freshRepository();
      const elsewhere = new SessionRepository(database, INSTANCE);
      await repository.createPreparing(groundSessionFixture());
      await elsewhere.loadActive(NOW);

      await repository.compareAndSwap("session-1", 1, (current) => {
        if (current.kind !== "ground") throw new Error("expected a ground session");
        const { startPackage } = current.payload;
        const route = { ...startPackage.route, distance: 900 };
        return {
          session: nextRevision(current, {
            payload: { ...current.payload, startPackage: { ...startPackage, route } },
          }),
        };
      });

      expect(await storedPackages(database)).toEqual([expect.stringMatching(/^2:/)]);
      for (const reader of [repository, elsewhere]) {
        expect(await reader.loadActive(NOW)).toMatchObject({
          revision: 2,
          payload: { startPackage: { route: { distance: 900 } } },
        });
      }
    });

    it("rolls back with the commit that replaced it", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());
      const written = await storedPackages(database);
      await database.execAsync(
        "CREATE TRIGGER refuse BEFORE UPDATE ON active_navigation BEGIN SELECT RAISE(ABORT, 'full'); END",
      );

      await expect(
        repository.compareAndSwap("session-1", 1, (current) => ({
          session: nextRevision(structuredClone(current)),
        })),
      ).rejects.toThrow("full");

      expect(await storedPackages(database)).toEqual(written);
      expect(await repository.loadActive(NOW)).toEqual(groundSessionFixture());
    });

    it("leaves with the trip, however the trip ends", async () => {
      const { database, repository } = await freshRepository();

      await repository.createPreparing(groundSessionFixture());
      await repository.terminate("session-1", "stopped", NOW);
      expect(await storedPackages(database)).toEqual([]);

      await repository.createPreparing(groundSessionFixture({ status: "stopped" }));
      await repository.createPreparing(groundSessionFixture({ sessionId: "session-2" }));
      expect(await storedPackages(database)).toHaveLength(1);

      await repository.quarantineCorruptSession("session-2", "invalid-session", NOW);
      expect(await storedPackages(database)).toEqual([]);
    });

    it.each([
      ["missing", null],
      ["unreadable", "{bad"],
      ["invalid", '{"kind":"ground"}'],
    ])("quarantines a trip whose package is %s", async (_case, text) => {
      const { database, repository } = await freshRepository();
      const { startPackage: _dropped, ...payload } = groundSessionFixture().payload;
      const packageId = text
        ? (await database.runAsync(INSERT_START_PACKAGE, [text])).lastInsertRowId
        : undefined;
      await writeRow(database, JSON.stringify({ ...groundSessionFixture(), payload }), {
        sessionId: "session-1",
        revision: 1,
        packageId,
      });

      await expect(repository.inspectActive(NOW)).resolves.toEqual({ kind: "quarantined" });
      expect((await repository.listQuarantined())[0]?.reason).toBe("invalid-session");
      expect(await storedPackages(database)).toEqual([]);
    });
  });

  describe("parse memo", () => {
    beforeEach(() => {
      completeParse.mockClear();
      stateParse.mockClear();
    });
    const parses = () => [completeParse.mock.calls.length, stateParse.mock.calls.length];

    it("validates unchanged stored text once and returns independent copies", async () => {
      const { repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));

      const first = await repository.loadActive(NOW);
      const second = await repository.loadActive(NOW);
      await expect(repository.inspectActive(NOW)).resolves.toEqual({
        kind: "active",
        session: first,
      });

      expect(parses()).toEqual([1, 0]);
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(first).toEqual(groundSessionFixture({ status: "active" }));
    });

    it("keeps a caller's mutation out of the next read", async () => {
      const { repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));

      // Mutate both the decoded read and a remembered one.
      for (let read = 0; read < 2; read += 1) {
        const session = await repository.loadActive(NOW);
        if (session?.kind !== "ground") throw new Error("expected a ground session");
        session.status = "stopped";
        session.cueLedger.spoken.push("mutated");
        const { route } = session.payload.startPackage;
        expect(() => route.geometry.push([9, 51])).toThrow(TypeError);
      }

      expect(await repository.loadActive(NOW)).toEqual(groundSessionFixture({ status: "active" }));
      expect(parses()).toEqual([1, 0]);
    });

    it("validates only the state of a new write, and all of another trip", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());
      const before = await repository.loadActive(NOW);

      const committed = await repository.compareAndSwap("session-1", 1, (current) => {
        current.locale = "de";
        return activate(current);
      });
      expect(committed.ok).toBe(true);
      expect(parses()).toEqual([1, 0]);

      const afterWrite = await repository.loadActive(NOW);
      expect(afterWrite).toMatchObject({ revision: 2, status: "active", locale: "de" });
      expect(afterWrite?.payload.startPackage).toBe(before?.payload.startPackage);
      expect(parses()).toEqual([1, 1]);

      // Another context replacing the trip is seen on the next read.
      const elsewhere = new SessionRepository(database, INSTANCE);
      await elsewhere.terminate("session-1", "stopped", NOW);
      await elsewhere.createPreparing(groundSessionFixture({ locale: "en" }));
      expect(await repository.loadActive(NOW)).toEqual(groundSessionFixture());
      expect(parses()).toEqual([2, 1]);
    });

    it("keeps the line of a route whose package changed, but not that of another route", async () => {
      const { repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));
      const line = async () => {
        const session = await repository.loadActive(NOW);
        if (session?.kind !== "ground") throw new Error("expected a ground session");
        return session.payload.startPackage.route.geometry;
      };
      const change = async (revision: number, startPackage: object) => {
        const committed = await repository.compareAndSwap("session-1", revision, (current) => {
          Object.assign(current.payload, {
            startPackage: { ...current.payload.startPackage, ...startPackage },
          });
          return { session: { ...current, revision: revision + 1 } };
        });
        expect(committed.ok).toBe(true);
      };
      const first = await line();

      await change(1, { signalsAlong: [120] });
      expect(await line()).toBe(first);

      await change(2, { routeId: "another-route" });
      expect(await line()).not.toBe(first);
      expect(await line()).toEqual(first);
    });

    it("does not write to a package that it already has, because that is frozen", () => {
      const session = groundSessionFixture();
      const { startPackage } = session.payload;
      const { geometry } = startPackage.route;
      // Jest runs this without strict mode, which the app has and where such a write throws.
      const write = jest.fn();
      Object.defineProperty(startPackage.route, "geometry", { get: () => geometry, set: write });
      const row = {
        session_json: encodeSessionState(session),
        start_package_id: 1,
        package_json: null,
      };
      expect(new SessionParseMemo().parse(row, { id: 1, startPackage }).ok).toBe(true);
      expect(write).not.toHaveBeenCalled();
    });

    it("keeps overlapping reads apart when the trip changes between them", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());
      await repository.loadActive(NOW);

      // The row leaves out the package this repository has, and the repository
      // forgets it before the row arrives.
      const read = database.getFirstAsync.bind(database);
      const spy = jest
        .spyOn(database, "getFirstAsync")
        .mockImplementationOnce(async (sql, args) => {
          const row = await read(sql, args);
          await repository.terminate("session-1", "stopped", NOW);
          return row as never;
        });
      expect(await repository.loadActive(NOW)).toEqual(groundSessionFixture());
      spy.mockRestore();

      expect(await repository.loadActive(NOW)).toBeNull();
      expect(await repository.listQuarantined()).toEqual([]);
    });

    it("never remembers a corrupt row and still quarantines it", async () => {
      const { database, repository } = await freshRepository();
      await writeRow(database, "{bad", { sessionId: "session-1", revision: 3 });

      expect(await repository.loadActive(NOW)).toBeNull();
      expect(await repository.listQuarantined()).toHaveLength(1);

      await writeRow(database, "{bad", { sessionId: "session-1", revision: 3 });
      expect(await repository.loadActive(NOW)).toBeNull();
      expect(await repository.listQuarantined()).toHaveLength(2);
      expect(parses()).toEqual([2, 0]);
    });

    it("returns nothing once the row is gone, then reads the next session afresh", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture({ status: "active" }));
      expect(await repository.loadActive(NOW)).not.toBeNull();

      await database.runAsync(DELETE_ACTIVE, [INSTANCE]);
      expect(await repository.loadActive(NOW)).toBeNull();

      await repository.createPreparing(groundSessionFixture({ status: "active" }));
      await repository.terminate("session-1", "stopped", NOW);
      expect(await repository.loadActive(NOW)).toBeNull();

      // The same text again is decoded afresh: nothing survived the deletes.
      await repository.createPreparing(groundSessionFixture({ status: "active" }));
      completeParse.mockClear();
      expect(await repository.loadActive(NOW)).toMatchObject({ sessionId: "session-1" });
      expect(completeParse).toHaveBeenCalledTimes(1);
    });
  });

  describe("describeContents", () => {
    it("reports counts and column names without any values", async () => {
      const { database, repository } = await freshRepository();
      await repository.createPreparing(groundSessionFixture());

      const described = await repository.describeContents();
      const active = described.find((entry) => entry.table === "active_navigation");

      expect(active?.rows).toBe(1);
      expect(active?.columns).toContain("session_json");
      expect(JSON.stringify(described)).not.toContain("50.11");
    });
  });
});
