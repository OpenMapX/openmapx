import { itemAt } from "@openmapx/core/item-at";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp } from "../../test/app.js";
import { mockRequireAuth } from "../../test/auth.js";
import {
  createDbMock,
  type DbMock,
  makeQueryChain,
  orderByArgs,
  whereArgs,
} from "../../test/db.js";
import { callArg } from "../../test/mock-calls";

const USER_ID = "user-A";

const authMock = mockRequireAuth(USER_ID);
const dbMock: DbMock = createDbMock();

vi.mock("../../utils/require-auth.js", () => authMock);
vi.mock("../../db/index.js", () => ({ db: dbMock.db }));

// Distinctive column placeholders so the serialized drizzle where-clause embeds
// the column name verbatim — that lets a test assert which column a query is
// constrained on (e.g. `saved_list.user_id = <userId>`), which is the whole
// point of the cross-user isolation checks below.
vi.mock("../../db/schema.js", () => ({
  user: { id: "user.id" },
  savedList: {
    id: "saved_list.id",
    userId: "saved_list.user_id",
    name: "saved_list.name",
    icon: "saved_list.icon",
    isPrivate: "saved_list.is_private",
    sortOrder: "saved_list.sort_order",
    createdAt: "saved_list.created_at",
    updatedAt: "saved_list.updated_at",
  },
  savedPlace: {
    id: "saved_place.id",
    listId: "saved_place.list_id",
    sortOrder: "saved_place.sort_order",
    createdAt: "saved_place.created_at",
    name: "saved_place.name",
    lat: "saved_place.lat",
    lng: "saved_place.lng",
    address: "saved_place.address",
    note: "saved_place.note",
    placeId: "saved_place.place_id",
  },
  labeledPlace: {
    id: "labeled_place.id",
    userId: "labeled_place.user_id",
    label: "labeled_place.label",
    name: "labeled_place.name",
    address: "labeled_place.address",
    lat: "labeled_place.lat",
    lng: "labeled_place.lng",
    placeId: "labeled_place.place_id",
    icon: "labeled_place.icon",
  },
}));

let app: FastifyInstance;

function uniqueViolation(constraint: string) {
  return new Error("Failed query", {
    cause: Object.assign(new Error("duplicate key value"), {
      code: "23505",
      constraint_name: constraint,
    }),
  });
}

beforeEach(async () => {
  const { savedRoute } = await import("../saved.js");
  app = await buildTestApp(savedRoute, { prefix: "/api" });
});

afterEach(async () => {
  await app.close();
  authMock.requireAuthHook.mockReset();
  authMock.getUserId.mockReset();
  authMock.requireAuth.mockReset();
  // Restore the default authenticated behaviour for the next test.
  authMock.requireAuthHook.mockImplementation(async (request) => {
    (request as { userId?: string }).userId = USER_ID;
  });
  authMock.getUserId.mockImplementation(() => USER_ID);
  authMock.requireAuth.mockImplementation(async () => USER_ID);
  dbMock.db.select.mockClear();
  dbMock.db.insert.mockClear();
  dbMock.db.update.mockClear();
  dbMock.db.delete.mockClear();
});

describe("saved routes — authentication", () => {
  it("returns 401 when the auth guard rejects (unauthenticated)", async () => {
    const { httpError } = await import("@openmapx/integration-framework");
    authMock.requireAuthHook.mockImplementation(async () => {
      throw httpError(401, "Authentication required");
    });

    const res = await app.inject({ method: "GET", url: "/api/saved/lists" });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Authentication required" });
    // No DB access should occur once auth fails.
    expect(dbMock.db.select).not.toHaveBeenCalled();
  });

  it("never lets a shared cache keep a saved-places response", async () => {
    dbMock.queueSelect([]);
    const ok = await app.inject({ method: "GET", url: "/api/saved/lists" });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");

    const { httpError } = await import("@openmapx/integration-framework");
    authMock.requireAuthHook.mockImplementation(async () => {
      throw httpError(401, "Authentication required");
    });
    const refused = await app.inject({ method: "GET", url: "/api/saved/lists" });
    expect(refused.statusCode).toBe(401);
    expect(refused.headers["cache-control"]).toBe("no-store");
  });

  it("401 surfaces for a write route too (preHandler runs before the handler)", async () => {
    const { httpError } = await import("@openmapx/integration-framework");
    authMock.requireAuthHook.mockImplementation(async () => {
      throw httpError(401, "Authentication required");
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists",
      payload: { name: "Trip" },
    });

    expect(res.statusCode).toBe(401);
    expect(dbMock.db.insert).not.toHaveBeenCalled();
  });
});

