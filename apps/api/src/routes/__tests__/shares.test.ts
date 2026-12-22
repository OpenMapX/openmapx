import { createHash } from "node:crypto";
import { itemAt } from "@openmapx/core/item-at";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp } from "../../test/app.js";
import { mockRequireAuth } from "../../test/auth.js";
import { createDbMock, orderByArgs } from "../../test/db.js";
import { callArg } from "../../test/mock-calls";

vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    {
      enabled: true,
      manifest: {
        dataSources: [
          { sourceId: "limited", dataUseClass: "restricted" },
          { sourceId: "gtfs", dataUseClass: "restricted" },
          { sourceId: "openstreetmap", dataUseClass: "attribution" },
        ],
      },
    },
  ],
}));

const USER_ID = "user-1";
const authMock = mockRequireAuth(USER_ID);
vi.mock("../../utils/require-auth.js", () => authMock);

let dbMock = createDbMock();
vi.mock("../../db/index.js", () => ({
  get db() {
    return dbMock.db;
  },
}));

const LIST_ROW = {
  id: "0193e4a0-0000-7000-8000-000000000001",
  userId: USER_ID,
  name: "Trip",
  icon: null,
  isPrivate: true,
  sortOrder: 0,
  createdAt: new Date("2026-08-30T10:00:00Z"),
  updatedAt: new Date("2026-08-30T10:00:00Z"),
};
const PLACE_ROW = {
  id: "0193e4a0-0000-7000-8000-000000000101",
  listId: "0193e4a0-0000-7000-8000-000000000001",
  name: "Cafe",
  address: "Street 1",
  lat: 52.5,
  lng: 13.4,
  placeId: "osm:node/123",
  note: "good",
  fieldContributors: {
    name: [{ sourceId: "openstreetmap", name: "OSM" }],
    address: [{ sourceId: "openstreetmap", name: "OSM" }],
  },
  sortOrder: 0,
  createdAt: new Date(),
};
const ROUTE_PAYLOAD = {
  version: 2,
  waypoints: [
    { lat: 52.52, lng: 13.405, label: "Berlin" },
    { lat: 53.55, lng: 9.99, label: "Hamburg" },
  ],
  mode: "driving",
};

const timedDrive = {
  ...ROUTE_PAYLOAD,
  timeMode: "depart",
  tripTime: "2026-12-19T09:00",
};
const transitRoute = {
  version: 2,
  mode: "transit",
  timeMode: "arrive",
  tripTime: "2026-12-19T13:00:00.000Z",
  waypoints: [
    ROUTE_PAYLOAD.waypoints[0],
    {
      ...ROUTE_PAYLOAD.waypoints[1],
      place: { placeId: "osm:node/9", ids: { osm: "node/9" }, routingEntrance: [10, 53] },
    },
  ],
};
function projectedRoute(route: typeof timedDrive | typeof transitRoute | typeof ROUTE_PAYLOAD) {
  return {
    ...route,
    waypoints: [
      { lat: 52.52, lng: 13.405 },
      {
        lat: 53.55,
        lng: 9.99,
        ...(route.mode === "transit" && {
          place: { placeId: "osm:node/9", ids: { osm: "node/9" } },
        }),
      },
    ],
  };
}
let app: FastifyInstance;

beforeAll(async () => {
  const { sharesRoute, resetShareRateLimitsForTests } = await import("../shares.js");
  resetShareRateLimitsForTests();
  app = await buildTestApp(sharesRoute, { prefix: "/api" });
});

afterAll(async () => {
  await app?.close();
});

beforeEach(async () => {
  const { resetShareRateLimitsForTests } = await import("../shares.js");
  resetShareRateLimitsForTests();
  vi.clearAllMocks();
  dbMock = createDbMock();
});

function insertedRow(): Record<string, unknown> {
  const chain = itemAt(dbMock.db.insert.mock.results, 0).value as {
    values: { mock: { calls: unknown[][] } };
  };
  return callArg(chain.values, 0, 0) as Record<string, unknown>;
}

