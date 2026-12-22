import { OSM_SEARCH_SCHEMA_VERSION } from "@openmapx/core/published-data";
import * as sdk from "@openmapx/core/saved-places-sdk";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../../../../packages/core/src/api/client";
import { savedJourney, savedPlace, shareLink, user } from "../../db/schema";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const sources = vi.hoisted(() => [
  { sourceId: "openstreetmap", dataUseClass: "attribution" },
  { sourceId: "gtfs", dataUseClass: "restricted" },
]);
vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    { id: "search-osm-aliases", enabled: true, manifest: { dataSources: sources } },
  ],
}));
const connection = vi.hoisted(() => ({
  userId: "owner",
  sql: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["sql"],
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
}));
vi.mock("../../db/index", () => ({
  get integrationSql() {
    return connection.sql;
  },
  get db() {
    return connection.db;
  },
}));
vi.mock("../../auth", () => ({
  auth: {
    api: {
      getSession: async () => (connection.userId ? { user: { id: connection.userId } } : null),
    },
  },
}));

describe.runIf(process.env.OPENMAPX_RUN_DATABASE_TESTS === "1")("saved journeys", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
  let app: FastifyInstance;
  const client = createApiClient({ baseUrl: "https://saved.example", credentials: "include" });
  const intent: sdk.JourneyIntent = {
    version: 2,
    mode: "cycling",
    waypoints: [
      {
        lat: 50,
        lng: 6,
        label: "Station",
        place: { placeId: "osm:node/9", routingEntrance: [6, 50] },
      },
      { lat: 51, lng: 7 },
    ],
    bikeSpeedKmh: 18,
  };
  const url = "/api/saved/journeys";
  beforeAll(async () => {
    fixture = await createMigratedPostgresFixture();
    connection.db = fixture.db;
    connection.sql = fixture.sql;
    await fixture.sql`CREATE SCHEMA osm_search`;
    await fixture.sql`CREATE TABLE osm_search.index_state (singleton int, status text, schema_version int)`;
    await fixture.sql`INSERT INTO osm_search.index_state VALUES (1,'ready',${OSM_SEARCH_SCHEMA_VERSION})`;
    await fixture.sql`CREATE TABLE osm_search.places (osm_type text, osm_id bigint, name text, geom geometry(Point,4326), tags jsonb)`;
    await fixture.sql`INSERT INTO osm_search.places VALUES ('node',9,'Station',ST_SetSRID(ST_MakePoint(6,50),4326),'{"entrance":"main"}'),('node',10,'Station',ST_SetSRID(ST_MakePoint(6.0001,50),4326),'{}')`;
    const { savedRoute } = await import("../saved");
    const { sharesRoute } = await import("../shares");
    app = await buildTestApp(
      async (server: FastifyInstance) => {
        await server.register(savedRoute);
        await server.register(sharesRoute);
      },
      { prefix: "/api" },
    );
    await fixture.db
      .insert(user)
      .values(["owner", "other"].map((id) => ({ id, name: id, email: `${id}@example.test` })));
    vi.stubGlobal("fetch", administrationSdkFetch(app));
  }, 120000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    await fixture?.stop();
  });

  it("authenticates before parsing and rejects invalid names, routes and oversized intents", async () => {
    connection.userId = "";
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(401);
    connection.userId = "owner";
    for (const payload of [
      { name: " ", intent },
      { name: "x".repeat(201), intent },
      { name: "x", intent: { ...intent, geometry: [] } },
      {
        name: "x",
        intent: {
          ...intent,
          waypoints: Array(10).fill({
            ...intent.waypoints[0],
            label: "駅".repeat(200),
            place: { placeId: `custom:${"駅".repeat(193)}` },
          }),
        },
      },
    ]) {
      expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(400);
    }
  });

  it("projectsRestrictedSecondaryIdentity before storing a trip, even with an explicit title", async () => {
    const mixed = {
      ...intent,
      waypoints: [
        {
          lat: 50,
          lng: 6,
          label: "Provider name",
          place: { placeId: "osm:node/9", ids: { gtfs: "stop123" }, routingEntrance: [9, 55] },
        },
        { lat: 51, lng: 7, label: "Link label" },
      ],
    };
    expect(
      (await app.inject({ method: "POST", url, payload: { name: "Meet here", intent: mixed } }))
        .statusCode,
    ).toBe(200);
    const [storedTrip] = await fixture.db
      .select()
      .from(savedJourney)
      .where(eq(savedJourney.userId, "owner"));
    expect(storedTrip?.name).toBe("Meet here");
    const storedStop = storedTrip?.intent.waypoints[0];
    expect(storedStop?.label).toBeUndefined();
    expect(storedStop).toEqual({ lat: 50, lng: 6, place: { placeId: "osm:node/9" } });
    expect(storedTrip?.intent.waypoints[1]).toEqual({ lat: 51, lng: 7 });
    await fixture.db.delete(savedJourney).where(eq(savedJourney.userId, "owner"));
  });

  it("accounts for unavailable records and only deletes a matching state for the current owner", async () => {
    await fixture.sql`INSERT INTO saved_journey (user_id,name,intent) SELECT 'owner','Readable',${JSON.stringify(intent)}::jsonb FROM generate_series(1,499)`;
    const [opaque] = await fixture.sql<
      { id: string }[]
    >`INSERT INTO saved_journey(user_id,name,intent) VALUES ('owner','Private','{"version":3,"content":"future"}') RETURNING id`;
    const id = opaque?.id;
    const listed = await app.inject({ method: "GET", url });
    expect(listed.json().journeys).toHaveLength(499);
    expect(listed.json().unavailable).toEqual([{ id, state: "unsupported" }]);
    expect(listed.json().totalCount).toBe(500);
    expect(listed.body).not.toMatch(/Private|future/);
    const create = () => app.inject({ method: "POST", url, payload: { name: "Last", intent } });
    const limit = await create();
    expect(limit.statusCode).toBe(409);
    expect(limit.json().code).toBe("SAVED_JOURNEY_LIMIT");
    const remove = (suffix = "") => app.inject({ method: "DELETE", url: `${url}/${id}${suffix}` });
    const rename = () =>
      app.inject({ method: "PATCH", url: `${url}/${id}`, payload: { name: "Overwrite" } });
    connection.userId = "other";
    expect((await remove("/unavailable/unsupported")).statusCode).toBe(404);
    expect((await rename()).statusCode).toBe(404);
    connection.userId = "owner";
    expect((await rename()).statusCode).toBe(409);
    expect((await remove()).statusCode).toBe(409);
    const { streamOpenMapxRegistrationRecords } = await import("../../privacy/openmapx-collectors");
    const records = [];
    for await (const row of streamOpenMapxRegistrationRecords("saved-journeys", {
      userId: "owner",
      database: fixture.db,
      cutoffAt: new Date(Date.now() + 60000),
    }))
      records.push(row.data);
    expect(records).toContainEqual(
      expect.objectContaining({ id, name: "Private", intent: { version: 3, content: "future" } }),
    );
    await fixture.sql`UPDATE saved_journey SET intent = ${JSON.stringify(intent)}::jsonb WHERE id=${id ?? ""}`;
    expect((await remove("/unavailable/unsupported")).statusCode).toBe(409);
    expect((await app.inject({ method: "GET", url })).json().journeys).toHaveLength(500);
    await fixture.sql`UPDATE saved_journey SET intent='{"version":2}' WHERE id=${id ?? ""}`;
    expect((await app.inject({ method: "GET", url })).json().unavailable).toEqual([
      { id, state: "unreadable" },
    ]);
    expect((await remove("/unavailable/unsupported")).statusCode).toBe(409);
    expect((await remove("/unavailable/unreadable")).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url })).json().totalCount).toBe(499);
    expect((await create()).statusCode).toBe(200);
    expect((await create()).statusCode).toBe(409);
    await fixture.db.delete(savedJourney).where(eq(savedJourney.userId, "owner"));
  });

  it("checks index identity and geometry and rechecks on read and export without rewriting raw data", async () => {
    const branch = {
      ...intent,
      waypoints: [
        {
          lat: 50,
          lng: 6,
          label: "Station",
          place: { placeId: "osm:node/9", routingEntrance: [6.0001, 50] },
        },
        { lat: 50, lng: 6.0001, label: "Station", place: { placeId: "osm:node/9" } },
        { lat: 50, lng: 6, label: "Private draft", place: { placeId: "osm:node/9" } },
      ],
    };
    expect(
      (await app.inject({ method: "POST", url, payload: { name: "My trip", intent: branch } }))
        .statusCode,
    ).toBe(200);
    const raw = async () =>
      (await fixture.db.select().from(savedJourney).where(eq(savedJourney.userId, "owner")))[0];
    const stored = await raw();
    expect(stored?.intent.waypoints).toEqual([
      { lat: 50, lng: 6, label: "Station", place: { placeId: "osm:node/9" } },
      { lat: 50, lng: 6.0001, place: { placeId: "osm:node/9" } },
      { lat: 50, lng: 6, place: { placeId: "osm:node/9" } },
    ]);
    const removed = sources.splice(0, 1);
    try {
      const listed = await app.inject({ method: "GET", url });
      expect(listed.statusCode).toBe(200);
      expect(listed.body).not.toContain("Station");
      const { streamOpenMapxRegistrationRecords } = await import(
        "../../privacy/openmapx-collectors"
      );
      const exported = [];
      for await (const row of streamOpenMapxRegistrationRecords("saved-journeys", {
        userId: "owner",
        database: fixture.db,
        cutoffAt: new Date(Date.now() + 60000),
      }))
        exported.push(row.data);
      expect(JSON.stringify(exported)).not.toContain("Station");
      expect(await raw()).toEqual(stored);
    } finally {
      sources.unshift(...removed);
      await fixture.db.delete(savedJourney).where(eq(savedJourney.userId, "owner"));
    }
  });

  it("rechecks imported places, public snapshots, live lists and exports when a source is removed", async () => {
    const source = { sourceId: "openstreetmap", name: "OpenStreetMap" };
    const { listId } = (
      await app.inject({
        method: "POST",
        url: "/api/saved/lists/import",
        payload: {
          target: { name: "Stops" },
          places: [
            {
              lat: 50,
              lng: 6,
              name: "Station",
              note: "My note",
              address: "Do not keep",
              placeId: "osm:node/9",
              fieldContributors: {
                name: [source],
                address: [source, { sourceId: "gtfs", name: "Restricted" }],
              },
            },
          ],
        },
      })
    ).json();
    const [stored] = await fixture.db
      .select()
      .from(savedPlace)
      .where(eq(savedPlace.listId, listId));
    expect(stored).toMatchObject({
      name: "Station",
      address: null,
      note: "My note",
      fieldContributors: { name: [source] },
    });
    const links = [];
    for (const payload of [
      { targetType: "list", targetId: listId, mode: "live" },
      { targetType: "list", targetId: listId, mode: "snapshot" },
      { targetType: "route", route: intent },
    ]) {
      const response = await app.inject({ method: "POST", url: "/api/shares", payload });
      expect(response.statusCode).toBe(201);
      const resolve = () =>
        app.inject({ method: "GET", url: `/api/shares/resolve/${response.json().token}` });
      const publicResult = await resolve();
      expect(publicResult.statusCode).toBe(200);
      expect(publicResult.body).toContain("Station");
      expect(publicResult.body).not.toMatch(/My note|Do not keep|Restricted/);
      links.push(resolve);
    }
    const shares = await fixture.db.select().from(shareLink).where(eq(shareLink.userId, "owner"));
    expect(JSON.stringify(shares)).not.toMatch(/My note|Do not keep|Restricted/);
    const geo = () =>
      app.inject({ method: "GET", url: `/api/saved/lists/${listId}/export?format=geojson` });
    expect((await geo()).body).toContain("Station");
    const removed = sources.splice(0, 1);
    try {
      for (const resolve of links) {
        const result = await resolve();
        expect(result.statusCode).toBe(200);
        expect(result.body).not.toMatch(/Station|My note|osm:node/);
      }
      const result = await geo();
      expect(result.body).toContain("My note");
      expect(result.body).not.toMatch(/Station|osm:node/);
      const { streamOpenMapxRegistrationRecords } = await import(
        "../../privacy/openmapx-collectors"
      );
      for (const kind of ["saved-places", "share-links"]) {
        const records = [];
        for await (const row of streamOpenMapxRegistrationRecords(kind, {
          userId: "owner",
          database: fixture.db,
          cutoffAt: new Date(Date.now() + 60000),
        }))
          records.push(row.data);
        expect(records.length).toBeGreaterThan(0);
        expect(JSON.stringify(records)).not.toMatch(/Station|osm:node/);
      }
      expect(
        (await fixture.db.select().from(savedPlace).where(eq(savedPlace.listId, listId)))[0],
      ).toEqual(stored);
    } finally {
      sources.unshift(...removed);
    }
  });

  it("serializes concurrent saves at the account limit", async () => {
    connection.userId = "owner";
    await fixture.db
      .insert(savedJourney)
      .values(Array.from({ length: 499 }, () => ({ userId: "owner", name: "Ride", intent })));
    const save = () => app.inject({ method: "POST", url, payload: { name: "Last", intent } });
    const responses = await Promise.all([save(), save()]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    await fixture.db.delete(savedJourney).where(eq(savedJourney.userId, "owner"));
  });

  it("round trips private inputs, isolates writes, exports and cascades with the owner", async () => {
    connection.userId = "owner";
    const create = () =>
      sdk.createSavedJourney({ name: "Ride", intent }, { client }).then(sdk.unwrapSavedResponse);
    await create();
    const res = await sdk.listSavedJourneys({ client });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { journeys } = sdk.unwrapSavedResponse(res);
    expect(journeys).toEqual([
      {
        id: expect.any(String),
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        name: "Ride",
        intent,
      },
    ]);
    const id = journeys[0]?.id ?? "";
    connection.userId = "other";
    expect(sdk.unwrapSavedResponse(await sdk.listSavedJourneys({ client })).journeys).toEqual([]);
    expect((await sdk.renameSavedJourney(id, { name: "Other" }, { client })).status).toBe(404);
    expect((await sdk.deleteSavedJourney(id, { client })).status).toBe(404);
    await create();
    connection.userId = "owner";
    expect((await sdk.renameSavedJourney(id, { name: "Weekend" }, { client })).status).toBe(200);
    const { streamOpenMapxRegistrationRecords } = await import("../../privacy/openmapx-collectors");
    const records = [];
    for await (const row of streamOpenMapxRegistrationRecords("saved-journeys", {
      userId: "owner",
      database: fixture.db,
      cutoffAt: new Date(Date.now() + 60000),
    }))
      records.push(row);
    expect(records).toEqual([
      expect.objectContaining({
        portable: true,
        data: expect.objectContaining({ name: "Weekend", intent }),
      }),
    ]);
    expect((await sdk.deleteSavedJourney(id, { client })).status).toBe(200);
    expect((await sdk.deleteSavedJourney(id, { client })).status).toBe(404);
    await create();
    await fixture.db.delete(user).where(eq(user.id, "owner"));
    expect(await fixture.db.select({ userId: savedJourney.userId }).from(savedJourney)).toEqual([
      { userId: "other" },
    ]);
  });
});