describe("GET /api/saved/lists", () => {
  it("returns the caller's lists, scoped to their userId", async () => {
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000001",
        name: "$favorites",
        icon: "heart",
        isPrivate: true,
        sortOrder: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        placeCount: 2,
      },
    ]);

    const res = await app.inject({ method: "GET", url: "/api/saved/lists" });

    expect(res.statusCode).toBe(200);
    expect(res.json().lists).toHaveLength(1);
    expect(res.json().lists[0].id).toBe("0193e4a0-0000-7000-8000-000000000001");
    // The list query must be filtered by the authenticated user's id.
    const where = whereArgs(dbMock, "select", 0);
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("orders lists by position, then creation time, then id so equal positions keep one order", async () => {
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000001",
        name: "a",
        icon: "heart",
        isPrivate: true,
        sortOrder: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        placeCount: 0,
      },
    ]);

    await app.inject({ method: "GET", url: "/api/saved/lists" });

    expect(orderByArgs(dbMock, "select", 0)).toEqual([
      "saved_list.sort_order",
      "saved_list.created_at",
      "saved_list.id",
    ]);
  });

  it("seeds default lists for a first-time user when none exist", async () => {
    dbMock.db.select.mockImplementationOnce(() => makeQueryChain([]));
    dbMock.db.select.mockImplementationOnce(() => makeQueryChain([{ id: USER_ID }])); // The account lock.
    dbMock.db.select.mockImplementationOnce(() => {
      const inserted = callArg(
        (
          itemAt(dbMock.db.insert.mock.results, 0).value as {
            values: { mock: { calls: [{ userId: string }[]][] } };
          }
        ).values,
        0,
        0,
      );
      // The database assigns the ids of the seeded rows.
      return makeQueryChain(
        inserted.map(({ userId: _userId, ...row }, index) => ({
          id: `0193e4a0-0000-7000-8000-00000000040${index}`,
          ...row,
          isPrivate: true,
          sortOrder: index,
          placeCount: 0,
        })),
      );
    });

    const res = await app.inject({ method: "GET", url: "/api/saved/lists" });

    expect(res.statusCode).toBe(200);
    const names = res.json().lists.map((l: { name: string }) => l.name);
    expect(names).toEqual(["$favorites", "$wantToGo", "$starredPlaces"]);
    expect(dbMock.db.insert).toHaveBeenCalledTimes(1);
  });

  it("returns persisted list IDs and counts when another request wins default seeding", async () => {
    dbMock.queueSelect([]);
    dbMock.queueSelect([{ id: USER_ID }]); // The account lock.
    dbMock.queueInsert([]); // The competing request inserted the default names first.
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000301",
        name: "$favorites",
        icon: "heart",
        isPrivate: true,
        sortOrder: 0,
        createdAt: new Date("2026-09-01T10:00:00Z"),
        updatedAt: new Date("2026-09-01T10:00:00Z"),
        placeCount: 2,
      },
      {
        id: "0193e4a0-0000-7000-8000-000000000302",
        name: "$wantToGo",
        icon: "flag",
        isPrivate: true,
        sortOrder: 1,
        createdAt: new Date("2026-09-01T10:00:00Z"),
        updatedAt: new Date("2026-09-01T10:00:00Z"),
        placeCount: 0,
      },
      {
        id: "0193e4a0-0000-7000-8000-000000000303",
        name: "$starredPlaces",
        icon: "star",
        isPrivate: true,
        sortOrder: 2,
        createdAt: new Date("2026-09-01T10:00:00Z"),
        updatedAt: new Date("2026-09-01T10:00:00Z"),
        placeCount: 1,
      },
    ]);

    const res = await app.inject({ method: "GET", url: "/api/saved/lists" });

    expect(res.statusCode).toBe(200);
    expect(res.json().lists.map((list: { id: string }) => list.id)).toEqual([
      "0193e4a0-0000-7000-8000-000000000301",
      "0193e4a0-0000-7000-8000-000000000302",
      "0193e4a0-0000-7000-8000-000000000303",
    ]);
    expect(res.json().lists.map((list: { placeCount: number }) => list.placeCount)).toEqual([
      2, 0, 1,
    ]);
    expect(whereArgs(dbMock, "select", 2)).toContain(USER_ID);
    expect(whereArgs(dbMock, "select", 2)).toContain("saved_list.user_id");
  });
});

