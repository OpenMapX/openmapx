import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extensionRevocationSnapshot } from "../db/extension-lifecycle-schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresContainer>> | null,
}));
vi.mock("../db", () => ({
  get db() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.db;
  },
}));

import { databaseRevocationStore } from "./extension-revocations";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("the durable revocation snapshot", () => {
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresContainer();
  }, 90_000);
  afterAll(async () => {
    await state.fixture?.stop();
  });
  beforeEach(async () => {
    await state.fixture?.db.delete(extensionRevocationSnapshot);
  });

  it("reads nothing before the first write", async () => {
    expect(await databaseRevocationStore.read()).toBeNull();
  });

  it("keeps one row with id 1 holding the last document written", async () => {
    await databaseRevocationStore.write(
      { removed: [["gone-ext", "abandoned"]], critical: [] },
      Date.UTC(2026, 0, 1),
    );
    const second = {
      removed: [] as [string, string][],
      critical: [["bad-ext", { reason: "advisory", maxVersion: "1.2.0" }]] as [
        string,
        { reason: string; maxVersion?: string },
      ][],
    };
    await databaseRevocationStore.write(second, Date.UTC(2026, 5, 1));

    if (!state.fixture) throw Error("The Postgres fixture is not started");
    const rows = await state.fixture.db.select().from(extensionRevocationSnapshot);
    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0]?.snapshot).toEqual(second);
    expect(await databaseRevocationStore.read()).toEqual({
      document: second,
      fetchedAtMs: Date.UTC(2026, 5, 1),
    });
  });

  it("keeps a newer copy when an answer fetched earlier is written after it", async () => {
    const newer = { removed: [["gone-ext", "abandoned"]] as [string, string][], critical: [] };
    await databaseRevocationStore.write(newer, Date.UTC(2026, 5, 1));
    await databaseRevocationStore.write({ removed: [], critical: [] }, Date.UTC(2026, 0, 1));
    expect(await databaseRevocationStore.read()).toEqual({
      document: newer,
      fetchedAtMs: Date.UTC(2026, 5, 1),
    });
  });

  it("is refused by the table for any other id", async () => {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    await expect(
      state.fixture.db.execute(
        sql`insert into extension_revocation_snapshot (id, snapshot, fetched_at) values (2, '{"removed":[],"critical":[]}', now())`,
      ),
    ).rejects.toThrow();
  });
});
