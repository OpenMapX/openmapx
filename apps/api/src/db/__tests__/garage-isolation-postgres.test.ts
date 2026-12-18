import { createApiClient } from "@openmapx/core";
import * as sdk from "@openmapx/core/garage-sdk";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { administrationSdkFetch } from "../../routes/__tests__/helpers/administration-sdk-fetch";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { personalVehicle, user } from "../schema";

const connection = vi.hoisted(() => ({
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
}));
// Only DB exports and authenticated identity are replaced; handlers and schema are real.
vi.mock("../index", () => ({
  get db() {
    return connection.db;
  },
}));
vi.mock("../../utils/require-auth", () => ({
  requireAuthHook: async () => {},
  getUserId: (req: FastifyRequest) => req.headers["x-test-user"],
}));

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "two-user garage isolation in migrated PostGIS",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
    let app: FastifyInstance;
    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      connection.db = fixture.db;
      const { garageRoute } = await import("../../routes/garage");
      app = Fastify();
      await app.register(garageRoute, { prefix: "/api" });
      await app.ready();
    }, 120_000);
    afterAll(async () => {
      try {
        await app?.close();
      } finally {
        await fixture?.stop();
      }
    });
    beforeEach(async () => {
      await fixture.db.delete(user);
      await fixture.db
        .insert(user)
        .values(["a", "b"].map((id) => ({ id, name: id, email: `${id}@example.test` })));
      await fixture.db.insert(personalVehicle).values(
        ["a", "b"].map((id) => ({
          id: `0193e4a0-0000-7000-8004-00000000000${id}`,
          userId: id,
          name: `Car ${id}`,
          kind: "car" as const,
          powertrain: "petrol" as const,
          isDefault: true,
        })),
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    const request = (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      payload?: object,
      caller = "a",
    ) => app.inject({ method, url: `/api${url}`, headers: { "x-test-user": caller }, payload });
    async function bState() {
      return {
        vehicles: await fixture.db
          .select()
          .from(personalVehicle)
          .where(eq(personalVehicle.userId, "b")),
      };
    }

    it("lists only each caller's vehicles with no-store", async () => {
      for (const caller of ["a", "b"]) {
        const vehicles = await request("GET", "/vehicles", undefined, caller);
        expect(vehicles.statusCode).toBe(200);
        expect(vehicles.headers["cache-control"]).toBe("no-store");
        expect(vehicles.json().vehicles.map((v: { id: string }) => v.id)).toEqual([
          `0193e4a0-0000-7000-8004-00000000000${caller}`,
        ]);
      }
    });

    it("denies foreign PATCH and DELETE without modifying B", async () => {
      const before = await bState();
      for (const [method, path, payload] of [
        [
          "PATCH",
          "/vehicles/0193e4a0-0000-7000-8004-00000000000b",
          { name: "Stolen", isDefault: true },
        ],
        ["DELETE", "/vehicles/0193e4a0-0000-7000-8004-00000000000b", undefined],
      ] as const) {
        const response = await request(method, path, payload);
        expect(response.statusCode, `${method} ${path}`).toBe(404);
        expect(await bState()).toEqual(before);
      }
    });

    it("creates, changes and deletes A's default without changing B's default", async () => {
      const before = await bState();
      const created = await request("POST", "/vehicles", {
        name: "New A",
        kind: "car" as const,
        powertrain: "petrol" as const,
        isDefault: true,
      });
      expect(created.statusCode).toBe(200);
      const id = created.json().id;
      const defaults = async () =>
        (await fixture.db.select().from(personalVehicle).where(eq(personalVehicle.userId, "a")))
          .filter((v) => v.isDefault)
          .map((v) => v.id);
      expect(await defaults()).toEqual([id]);
      expect(await bState()).toEqual(before);
      expect(
        (
          await request("PATCH", "/vehicles/0193e4a0-0000-7000-8004-00000000000a", {
            isDefault: true,
          })
        ).statusCode,
      ).toBe(200);
      expect(await defaults()).toEqual(["0193e4a0-0000-7000-8004-00000000000a"]);
      expect(await bState()).toEqual(before);
      expect(
        (await request("DELETE", "/vehicles/0193e4a0-0000-7000-8004-00000000000a")).statusCode,
      ).toBe(200);
      expect(await defaults()).toEqual([id]);
      expect(await bState()).toEqual(before);
    });
    it("uses persisted serialized garage SDK records and receipts without owner metadata", async () => {
      vi.stubGlobal("fetch", administrationSdkFetch(app));
      const options = {
        client: createApiClient({ baseUrl: "http://garage.test", credentials: "include" }),
        headers: { "x-test-user": "a" },
      };
      const created = sdk.unwrapGarageResponse(
        await sdk.createGarageVehicle(
          { name: "SDK car", kind: "car", powertrain: "petrol" },
          options,
        ),
      );
      expect(created).not.toHaveProperty("userId");
      expect(created).not.toHaveProperty("createdAt");
      const read = await sdk.listGarageVehicles(options);
      expect(read.headers.get("cache-control")).toBe("no-store");
      const persisted = sdk
        .unwrapGarageResponse(read)
        .vehicles.find((row) => row.id === created.id);
      expect(persisted?.createdAt).toMatch(/^\d{4}-/);
      expect(persisted).not.toHaveProperty("userId");
      expect(
        sdk.unwrapGarageResponse(
          await sdk.updateGarageVehicle(created.id, { name: "Renamed" }, options),
        ),
      ).toEqual({ ok: true });
      expect(sdk.unwrapGarageResponse(await sdk.deleteGarageVehicle(created.id, options))).toEqual({
        ok: true,
      });
      expect((await bState()).vehicles).toHaveLength(1);
    });

    it("answers 409 for a duplicate vehicle name and leaves the garage unchanged", async () => {
      const duplicate = await request("POST", "/vehicles", {
        name: "Car a",
        kind: "car",
        powertrain: "petrol",
        isDefault: true,
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json()).toMatchObject({ code: "VEHICLE_NAME_TAKEN" });
      // The failed create rolled back its default reassignment.
      const [vehicle] = await fixture.db
        .select()
        .from(personalVehicle)
        .where(eq(personalVehicle.id, "0193e4a0-0000-7000-8004-00000000000a"));
      expect(vehicle?.isDefault).toBe(true);
      const other = await request("POST", "/vehicles", {
        name: "Second car",
        kind: "car",
        powertrain: "petrol",
      });
      expect(other.statusCode).toBe(200);
      const renamed = await request("PATCH", `/vehicles/${other.json().id}`, { name: "Car a" });
      expect(renamed.statusCode).toBe(409);
      expect(renamed.json()).toMatchObject({ code: "VEHICLE_NAME_TAKEN" });
      // Another account may use the same name.
      expect(
        (
          await request(
            "POST",
            "/vehicles",
            { name: "Second car", kind: "car", powertrain: "petrol" },
            "b",
          )
        ).statusCode,
      ).toBe(200);
    });

    it("serializes concurrent creates at the last garage slot", async () => {
      await fixture.db.insert(personalVehicle).values(
        Array.from({ length: 10 }, (_, i) => ({
          userId: "a",
          name: `Extra ${i}`,
          kind: "car" as const,
          powertrain: "petrol" as const,
          isDefault: false,
        })),
      );
      const replies = await Promise.all(
        ["One", "Two"].map((name) =>
          request("POST", "/vehicles", { name, kind: "car", powertrain: "petrol" }),
        ),
      );
      expect(replies.map((reply) => reply.statusCode).sort()).toEqual([200, 409]);
      const rows = await fixture.db
        .select()
        .from(personalVehicle)
        .where(eq(personalVehicle.userId, "a"));
      expect(rows).toHaveLength(12);
      expect(rows.filter((row) => row.isDefault)).toHaveLength(1);
    });

    it("serializes concurrent first creates on an empty account", async () => {
      await fixture.db
        .insert(user)
        .values({ id: "empty", name: "Empty", email: "empty@example.test" });
      const replies = await Promise.all(
        ["One", "Two"].map((name) =>
          request("POST", "/vehicles", { name, kind: "car", powertrain: "petrol" }, "empty"),
        ),
      );
      expect(replies.map((reply) => reply.statusCode)).toEqual([200, 200]);
      const rows = await fixture.db
        .select()
        .from(personalVehicle)
        .where(eq(personalVehicle.userId, "empty"));
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.isDefault)).toHaveLength(1);
    });
  },
);
