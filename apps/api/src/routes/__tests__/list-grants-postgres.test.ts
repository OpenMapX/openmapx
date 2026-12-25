import * as sdk from "@openmapx/core/sharing-sdk";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../../../../packages/core/src/api/client";
import { savedList, savedListGrant, savedPlace, shareLink, user } from "../../db/schema";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    {
      id: "fixture",
      enabled: true,
      manifest: {
        dataSources: [
          { sourceId: "open", commercialUse: "yes" },
          { sourceId: "unshared", redistribution: { sourceData: "unknown" } },
        ],
      },
    },
  ],
}));
const state = vi.hoisted(() => ({
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
}));
vi.mock("../../db/index", () => ({
  get db() {
    return state.db;
  },
}));
vi.mock("../../utils/require-auth", () => ({
  requireAuthHook: async () => {},
  getUserId: (request: FastifyRequest) => request.headers["x-test-user"],
}));

const ACCOUNTS = ["owner", "friend", "stranger"];
const client = createApiClient({ baseUrl: "https://sharing.example", credentials: "omit" });

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "sharing a list with an account in PostgreSQL",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
    let app: FastifyInstance;
    let listId: string;

    const as = (userId: string) => ({ client, headers: { "x-test-user": userId } });
    const invite = async (expiresInDays?: number) =>
      sdk.unwrapSharingResponse(
        await sdk.createShare(
          { targetType: "list", targetId: listId, mode: "invite", expiresInDays },
          as("owner"),
        ),
      );
    const accept = (userId: string, token: string) => sdk.acceptListInvite({ token }, as(userId));
    const received = async (userId: string) =>
      sdk.unwrapSharingResponse(await sdk.listReceivedLists(as(userId))).lists;
    const readPlaces = (userId: string) => sdk.listReceivedListPlaces(listId, as(userId));

    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      state.db = fixture.db;
      const { sharesRoute } = await import("../shares");
      app = await buildTestApp(sharesRoute, { prefix: "/api" });
      vi.stubGlobal("fetch", administrationSdkFetch(app));
    }, 120_000);
    afterAll(async () => {
      vi.unstubAllGlobals();
      try {
        await app?.close();
      } finally {
        await fixture?.stop();
      }
    }, 60_000);

    beforeEach(async () => {
      (await import("../shares")).resetShareRateLimitsForTests();
      await fixture.db
        .insert(user)
        .values(ACCOUNTS.map((id) => ({ id, name: `Name of ${id}`, email: `${id}@example.test` })));
      const [list] = await fixture.db
        .insert(savedList)
        .values({ userId: "owner", name: "Trip", icon: "🏕️" })
        .returning({ id: savedList.id });
      listId = list?.id ?? "";
      const credit = (sourceId: string) => [{ sourceId, name: sourceId }];
      await fixture.db.insert(savedPlace).values([
        {
          listId,
          name: "Lake",
          address: "Shore 1",
          lat: 52,
          lng: 13,
          note: "Surprise party",
          sortOrder: 0,
          fieldContributors: { name: credit("open"), address: credit("unshared") },
          fieldContributorsVersion: 1,
        },
        { listId, name: "Hut", lat: 53, lng: 14, sortOrder: 1 },
      ]);
    });
    afterEach(async () => {
      await fixture.db.delete(user).where(inArray(user.id, ACCOUNTS));
    });

    it("shows one account the current list without notes and what may not be shared", async () => {
      const { token } = await invite();
      expect(sdk.unwrapSharingResponse(await sdk.resolvePublicShare(token, { client }))).toEqual({
        type: "invite",
        name: "Trip",
        icon: "🏕️",
        ownerName: "Name of owner",
      });

      expect(sdk.unwrapSharingResponse(await accept("friend", token))).toEqual({ listId });
      const [list] = await received("friend");
      expect(list).toEqual({
        id: listId,
        name: "Trip",
        icon: "🏕️",
        placeCount: 2,
        grantId: expect.any(String),
        ownerName: "Name of owner",
      });
      const response = await readPlaces("friend");
      expect(JSON.stringify(response.data)).not.toContain("Surprise party");
      expect(sdk.unwrapSharingResponse(response).places).toMatchObject([
        { listId, name: "Lake", address: null, lat: 52, lng: 13 },
        { listId, name: "Hut", lat: 53, lng: 14 },
      ]);

      await fixture.db.insert(savedPlace).values({ listId, name: "Pier", lat: 54, lng: 15 });
      expect(sdk.unwrapSharingResponse(await readPlaces("friend")).places).toHaveLength(3);
      const sharing = sdk.unwrapSharingResponse(await sdk.listOwnerShares(as("owner")));
      expect(sharing).toEqual({
        shares: [],
        grants: [
          {
            id: list?.grantId,
            listId,
            recipientName: "Name of friend",
            createdAt: expect.any(String),
          },
        ],
      });
    });

    it("gives access to a single account even when several accept at once", async () => {
      const { token } = await invite();
      const responses = await Promise.all([accept("friend", token), accept("stranger", token)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 404]);
      expect(await fixture.db.select().from(savedListGrant)).toHaveLength(1);
      expect((await sdk.resolvePublicShare(token, { client })).status).toBe(404);
    });

    it("leaves an invitation open that its owner or an account with access tries", async () => {
      const first = await invite();
      await accept("friend", first.token);
      const { token } = await invite();
      expect((await accept("owner", token)).status).toBe(409);
      expect((await accept("friend", token)).status).toBe(200);
      expect((await accept("stranger", token)).status).toBe(200);
      expect(await fixture.db.select().from(savedListGrant)).toHaveLength(2);
    });

    it("refuses expired invitations and links of the other types", async () => {
      const expired = await invite(1);
      await fixture.db
        .update(shareLink)
        .set({ expiresAt: new Date(0) })
        .where(eq(shareLink.id, expired.id));
      expect((await accept("friend", expired.token)).status).toBe(404);
      const live = sdk.unwrapSharingResponse(
        await sdk.createShare({ targetType: "list", targetId: listId, mode: "live" }, as("owner")),
      );
      expect((await accept("friend", live.token)).status).toBe(404);
      expect(await received("friend")).toEqual([]);
    });

    it.each(["owner", "friend"])(
      "lets the %s end the access at once, nobody else",
      async (side) => {
        await accept("friend", (await invite()).token);
        const grantId = (await received("friend"))[0]?.grantId ?? "";
        expect((await sdk.revokeListGrant(grantId, as("stranger"))).status).toBe(404);
        expect((await readPlaces("stranger")).status).toBe(404);
        expect((await readPlaces("friend")).status).toBe(200);

        expect((await sdk.revokeListGrant(grantId, as(side))).status).toBe(200);
        expect((await readPlaces("friend")).status).toBe(404);
        expect(await received("friend")).toEqual([]);
        expect(
          await fixture.db.select().from(savedList).where(eq(savedList.id, listId)),
        ).toHaveLength(1);
      },
    );

    it.each([
      ["the list", () => fixture.db.delete(savedList).where(eq(savedList.id, listId))],
      ["its owner", () => fixture.db.delete(user).where(eq(user.id, "owner"))],
      ["the account that has it", () => fixture.db.delete(user).where(eq(user.id, "friend"))],
    ])("ends the access when %s is deleted", async (_what, remove) => {
      await accept("friend", (await invite()).token);
      expect(await fixture.db.select().from(savedListGrant)).toHaveLength(1);
      await remove();
      expect(await fixture.db.select().from(savedListGrant)).toHaveLength(0);
    });

    it("tells an empty list from one that is not shared", async () => {
      await accept("friend", (await invite()).token);
      await fixture.db.delete(savedPlace).where(eq(savedPlace.listId, listId));
      expect(sdk.unwrapSharingResponse(await readPlaces("friend")).places).toEqual([]);
      expect((await readPlaces("stranger")).status).toBe(404);
    });

    it("exports each side of the access without naming the other account", async () => {
      await accept("friend", (await invite()).token);
      const { collectOpenMapxDataSnapshot } = await import("../../privacy/openmapx-collectors");
      for (const [userId, role] of [
        ["owner", "owner"],
        ["friend", "recipient"],
      ] as const) {
        const { entries, disposeSources } = await collectOpenMapxDataSnapshot({
          database: fixture.db,
          userId,
          cutoffAt: new Date(Date.now() + 1000),
          offlinePrincipalKey: Buffer.alloc(32, 7),
        });
        const read = async (logicalId: string) => {
          const chunks = [];
          const source = entries.find((entry) => entry.logicalId === logicalId)?.source;
          for await (const chunk of source as AsyncIterable<Uint8Array>) chunks.push(chunk);
          return JSON.parse(Buffer.concat(chunks).toString());
        };
        const access = { listId, role, createdAt: expect.any(String) };
        expect(await read("sharing")).toMatchObject({ registrationId: "list-grants", ...access });
        expect(await read("preferences")).toEqual([{ id: expect.any(String), ...access }]);
        await disposeSources?.();
      }
    });
  },
);
