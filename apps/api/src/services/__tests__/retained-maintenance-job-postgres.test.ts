import { randomUUID } from "node:crypto";
import { itemAt } from "@openmapx/core/item-at";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminJob, user } from "../../db/schema";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
}));
vi.mock("../../db", () => ({
  get db() {
    return state.fixture.db;
  },
}));

import { MaintenanceRequestConflict, retainMaintenanceJob } from "../retained-maintenance-job";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
dbDescribe("retained finite maintenance requests", () => {
  let actor: string;
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresFixture();
    actor = randomUUID();
    await state.fixture.db.insert(user).values({
      id: actor,
      email: `${actor}@example.test`,
      name: "Synthetic administrator",
      role: "admin",
    });
  }, 90000);
  afterAll(async () => {
    await state.fixture?.stop();
  });
  const body = { backupId: "original" };
  it.each(["backup.copy.run"] as const)(
    "serializes %s requests and preserves terminal duplicates",
    async (type) => {
      const request = body,
        key = `same-retained-intent-${type}`,
        ids = await Promise.all(
          Array.from({ length: 3 }, () => retainMaintenanceJob(type, request, actor, key)),
        );
      expect(new Set(ids).size).toBe(1);
      const id = itemAt(ids, 0);
      await state.fixture.db
        .update(adminJob)
        .set({ status: "succeeded", result: { completed: true }, finishedAt: new Date() })
        .where(eq(adminJob.id, id));
      expect(await retainMaintenanceJob(type, request, actor, key)).toBe(id);
      const [row] = await state.fixture.db.select().from(adminJob).where(eq(adminJob.id, id));
      expect(row?.status).toBe("succeeded");
      expect(row?.result).toEqual({ completed: true });
      await expect(
        retainMaintenanceJob(type, { ...request, backupId: "changed" }, actor, key),
      ).rejects.toBeInstanceOf(MaintenanceRequestConflict);
    },
  );
  it("retains one refresh through concurrent retries, completion and expiry", async () => {
    const type = "data.operation.run";
    const payload = { operation: "update", version: 2, input: {}, previewDigest: "a".repeat(64) };
    const identity = { key: `refresh:${randomUUID()}`, expiresAt: Date.now() + 60_000 };
    const ids = await Promise.all(
      Array.from({ length: 3 }, () => retainMaintenanceJob(type, payload, actor, identity)),
    );
    expect(new Set(ids).size).toBe(1);
    const id = itemAt(ids, 0);
    const another = await retainMaintenanceJob(type, payload, actor, {
      ...identity,
      key: `refresh:${randomUUID()}`,
    });
    expect(another).not.toBe(id);
    await state.fixture.db
      .update(adminJob)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(inArray(adminJob.id, [id, another]));
    const expired = { ...identity, expiresAt: Date.now() - 1 };
    expect(await retainMaintenanceJob(type, payload, actor, expired)).toBe(id);
    await expect(
      retainMaintenanceJob(type, { ...payload, previewDigest: "b".repeat(64) }, actor, identity),
    ).rejects.toBeInstanceOf(MaintenanceRequestConflict);
    await state.fixture.db.delete(adminJob).where(eq(adminJob.id, id));
    await expect(retainMaintenanceJob(type, payload, actor, expired)).rejects.toBeInstanceOf(
      MaintenanceRequestConflict,
    );
  });
  it("allows only one changed-intent winner and scopes equal keys to the original actor", async () => {
    const key = "competing-batch-intent-002",
      results = await Promise.allSettled([
        retainMaintenanceJob("backup.copy.run", body, actor, key),
        retainMaintenanceJob("backup.copy.run", { ...body, backupId: "changed" }, actor, key),
      ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const other = randomUUID();
    await state.fixture.db.insert(user).values({
      id: other,
      email: `${other}@example.test`,
      name: "Other synthetic administrator",
      role: "admin",
    });
    const won = results.find((result) => result.status === "fulfilled");
    if (!won) throw Error("No winner");
    await state.fixture.db
      .update(adminJob)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(adminJob.id, won.value));
    const otherId = await retainMaintenanceJob("backup.copy.run", body, other, key);
    const acceptedIds = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(acceptedIds).not.toContain(otherId);
    await state.fixture.db
      .update(adminJob)
      .set({ status: "failed" })
      .where(inArray(adminJob.id, [...acceptedIds, otherId]));
  });
});