describe("POST /api/saved/lists", () => {
  it("creates a list owned by the authenticated user", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists",
      payload: { name: "Weekend Trip", icon: "car" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.name).toBe("Weekend Trip");
    expect(body.icon).toBe("car");
    expect(body.isPrivate).toBe(true);
    expect(body.id).toBeTruthy();

    // The inserted row must carry the caller's userId — never a client value.
    expect(dbMock.db.insert).toHaveBeenCalledTimes(1);
    const insertedValues = callArg(
      (
        itemAt(dbMock.db.insert.mock.results, 0).value as {
          values: { mock: { calls: unknown[][] } };
        }
      ).values,
      0,
      0,
    ) as { userId: string };
    expect(insertedValues.userId).toBe(USER_ID);
  });

  it("rejects a body missing the required name with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists",
      payload: { icon: "car" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("answers 409 when the account already has a list with that name", async () => {
    dbMock.db.insert.mockImplementationOnce(() =>
      makeQueryChain(Promise.reject(uniqueViolation("saved_list_user_id_name_key"))),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists",
      payload: { name: "Weekend Trip" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: "A list with this name already exists",
      code: "SAVED_LIST_NAME_TAKEN",
    });
  });

  it("keeps other database failures as server errors", async () => {
    dbMock.db.insert.mockImplementationOnce(() =>
      makeQueryChain(Promise.reject(uniqueViolation("saved_list_pkey"))),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists",
      payload: { name: "Weekend Trip" },
    });
    expect(res.statusCode).toBe(500);
  });
});

describe("PATCH /api/saved/lists/:id name conflicts", () => {
  it("answers 409 when a rename collides with another list", async () => {
    dbMock.queueSelect([{ name: "Trip" }]);
    dbMock.db.update.mockImplementationOnce(() =>
      makeQueryChain(Promise.reject(uniqueViolation("saved_list_user_id_name_key"))),
    );
    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001",
      payload: { name: "Taken" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "SAVED_LIST_NAME_TAKEN" });
  });

  it("keeps a non-unique update failure as a server error", async () => {
    dbMock.queueSelect([{ name: "Trip" }]);
    dbMock.db.update.mockImplementationOnce(() =>
      makeQueryChain(
        Promise.reject(
          Object.assign(new Error("deadlock"), {
            code: "40P01",
            constraint_name: "saved_list_user_id_name_key",
          }),
        ),
      ),
    );
    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001",
      payload: { name: "Taken" },
    });
    expect(res.statusCode).toBe(500);
  });
});

