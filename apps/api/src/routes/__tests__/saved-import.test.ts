import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildTestApp } from "../../test/app";
import { mockRequireAuth } from "../../test/auth";
import { makeQueryChain } from "../../test/db";
import { savedImportLimit } from "../../utils/rate-limit";

const authMock = mockRequireAuth("user-1");
vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    {
      enabled: true,
      manifest: {
        dataSources: [
          { sourceId: "openstreetmap", commercialUse: "yes" },
          { sourceId: "geo", commercialUse: "yes" },
          { sourceId: "gtfs", dataUseClass: "restricted" },
          ...(state.restrictOverture ? [{ sourceId: "overture", dataUseClass: "restricted" }] : []),
        ],
      },
    },
  ],
}));
vi.mock("../../utils/require-auth", () => authMock);
const state = vi.hoisted(() => ({
  queue: [] as unknown[][],
  inserted: [] as { table: unknown; rows: unknown }[],
  transactions: 0,
  failInsert: false,
  restrictOverture: false,
}));
function chain(table?: unknown) {
  const rows = state.queue.shift() || [];
  const builder = makeQueryChain(rows);
  builder.values = (values: unknown) => {
    state.inserted.push({ table, rows: values });
    if (state.failInsert && table === "places") throw new Error("Insert failed");
    return builder;
  };
  return builder;
}
vi.mock("../../db/index", () => {
  const db = {
    select: () => chain(),
    insert: (table: unknown) => chain(table),
    update: () => chain(),
    transaction: async (fn: (tx: unknown) => unknown) => {
      state.transactions++;
      return fn(db);
    },
  };
  return { db };
});
vi.mock("../../db/schema", () => ({
  user: { id: "user.id" },
  savedList: { id: "id", userId: "userId", name: "name" },
  savedPlace: "places",
  labeledPlace: {},
}));
const LOCK: unknown[] = [];
let app: FastifyInstance;
const point = { name: "Cafe", lat: 52, lng: 13, note: "A note" };
beforeAll(async () => {
  const { savedRoute } = await import("../saved");
  app = await buildTestApp(savedRoute, { prefix: "/api" });
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  savedImportLimit.reset();
  state.queue = [];
  state.inserted = [];
  state.transactions = 0;
  state.failInsert = false;
  state.restrictOverture = false;
});
const request = (target: unknown, places: unknown[] = [point]) =>
  app.inject({ method: "POST", url: "/api/saved/lists/import", payload: { target, places } });