describe("POST /api/shares", () => {
  it("mints a live list share and returns the token exactly once", async () => {
    dbMock.queueSelect([{ id: USER_ID }]); // account lock
    dbMock.queueSelect([{ count: 0 }]); // per-user cap
    dbMock.queueSelect([LIST_ROW]); // ownership check
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: {
        targetType: "list",
        targetId: "0193e4a0-0000-7000-8000-000000000001",
        mode: "live",
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.share).toMatchObject({
      targetType: "list",
      targetId: "0193e4a0-0000-7000-8000-000000000001",
      mode: "live",
      label: "Trip",
      expiresAt: null,
    });
    const row = insertedRow();
    expect(row.tokenHash).toBe(createHash("sha256").update(body.token, "utf8").digest("base64url"));
    expect(JSON.stringify(row)).not.toContain(body.token);
    expect(row.snapshot).toBeNull();
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  it("mints a snapshot list share with the frozen public projection", async () => {
    dbMock.queueSelect([{ id: USER_ID }]); // account lock
    dbMock.queueSelect([{ count: 0 }]);
    dbMock.queueSelect([LIST_ROW]);
    dbMock.queueSelect([PLACE_ROW]); // snapshot source places
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: {
        targetType: "list",
        targetId: "0193e4a0-0000-7000-8000-000000000001",
        mode: "snapshot",
        expiresInDays: 7,
      },
    });
    expect(res.statusCode).toBe(201);
    const row = insertedRow();
    expect(row.snapshot).toEqual({
      name: "Trip",
      icon: null,
      places: [
        {
          name: "Cafe",
          address: "Street 1",
          lat: 52.5,
          lng: 13.4,
          placeId: "osm:node/123",
          fieldContributors: PLACE_ROW.fieldContributors,
        },
      ],
    });
    expect(JSON.stringify(row.snapshot)).not.toMatch(
      /0193e4a0-0000-7000-8000-000000000101|0193e4a0-0000-7000-8000-000000000001|user-1/,
    );
    const { PLACE_ORDER } = await import("../saved.js");
    const order = orderByArgs(dbMock, "select", 3);
    expect(order).toHaveLength(PLACE_ORDER.length);
    order.forEach((column, index) => {
      expect(column).toBe(PLACE_ORDER[index]);
    });
    expect(row.expiresAt).toBeInstanceOf(Date);
  });

  it.each([timedDrive, transitRoute])("freezes v2 $mode intent with timing", async (route) => {
    dbMock.queueSelect([{ id: USER_ID }]);
    dbMock.queueSelect([{ count: 0 }]);
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: { targetType: "route", route },
    });
    expect(res.statusCode).toBe(201);
    expect(insertedRow().snapshot).toEqual(projectedRoute(route));
  });
  it("drops a restricted secondary identity before deriving the owner label and freezing the snapshot", async () => {
    dbMock.queueSelect([{ id: USER_ID }]);
    dbMock.queueSelect([{ count: 0 }]);
    const route = {
      ...ROUTE_PAYLOAD,
      waypoints: [
        {
          lat: 50,
          lng: 6,
          label: "Provider name",
          place: { placeId: "osm:node/9", ids: { gtfs: "stop123" }, routingEntrance: [7, 55] },
        },
        { lat: 51, lng: 7, label: "Private draft" },
      ],
    };
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: { targetType: "route", route },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.stringify(insertedRow())).not.toMatch(
      /Provider name|stop123|Private draft|routingEntrance/,
    );
    expect(res.json().share.label).toBe("50.0000, 6.0000 → 51.0000, 7.0000");
  });
  it("applies the saved-place restrictions before freezing public route labels and aliases", async () => {
    dbMock.queueSelect([{ id: USER_ID }]);
    dbMock.queueSelect([{ count: 0 }]);
    const route = {
      ...transitRoute,
      waypoints: [
        ROUTE_PAYLOAD.waypoints[0],
        {
          lat: 53,
          lng: 10,
          label: "Restricted name",
          place: { placeId: "limited:9", ids: { wikidata: "Q42" } },
        },
      ],
    };
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: { targetType: "route", route },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.stringify(insertedRow())).not.toMatch(/Restricted name|Q42/);
    expect(insertedRow().snapshot).toMatchObject({
      waypoints: [expect.anything(), { lat: 53, lng: 10 }],
    });
    expect(JSON.stringify(insertedRow())).not.toContain("limited:9");
  });
  it("mints a route share with a derived label", async () => {
    dbMock.queueSelect([{ id: USER_ID }]); // account lock
    dbMock.queueSelect([{ count: 0 }]);
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: { targetType: "route", route: ROUTE_PAYLOAD },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().share.label).toBe("52.5200, 13.4050 → 53.5500, 9.9900");
    expect(insertedRow().targetId).toBeNull();
  });

  it("404s for a list the caller does not own", async () => {
    dbMock.queueSelect([{ id: USER_ID }]); // account lock
    dbMock.queueSelect([{ count: 0 }]);
    dbMock.queueSelect([]); // ownership check finds nothing
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: {
        targetType: "list",
        targetId: "0193e4a0-0000-7000-8000-000000000f07",
        mode: "live",
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "List not found" });
  });

  it("400s a list mint without targetId/mode and a route mint without payload", async () => {
    const cases = [
      { targetType: "list" },
      { targetType: "list", targetId: "0193e4a0-0000-7000-8000-000000000001" },
      { targetType: "route" },
      { targetType: "route", route: { ...ROUTE_PAYLOAD, version: undefined } },
      { targetType: "route", route: { ...ROUTE_PAYLOAD, version: 1 } },
    ];
    for (const payload of cases) {
      const res = await app.inject({ method: "POST", url: "/api/shares", payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it("409s over the per-user cap", async () => {
    dbMock.queueSelect([{ id: USER_ID }]); // account lock
    dbMock.queueSelect([{ count: 100 }]);
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: { targetType: "route", route: ROUTE_PAYLOAD },
    });
    expect(res.statusCode).toBe(409);
  });

  it("401s when unauthenticated", async () => {
    const { httpError } = await import("@openmapx/integration-framework");
    authMock.requireAuthHook.mockRejectedValueOnce(httpError(401, "Authentication required"));
    const res = await app.inject({
      method: "POST",
      url: "/api/shares",
      payload: { targetType: "route", route: ROUTE_PAYLOAD },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /api/shares", () => {
  it("lists the owner's shares without hashes or snapshots", async () => {
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000701",
        userId: USER_ID,
        tokenHash: "HASH",
        targetType: "list",
        targetId: "0193e4a0-0000-7000-8000-000000000001",
        mode: "live",
        label: "Trip",
        snapshot: null,
        createdAt: new Date("2026-08-30T10:00:00Z"),
        updatedAt: new Date("2026-08-30T10:00:00Z"),
        expiresAt: null,
      },
    ]);
    const res = await app.inject({ method: "GET", url: "/api/shares" });
    expect(res.statusCode).toBe(200);
    expect(res.json().shares).toHaveLength(1);
    expect(res.payload).not.toMatch(/HASH|tokenHash|snapshot|user-1/);
  });

  it("requests only the owner columns, never the token hash or frozen snapshot", async () => {
    dbMock.queueSelect([]);
    const res = await app.inject({ method: "GET", url: "/api/shares" });
    expect(res.statusCode).toBe(200);
    const projection = callArg(dbMock.db.select, 0, 0) as Record<string, unknown>;
    expect(Object.keys(projection).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "id",
      "label",
      "mode",
      "targetId",
      "targetType",
      "updatedAt",
    ]);
  });
});

describe("POST /api/shares/:id/rotate", () => {
  it("returns a fresh token and updates only the caller's row", async () => {
    dbMock.queueUpdate([{ id: "0193e4a0-0000-7000-8000-000000000701" }]);
    const res = await app.inject({
      method: "POST",
      url: "/api/shares/0193e4a0-0000-7000-8000-000000000701/rotate",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it("404s when the row is not owned", async () => {
    dbMock.queueUpdate([]);
    const res = await app.inject({
      method: "POST",
      url: "/api/shares/0193e4a0-0000-7000-8000-000000000f08/rotate",
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("DELETE /api/shares/:id", () => {
  it("hard-deletes and confirms", async () => {
    dbMock.queueDelete([{ id: "0193e4a0-0000-7000-8000-000000000701" }]);
    const res = await app.inject({
      method: "DELETE",
      url: "/api/shares/0193e4a0-0000-7000-8000-000000000701",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });
  it("404s when the row is not owned", async () => {
    dbMock.queueDelete([]);
    const res = await app.inject({
      method: "DELETE",
      url: "/api/shares/0193e4a0-0000-7000-8000-000000000f08",
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /api/shares/resolve/:token (public)", () => {
  const VALID_TOKEN = "A".repeat(43);
  const NOW = Date.now();
  const baseRow = {
    id: "0193e4a0-0000-7000-8000-000000000701",
    userId: USER_ID,
    tokenHash: "irrelevant-the-query-matches",
    targetType: "list",
    targetId: "0193e4a0-0000-7000-8000-000000000001",
    mode: "live",
    label: "Trip",
    snapshot: null,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
    expiresAt: null,
  };

  it("says when a live list holds more places than a share shows", async () => {
    const { MAX_SNAPSHOT_PLACES } = await import("../../services/share-links.js");
    dbMock.queueSelect([baseRow]);
    dbMock.queueSelect([LIST_ROW]);
    dbMock.queueSelect(
      Array.from({ length: MAX_SNAPSHOT_PLACES + 1 }, (_, i) => ({ ...PLACE_ROW, name: `P${i}` })),
    );
    const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.places).toHaveLength(MAX_SNAPSHOT_PLACES);
    expect(body.placesTruncated).toBe(true);
  });

  it("resolves a live list share to the public projection only", async () => {
    dbMock.queueSelect([baseRow]); // share by hash
    dbMock.queueSelect([LIST_ROW]); // live list
    dbMock.queueSelect([PLACE_ROW]); // its places
    const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      type: "list",
      mode: "live",
      name: "Trip",
      icon: null,
      places: [
        {
          name: "Cafe",
          address: "Street 1",
          lat: 52.5,
          lng: 13.4,
          placeId: "osm:node/123",
          fieldContributors: PLACE_ROW.fieldContributors,
        },
      ],
    });
    expect(res.payload).not.toMatch(
      /user-1|0193e4a0-0000-7000-8000-000000000701|0193e4a0-0000-7000-8000-000000000001|0193e4a0-0000-7000-8000-000000000101|tokenHash/,
    );
    // Places read in the owner's order, ties included, and the cut-off keeps the same ones.
    const { PLACE_ORDER } = await import("../saved.js");
    const order = orderByArgs(dbMock, "select", 2);
    expect(order).toHaveLength(PLACE_ORDER.length);
    order.forEach((column, index) => {
      expect(column).toBe(PLACE_ORDER[index]);
    });
  });

  it("resolves a snapshot list share from the frozen payload", async () => {
    dbMock.queueSelect([
      {
        ...baseRow,
        mode: "snapshot",
        snapshot: { name: "Trip", icon: null, places: [] },
        snapshotVersion: 1,
      },
    ]);
    const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      type: "list",
      mode: "snapshot",
      name: "Trip",
      icon: null,
      places: [],
    });
  });

  it.each([ROUTE_PAYLOAD, timedDrive, transitRoute])(
    "resolves a $mode route share",
    async (route) => {
      dbMock.queueSelect([
        {
          ...baseRow,
          targetType: "route",
          targetId: null,
          mode: "snapshot",
          snapshot: route,
          snapshotVersion: 1,
        },
      ]);
      const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().type).toBe("route");
      expect(res.json().route).toEqual(projectedRoute(route));
    },
  );

  it("returns the same 404 for a malformed live target before querying saved lists", async () => {
    dbMock.queueSelect([{ ...baseRow, targetId: "not-a-uuid" }]);
    const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Share link not found" });
    expect(dbMock.db.select).toHaveBeenCalledTimes(1);
  });

  it("uniform 404: unknown token, expired share, deleted live list, corrupt snapshot", async () => {
    const cases: Array<() => void> = [
      () => dbMock.queueSelect([]),
      () =>
        dbMock.queueSelect([
          {
            ...baseRow,
            mode: "snapshot",
            targetType: "route",
            snapshotVersion: 1,
            snapshot: { ...ROUTE_PAYLOAD, version: undefined },
          },
        ]),
      () => dbMock.queueSelect([{ ...baseRow, expiresAt: new Date(NOW - 1000) }]),
      () => {
        dbMock.queueSelect([baseRow]);
        dbMock.queueSelect([]); // list gone
      },
      () => dbMock.queueSelect([{ ...baseRow, mode: "snapshot", snapshot: { bogus: true } }]),
    ];
    for (const queue of cases) {
      queue();
      const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Share link not found" });
    }
  });

  it("400s a token that fails the pattern before touching the database", async () => {
    const res = await app.inject({ method: "GET", url: "/api/shares/resolve/short" });
    expect(res.statusCode).toBe(400);
    expect(dbMock.db.select).not.toHaveBeenCalled();
  });

  it("429s past the resolve rate limit", async () => {
    for (let i = 0; i < 60; i += 1) {
      dbMock.queueSelect([]);
      await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
    }
    const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${VALID_TOKEN}` });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBeDefined();
  });
});

describe("sharing wire contracts", () => {
  it("treats malformed public snapshot coordinates as uniformly gone", async () => {
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000701",
        userId: USER_ID,
        targetType: "list",
        mode: "snapshot",
        targetId: "0193e4a0-0000-7000-8000-000000000001",
        expiresAt: null,
        snapshot: { name: "Trip", icon: null, places: [{ name: "Invalid", lat: 999, lng: 13 }] },
        snapshotVersion: 1,
      },
    ]);
    const response = await app.inject({
      method: "GET",
      url: `/api/shares/resolve/${"A".repeat(43)}`,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().message ?? response.json().error).toBe("Share link not found");
  });
  it("rejects an invalid owner projection before sending a successful reply", async () => {
    dbMock.queueSelect([
      {
        id: "0193e4a0-0000-7000-8000-000000000701",
        targetType: "internal-invalid-target",
        mode: "invalid-mode",
        targetId: null,
        label: "Trip",
        expiresAt: null,
        createdAt: new Date("2026-10-23T00:00:00Z"),
        updatedAt: new Date("2026-10-23T00:00:00Z"),
      },
    ]);
    const response = await app.inject({ method: "GET", url: "/api/shares" });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("internal-invalid-target");
  });
});

it("does not erase malformed captured attribution to publish a live share", async () => {
  dbMock.queueSelect([
    {
      id: "0193e4a0-0000-7000-8000-000000000702",
      userId: USER_ID,
      targetType: "list",
      mode: "live",
      targetId: "0193e4a0-0000-7000-8000-000000000001",
      expiresAt: null,
    },
  ]);
  dbMock.queueSelect([LIST_ROW]);
  dbMock.queueSelect([{ ...PLACE_ROW, fieldContributors: { name: [{ sourceId: "provider" }] } }]);
  const res = await app.inject({ method: "GET", url: `/api/shares/resolve/${"A".repeat(43)}` });
  expect(res.statusCode).toBe(404);
  expect(res.json()).toEqual({ error: "Share link not found" });
});
