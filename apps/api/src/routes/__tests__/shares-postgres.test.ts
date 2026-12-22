import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { savedList, shareLink, user } from "../../db/schema";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";

// Only a live server declaration can authorize retaining a captured receipt.
const catalogue = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../integration-host", () => ({
  getAllIntegrations: () =>
    catalogue.enabled
      ? [
          {
            id: "fixture",
            enabled: true,
            manifest: { dataSources: [{ sourceId: "provider", commercialUse: "yes" }] },
          },
        ]
      : [],
}));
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
  getUserId: () => "share-cap-user",
}));

// A real database is needed: a mocked transaction cannot verify row-lock isolation.
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "share creation concurrency in PostgreSQL",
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
    }, 120_000);
    afterAll(async () => {
      try {
        await app?.close();
      } finally {
        await fixture?.stop();
      }
    }, 60_000);

    beforeEach(async () => {
      catalogue.enabled = true;
      await fixture.db.delete(user).where(eq(user.id, "share-cap-user"));
      await fixture.db
        .insert(user)
        .values({ id: "share-cap-user", name: "Share", email: "share@example.test" });
    });

    it("admits only one simultaneous creation into the last share slot", async () => {
      await fixture.db.insert(shareLink).values(
        Array.from({ length: 99 }, (_, i) => ({
          userId: "share-cap-user",
          tokenHash: `hash-${i}`,
          targetType: "route",
          mode: "snapshot",
          label: "Existing",
          snapshot: {},
          snapshotVersion: 1,
        })),
      );
      // Hold both unprotected inserts long enough for both handlers to count 99.
      await fixture.sql`CREATE FUNCTION share_test_insert_delay() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_sleep(0.2); RETURN NEW; END $$`;
      await fixture.sql`CREATE TRIGGER share_test_insert_delay BEFORE INSERT ON share_link
      FOR EACH ROW EXECUTE FUNCTION share_test_insert_delay()`;
      const payload = {
        targetType: "route",
        route: {
          version: 2,
          mode: "driving",
          waypoints: [
            { lat: 52.52, lng: 13.405, label: "Berlin" },
            { lat: 53.55, lng: 9.99, label: "Hamburg" },
          ],
        },
      };
      try {
        const responses = await Promise.all(
          [1, 2].map(() => app.inject({ method: "POST", url: "/api/shares", payload })),
        );
        expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
        expect(
          await fixture.db.select().from(shareLink).where(eq(shareLink.userId, "share-cap-user")),
        ).toHaveLength(100);
      } finally {
        await fixture.sql`DROP TRIGGER IF EXISTS share_test_insert_delay ON share_link`;
        await fixture.sql`DROP FUNCTION IF EXISTS share_test_insert_delay()`;
      }
    });

    it("persists acquired fields, isolates edits, and exposes frozen/public/export receipts after generated migrations", async () => {
      const source = {
        sourceId: "provider",
        name: "Original publisher",
        attributionText: "Original required notice",
      };
      const geometry = { ...source, attributionText: "Distinct coordinate terms" };
      const fieldContributors = { name: [source], address: [], lat: [geometry], lng: [geometry] };
      const listResponse = await app.inject({
        method: "POST",
        url: "/api/saved/lists",
        payload: { name: "Captured list" },
      });
      const listId = listResponse.json().id;
      const created = await app.inject({
        method: "POST",
        url: `/api/saved/lists/${listId}/places`,
        payload: { name: "Acquired name", address: null, lat: 50, lng: 8, fieldContributors },
      });
      expect(created.statusCode).toBe(200);
      expect(created.json().fieldContributors).toEqual(fieldContributors);
      expect(created.json().address).toBeNull();
      const id = created.json().id;
      const read = async () =>
        (await app.inject({ method: "GET", url: `/api/saved/lists/${listId}/places` })).json()
          .places[0];
      expect((await read()).fieldContributors).toEqual(fieldContributors);
      // An unchanged sourced name and a note edit keep acquisition ownership.
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/saved/places/${id}`,
            payload: { note: "My note", name: "Acquired name" },
          })
        ).statusCode,
      ).toBe(200);
      expect((await read()).fieldContributors).toEqual(fieldContributors);
      // Independent simultaneous edits must not resurrect either field's old receipt.
      const edits = await Promise.all([
        app.inject({
          method: "PATCH",
          url: `/api/saved/places/${id}`,
          payload: { name: "My name" },
        }),
        app.inject({ method: "PATCH", url: `/api/saved/places/${id}`, payload: { lat: 51 } }),
      ]);
      expect(edits.map((response) => response.statusCode)).toEqual([200, 200]);
      const edited = { ...fieldContributors, name: [], lat: [] };
      expect((await read()).fieldContributors).toEqual(edited);
      const links = new Map<string, string>();
      for (const mode of ["snapshot", "live"]) {
        const shared = await app.inject({
          method: "POST",
          url: "/api/shares",
          payload: { targetType: "list", targetId: listId, mode },
        });
        expect(shared.statusCode).toBe(201);
        links.set(mode, shared.json().token);
        const publicView = await app.inject({
          method: "GET",
          url: `/api/shares/resolve/${shared.json().token}`,
        });
        expect(publicView.statusCode).toBe(200);
        expect(publicView.json().places[0].fieldContributors).toEqual(edited);
      }
      const exported = await app.inject({
        method: "GET",
        url: `/api/saved/lists/${listId}/export?format=geojson`,
      });
      expect(exported.statusCode).toBe(200);
      expect(exported.json().features[0].properties.fieldContributors).toEqual(edited);
      expect(JSON.stringify(exported.json().features[0].properties.attribution)).toContain(
        "Distinct coordinate terms",
      );
      await fixture.db.delete(savedList).where(eq(savedList.id, listId));
      for (const [mode, token] of links) {
        const response = await app.inject({ method: "GET", url: `/api/shares/resolve/${token}` });
        expect(response.statusCode).toBe(mode === "snapshot" ? 200 : 404);
        if (mode === "snapshot")
          expect(response.json().places[0].fieldContributors).toEqual(edited);
      }
      const labeled = await app.inject({
        method: "PUT",
        url: "/api/saved/labels/home",
        payload: { name: "Acquired label", lat: 50, lng: 8, fieldContributors },
      });
      expect(labeled.statusCode).toBe(200);
      const labels = await app.inject({ method: "GET", url: "/api/saved/labels" });
      expect(labels.json().labels[0].fieldContributors).toEqual(fieldContributors);
      catalogue.enabled = false;
      const hidden = await app.inject({ method: "GET", url: "/api/saved/labels" });
      expect(hidden.statusCode).toBe(200);
      expect(hidden.body).not.toContain("Original publisher");
      expect(hidden.body).not.toContain("Acquired label");
      catalogue.enabled = true;
      const restored = await app.inject({ method: "GET", url: "/api/saved/labels" });
      expect(restored.json().labels[0].fieldContributors).toEqual(fieldContributors);
    });
    it("preserves token rotation, expiry, revocation and foreign ownership through the SDK", async () => {
      const sdk = await import("@openmapx/core/sharing-sdk");
      const { createApiClient } = await import("../../../../../packages/core/src/api/client");
      const { administrationSdkFetch } = await import("./helpers/administration-sdk-fetch");
      const { hashShareToken } = await import("../../services/share-links");
      vi.stubGlobal("fetch", administrationSdkFetch(app));
      try {
        const client = createApiClient({ baseUrl: "https://sharing.example", credentials: "omit" });
        const created = sdk.unwrapSharingResponse(
          await sdk.createShare(
            {
              targetType: "route",
              route: {
                version: 2,
                mode: "walking",
                waypoints: [
                  { lat: 52, lng: 13 },
                  { lat: 53, lng: 14 },
                ],
              },
            },
            { client },
          ),
        );
        expect((await sdk.resolvePublicShare(created.token, { client })).status).toBe(200);
        const rotated = sdk.unwrapSharingResponse(
          await sdk.rotateShareToken(created.id, { client }),
        );
        expect((await sdk.resolvePublicShare(created.token, { client })).status).toBe(404);
        expect((await sdk.resolvePublicShare(rotated.token, { client })).status).toBe(200);
        await fixture.db
          .update(shareLink)
          .set({ expiresAt: new Date(0) })
          .where(eq(shareLink.id, created.id));
        expect((await sdk.resolvePublicShare(rotated.token, { client })).status).toBe(404);
        await fixture.db
          .update(shareLink)
          .set({ expiresAt: new Date(Date.now() + 3_600_000) })
          .where(eq(shareLink.id, created.id));
        expect((await sdk.resolvePublicShare(rotated.token, { client })).status).toBe(200);
        expect((await sdk.revokeShare(created.id, { client })).status).toBe(200);
        expect((await sdk.resolvePublicShare(rotated.token, { client })).status).toBe(404);
        await fixture.db.insert(user).values({
          id: "foreign-share-user",
          name: "Foreign",
          email: "foreign-share@example.test",
        });
        await fixture.db.insert(shareLink).values({
          id: "0193e4a0-0000-7000-8000-000000000f09",
          userId: "foreign-share-user",
          tokenHash: hashShareToken("F".repeat(43)),
          targetType: "route",
          mode: "snapshot",
          label: "Foreign",
          snapshot: {},
          snapshotVersion: 1,
        });
        expect(
          (await sdk.rotateShareToken("0193e4a0-0000-7000-8000-000000000f09", { client })).status,
        ).toBe(404);
        expect(
          (await sdk.revokeShare("0193e4a0-0000-7000-8000-000000000f09", { client })).status,
        ).toBe(404);
        expect(
          (
            await fixture.db
              .select()
              .from(shareLink)
              .where(eq(shareLink.id, "0193e4a0-0000-7000-8000-000000000f09"))
          )[0]?.tokenHash,
        ).toBe(hashShareToken("F".repeat(43)));
      } finally {
        vi.unstubAllGlobals();
      }
    });
  },
);
