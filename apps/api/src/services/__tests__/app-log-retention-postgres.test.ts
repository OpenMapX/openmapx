import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterEach, assert, describe, expect, it } from "vitest";
import { db } from "../../db/index.js";
import {
  appLog,
  dataSubjectRequest,
  dataSubjectRequestPreservation,
  user,
} from "../../db/schema.js";
import { releasePreservation } from "../../privacy/preservation.js";
import { PrivacyRequestService } from "../../privacy/request-service.js";
import { pruneAppLogs } from "../activity-retention.js";
import { listStoredAppLogs } from "../app-logger.js";

const DAY = 86_400_000;
const users: string[] = [];
const requests: string[] = [];
const logs: number[] = [];

afterEach(async () => {
  if (logs.length > 0) await db.delete(appLog).where(inArray(appLog.id, logs.splice(0)));
  for (const id of requests.splice(0))
    await db.delete(dataSubjectRequest).where(eq(dataSubjectRequest.id, id));
  for (const id of users.splice(0)) await db.delete(user).where(eq(user.id, id));
});

async function insertLog(subjectId: string | null, daysAgo: number): Promise<number> {
  const [row] = await db
    .insert(appLog)
    .values({
      level: "info",
      source: "retention-fixture",
      message: "fixture",
      metadata: subjectId ? { subjectId } : null,
      createdAt: new Date(Date.now() - daysAgo * DAY),
    })
    .returning({ id: appLog.id });
  assert.isDefined(row);
  logs.push(row.id);
  return row.id;
}