describe("PATCH /api/saved/lists/:id", () => {
  it("updates a list owned by the caller and scopes the update by userId", async () => {
    dbMock.queueSelect([{ name: "My Places" }]); // ownership lookup
    dbMock.queueUpdate([{ id: "0193e4a0-0000-7000-8000-000000000009" }]); // returning() rows

    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000009",
      payload: { name: "Renamed" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    // The UPDATE must be constrained to the owning user, not just the id.
    const where = whereArgs(dbMock, "update");
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("404s when the list belongs to another user (userId-scoped lookup returns [])", async () => {
    dbMock.queueSelect([]); // ownership lookup finds nothing for this user

    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000f02",
      payload: { name: "Hijack" },
    });

    expect(res.statusCode).toBe(404);
    // Critically: no UPDATE is issued when ownership cannot be confirmed.
    expect(dbMock.db.update).not.toHaveBeenCalled();
    const where = whereArgs(dbMock, "select", 0);
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("does not rename a default ($) list but still applies allowed fields", async () => {
    dbMock.queueSelect([{ name: "$favorites" }]);
    dbMock.queueUpdate([{ id: "0193e4a0-0000-7000-8000-000000000001" }]);

    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001",
      payload: { name: "Hacked", sortOrder: 5 },
    });

    expect(res.statusCode).toBe(200);
    const setArg = callArg(
      (itemAt(dbMock.db.update.mock.results, 0).value as { set: { mock: { calls: unknown[][] } } })
        .set,
      0,
      0,
    ) as Record<string, unknown>;
    expect(setArg).not.toHaveProperty("name");
    expect(setArg.sortOrder).toBe(5);
  });
});

describe("DELETE /api/saved/lists/:id", () => {
  it("deletes a user-owned non-default list, scoped by userId", async () => {
    dbMock.queueSelect([{ name: "Trip" }]);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000007",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const where = whereArgs(dbMock, "delete");
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("404s and issues no delete when the list isn't owned by the caller", async () => {
    dbMock.queueSelect([]);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000f01",
    });

    expect(res.statusCode).toBe(404);
    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });

  it("refuses an id that is not a UUID before reading the database", async () => {
    const res = await app.inject({ method: "DELETE", url: "/api/saved/lists/list-1" });

    expect(res.statusCode).toBe(400);
    expect(dbMock.db.select).not.toHaveBeenCalled();
    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });

  it("refuses to delete a default ($) list with 400", async () => {
    dbMock.queueSelect([{ name: "$favorites" }]);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001",
    });

    expect(res.statusCode).toBe(400);
    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });
});

