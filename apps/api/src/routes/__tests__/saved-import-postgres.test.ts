import * as sdk from "@openmapx/core/saved-places-sdk";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../../../../packages/core/src/api/client";
import { labeledPlace, savedList, savedPlace, user } from "../../db/schema";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    {
      enabled: true,
      manifest: {
        dataSources: [
          { sourceId: "blocked", dataUseClass: "restricted" },
          { sourceId: "gtfs", dataUseClass: "restricted" },
          { sourceId: "private", redistribution: { sourceData: "no" } },
          { sourceId: "osm", dataUseClass: "attribution" },
          { sourceId: "overture", commercialUse: "yes" },
          { sourceId: "geo", commercialUse: "yes" },
        ],
      },
    },
  ],
}));
const connection = vi.hoisted(() => ({
  userId: "import-user",
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
}));
vi.mock("../../db/index", () => ({
  get db() {
    return connection.db;
  },
}));
vi.mock("../../utils/require-auth", () => ({
  requireAuthHook: async () => {},
  getUserId: () => connection.userId,
}));

const BULK_LIST = "0193e4a0-0000-7000-8000-0000000000d1";
const OTHER_LIST = "0193e4a0-0000-7000-8000-0000000000d2";

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "saved imports in PostgreSQL",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
    let app: FastifyInstance;
    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      connection.db = fixture.db;
      const { savedRoute } = await import("../saved");
      app = await buildTestApp(savedRoute, { prefix: "/api" });
      await fixture.db
        .insert(user)
        .values({ id: "import-user", name: "Importer", email: "import@example.test" });
    }, 120_000);
    afterAll(async () => {
      try {
        await app?.close();
      } finally {
        await fixture?.stop();
      }
    });
    const fieldContributors = { lat: [{ sourceId: "geo", name: "Original geocoder" }], lng: [] };
    const point = { name: "Cafe", lat: 52, lng: 13, fieldContributors };
    const send = (target: unknown, places: object[] = [point]) =>
      app.inject({ method: "POST", url: "/api/saved/lists/import", payload: { target, places } });

    it("matches either durable ID, exports saved and labelled identities and erases them with their owner", async () => {
      const userId = "reference-owner";
      await fixture.db
        .insert(user)
        .values({ id: userId, name: "Owner", email: "owner@example.test" });
      connection.userId = userId;
      try {
        const ids = { osm: "node:7", overture: "00000000-0000-4000-8000-000000000007" };
        const restaurant = {
          ...point,
          placeId: "overture:00000000-0000-4000-8000-000000000007",
          ids,
          address: "Market 1",
          fieldContributors: {
            ...fieldContributors,
            name: [{ sourceId: "geo", name: "Geocoder" }],
            address: [{ sourceId: "geo", name: "Geocoder" }],
          },
        };
        const { listId } = (await send({ name: "Dinner" }, [restaurant])).json();
        const check = async (placeId: string, keys?: Record<string, string>) => {
          const query = new URLSearchParams({ placeId });
          if (keys) query.set("ids", JSON.stringify(keys));
          const response = await app.inject({ method: "GET", url: `/api/saved/check?${query}` });
          expect(response.statusCode).toBe(200);
          return response.json().listIds;
        };
        expect(await check("osm:node:7")).toEqual([listId]);
        expect(await check("osm:node:8")).toEqual([]);
        expect(
          (
            await send({ listId }, [{ ...point, name: "New name", placeId: "osm:node:7", lat: 53 }])
          ).json(),
        ).toMatchObject({ skippedDuplicates: 1 });
        const add = (payload: object) =>
          app.inject({ method: "POST", url: `/api/saved/lists/${listId}/places`, payload });
        const refs = { wikidata: "Q110716465", instagram: "shell" };
        const station = { ...point, name: "Shell", placeId: "osm:node:8", ids: refs };
        const results = await Promise.all([add(station), add(station)]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        expect(results.find((r) => r.statusCode === 409)?.json().code).toBe(
          "SAVED_PLACE_DUPLICATE",
        );
        expect((await add({ ...station, placeId: "osm:node/7" })).statusCode).toBe(409);
        expect(await check("osm:node/10", refs)).toEqual([]);
        expect(await check("wikidata:Q110716465")).toEqual([]);
        expect(
          (await send({ listId }, [{ ...station, placeId: "osm:node/10" }])).json().imported,
        ).toBe(1);
        expect(await check("osm:node/10", refs)).toEqual([listId]);
        expect(await check(`gers:${ids.overture}`)).toEqual([listId]);
        expect(
          await check("overture:00000000-0000-4000-8000-000000000008", { osm: "node:8" }),
        ).toEqual([listId]);
        expect(
          await check("overture:00000000-0000-4000-8000-000000000009", { osm: "node:9" }),
        ).toEqual([]);
        const places = (
          await app.inject({ method: "GET", url: `/api/saved/lists/${listId}/places` })
        ).json().places;
        expect(places).toContainEqual(expect.objectContaining(restaurant));
        const label = await app.inject({
          method: "PUT",
          url: "/api/saved/labels/Lunch",
          payload: restaurant,
        });
        expect(label.statusCode).toBe(200);
        expect(
          (await app.inject({ method: "GET", url: "/api/saved/labels" })).json().labels,
        ).toMatchObject([{ ...restaurant, label: "Lunch" }]);
        const { streamOpenMapxRegistrationRecords } = await import(
          "../../privacy/openmapx-collectors"
        );
        for (const kind of ["saved-places", "labeled-places"]) {
          const exported = [];
          for await (const row of streamOpenMapxRegistrationRecords(kind, {
            userId,
            cutoffAt: new Date(Date.now() + 60000),
            database: fixture.db,
          }))
            exported.push(row.data);
          expect(exported).toContainEqual(
            expect.objectContaining({ ids, placeId: restaurant.placeId }),
          );
        }
        await fixture.db.delete(user).where(eq(user.id, userId));
        expect(
          await fixture.db.select().from(savedPlace).where(eq(savedPlace.listId, listId)),
        ).toEqual([]);
        expect(
          await fixture.db.select().from(labeledPlace).where(eq(labeledPlace.userId, userId)),
        ).toEqual([]);
      } finally {
        connection.userId = "import-user";
      }
    });
    it("keeps coordinates, independent primary ID and personal annotations when a source forbids capture", async () => {
      const userId = "restricted-owner";
      await fixture.db
        .insert(user)
        .values({ id: userId, name: "Owner", email: "restricted@example.test" });
      connection.userId = userId;
      try {
        const restricted = {
          ...point,
          address: "High Street",
          placeId: "osm:node:42",
          ids: { osm: "node:42", overture: "00000000-0000-4000-8000-000000000001" },
          fieldContributors: { name: [{ sourceId: "blocked", name: "Provider" }] },
        };
        const { listId } = (
          await send({ name: "Trip" }, [{ ...restricted, note: "Dinner" }])
        ).json();
        const url = `/api/saved/lists/${listId}/places`;
        const result = await app.inject({
          method: "POST",
          url,
          payload: { ...restricted, placeId: "private:2" },
        });
        expect(result.json()).toMatchObject({ name: "", address: null, placeId: null });
        const ids = Object.fromEntries(
          [
            "gtfs",
            "nsr",
            "entur",
            "coops",
            "pegel",
            "ioc",
            "ca-iwls",
            "kartverket",
            "oa",
            "eva",
            "openseamap-harbour",
            "yelp",
            "tripadvisor",
            "instagram",
            "facebook",
            "wikidata",
          ].map((scheme) => [scheme, scheme === "wikidata" ? "Q1" : "123"]),
        );
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: { ...point, placeId: "private:3", ids },
            })
          ).statusCode,
        ).toBe(400);
        const secondary = await app.inject({
          method: "POST",
          url,
          payload: {
            ...point,
            placeId: "osm:node/9",
            address: "Provider address",
            ids: { gtfs: "stop123" },
            fieldContributors: undefined,
          },
        });
        expect(secondary.json()).toMatchObject({ name: "", address: null, placeId: "osm:node/9" });
        const patch = (payload: object) =>
          app.inject({ method: "PATCH", url: `/api/saved/places/${result.json().id}`, payload });
        expect((await patch({ name: "Restored" })).statusCode).toBe(400);
        expect((await patch({ address: "Restored" })).statusCode).toBe(400);
        expect((await patch({ note: "Mine" })).statusCode).toBe(200);
        const rows = (await app.inject({ method: "GET", url })).json().places;
        expect(rows).toHaveLength(3);
        for (const row of rows)
          expect(row).toMatchObject({
            lat: 52,
            lng: 13,
            name: "",
            address: null,
            ids: null,
            fieldContributors: null,
          });
        expect(rows).toContainEqual(
          expect.objectContaining({ note: "Dinner", placeId: "osm:node:42" }),
        );
        expect(
          (
            await app.inject({
              method: "PUT",
              url: "/api/saved/labels/Dinner",
              payload: restricted,
            })
          ).statusCode,
        ).toBe(200);
        expect(
          (await app.inject({ method: "GET", url: "/api/saved/labels" })).json().labels,
        ).toMatchObject([
          {
            label: "Dinner",
            placeId: "osm:node:42",
            name: "",
            address: null,
            ids: null,
            fieldContributors: null,
          },
        ]);
      } finally {
        connection.userId = "import-user";
      }
    });
    it("suffixes concurrent new-list imports and serializes duplicate membership", async () => {
      const responses = await Promise.all([send({ name: "Trip" }), send({ name: "Trip" })]);
      expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
      expect(responses.map((r) => r.json().name).sort()).toEqual(["Trip", "Trip (2)"]);
      const listId = responses[0].json().listId as string;
      const duplicate = await send({ listId }, [
        { ...point, lat: 52.000009 },
        { ...point, name: "Museum", lat: 53, lng: 14 },
        { ...point, name: "Museum", lat: 53, lng: 14 },
      ]);
      expect(duplicate.json()).toMatchObject({ imported: 1, skippedDuplicates: 2 });
      const more = await Promise.all([
        send({ listId }, [{ ...point, name: "Park", lat: 54, lng: 15 }]),
        send({ listId }, [{ ...point, name: "Park", lat: 54, lng: 15 }]),
      ]);
      expect(more.map((r) => r.json().imported).sort()).toEqual([0, 1]);
      const places = await fixture.db
        .select()
        .from(savedPlace)
        .where(eq(savedPlace.listId, listId))
        .orderBy(savedPlace.sortOrder);
      expect(places.map((p) => p.sortOrder)).toEqual([0, 1, 2]);
      expect(places.every((p) => p.placeId === null)).toBe(true);
      expect(places.map((p) => p.fieldContributors)).toEqual([
        fieldContributors,
        fieldContributors,
        fieldContributors,
      ]);
    });
    it("rolls back a newly created list if any place cannot be inserted", async () => {
      await fixture.sql`CREATE FUNCTION import_test_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.name = 'Reject' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END $$`;
      await fixture.sql`CREATE TRIGGER import_test_reject BEFORE INSERT ON saved_place FOR EACH ROW EXECUTE FUNCTION import_test_reject()`;
      expect(
        (await send({ name: "Rollback" }, [point, { ...point, name: "Reject" }])).statusCode,
      ).toBe(500);
      expect(
        await fixture.db.select().from(savedList).where(eq(savedList.name, "Rollback")),
      ).toHaveLength(0);
      expect(
        await fixture.db.select().from(savedPlace).where(eq(savedPlace.name, "Reject")),
      ).toHaveLength(0);
    });
    it("validates persisted read records, receipts, icon clearing, captured edits and downloads through the SDK", async () => {
      vi.stubGlobal("fetch", administrationSdkFetch(app));
      const client = createApiClient({
        baseUrl: "https://saved-db.example",
        credentials: "include",
      });
      try {
        const created = sdk.unwrapSavedResponse(
          await sdk.createSavedList({ name: "SDK persisted", icon: "star" }, { client }),
        );
        const id = created.id;
        expect(
          sdk.unwrapSavedResponse(await sdk.updateSavedList(id, { icon: null }, { client })),
        ).toEqual({ ok: true });
        const lists = sdk.unwrapSavedResponse(await sdk.listSavedLists({ client })).lists;
        expect(lists.find((list) => list.id === id)).toMatchObject({
          icon: null,
          placeCount: 0,
          createdAt: expect.stringMatching(/^\d{4}-/),
        });
        const added = sdk.unwrapSavedResponse(
          await sdk.createSavedPlace(id, { ...point, placeId: "osm:node:1" }, { client }),
        );
        expect(
          sdk.unwrapSavedResponse(await sdk.checkSavedPlace({ placeId: "osm:node:1" }, { client })),
        ).toEqual({ listIds: [id] });
        const places = sdk.unwrapSavedResponse(
          await sdk.listSavedListPlaces(id, { client }),
        ).places;
        expect(places).toEqual([
          expect.objectContaining({
            id: added.id,
            fieldContributors,
            sortOrder: 0,
            createdAt: expect.any(String),
          }),
        ]);
        expect(
          sdk.unwrapSavedResponse(await sdk.updateSavedPlace(added.id, { lat: 53 }, { client })),
        ).toEqual({ ok: true });
        const changed = sdk.unwrapSavedResponse(await sdk.listSavedListPlaces(id, { client }))
          .places[0];
        expect(changed?.fieldContributors).toEqual({ lat: [], lng: [] });
        const written = sdk.unwrapSavedResponse(
          await sdk.writeSavedLabel("SDK home", { ...point }, { client }),
        );
        const label = sdk
          .unwrapSavedResponse(await sdk.listSavedLabels({ client }))
          .labels.find((label) => label.id === written.id);
        expect(label).toMatchObject({ label: "SDK home", fieldContributors });
        expect(label).not.toHaveProperty("userId");
        const imported = sdk.unwrapSavedResponse(
          await sdk.importSavedPlaces(
            { target: { listId: id }, places: [point, point] },
            { client },
          ),
        );
        expect(imported).toMatchObject({ imported: 1, skippedDuplicates: 1 });
        for (const format of ["gpx", "geojson", "kml"] as const) {
          const blob = sdk.unwrapSavedResponse(
            await sdk.exportSavedList(id, { format }, { client }),
          );
          expect(await blob.text()).toContain("Cafe");
        }
        expect(sdk.unwrapSavedResponse(await sdk.deleteSavedLabel("SDK home", { client }))).toEqual(
          { ok: true },
        );
        expect(sdk.unwrapSavedResponse(await sdk.deleteSavedPlace(added.id, { client }))).toEqual({
          ok: true,
        });
        expect(sdk.unwrapSavedResponse(await sdk.deleteSavedList(id, { client }))).toEqual({
          ok: true,
        });
        expect(
          sdk.unwrapSavedResponse(await sdk.checkSavedPlace({ placeId: "osm:node:1" }, { client })),
        ).toEqual({ listIds: [] });
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it("finds a saved session-local place, which stores no id, by its coordinate id", async () => {
      const list = await app.inject({
        method: "POST",
        url: "/api/saved/lists",
        payload: { name: "Pins" },
      });
      const listId = list.json().id as string;
      const pin = { name: "Pin", lat: 48.1234568, lng: 11.5678904, placeId: null };
      await app.inject({ method: "POST", url: `/api/saved/lists/${listId}/places`, payload: pin });
      await app.inject({
        method: "POST",
        url: `/api/saved/lists/${listId}/places`,
        payload: { ...pin, lat: 48.1234581, placeId: "osm:node/9" },
      });
      const check = async (placeId: string) =>
        (
          await app.inject({
            method: "GET",
            url: `/api/saved/check?placeId=${encodeURIComponent(placeId)}`,
          })
        ).json();

      expect(await check("coordinate:48.123457,11.567890")).toEqual({ listIds: [listId] });
      // A row with an id is matched only by that id, even at the same position.
      expect(await check("osm:node/9")).toEqual({ listIds: [listId] });
      expect(await check("coordinate:48.123458,11.567890")).toEqual({ listIds: [] });
      const refused = await app.inject({
        method: "GET",
        url: `/api/saved/check?placeId=${encodeURIComponent("style-poi:42")}`,
      });
      expect(refused.statusCode).toBe(400);
    });

    it("moves a place to the end of another list with its note, id and credits", async () => {
      const from = (await send({ name: "Move from" })).json().listId as string;
      const target = { name: "Move to" };
      const pins = [1, 2].map((lat) => ({ name: `Pin ${lat}`, lat, lng: 13 }));
      const to = (await send(target, pins)).json().listId as string;
      const rows = (listId: string) =>
        fixture.db
          .select()
          .from(savedPlace)
          .where(eq(savedPlace.listId, listId))
          .orderBy(savedPlace.sortOrder);
      const move = (id: string, payload: object) =>
        app.inject({ method: "PATCH", url: `/api/saved/places/${id}`, payload });
      const [imported] = await rows(from);
      if (!imported) throw new Error("The place was not imported");
      expect((await move(imported.id, { note: "By the window" })).statusCode).toBe(200);
      const [place] = await rows(from);
      if (!place) throw new Error("The place is gone");

      expect((await move(place.id, { listId: to })).json()).toEqual({ ok: true });
      expect(await rows(from)).toEqual([]);
      const moved = await rows(to);
      expect(moved.map((row) => row.name)).toEqual(["Pin 1", "Pin 2", "Cafe"]);
      expect(place.note).toBe("By the window");
      expect(moved[2]).toEqual({
        ...place,
        listId: to,
        sortOrder: 2,
        updatedAt: moved[2]?.updatedAt,
      });

      // Moving it to the list it is in changes nothing, not even its position.
      expect((await move(place.id, { listId: to })).statusCode).toBe(200);
      expect(await rows(to)).toEqual(moved);

      // The other list has the same place again: both stay as they are.
      expect((await send({ listId: from })).statusCode).toBe(200);
      const refused = await move(place.id, { listId: from, note: "Lost" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: "SAVED_PLACE_DUPLICATE" });
      expect(await rows(to)).toEqual(moved);

      await fixture.db
        .insert(user)
        .values({ id: "move-stranger", name: "Stranger", email: "stranger@example.test" });
      const [foreign] = await fixture.db
        .insert(savedList)
        .values({ userId: "move-stranger", name: "Not mine" })
        .returning({ id: savedList.id });
      expect((await move(place.id, { listId: foreign?.id })).statusCode).toBe(404);
      expect(await rows(to)).toEqual(moved);
    });

    it("removes a place only from the list and with the note the person saw", async () => {
      const seen = (await send({ name: "Remove from" })).json().listId as string;
      const other = (await send({ name: "Moved to" }, [{ name: "Pin", lat: 1, lng: 13 }])).json()
        .listId as string;
      const read = () => fixture.db.select().from(savedPlace).where(eq(savedPlace.name, "Cafe"));
      const mine = async () => (await read()).find((row) => [seen, other].includes(row.listId));
      const id = (await mine())?.id;
      const remove = (listId: string, note: string | null) =>
        app.inject({
          method: "POST",
          url: `/api/saved/places/${id}/remove`,
          payload: { listId, note },
        });
      const update = (payload: object) =>
        app.inject({ method: "PATCH", url: `/api/saved/places/${id}`, payload });
      const refused = async (listId: string, note: string | null) => {
        const response = await remove(listId, note);
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: "SAVED_PLACE_CHANGED" });
        expect(await mine()).toBeDefined();
      };

      // Another tab adds a note, changes it, then moves the place.
      await update({ note: "By the window" });
      await refused(seen, null);
      await update({ note: "On the terrace" });
      await refused(seen, "By the window");
      await update({ listId: other });
      await refused(seen, "On the terrace");

      expect((await remove(other, "On the terrace")).json()).toEqual({ ok: true });
      expect(await mine()).toBeUndefined();
      expect((await remove(other, "On the terrace")).statusCode).toBe(404);

      // Neither is another account's place removed, nor is it said that it exists.
      await fixture.db
        .insert(user)
        .values({ id: "remove-stranger", name: "Stranger", email: "remove@example.test" });
      const [list] = await fixture.db
        .insert(savedList)
        .values({ userId: "remove-stranger", name: "Not mine" })
        .returning({ id: savedList.id });
      if (!list) throw new Error("The list was not created");
      const [foreign] = await fixture.db
        .insert(savedPlace)
        .values({ listId: list.id, name: "Theirs", lat: 1, lng: 1 })
        .returning({ id: savedPlace.id });
      const stranger = await app.inject({
        method: "POST",
        url: `/api/saved/places/${foreign?.id}/remove`,
        payload: { listId: list.id, note: null },
      });
      expect(stranger.statusCode).toBe(404);
    });

    it("answers 409 for duplicate list names on create and rename", async () => {
      const create = (name: string) =>
        app.inject({ method: "POST", url: "/api/saved/lists", payload: { name } });
      const first = await create("Duplicate fixture");
      expect(first.statusCode).toBe(200);
      const duplicate = await create("Duplicate fixture");
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json()).toEqual({
        error: "A list with this name already exists",
        code: "SAVED_LIST_NAME_TAKEN",
      });
      const second = await create("Duplicate fixture 2");
      const renamed = await app.inject({
        method: "PATCH",
        url: `/api/saved/lists/${second.json().id}`,
        payload: { name: "Duplicate fixture" },
      });
      expect(renamed.statusCode).toBe(409);
      expect(renamed.json()).toMatchObject({ code: "SAVED_LIST_NAME_TAKEN" });
    });
    it("admits only one of two concurrent list creations at the last free slot", async () => {
      await fixture.sql`DELETE FROM saved_list WHERE user_id = 'import-user'`;
      await fixture.sql`INSERT INTO saved_list (user_id, name) SELECT 'import-user', 'Cap ' || n FROM generate_series(1, 499) AS n`;
      const created = await Promise.all(
        ["Last A", "Last B"].map((name) =>
          app.inject({ method: "POST", url: "/api/saved/lists", payload: { name } }),
        ),
      );
      expect(created.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      expect(created.find((response) => response.statusCode === 409)?.json()).toMatchObject({
        code: "SAVED_LIST_LIMIT",
      });
      const refusedImport = await send({ name: "Beyond the limit" });
      expect(refusedImport.statusCode).toBe(409);
      const [listCount] = await fixture.sql<
        { count: number }[]
      >`SELECT count(*)::int AS count FROM saved_list WHERE user_id = 'import-user'`;
      expect(listCount?.count).toBe(500);
    });
    it("applies only one of two concurrent imports that together pass the place limit", async () => {
      await fixture.sql`DELETE FROM saved_list WHERE user_id = 'import-user'`;
      await fixture.sql`INSERT INTO saved_list (id, user_id, name) VALUES (${BULK_LIST}, 'import-user', 'Bulk')`;
      await fixture.sql`INSERT INTO saved_place (list_id, name, lat, lng) SELECT ${BULK_LIST}, 'Bulk ' || n, 10, 10 FROM generate_series(1, 49000) AS n`;
      const batch = (prefix: string) =>
        Array.from({ length: 600 }, (_, index) => ({
          name: `${prefix} ${index}`,
          lat: 40 + index / 1000,
          lng: 5,
        }));
      const imports = await Promise.all([
        send({ name: "Batch A" }, batch("A")),
        send({ name: "Batch B" }, batch("B")),
      ]);
      expect(imports.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      expect(imports.find((response) => response.statusCode === 409)?.json()).toMatchObject({
        code: "SAVED_PLACE_LIMIT",
      });
      const [placeCount] = await fixture.sql<
        { places: number }[]
      >`SELECT count(*)::int AS places FROM saved_place JOIN saved_list ON saved_list.id = saved_place.list_id WHERE saved_list.user_id = 'import-user'`;
      expect(placeCount?.places).toBe(49_600);
      // The refused batch's new list was rolled back with it.
      const lists = await fixture.sql<
        { name: string }[]
      >`SELECT name FROM saved_list WHERE user_id = 'import-user' AND name LIKE 'Batch %'`;
      expect(lists).toHaveLength(1);
      const single = await app.inject({
        method: "POST",
        url: `/api/saved/lists/${BULK_LIST}/places`,
        payload: { name: "Fits", lat: 1, lng: 1 },
      });
      expect(single.statusCode).toBe(200);
      await fixture.sql`INSERT INTO saved_place (list_id, name, lat, lng) SELECT ${BULK_LIST}, 'Fill ' || n, 11, 11 FROM generate_series(1, 399) AS n`;
      const full = await app.inject({
        method: "POST",
        url: `/api/saved/lists/${BULK_LIST}/places`,
        payload: { name: "Over", lat: 1, lng: 1 },
      });
      expect(full.statusCode).toBe(409);
      expect(full.json()).toMatchObject({ code: "SAVED_PLACE_LIMIT" });
      await fixture.sql`DELETE FROM saved_list WHERE user_id = 'import-user'`;
    });
    it("does not import into another account's list", async () => {
      await fixture.db
        .insert(user)
        .values({ id: "other-import-user", name: "Other", email: "other-import@example.test" });
      await fixture.db
        .insert(savedList)
        .values({ id: OTHER_LIST, userId: "other-import-user", name: "Other" });
      expect((await send({ listId: OTHER_LIST })).statusCode).toBe(404);
    });
    it("keeps one label per spelling, whatever its case", async () => {
      const writeLabel = (label: string, name: string) =>
        app.inject({
          method: "PUT",
          url: `/api/saved/labels/${label}`,
          payload: { ...point, name },
        });
      expect((await writeLabel("gym", "First")).statusCode).toBe(200);
      expect((await writeLabel("Gym", "Second")).statusCode).toBe(200);
      const rows = await fixture.db
        .select({ label: labeledPlace.label, name: labeledPlace.name })
        .from(labeledPlace)
        .where(eq(labeledPlace.userId, "import-user"));
      expect(rows).toEqual([{ label: "Gym", name: "Second" }]);
      // Naming its own other spelling as replaced keeps the label.
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/saved/labels/GYM",
            payload: { ...point, name: "Third", replaces: "gym" },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        await fixture.db
          .select({ label: labeledPlace.label, name: labeledPlace.name })
          .from(labeledPlace)
          .where(eq(labeledPlace.userId, "import-user")),
      ).toEqual([{ label: "GYM", name: "Third" }]);
      await expect(
        fixture.sql`INSERT INTO labeled_place (user_id, label, name, lat, lng) VALUES ('import-user', 'gym', 'Fourth', 1, 1)`,
      ).rejects.toThrow();
      expect(
        (await app.inject({ method: "DELETE", url: "/api/saved/labels/gYm" })).statusCode,
      ).toBe(200);
    });
    it("replaces a label atomically and keeps the old one when the new write fails", async () => {
      const writeLabel = (label: string, payload: object) =>
        app.inject({ method: "PUT", url: `/api/saved/labels/${label}`, payload });
      const labels = async () =>
        (
          await fixture.db
            .select({ label: labeledPlace.label, name: labeledPlace.name })
            .from(labeledPlace)
            .where(eq(labeledPlace.userId, "import-user"))
        ).map((row) => row.label);

      expect((await writeLabel("office", point)).statusCode).toBe(200);
      expect((await writeLabel("studio", { ...point, replaces: "office" })).statusCode).toBe(200);
      expect(await labels()).toEqual(["studio"]);

      await fixture.sql`CREATE FUNCTION label_test_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.name = 'Reject' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END $$`;
      await fixture.sql`CREATE TRIGGER label_test_reject BEFORE INSERT ON labeled_place FOR EACH ROW EXECUTE FUNCTION label_test_reject()`;
      const failed = await writeLabel("gym", { ...point, name: "Reject", replaces: "studio" });
      expect(failed.statusCode).toBe(500);
      expect(await labels()).toEqual(["studio"]);
    });
  },
);