async function remaining(ids: number[]): Promise<number[]> {
  const rows = await db.select({ id: appLog.id }).from(appLog).where(inArray(appLog.id, ids));
  return rows.map((row) => row.id).sort((a, b) => a - b);
}

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "application log retention on PostgreSQL",
  () => {
    it("keeps a subject's logs while its data-subject request needs them", async () => {
      const userId = randomUUID();
      users.push(userId);
      await db.insert(user).values({
        id: userId,
        name: "Retention fixture",
        email: `${userId}@example.test`,
        updatedAt: new Date(),
      });
      const service = new PrivacyRequestService({ database: db });
      const request = await service.create({
        userId,
        kind: "access",
        channel: "self_service",
        locale: "en",
        timeZone: "UTC",
      });
      requests.push(request.id);

      const subjectLog = await insertLog(userId, 40);
      const otherSubjectLog = await insertLog(randomUUID(), 40);
      const systemLog = await insertLog(null, 40);

      const holds = await db
        .select({
          id: dataSubjectRequestPreservation.id,
          status: dataSubjectRequestPreservation.status,
        })
        .from(dataSubjectRequestPreservation)
        .where(
          and(
            eq(dataSubjectRequestPreservation.requestId, request.id),
            eq(dataSubjectRequestPreservation.registrationId, "application-logs"),
          ),
        );
      // The operator still has to preserve this registration's rows by hand.
      expect(holds).toEqual([{ id: holds[0]?.id, status: "action_required" }]);

      await pruneAppLogs(30);
      expect(await remaining([subjectLog, otherSubjectLog, systemLog])).toEqual([subjectLog]);

      assert.isDefined(holds[0]);
      await releasePreservation({ id: holds[0].id, database: db });
      await pruneAppLogs(30);
      expect(await remaining([subjectLog])).toEqual([]);
    });

    it("lists stored warnings and errors with the viewer's filters", async () => {
      // Other suites share this database, so every row and filter is scoped
      // to this test's own sources.
      const run = randomUUID().slice(0, 8);
      const mail = `!stored-${run}-mail`;
      const jobs = `!stored-${run}-jobs`;
      const old = `!stored-${run}-old`;
      const mailLog = await insertStoredLog({
        level: "warn",
        source: mail,
        message: "Mail 100% slow",
      });
      const jobsLog = await insertStoredLog({
        level: "error",
        source: jobs,
        message: `job_1 failed ${run}`,
        metadata: { region: "Bavaria" },
      });
      await insertStoredLog({ level: "warn", source: old, message: "old", daysAgo: 40 });
      await insertStoredLog({ level: "info", source: mail, message: "not stored by the logger" });

      const errors = await listStoredAppLogs(
        { level: "error", source: jobs, limit: 50, offset: 0 },
        db,
      );
      expect(errors).toMatchObject({
        total: 1,
        entries: [{ id: jobsLog, level: "error", source: jobs, message: `job_1 failed ${run}` }],
      });
      expect(typeof errors.entries[0]?.time).toBe("number");
      expect(
        (await listStoredAppLogs({ level: "error", source: mail, limit: 50, offset: 0 }, db)).total,
      ).toBe(0);
      // The info row is below the stored levels and never listed.
      expect(await listStoredAppLogs({ source: mail, limit: 50, offset: 0 }, db)).toMatchObject({
        total: 1,
        entries: [{ id: mailLog }],
      });
      // `%` and `_` match themselves, never any text.
      expect(
        (await listStoredAppLogs({ source: mail, search: "100%", limit: 50, offset: 0 }, db)).total,
      ).toBe(1);
      expect(
        (await listStoredAppLogs({ source: mail, search: "100_", limit: 50, offset: 0 }, db)).total,
      ).toBe(0);
      expect(
        (await listStoredAppLogs({ source: jobs, search: "_1", limit: 50, offset: 0 }, db)).total,
      ).toBe(1);
      expect(
        (await listStoredAppLogs({ source: jobs, search: "JOB_1", limit: 50, offset: 0 }, db))
          .total,
      ).toBe(1);
      expect(
        (await listStoredAppLogs({ source: jobs, search: "b%1", limit: 50, offset: 0 }, db)).total,
      ).toBe(0);
      expect(
        (await listStoredAppLogs({ source: jobs, search: "bavaria", limit: 50, offset: 0 }, db))
          .total,
      ).toBe(1);
      expect((await listStoredAppLogs({ source: old, limit: 50, offset: 0 }, db)).total).toBe(1);
      expect(
        (
          await listStoredAppLogs(
            { source: old, since: Date.now() - 30 * DAY, limit: 50, offset: 0 },
            db,
          )
        ).total,
      ).toBe(0);

      const { sources } = await listStoredAppLogs({ limit: 1, offset: 0 }, db);
      const ours = sources.filter((source) => source.startsWith(`!stored-${run}-`));
      expect(ours).toEqual([jobs, mail]);
    });

    it.each([253402300800000, 8640000000000000])(
      "returns an empty stored log page for a valid extended year since %s",
      async (since) => {
        const source = `!stored-${randomUUID().slice(0, 8)}-future`;
        await insertStoredLog({ level: "warn", source, message: "present" });
        expect(await listStoredAppLogs({ source, since, limit: 1, offset: 0 }, db)).toMatchObject({
          entries: [],
          total: 0,
        });
      },
    );

    it("pages stored entries newest first", async () => {
      const source = `!stored-${randomUUID().slice(0, 8)}-paging`;
      const first = await insertStoredLog({ level: "warn", source, message: "first", daysAgo: 2 });
      const second = await insertStoredLog({
        level: "warn",
        source,
        message: "second",
        daysAgo: 1,
      });
      const third = await insertStoredLog({ level: "fatal", source, message: "third" });

      const page = await listStoredAppLogs({ source, limit: 2, offset: 0 }, db);
      expect(page.total).toBe(3);
      expect(page.entries.map((entry) => entry.id)).toEqual([third, second]);
      const next = await listStoredAppLogs({ source, limit: 2, offset: 2 }, db);
      expect(next.entries.map((entry) => entry.id)).toEqual([first]);
      expect(
        (await listStoredAppLogs({ source, level: "error", limit: 50, offset: 0 }, db)).entries.map(
          (entry) => entry.id,
        ),
      ).toEqual([third]);
    });
  },
);

async function insertStoredLog(row: {
  level: string;
  source: string;
  message: string;
  metadata?: Record<string, unknown>;
  daysAgo?: number;
}): Promise<number> {
  const createdAt = new Date(Date.now() - (row.daysAgo ?? 0) * DAY).toISOString();
  const [inserted] = await db
    .insert(appLog)
    .values({
      level: row.level,
      source: row.source,
      message: row.message,
      metadata: row.metadata ?? null,
      createdAt: sql`${createdAt}::timestamptz`,
    })
    .returning({ id: appLog.id });
  assert.isDefined(inserted);
  logs.push(inserted.id);
  return inserted.id;
}
