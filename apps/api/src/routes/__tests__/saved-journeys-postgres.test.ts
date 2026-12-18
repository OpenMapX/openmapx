import * as sdk from "@openmapx/core/saved-places-sdk";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../../../../packages/core/src/api/client";
import { savedJourney, user } from "../../db/schema";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const connection = vi.hoisted(() => ({
  userId: "owner",
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
}));
vi.mock("../../db/index", () => ({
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
        label: "My home",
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
    const { savedRoute } = await import("../saved");
    app = await buildTestApp(savedRoute, { prefix: "/api" });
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
