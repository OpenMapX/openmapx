import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { savedList, savedPlace, user } from "../../db/schema";
import { MAX_SORT_ORDER } from "../../services/saved-import-plan";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";

const connection = vi.hoisted(() => ({
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
}));
vi.mock("../../db/index", () => ({
  get db() {
    return connection.db;
  },
}));
vi.mock("../../utils/require-auth", () => ({
  requireAuthHook: async () => {},
  getUserId: () => "order-user",
}));

const EARLIER = new Date("2026-10-01T10:00:00Z");
const LATER = new Date("2026-10-01T11:00:00Z");
const LIST_ID = "0193e4a0-0000-7000-8000-0000000000b1";

// Equal positions only tie in a real table, and the row order a database returns
// for a tie is unspecified, so a mocked query cannot show that the order is fixed.
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "saved list ordering in PostgreSQL",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
    let app: FastifyInstance;

    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      connection.db = fixture.db;
      const { sharesRoute, resetShareRateLimitsForTests } = await import("../shares");
      resetShareRateLimitsForTests();
      const { savedRoute } = await import("../saved");
      app = await buildTestApp(
        async (fastify: FastifyInstance) => {
          await fastify.register(sharesRoute);
          await fastify.register(savedRoute);
        },
        { prefix: "/api" },
      );
      await fixture.db
        .insert(user)
        .values({ id: "order-user", name: "Order", email: "order@example.test" });
    }, 120_000);

    afterAll(async () => {
      try {
        await app?.close();
      } finally {
        await fixture?.stop();
      }
    }, 60_000);

    // Ids sort in the same order as the names.
    const PLACE_IDS: Record<string, string> = {
      a: "0193e4a0-0000-7000-8000-000000000011",
      b: "0193e4a0-0000-7000-8000-000000000012",
      x: "0193e4a0-0000-7000-8000-000000000013",
      y: "0193e4a0-0000-7000-8000-000000000014",
      z: "0193e4a0-0000-7000-8000-000000000015",
    };
    const place = (name: string, sortOrder: number, createdAt: Date) => ({
      id: PLACE_IDS[name],
      listId: LIST_ID,
      name,
      lat: 52,
      lng: 13,
      sortOrder,
      createdAt,
    });

    async function seedPlaces(): Promise<void> {
      await fixture.db
        .insert(savedList)
        .values({ id: LIST_ID, userId: "order-user", name: "Ties" });
      // Inserted in an order that matches none of the expected results.
      await fixture.db
        .insert(savedPlace)
        .values([
          place("x", 2, EARLIER),
          place("z", 0, LATER),
          place("b", 1, EARLIER),
          place("y", 0, EARLIER),
          place("a", 1, EARLIER),
        ]);
    }

    // Equal positions fall back to creation time, then id.
    const EXPECTED = ["y", "z", "a", "b", "x"];

    it("lists places with equal positions in creation then id order", async () => {
      await seedPlaces();
      const res = await app.inject({ method: "GET", url: `/api/saved/lists/${LIST_ID}/places` });
      expect(res.statusCode).toBe(200);
      expect(res.json().places.map((p: { name: string }) => p.name)).toEqual(EXPECTED);
    });

    it("exports places with equal positions in the same order", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/saved/lists/${LIST_ID}/export?format=geojson`,
      });
      expect(res.statusCode).toBe(200);
      expect(
        res.json().features.map((f: { properties: { name: string } }) => f.properties.name),
      ).toEqual(EXPECTED);
    });

    it("shows a live share's places in the owner's order", async () => {
      const created = await app.inject({
        method: "POST",
        url: "/api/shares",
        payload: { targetType: "list", targetId: LIST_ID, mode: "live" },
      });
      expect(created.statusCode).toBe(201);
      const shared = await app.inject({
        method: "GET",
        url: `/api/shares/resolve/${created.json().token}`,
      });
      expect(shared.statusCode).toBe(200);
      expect(shared.json().places.map((p: { name: string }) => p.name)).toEqual(EXPECTED);
    });

    it("lists lists with equal positions in creation then id order", async () => {
      await fixture.db.delete(savedList);
      const list = (id: string, createdAt: Date) => ({
        id,
        userId: "order-user",
        name: `List ${id}`,
        sortOrder: 5,
        createdAt,
      });
      await fixture.db
        .insert(savedList)
        .values([
          list("0193e4a0-0000-7000-8000-0000000000c3", LATER),
          list("0193e4a0-0000-7000-8000-0000000000c2", EARLIER),
          list("0193e4a0-0000-7000-8000-0000000000c1", EARLIER),
        ]);
      const res = await app.inject({ method: "GET", url: "/api/saved/lists" });
      expect(res.statusCode).toBe(200);
      expect(res.json().lists.map((l: { id: string }) => l.id)).toEqual([
        "0193e4a0-0000-7000-8000-0000000000c1",
        "0193e4a0-0000-7000-8000-0000000000c2",
        "0193e4a0-0000-7000-8000-0000000000c3",
      ]);
    });

    const listNames = async () =>
      (await app.inject({ method: "GET", url: "/api/saved/lists" }))
        .json()
        .lists.map((l: { name: string }) => l.name);
    const placeNames = async (listId: string) =>
      (await app.inject({ method: "GET", url: `/api/saved/lists/${listId}/places` }))
        .json()
        .places.map((p: { name: string }) => p.name);

    it("puts a created and an imported list after the existing lists", async () => {
      await fixture.db.delete(savedList);
      const builtIn = ["$favorites", "$wantToGo", "$starredPlaces"];
      expect(await listNames()).toEqual(builtIn);
      const created = await app.inject({
        method: "POST",
        url: "/api/saved/lists",
        payload: { name: "Created" },
      });
      expect(created.statusCode).toBe(200);
      const imported = await app.inject({
        method: "POST",
        url: "/api/saved/lists/import",
        payload: { target: { name: "Imported" }, places: [{ name: "Cafe", lat: 52, lng: 13 }] },
      });
      expect(imported.statusCode).toBe(200);
      expect(await listNames()).toEqual([...builtIn, "Created", "Imported"]);
    });

    it("puts a saved place after the places already in its list", async () => {
      const imported = await app.inject({
        method: "POST",
        url: "/api/saved/lists/import",
        payload: {
          target: { name: "Places" },
          places: ["First", "Second", "Third"].map((name, i) => ({ name, lat: 50 + i, lng: 13 })),
        },
      });
      expect(imported.statusCode).toBe(200);
      const { listId } = imported.json();
      const saved = await app.inject({
        method: "POST",
        url: `/api/saved/lists/${listId}/places`,
        payload: { name: "Saved", lat: 40, lng: 13 },
      });
      expect(saved.statusCode).toBe(200);
      expect(await placeNames(listId)).toEqual(["First", "Second", "Third", "Saved"]);
    });

    it("still adds lists and places after one at the highest position", async () => {
      await fixture.db.delete(savedList);
      const importList = async (target: { name: string } | { listId: string }, names: string[]) =>
        app.inject({
          method: "POST",
          url: "/api/saved/lists/import",
          payload: { target, places: names.map((name, i) => ({ name, lat: 50 + i, lng: 13 })) },
        });
      const last = await importList({ name: "Last" }, ["Last"]);
      expect(last.statusCode).toBe(200);
      const { listId } = last.json();
      await fixture.db.update(savedList).set({ sortOrder: MAX_SORT_ORDER });
      await fixture.db.update(savedPlace).set({ sortOrder: MAX_SORT_ORDER });

      for (const name of ["Created", "Created later"]) {
        const created = await app.inject({
          method: "POST",
          url: "/api/saved/lists",
          payload: { name },
        });
        expect(created.statusCode).toBe(200);
      }
      expect((await importList({ name: "Imported" }, ["Cafe"])).statusCode).toBe(200);
      expect(await listNames()).toEqual(["Last", "Created", "Created later", "Imported"]);

      const saved = await app.inject({
        method: "POST",
        url: `/api/saved/lists/${listId}/places`,
        payload: { name: "Saved", lat: 40, lng: 13 },
      });
      expect(saved.statusCode).toBe(200);
      expect((await importList({ listId }, ["First", "Second", "Third"])).statusCode).toBe(200);
      expect(await placeNames(listId)).toEqual(["Last", "Saved", "First", "Second", "Third"]);
    });

    it.each([
      ["the first position", 0, [0, 1, 2, 3]],
      ["the highest position", MAX_SORT_ORDER, Array(4).fill(MAX_SORT_ORDER)],
    ])(
      "puts the built-in lists after a list created at %s while they are being added",
      async (_name, sortOrder, positions) => {
        await fixture.db.delete(savedList);
        let lists: ReturnType<typeof listNames> | undefined;
        await fixture.db.transaction(async (tx) => {
          await tx.select().from(user).for("no key update");
          let settled = false;
          lists = listNames().finally(() => {
            settled = true;
          });
          await vi.waitFor(async () => {
            const [waiting] = await fixture.sql`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
            expect(settled || waiting?.n === 1).toBe(true);
          }, 10_000);
          await tx
            .insert(savedList)
            .values({ userId: "order-user", name: "Created", sortOrder, createdAt: new Date() });
        });
        expect(await lists).toEqual(["Created", "$favorites", "$wantToGo", "$starredPlaces"]);
        const rows = await fixture.db.select({ position: savedList.sortOrder }).from(savedList);
        expect(rows.map((row) => row.position).sort()).toEqual(positions);
      },
    );
  },
);
