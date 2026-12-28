import {
  sharingOwnerSchema,
  sharingPublicSchema,
  TRIP_SHARE_OVER,
  TRIP_SHARES_FULL,
} from "@openmapx/core/api-contracts";
import { itemAt } from "@openmapx/core/item-at";
import { httpError } from "@openmapx/integration-framework";
import { and, asc, desc, eq, exists, or, sql } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { apiRunsBackgroundWork, SERVE_ONLY_UNAVAILABLE } from "../background-work";
import { db } from "../db/index";
import { savedList, savedListGrant, savedPlace, shareLink, user } from "../db/schema";
import { loadDestinationFacts, projectSavedRow } from "../services/destination-projection";
import {
  generateShareToken,
  hashShareToken,
  isExpired,
  listSnapshotFrom,
  MAX_SHARES_PER_USER,
  MAX_SNAPSHOT_PLACES,
  ownerShareColumns,
  projectPublicList,
  projectPublicSnapshot,
  routeShareLabel,
  SHARE_SNAPSHOT_VERSION,
  toOwnerShare,
  toPublicListShare,
  toPublicRouteShare,
} from "../services/share-links";
import {
  endTripShare,
  recordTripProgress,
  sharedTrip,
  startTripShare,
} from "../services/trip-shares";
import {
  shareMintLimit,
  shareResolveLimit,
  tripProgressKeyLimit,
  tripProgressLimit,
} from "../utils/rate-limit";
import { getAuthSession, getUserId, requireAuthHook } from "../utils/require-auth";
import { declareRouteAuth } from "../utils/route-auth";
import { PLACE_COUNT, PLACE_ORDER } from "./saved";
import { registerSharingRoute } from "./sharing-contract";

/** Test hook: drop limiter buckets so injected requests never hit a stale 429. */
export function resetShareRateLimitsForTests(): void {
  shareResolveLimit.reset();
  shareMintLimit.reset();
  tripProgressLimit.reset();
  tripProgressKeyLimit.reset();
}

const DAY_MS = 86_400_000;
/** Twice what the largest update takes. */
const TRIP_PROGRESS_BYTES = 1024;

/**
 * Shared trips live in the memory of the primary API process. Another one must
 * not confirm an update or an end it cannot make.
 */
async function requireTripShares(_request: FastifyRequest, reply: FastifyReply) {
  if (!apiRunsBackgroundWork()) return reply.status(503).send({ error: SERVE_ONLY_UNAVAILABLE });
}

