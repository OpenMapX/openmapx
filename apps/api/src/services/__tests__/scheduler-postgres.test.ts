import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { createPeriodicTaskRunner, postgresPeriodicLock } from "../scheduler";

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "periodic task locks in PostgreSQL",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>> | null = null;
    let other: Sql | null = null;
    const log = { warn: vi.fn(), info: vi.fn() };

    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      other = postgres(fixture.connectionUri, { max: 1 });
    }, 120_000);

    afterAll(async () => {
      await other?.end({ timeout: 2 });
      other = null;
      await fixture?.stop();
      fixture = null;
    });

    const getFixture = () => {
      if (!fixture || !other) throw Error("Owned database not installed");
      return { sql: fixture.sql, other, connectionUri: fixture.connectionUri };
    };

    it("lets one session hold a task's lock until it unlocks", async () => {
      const { sql, other: otherSession } = getFixture();
      const a = await postgresPeriodicLock(sql)();
      const b = await postgresPeriodicLock(otherSession)();
      let aReleased = false;
      try {
        expect(await a.tryLock("demo-task")).toBe(true);
        expect(await b.tryLock("demo-task")).toBe(false);
        expect(await b.tryLock("other-task")).toBe(true);
        await a.unlock("demo-task");
        a.release();
        aReleased = true;
        expect(await b.tryLock("demo-task")).toBe(true);
        await b.unlock("demo-task");
        await b.unlock("other-task");
      } finally {
        if (!aReleased) a.release();
        b.release();
      }
    });

    it("frees the lock when the holding session ends", async () => {
      const { other: otherSession, connectionUri } = getFixture();
      const dying = postgres(connectionUri, { max: 1 });
      const held = await postgresPeriodicLock(dying)();
      expect(await held.tryLock("demo-task")).toBe(true);
      await dying.end({ timeout: 2 });
      const b = await postgresPeriodicLock(otherSession)();
      try {
        await vi.waitFor(async () => expect(await b.tryLock("demo-task")).toBe(true));
        await b.unlock("demo-task");
      } finally {
        b.release();
      }
    });

    it("runs a task once when two processes tick at the same time", async () => {
      const { sql, other: otherSession } = getFixture();
      const gate = Promise.withResolvers<void>();
      const run = vi.fn(() => gate.promise);
      const first = createPeriodicTaskRunner({ connect: postgresPeriodicLock(sql), log });
      const second = createPeriodicTaskRunner({ connect: postgresPeriodicLock(otherSession), log });
      for (const runner of [first, second]) {
        runner.register({ name: "demo-task", intervalMs: 60_000, run });
      }
      const settled: string[] = [];
      const both = [first.tick("demo-task"), second.tick("demo-task")].map((p) =>
        p.then((outcome) => {
          settled.push(outcome);
          return outcome;
        }),
      );
      await vi.waitFor(() => expect(settled).toEqual(["locked"]));
      expect(run).toHaveBeenCalledTimes(1);
      gate.resolve();
      expect((await Promise.all(both)).sort()).toEqual(["locked", "ran"]);
    });
  },
);
