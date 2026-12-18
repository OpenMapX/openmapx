import { migrateSessionSchema } from "../storage/migrations";
import { type DiagnosticRow, SessionRepository } from "../storage/SessionRepository";
import { INSERT_DIAGNOSTIC } from "../storage/sql";
import { openTestDatabase } from "../storage/testing/nodeSqliteDatabase";
import { DiagnosticRepository } from "./DiagnosticRepository";
import { buildDiagnosticExport } from "./exportDiagnostics";

const environment = {
  appVersion: "1.0.0",
  platform: "ios" as const,
  screen: "permission-lost" as const,
};
function row(type: string, fields: Record<string, unknown>): DiagnosticRow {
  return { id: 123456789, createdAtMs: 1_700_000_100_000, type, fields };
}

describe("native diagnostic summary", () => {
  it("exports counters only, with no row IDs, event sequence, timestamps or raw field values", () => {
    const rows = [
      row("location.batch", { accepted: 0, rejected: 0, errorCode: "private legacy data" }),
      row("location.batch", { accepted: 356, rejected: 2 }),
      row("location.batch", { accepted: 0, rejected: 0, failed: true }),
      row("typed.error", { scope: "command", type: "settings.open" }),
      row("typed.error", { scope: "command" }),
      row("typed.error", { scope: "effect", kind: "request-reroute" }),
      row("audio.result", { result: "failed" }),
      row("network.transition", { from: "online", to: "offline", confirmed: true }),
    ];
    expect(buildDiagnosticExport(rows, environment)).toEqual({
      schemaVersion: 2,
      appVersion: "1.0.0",
      platform: "ios",
      screen: "permission-lost",
      locationBatches: { received: 2, withRejectedFixes: 1, failed: 1 },
      audio: { spoken: 0, skipped: 0, failed: 1 },
      offlineTransitions: 1,
      errorsByScope: { command: 2, effect: 1 },
    });
  });

  it("does not reveal which error occurred first", () => {
    const rows = [
      row("typed.error", { scope: "reroute" }),
      row("typed.error", { scope: "effect" }),
    ];
    const report = JSON.stringify(buildDiagnosticExport(rows, environment));
    expect(JSON.stringify(buildDiagnosticExport([...rows].reverse(), environment))).toBe(report);
  });

  it("filters both corrupt and obsolete SQLite data while retaining useful neighbours", async () => {
    const database = openTestDatabase();
    try {
      await migrateSessionSchema(database, 1_000);
      const repository = new SessionRepository(database, "https://openmapx.com");
      const diagnostics = new DiagnosticRepository(repository);
      await diagnostics.record("audio.result", { result: "spoken" });
      for (const raw of ["null", "[]", "42", '"secret"', '{"result":"failed"']) {
        await database.runAsync(INSERT_DIAGNOSTIC, [2_000, "audio.result", raw]);
      }
      for (const type of ["__proto__", "constructor", "retired"]) {
        await repository.recordDiagnostic(type, { result: "failed" }, 2_000);
      }
      await repository.recordDiagnostic(
        "location.batch",
        { accepted: 50.11, rejected: "tok_secret", errorCode: "secret" },
        2_000,
      );
      await repository.recordDiagnostic(
        "network.transition",
        { to: "offline", confirmed: "true" },
        2_000,
      );
      await repository.recordDiagnostic(
        "typed.error",
        { scope: ["command"], droppedFieldCount: { token: "secret" } },
        2_000,
      );
      await repository.recordDiagnostic("typed.error", { scope: "__proto__" }, 2_000);
      await repository.recordDiagnostic("audio.result", { result: "constructor" }, 2_000);
      await repository.recordDiagnostic(
        "audio.result",
        { result: "failed", droppedFieldCount: "secret", coords: [8.68, 50.11] },
        2_000,
      );
      const report = buildDiagnosticExport(await diagnostics.list(), environment);
      expect(report.audio).toEqual({ spoken: 1, skipped: 0, failed: 1 });
      expect(report.errorsByScope).toEqual({});
      expect(report.locationBatches.received).toBe(0);
      expect(report.offlineTransitions).toBe(0);
      expect(JSON.stringify(report)).not.toMatch(/secret|coords|8\.68|50\.11|constructor|proto/);
    } finally {
      await database.closeAsync();
    }
  });

  it("does not copy arbitrary environment data or grow with the number of records", () => {
    const rows = Array.from({ length: 5_000 }, () =>
      row("typed.error", { scope: "location-batch" }),
    );
    const report = buildDiagnosticExport(rows, {
      appVersion: "1.2.3-secret",
      platform: "secret",
      screen: "secret",
      deviceId: "secret",
      token: "secret",
    } as unknown as typeof environment);
    expect(report.errorsByScope).toEqual({ "location-batch": 5_000 });
    expect(JSON.stringify(report)).not.toMatch(/secret|deviceId|token/);
    expect(JSON.stringify(report, null, 2).length).toBeLessThan(1_024);
  });
});