export const sharesRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");

  registerSharingRoute(
    fastify,
    "resolvePublicShare",
    async (req, reply) => {
      // Revocation and expiry must be immediate everywhere — never cacheable.
      reply.header("Cache-Control", "no-store");
      const { token } = req.params;
      const trip = await sharedTrip(token);
      if (trip) return reply.send(trip);
      const rows = await db
        .select()
        .from(shareLink)
        .where(eq(shareLink.tokenHash, hashShareToken(token)))
        .limit(1);
      const share = rows[0];
      // Uniform failure: unknown, expired, dangling, and corrupt all read the same.
      const gone = () => httpError(404, "Share link not found");
      if (!share || isExpired(share, new Date())) throw gone();
      const sendPublic = (value: unknown) => {
        const parsed = sharingPublicSchema.safeParse(value);
        if (!parsed.success) throw gone();
        return reply.send(parsed.data);
      };

      if (share.mode === "snapshot") {
        const stored = await projectPublicSnapshot(
          share.targetType,
          share.snapshotVersion,
          share.snapshot,
        );
        if (!stored) throw gone();
        return sendPublic(
          stored.targetType === "route"
            ? toPublicRouteShare(stored.route)
            : toPublicListShare("snapshot", stored.list),
        );
      }

      if (!share.targetId || !sharingOwnerSchema.shape.targetId.safeParse(share.targetId).success)
        throw gone();
      const lists = await db
        .select({ id: savedList.id, name: savedList.name, icon: savedList.icon, owner: user.name })
        .from(savedList)
        .innerJoin(user, eq(user.id, savedList.userId))
        .where(and(eq(savedList.id, share.targetId), eq(savedList.userId, share.userId)))
        .limit(1);
      const list = lists[0];
      if (!list) throw gone();
      if (share.mode === "invite") {
        return sendPublic({
          type: "invite",
          name: list.name,
          icon: list.icon,
          ownerName: list.owner,
        });
      }
      const places = await db
        .select()
        .from(savedPlace)
        .where(eq(savedPlace.listId, list.id))
        .orderBy(...PLACE_ORDER)
        .limit(MAX_SNAPSHOT_PLACES + 1);
      // A live list can outgrow what a share shows; say so rather than cut silently.
      const truncated = places.length > MAX_SNAPSHOT_PLACES;
      const snap = await projectPublicList(
        listSnapshotFrom(list, places.slice(0, MAX_SNAPSHOT_PLACES)),
      );
      if (!snap) throw gone();
      return sendPublic({
        ...toPublicListShare("live", snap),
        ...(truncated ? { placesTruncated: true as const } : {}),
      });
    },
    { preHandler: shareResolveLimit.preHandler() },
  );

  registerSharingRoute(
    fastify,
    "recordTripProgress",
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (await recordTripProgress(req.body)) return { ok: true };
      return reply
        .status(404)
        .send({ error: "This trip is no longer shared", code: TRIP_SHARE_OVER });
    },
    {
      bodyLimit: TRIP_PROGRESS_BYTES,
      preHandler: [
        requireTripShares,
        tripProgressLimit.preHandler(),
        tripProgressKeyLimit.preHandler(),
      ],
    },
  );

  await fastify.register(async (authenticated) => {
    declareRouteAuth(authenticated, "session");
    authenticated.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      reply.header("Pragma", "no-cache");
      reply.header("Vary", "Cookie");
    });
    authenticated.addHook("onRequest", requireAuthHook);

    registerSharingRoute(
      authenticated,
      "shareTrip",
      async (req, reply) => {
        const { user, session } = getAuthSession(req);
        const created = await startTripShare({
          userId: user.id,
          sessionId: session.id,
          name: user.name,
        });
        if (created === "signed-out") throw httpError(401, "Authentication required");
        if (created === "full")
          return reply
            .status(503)
            .send({ error: "Too many trips are shared right now", code: TRIP_SHARES_FULL });
        return reply.status(201).send(created);
      },
      { preHandler: [requireTripShares, shareMintLimit.preHandler()] },
    );

    registerSharingRoute(
      authenticated,
      "stopSharingTrip",
      async (req) => {
        if (await endTripShare(getUserId(req), req.params.token)) return { ok: true };
        throw httpError(404, "Share link not found");
      },
      { preHandler: requireTripShares },
    );

    registerSharingRoute(
      authenticated,
      "createShare",
      async (req, reply) => {
        const userId = getUserId(req);
        const body = req.body;

        const result = await db.transaction(async (tx) => {
          // Lock the owner even when no shares exist; serialize count and insert
          // across all API processes competing for the same user's quota.
          await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
          // An ungrouped count always returns one row.
          const countRows = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(shareLink)
            .where(eq(shareLink.userId, userId));
          const { count } = itemAt(countRows, 0);
          if (count >= MAX_SHARES_PER_USER) {
            throw httpError(409, "Share link limit reached — delete an existing link first");
          }

          const now = new Date();
          const expiresAt = body.expiresInDays
            ? new Date(now.getTime() + body.expiresInDays * DAY_MS)
            : null;
          const token = generateShareToken();

          let row: typeof shareLink.$inferInsert;
          if (body.targetType === "list") {
            if (!body.targetId || !body.mode) {
              throw httpError(400, "List shares require targetId and mode");
            }
            const lists = await tx
              .select()
              .from(savedList)
              .where(and(eq(savedList.id, body.targetId), eq(savedList.userId, userId)))
              .limit(1);
            const list = lists[0];
            if (!list) throw httpError(404, "List not found");
            let snapshot: ReturnType<typeof listSnapshotFrom> = null;
            if (body.mode === "snapshot") {
              const places = await tx
                .select()
                .from(savedPlace)
                .where(eq(savedPlace.listId, list.id))
                .orderBy(...PLACE_ORDER)
                .limit(MAX_SNAPSHOT_PLACES + 1);
              if (places.length > MAX_SNAPSHOT_PLACES) {
                throw httpError(
                  400,
                  `Lists over ${MAX_SNAPSHOT_PLACES} places cannot be shared as a snapshot`,
                );
              }
              snapshot = await projectPublicList(listSnapshotFrom(list, places));
              if (!snapshot) throw httpError(400, "Invalid list snapshot");
            }
            row = {
              userId,
              tokenHash: hashShareToken(token),
              targetType: "list",
              targetId: list.id,
              mode: body.mode,
              label: list.name,
              snapshot,
              snapshotVersion: snapshot ? SHARE_SNAPSHOT_VERSION : null,
              createdAt: now,
              updatedAt: now,
              expiresAt,
            };
          } else {
            const snapshot = await projectPublicSnapshot(
              "route",
              SHARE_SNAPSHOT_VERSION,
              body.route,
            );
            if (snapshot?.targetType !== "route") throw httpError(400, "Invalid route payload");
            const { route } = snapshot;
            row = {
              userId,
              tokenHash: hashShareToken(token),
              targetType: "route",
              targetId: null,
              mode: "snapshot",
              label: routeShareLabel(route),
              snapshot: route,
              snapshotVersion: SHARE_SNAPSHOT_VERSION,
              createdAt: now,
              updatedAt: now,
              expiresAt,
            };
          }

          const [inserted] = await tx.insert(shareLink).values(row).returning({ id: shareLink.id });
          if (!inserted) throw httpError(500, "Share link was not created");
          const { id } = inserted;
          return {
            id,
            token,
            share: toOwnerShare({
              id,
              targetType: row.targetType,
              targetId: row.targetId ?? null,
              mode: row.mode,
              label: row.label,
              createdAt: now,
              updatedAt: now,
              expiresAt,
            }),
          };
        });
        return reply.status(201).send(result);
      },
      { preHandler: shareMintLimit.preHandler() },
    );

    registerSharingRoute(authenticated, "listOwnerShares", async (req, _reply) => {
      const userId = getUserId(req);
      const rows = await db
        .select(ownerShareColumns)
        .from(shareLink)
        .where(eq(shareLink.userId, userId))
        .orderBy(desc(shareLink.createdAt));
      const grants = await db
        .select({
          id: savedListGrant.id,
          listId: savedListGrant.listId,
          recipientName: user.name,
          createdAt: savedListGrant.createdAt,
        })
        .from(savedListGrant)
        .innerJoin(savedList, eq(savedList.id, savedListGrant.listId))
        .innerJoin(user, eq(user.id, savedListGrant.recipientUserId))
        .where(eq(savedList.userId, userId))
        .orderBy(asc(savedListGrant.createdAt), asc(savedListGrant.id));
      return { shares: rows.map(toOwnerShare), grants };
    });

    registerSharingRoute(
      authenticated,
      "rotateShareToken",
      async (req, reply) => {
        const userId = getUserId(req);
        const { id } = req.params;
        const token = generateShareToken();
        const updated = await db
          .update(shareLink)
          .set({ tokenHash: hashShareToken(token), updatedAt: new Date() })
          .where(and(eq(shareLink.id, id), eq(shareLink.userId, userId)))
          .returning({ id: shareLink.id });
        if (updated.length === 0) throw httpError(404, "Share link not found");
        return reply.send({ token });
      },
      { preHandler: shareMintLimit.preHandler() },
    );

    registerSharingRoute(authenticated, "revokeShare", async (req, reply) => {
      const userId = getUserId(req);
      const { id } = req.params;
      const deleted = await db
        .delete(shareLink)
        .where(and(eq(shareLink.id, id), eq(shareLink.userId, userId)))
        .returning({ id: shareLink.id });
      if (deleted.length === 0) throw httpError(404, "Share link not found");
      return reply.send({ ok: true });
    });

    // Both sides can end the access: the list's owner and the account that has it.
    registerSharingRoute(authenticated, "revokeListGrant", async (req, reply) => {
      const userId = getUserId(req);
      const deleted = await db
        .delete(savedListGrant)
        .where(
          and(
            eq(savedListGrant.id, req.params.id),
            or(
              eq(savedListGrant.recipientUserId, userId),
              exists(
                db
                  .select({ id: savedList.id })
                  .from(savedList)
                  .where(
                    and(eq(savedList.id, savedListGrant.listId), eq(savedList.userId, userId)),
                  ),
              ),
            ),
          ),
        )
        .returning({ id: savedListGrant.id });
      if (deleted.length === 0) throw httpError(404, "Shared list access not found");
      return reply.send({ ok: true });
    });

    registerSharingRoute(
      authenticated,
      "acceptListInvite",
      async (req, reply) => {
        const userId = getUserId(req);
        const listId = await db.transaction(async (tx) => {
          // The lock lets only one of several accounts accept, and keeps the list until then.
          const [invite] = await tx
            .select({
              id: shareLink.id,
              expiresAt: shareLink.expiresAt,
              listId: savedList.id,
              ownerId: savedList.userId,
            })
            .from(shareLink)
            .innerJoin(
              savedList,
              and(eq(savedList.id, shareLink.targetId), eq(savedList.userId, shareLink.userId)),
            )
            .where(
              and(
                eq(shareLink.tokenHash, hashShareToken(req.body.token)),
                eq(shareLink.mode, "invite"),
              ),
            )
            .for("update");
          if (!invite || isExpired(invite, new Date()))
            throw httpError(404, "Invitation not found");
          if (invite.ownerId === userId) throw httpError(409, "This is your own list");
          const granted = await tx
            .insert(savedListGrant)
            .values({ listId: invite.listId, recipientUserId: userId })
            .onConflictDoNothing()
            .returning({ id: savedListGrant.id });
          // An account that already has the list leaves the invitation for someone else.
          if (granted.length > 0) await tx.delete(shareLink).where(eq(shareLink.id, invite.id));
          return invite.listId;
        });
        return reply.send({ listId });
      },
      { preHandler: shareResolveLimit.preHandler() },
    );

    registerSharingRoute(authenticated, "listReceivedLists", async (req, _reply) => {
      const lists = await db
        .select({
          id: savedList.id,
          name: savedList.name,
          icon: savedList.icon,
          placeCount: PLACE_COUNT,
          grantId: savedListGrant.id,
          ownerName: user.name,
        })
        .from(savedListGrant)
        .innerJoin(savedList, eq(savedList.id, savedListGrant.listId))
        .innerJoin(user, eq(user.id, savedList.userId))
        .where(eq(savedListGrant.recipientUserId, getUserId(req)))
        .orderBy(asc(savedListGrant.createdAt), asc(savedListGrant.id));
      return { lists };
    });

    registerSharingRoute(authenticated, "listReceivedListPlaces", async (req, _reply) => {
      // One statement, so no place is read after the access ended. An empty list has one row.
      const rows = await db
        .select({
          place: {
            id: savedPlace.id,
            listId: savedPlace.listId,
            name: savedPlace.name,
            address: savedPlace.address,
            lat: savedPlace.lat,
            lng: savedPlace.lng,
            placeId: savedPlace.placeId,
            ids: savedPlace.ids,
            fieldContributors: savedPlace.fieldContributors,
          },
        })
        .from(savedListGrant)
        .leftJoin(savedPlace, eq(savedPlace.listId, savedListGrant.listId))
        .where(
          and(
            eq(savedListGrant.listId, req.params.id),
            eq(savedListGrant.recipientUserId, getUserId(req)),
          ),
        )
        .orderBy(...PLACE_ORDER);
      if (rows.length === 0) throw httpError(404, "List not found");
      const facts = await loadDestinationFacts();
      return {
        places: rows.flatMap(({ place }) =>
          place ? [projectSavedRow(place, facts, "public")] : [],
        ),
      };
    });
  });
};
