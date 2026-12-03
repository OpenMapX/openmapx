import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { systemSetting, user } from "../db/schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresContainer>> | null,
}));
vi.mock("../db", () => ({
  get db() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.db;
  },
  get sql() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.sql;
  },
}));

import { prereleaseOptIns, setPrereleaseOptIn } from "./extension-catalog-select";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
const KEY = "extensions.prereleaseOptIn";

dbDescribe("the pre-release opt-in", () => {
  const adminId = randomUUID();
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresContainer();
    await state.fixture.db
      .insert(user)
      .values({ id: adminId, name: "Admin", email: "admin@example.test" });
  }, 90_000);
  afterAll(async () => {
    await state.fixture?.stop();
  });
  beforeEach(async () => {
    await state.fixture?.db.delete(systemSetting).where(eq(systemSetting.key, KEY));
  });

  it("keeps every id when administrators opt in to different extensions at once", async () => {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    // With the row already present, only the row lock orders the read-modify-writes.
    await state.fixture.db.insert(systemSetting).values({ key: KEY, value: [] });
    const ids = [
      "maps",
      "weather",
      "transit",
      "traffic",
      "parking",
      "charging",
      "bikes",
      "ferries",
    ];
    await Promise.all(ids.map((id) => setPrereleaseOptIn(id, true, adminId)));
    expect([...(await prereleaseOptIns())].sort()).toEqual([...ids].sort());
  });

  it("keeps both ids when the first two opt-ins create the setting at once", async () => {
    await Promise.all([
      setPrereleaseOptIn("maps", true, adminId),
      setPrereleaseOptIn("weather", true, adminId),
    ]);
    expect([...(await prereleaseOptIns())].sort()).toEqual(["maps", "weather"]);
  });

  it("removes one id and leaves the others, and records who changed it", async () => {
    await setPrereleaseOptIn("maps", true, adminId);
    await setPrereleaseOptIn("weather", true, adminId);
    await setPrereleaseOptIn("maps", false, adminId);
    await setPrereleaseOptIn("absent", false, adminId);
    expect(await prereleaseOptIns()).toEqual(new Set(["weather"]));
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    const [row] = await state.fixture.db
      .select()
      .from(systemSetting)
      .where(eq(systemSetting.key, KEY));
    expect(row?.updatedByUserId).toBe(adminId);
  });

  it("refuses an id that is not a component id, storing nothing", async () => {
    await expect(setPrereleaseOptIn("Not An Id", true, adminId)).rejects.toThrow();
    expect(await prereleaseOptIns()).toEqual(new Set());
  });
});