describe("GET /api/saved/lists/:id/places", () => {
  it("returns a list's places after confirming ownership", async () => {
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000001" }]); // ownership lookup
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000101",
        listId: "0193e4a0-0000-7000-8000-000000000001",
        name: "Gate",
        address: null,
        lat: 52,
        lng: 13,
        placeId: null,
        note: null,
        sortOrder: 0,
        createdAt: new Date("2026-10-01T00:00:00Z"),
      },
    ]); // places

    const res = await app.inject({
      method: "GET",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001/places",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().places).toHaveLength(1);
    expect(res.json().places[0].id).toBe("0193e4a0-0000-7000-8000-000000000101");
    // Ownership lookup must filter by userId.
    const where = whereArgs(dbMock, "select", 0);
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("orders places by position, then creation time, then id so equal positions keep one order", async () => {
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000001" }]);
    dbMock.queueSelect([]);

    await app.inject({
      method: "GET",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001/places",
    });

    expect(orderByArgs(dbMock, "select", 1)).toEqual([
      "saved_place.sort_order",
      "saved_place.created_at",
      "saved_place.id",
    ]);
  });

  it("404s for a list owned by another user without reading its places", async () => {
    dbMock.queueSelect([]); // ownership lookup returns nothing

    const res = await app.inject({
      method: "GET",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000f01/places",
    });

    expect(res.statusCode).toBe(404);
    // Only the ownership lookup ran; the places query must not be reached.
    expect(dbMock.db.select).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/saved/lists/:id/places", () => {
  it("adds a place after confirming the list is owned by the caller", async () => {
    dbMock.queueSelect([]); // account quota lock
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000001" }]); // ownership lookup

    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000001/places",
      payload: { name: "Brandenburg Gate", lat: 52.5163, lng: 13.3777 },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.listId).toBe("0193e4a0-0000-7000-8000-000000000001");
    expect(body.name).toBe("Brandenburg Gate");
    expect(body.lat).toBe(52.5163);
    expect(dbMock.db.insert).toHaveBeenCalledTimes(1);
    const where = whereArgs(dbMock, "select", 1);
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("404s and inserts nothing when adding to another user's list", async () => {
    dbMock.queueSelect([]); // account quota lock
    dbMock.queueSelect([]); // ownership lookup returns nothing

    const res = await app.inject({
      method: "POST",
      url: "/api/saved/lists/0193e4a0-0000-7000-8000-000000000f01/places",
      payload: { name: "X", lat: 1, lng: 2 },
    });

    expect(res.statusCode).toBe(404);
    expect(dbMock.db.insert).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/saved/places/:id", () => {
  it("updates a place whose list belongs to the caller", async () => {
    dbMock.queueSelect([{ placeId: "0193e4a0-0000-7000-8000-000000000101", listUserId: USER_ID }]);

    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/places/0193e4a0-0000-7000-8000-000000000101",
      payload: { note: "Updated" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    // The UPDATE itself re-scopes to lists owned by the caller via a subquery.
    const where = whereArgs(dbMock, "update");
    expect(where).toContain(USER_ID);
  });

  it("404s and issues no update when the place's list is owned by another user", async () => {
    // Ownership row exists but is owned by someone else.
    dbMock.queueSelect([{ placeId: "0193e4a0-0000-7000-8000-000000000101", listUserId: "user-B" }]);

    const res = await app.inject({
      method: "PATCH",
      url: "/api/saved/places/0193e4a0-0000-7000-8000-000000000101",
      payload: { note: "Hijack" },
    });

    expect(res.statusCode).toBe(404);
    expect(dbMock.db.update).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/saved/places/:id to another list", () => {
  const PLACE = "0193e4a0-0000-7000-8000-000000000101";
  const TARGET = "0193e4a0-0000-7000-8000-000000000002";
  const row = {
    listId: "0193e4a0-0000-7000-8000-000000000001",
    placeId: "osm:node/1",
    ids: null,
    lat: 52,
    lng: 13,
  };
  const move = () =>
    app.inject({
      method: "PATCH",
      url: `/api/saved/places/${PLACE}`,
      payload: { listId: TARGET },
    });

  it("moves the row after the places of a list the caller owns", async () => {
    dbMock.queueSelect([{ listUserId: USER_ID }]);
    dbMock.queueSelect([]); // account lock
    dbMock.queueSelect([{ id: TARGET }]);
    dbMock.queueSelect([row]);
    dbMock.queueSelect([]); // the place is not in the target list

    expect((await move()).json()).toEqual({ ok: true });
    const target = whereArgs(dbMock, "select", 2);
    expect(target).toContain("saved_list.user_id");
    expect(target).toContain(USER_ID);
    expect(dbMock.db.update).toHaveBeenCalledTimes(1);
    expect(whereArgs(dbMock, "update")).toContain(USER_ID);
  });

  it("404s for a list of another account and 409s when the list has the place", async () => {
    dbMock.queueSelect([{ listUserId: USER_ID }]);
    dbMock.queueSelect([]);
    dbMock.queueSelect([]); // no such list of the caller
    expect((await move()).statusCode).toBe(404);

    dbMock.queueSelect([{ listUserId: USER_ID }]);
    dbMock.queueSelect([]);
    dbMock.queueSelect([{ id: TARGET }]);
    dbMock.queueSelect([row]);
    dbMock.queueSelect([{ listId: TARGET }]);
    const refused = await move();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("SAVED_PLACE_DUPLICATE");
    expect(dbMock.db.update).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/saved/places/:id", () => {
  it("deletes a place whose list belongs to the caller", async () => {
    dbMock.queueSelect([{ placeId: "0193e4a0-0000-7000-8000-000000000101", listUserId: USER_ID }]);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/saved/places/0193e4a0-0000-7000-8000-000000000101",
    });

    expect(res.statusCode).toBe(200);
    const where = whereArgs(dbMock, "delete");
    expect(where).toContain(USER_ID);
  });

  it("404s and issues no delete when the place is owned by another user", async () => {
    dbMock.queueSelect([{ placeId: "0193e4a0-0000-7000-8000-000000000101", listUserId: "user-B" }]);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/saved/places/0193e4a0-0000-7000-8000-000000000101",
    });

    expect(res.statusCode).toBe(404);
    expect(dbMock.db.delete).not.toHaveBeenCalled();
  });
});

describe("POST /api/saved/places/:id/remove", () => {
  const LIST = "0193e4a0-0000-7000-8000-000000000001";
  const PLACE = "0193e4a0-0000-7000-8000-000000000101";
  const remove = (note: string | null) =>
    app.inject({
      method: "POST",
      url: `/api/saved/places/${PLACE}/remove`,
      payload: { listId: LIST, note },
    });

  it("removes a place of the caller that is still as they saw it", async () => {
    dbMock.queueDelete([{ id: PLACE }]);
    expect((await remove("By the window")).json()).toEqual({ ok: true });
    const where = whereArgs(dbMock, "delete");
    for (const part of [USER_ID, "saved_place.list_id", LIST, "saved_place.note", "By the window"])
      expect(where).toContain(part);
    expect(dbMock.db.select).not.toHaveBeenCalled();
  });

  it("409s when the place has changed and 404s when the caller has no such place", async () => {
    dbMock.queueDelete([]);
    dbMock.queueSelect([{ id: PLACE }]);
    const changed = await remove(null);
    expect(changed.statusCode).toBe(409);
    expect(changed.json().code).toBe("SAVED_PLACE_CHANGED");
    expect(whereArgs(dbMock, "select")).toContain(USER_ID);

    dbMock.queueDelete([]);
    dbMock.queueSelect([]);
    expect((await remove(null)).statusCode).toBe(404);
  });
});

describe("GET /api/saved/labels", () => {
  it("returns only the caller's labels", async () => {
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000201",
        label: "home",
        icon: null,
        name: "Home",
        address: null,
        lat: 52,
        lng: 13,
        placeId: null,
      },
    ]);

    const res = await app.inject({ method: "GET", url: "/api/saved/labels" });

    expect(res.statusCode).toBe(200);
    expect(res.json().labels).toHaveLength(1);
    const where = whereArgs(dbMock, "select", 0);
    expect(where).toContain("labeled_place.user_id");
    expect(where).toContain(USER_ID);
  });
});

describe("PUT /api/saved/labels/:label", () => {
  it("creates a new label scoped to the caller when none exists", async () => {
    dbMock.queueSelect([]); // existing lookup returns nothing

    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/home",
      payload: { name: "Home", lat: 52.5, lng: 13.4 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().label).toBe("home");
    expect(dbMock.db.insert).toHaveBeenCalledTimes(1);
    const insertedValues = callArg(
      (
        itemAt(dbMock.db.insert.mock.results, 0).value as {
          values: { mock: { calls: unknown[][] } };
        }
      ).values,
      0,
      0,
    ) as { userId: string };
    expect(insertedValues.userId).toBe(USER_ID);
    // The existence lookup is scoped to the caller.
    const where = whereArgs(dbMock, "select", 0);
    expect(where).toContain("labeled_place.user_id");
    expect(where).toContain(USER_ID);
  });

  it("updates an existing label instead of inserting a duplicate", async () => {
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000201" }]); // existing label found

    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/home",
      payload: { name: "Home 2", lat: 1, lng: 2 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe("0193e4a0-0000-7000-8000-000000000201");
    expect(dbMock.db.update).toHaveBeenCalledTimes(1);
    expect(dbMock.db.insert).not.toHaveBeenCalled();
  });

  it("removes the replaced label inside the same transaction as the write", async () => {
    dbMock.queueSelect([]);

    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/gym",
      payload: { name: "Gym", lat: 1, lng: 2, replaces: "office" },
    });

    expect(res.statusCode).toBe(200);
    expect(dbMock.db.transaction).toHaveBeenCalledTimes(1);
    const removed = whereArgs(dbMock, "delete");
    expect(removed).toContain("labeled_place.user_id");
    expect(removed).toContain(USER_ID);
    expect(removed).toContain("office");
    expect(dbMock.db.insert).toHaveBeenCalledTimes(1);
  });

  it("keeps the label when it names itself as replaced", async () => {
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000201" }]);

    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/home",
      payload: { name: "Home", lat: 1, lng: 2, replaces: "home" },
    });

    expect(res.statusCode).toBe(200);
    // The replaced spelling is removed only from other rows: never the label itself.
    const removed = whereArgs(dbMock, "delete");
    expect(removed).toContain("labeled_place.id");
    expect(removed).toContain("0193e4a0-0000-7000-8000-000000000201");
    expect(dbMock.db.update).toHaveBeenCalledTimes(1);
  });
});

describe("label spelling", () => {
  it("stores Home and Work under their keys and matches any spelling of a label", async () => {
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000201" }]);
    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/%20Home%20",
      payload: { name: "Flat", lat: 1, lng: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().label).toBe("home");
    expect(whereArgs(dbMock, "select", 0)).toContain("lower(");
    const updated = callArg(
      (
        itemAt(dbMock.db.update.mock.results, 0).value as {
          set: { mock: { calls: unknown[][] } };
        }
      ).set,
      0,
      0,
    ) as { label: string };
    expect(updated.label).toBe("home");
  });

  it("updates the row a concurrent first write created instead of failing", async () => {
    dbMock.queueSelect([]); // first attempt: no row yet
    dbMock.db.insert.mockImplementationOnce(() =>
      makeQueryChain(Promise.reject(uniqueViolation("labeled_place_user_id_lower_label_key"))),
    );
    dbMock.queueSelect([{ id: "0193e4a0-0000-7000-8000-000000000202" }]); // retry finds it
    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/Gym",
      payload: { name: "Gym", lat: 1, lng: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: "0193e4a0-0000-7000-8000-000000000202", label: "Gym" });
    expect(dbMock.db.update).toHaveBeenCalledTimes(1);
  });

  it("refuses a blank label", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/saved/labels/%20%20",
      payload: { name: "Flat", lat: 1, lng: 2 },
    });
    expect(res.statusCode).toBe(400);
    expect(dbMock.db.transaction).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/saved/labels/:label", () => {
  it("deletes a label scoped by userId", async () => {
    dbMock.queueDelete([{ id: "0193e4a0-0000-7000-8000-000000000201" }]); // returning() rows

    const res = await app.inject({ method: "DELETE", url: "/api/saved/labels/home" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const where = whereArgs(dbMock, "delete");
    expect(where).toContain("labeled_place.user_id");
    expect(where).toContain(USER_ID);
  });

  it("404s when no userId-scoped label matched", async () => {
    dbMock.queueDelete([]); // nothing deleted for this user

    const res = await app.inject({ method: "DELETE", url: "/api/saved/labels/missing" });

    expect(res.statusCode).toBe(404);
  });
});

describe("GET /api/saved/check", () => {
  it("returns the list ids holding a placeId, scoped to the caller", async () => {
    dbMock.queueSelect([
      { listId: "0193e4a0-0000-7000-8000-000000000001" },
      { listId: "0193e4a0-0000-7000-8000-000000000002" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: `/api/saved/check?placeId=${encodeURIComponent("osm:node/1")}`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().listIds).toEqual([
      "0193e4a0-0000-7000-8000-000000000001",
      "0193e4a0-0000-7000-8000-000000000002",
    ]);
    const where = whereArgs(dbMock, "select", 0);
    expect(where).toContain("saved_list.user_id");
    expect(where).toContain(USER_ID);
  });

  it("400s when placeId is missing", async () => {
    const res = await app.inject({ method: "GET", url: "/api/saved/check" });
    expect(res.statusCode).toBe(400);
  });
});