describe("saved list imports", () => {
  it("requires a session before starting a transaction", async () => {
    authMock.requireAuthHook.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );
    expect((await request({ listId: "0193e4a0-0000-7000-8000-000000000001" })).statusCode).toBe(
      401,
    );
    expect(state.transactions).toBe(0);
  });
  it("imports into an owned system list, skips near duplicates, and appends sort order", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "$favorites" }],
      [{ name: "Cafe", lat: 52.000009, lng: 13.000009, sortOrder: 8 }],
      [{ count: 10 }],
      [],
      [],
    );
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
      point,
      { ...point, name: "New" },
      { ...point, name: "New", lat: 52.000001 },
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      listId: "0193e4a0-0000-7000-8000-000000000001",
      name: "$favorites",
      imported: 1,
      skippedDuplicates: 2,
    });
    expect(state.transactions).toBe(1);
    expect(state.inserted[0]?.rows).toEqual([
      expect.objectContaining({
        name: "New",
        sortOrder: 9,
        placeId: null,
        listId: "0193e4a0-0000-7000-8000-000000000001",
      }),
    ]);
  });
  it("keeps an imported place's durable id and skips a place the list already holds by id", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [{ name: "Old name", lat: 1, lng: 1, placeId: "osm:node/1", sortOrder: 0 }],
      [{ count: 1 }],
      [],
      [],
    );
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
      { ...point, name: "Renamed", placeId: "osm:node/1" },
      {
        ...point,
        name: "Kept",
        placeId: "osm:node/2",
        fieldContributors: { name: [{ sourceId: "openstreetmap", name: "OpenStreetMap" }] },
      },
    ]);
    expect(response.json()).toMatchObject({ imported: 1, skippedDuplicates: 1 });
    expect(state.inserted[0]?.rows).toEqual([
      expect.objectContaining({ name: "Kept", placeId: "osm:node/2" }),
    ]);
  });
  it("refuses a session-local id as an imported place id", async () => {
    const response = await request({ name: "Trip" }, [{ ...point, placeId: "saved:abc" }]);
    expect(response.statusCode).toBe(400);
    expect(state.transactions).toBe(0);
  });
  const listId = "0193e4a0-0000-7000-8000-000000000001";
  const overture = "00000000-0000-4000-8000-000000000002";
  const importAndRead = async (input: object) => {
    state.queue.push(LOCK, [{ id: listId, name: "Trip" }], [], [{ count: 0 }], [], []);
    const response = await request({ listId }, [{ ...point, address: "Main Street", ...input }]);
    expect(response.json()).toMatchObject({ imported: 1 });
    const [stored] = state.inserted[0]?.rows as Record<string, unknown>[];
    const { fieldContributorsVersion: _, ...columns } = stored ?? {};
    state.queue.push(
      [{ id: listId }],
      [
        {
          ...columns,
          id: "0193e4a0-0000-7000-8000-000000000003",
          createdAt: "2026-10-01T00:00:00Z",
        },
      ],
    );
    const read = await app.inject({ method: "GET", url: `/api/saved/lists/${listId}/places` });
    expect(read.statusCode).toBe(200);
    return [stored, read.json().places[0]];
  };
  it.each([
    { placeId: "osm:node/1", ids: { overture } },
    { placeId: undefined, ids: { overture } },
    { placeId: undefined, ids: { osm: "node/1" } },
  ])("keeps uncredited file text independently of optional matching IDs %j", async (input) => {
    for (const row of await importAndRead(input)) {
      expect(row).toMatchObject({
        ...point,
        address: "Main Street",
        placeId: input.placeId ?? null,
      });
      expect(row.ids).toBeNull();
      expect(row.fieldContributors).toBeNull();
    }
  });
  it("uses a permitted alias without a primary for duplicate matching", async () => {
    state.queue.push(
      LOCK,
      [{ id: listId, name: "Trip" }],
      [{ ...point, placeId: "osm:node/1", sortOrder: 0 }],
      [{ count: 1 }],
    );
    const response = await request({ listId }, [
      { ...point, name: "Renamed", ids: { osm: "node/1" } },
    ]);
    expect(response.json()).toMatchObject({ imported: 0, skippedDuplicates: 1 });
    expect(state.inserted).toHaveLength(0);
  });
  it("keeps only independently credited fields beside an unavailable alias", async () => {
    const address = [{ sourceId: "geo", name: "Geocoder" }];
    const fieldContributors = {
      name: [...address, { sourceId: "overture", name: "Unavailable" }],
      address,
    };
    for (const row of await importAndRead({
      placeId: "osm:node/1",
      ids: { overture },
      fieldContributors,
    })) {
      expect(row).toMatchObject({
        name: "",
        address: "Main Street",
        placeId: "osm:node/1",
        ids: null,
      });
      expect(row.fieldContributors).toEqual({ address });
    }
  });
  it("still respects an explicit restriction on the alias source", async () => {
    state.restrictOverture = true;
    for (const row of await importAndRead({ placeId: "osm:node/1", ids: { overture } })) {
      expect(row).toMatchObject({ name: "", address: null, placeId: "osm:node/1", ids: null });
    }
  });
  it.each([
    { placeId: `overture:${overture}`, ids: { osm: "node/1" } },
    { placeId: "osm:node/1", ids: { gtfs: "stop123" } },
    { ids: { overture }, fieldContributors: { name: [{ sourceId: "gtfs", name: "Blocked" }] } },
  ])("never restores text refused by the primary, source or credits %j", async (input) => {
    for (const row of await importAndRead(input)) {
      expect(row).toMatchObject({ name: "", address: null, ids: null, note: "A note" });
    }
  });
  it("stores validated field captures without changing duplicate handling", async () => {
    const fieldContributors = { lat: [{ sourceId: "geo", name: "Geocoder" }], lng: [] };
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [],
      [],
      [],
      [],
    );
    expect(
      (
        await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
          { ...point, fieldContributors },
        ])
      ).statusCode,
    ).toBe(200);
    expect(state.inserted[0]?.rows).toEqual([expect.objectContaining({ fieldContributors })]);
  });
  it.each([{ phone: [] }, { lat: [{}] }, { lng: "bad" }])(
    "rejects an entire batch with invalid captures %j",
    async (fieldContributors) => {
      const response = await request({ name: "Trip" }, [point, { ...point, fieldContributors }]);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "Invalid fieldContributors" });
      expect(state.transactions).toBe(0);
      expect(state.inserted).toHaveLength(0);
    },
  );
  it("suffixes a colliding list name without exceeding 200 characters", async () => {
    state.queue.push(
      LOCK,
      [{ count: 3 }],
      [],
      [{ id: "0193e4a0-0000-7000-8000-000000000401" }],
      [],
      [],
      [],
      [],
    );
    const response = await request({ name: "a".repeat(200) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ name: `${"a".repeat(196)} (2)`, imported: 1 });
    expect(state.inserted).toHaveLength(3);
  });
  it.each([
    ["the same point", { lat: 52, lng: 13 }, { lat: 52, lng: 13 }, 0],
    [
      "a point in the neighbouring grid cell",
      { lat: 52.0000099, lng: 13 },
      { lat: 52.0000101, lng: 13 },
      0,
    ],
    ["a point two grid cells away", { lat: 52.0000099, lng: 13 }, { lat: 52.0000201, lng: 13 }, 1],
    ["a point exactly 1e-5 degrees away", { lat: 0.00001, lng: 13 }, { lat: 0, lng: 13 }, 0],
    // 52.00001 - 52 is a little more than 1e-5 in floating point.
    ["a point one fifth decimal away from 52", { lat: 52, lng: 13 }, { lat: 52.00001, lng: 13 }, 1],
    [
      "a point across the prime meridian",
      { lat: 52, lng: -0.000001 },
      { lat: 52, lng: 0.000001 },
      0,
    ],
    ["a point slightly more than 1e-5 east", { lat: 52, lng: 13 }, { lat: 52, lng: 13.000011 }, 1],
  ])("against a saved place, imports %s %d times", async (_case, saved, incoming, imported) => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [{ name: "Cafe", ...saved, sortOrder: 4 }],
      [{ count: 1 }],
      [],
      [],
    );
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
      { ...point, ...incoming },
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      listId: "0193e4a0-0000-7000-8000-000000000001",
      name: "Trip",
      imported,
      skippedDuplicates: 1 - imported,
    });
  });
  it("keeps a place with another name at the same point", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [{ name: "Cafe", lat: 52, lng: 13, sortOrder: 4 }],
      [{ count: 1 }],
      [],
      [],
    );
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
      { ...point, name: "Bakery" },
    ]);
    expect(response.json()).toMatchObject({ imported: 1, skippedDuplicates: 0 });
    expect(state.inserted[0]?.rows).toEqual([
      expect.objectContaining({ name: "Bakery", sortOrder: 5 }),
    ]);
  });
  it.each([
    ["a free name", "Trip", 0, "Trip"],
    ["surrounding spaces", "  Trip  ", 0, "Trip"],
    ["a name taken once", "Trip", 1, "Trip (2)"],
    ["a name taken twice", "Trip", 2, "Trip (3)"],
    ["a 200-character name", "a".repeat(200), 1, `${"a".repeat(196)} (2)`],
    // Shortening for the suffix would split the emoji; its lone first half is dropped.
    [
      "a name whose shortening splits an emoji",
      `${"a".repeat(195)}\u{1F600}`,
      1,
      `${"a".repeat(195)} (2)`,
    ],
  ])("names a new list from %s", async (_case, name, taken, expected) => {
    state.queue.push(
      LOCK,
      [{ count: 3 }],
      ...Array.from({ length: taken }, () => []),
      [{ id: "0193e4a0-0000-7000-8000-000000000401" }],
      [],
      [{ count: 0 }],
      [],
      [],
    );
    const response = await request({ name });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      listId: expect.any(String),
      name: expected,
      imported: 1,
      skippedDuplicates: 0,
    });
    const lists = state.inserted.filter((insert) => insert.table !== "places");
    expect(lists).toHaveLength(taken + 1);
    expect(lists.at(-1)?.rows).toMatchObject({ name: expected });
  });
  it("returns 404 for a missing or other user's list", async () => {
    expect((await request({ listId: "0193e4a0-0000-7000-8000-000000000f04" })).statusCode).toBe(
      404,
    );
    expect(state.inserted).toHaveLength(0);
  });
  it.each([{}, { listId: "a", name: "b" }, { name: "$favorites" }, { name: "" }, { name: "   " }])(
    "rejects an invalid target %j",
    async (target) => {
      expect((await request(target)).statusCode).toBe(400);
      expect(state.inserted).toHaveLength(0);
    },
  );
  it.each(
    [
      [],
      [{ ...point, lat: 91 }],
      [{ ...point, lng: -181 }],
      [{ ...point, name: "" }],
      [{ ...point, note: "a".repeat(2001) }],
      Array.from({ length: 2001 }, () => point),
    ].map((places) => ({ places })),
  )("rejects invalid place batches", async ({ places }) =>
    expect((await request({ name: "Trip" }, places)).statusCode).toBe(400),
  );
  it("accepts 2000 places with full notes beyond Fastify's default body limit", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [],
      [],
      [],
      [],
    );
    const places = Array.from({ length: 2000 }, (_, index) => ({
      ...point,
      name: `Place ${index}`,
      note: "a".repeat(2000),
    }));
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, places);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ imported: 2000, skippedDuplicates: 0 });
  });
  it("accepts 2000 realistic rows", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [],
      [],
      [],
      [],
    );
    const places = Array.from({ length: 2000 }, (_, index) => ({
      name: `Cafe ${index}`,
      address: `${index} Example Street, Berlin`,
      lat: 52 + index / 10_000,
      lng: 13 + index / 10_000,
      note: "Imported from a takeout file.",
    }));
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, places);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ imported: 2000, skippedDuplicates: 0 });
  });
  it("answers 413 to a body above 8 MiB", async () => {
    const response = await request({ name: "Trip" }, [
      { ...point, note: "a".repeat(9 * 1024 * 1024) },
    ]);
    expect(response.statusCode).toBe(413);
    expect(state.transactions).toBe(0);
  });
  it("does not report success when a transactional insert fails", async () => {
    state.queue.push(LOCK, [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }], [], []);
    state.failInsert = true;
    expect((await request({ listId: "0193e4a0-0000-7000-8000-000000000001" })).statusCode).toBe(
      500,
    );
  });
  it("refuses a new list once the account holds the list limit", async () => {
    state.queue.push(LOCK, [{ count: 500 }]);
    const response = await request({ name: "One too many" });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Accounts can have at most 500 saved lists",
      code: "SAVED_LIST_LIMIT",
    });
    expect(state.inserted).toHaveLength(0);
  });
  it("refuses a whole batch that would pass the place limit", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [],
      [{ count: 49_999 }],
    );
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
      point,
      { ...point, name: "Second" },
    ]);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "SAVED_PLACE_LIMIT" });
    expect(state.inserted).toHaveLength(0);
  });
  it("still imports a batch that exactly reaches the place limit", async () => {
    state.queue.push(
      LOCK,
      [{ id: "0193e4a0-0000-7000-8000-000000000001", name: "Trip" }],
      [],
      [{ count: 49_998 }],
      [],
      [],
    );
    const response = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" }, [
      point,
      { ...point, name: "Second" },
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ imported: 2 });
  });
  it("throttles one account's imports before validating or opening a transaction", async () => {
    for (let index = 0; index < 100; index++) {
      expect((await request({ name: "" })).statusCode).toBe(400);
    }
    const limited = await request({ listId: "0193e4a0-0000-7000-8000-000000000001" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("6");
    expect(limited.json()).toEqual({ error: "Too many requests", retryAfter: 6 });
    expect(state.transactions).toBe(0);
  });
});
