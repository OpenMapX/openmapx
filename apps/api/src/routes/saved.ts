import {
  type CreateSavedPlaceInput,
  type SavedConflictCode,
  savedCreateJourneySchema,
  savedIdsSchema,
  savedJourneysResponseSchema,
  type UnavailableJourney,
} from "@openmapx/core/api-contracts";
import {
  coordinateIdPosition,
  isPlaceAlias,
  parseId,
  savedMatchKeys,
  savedRowKey,
  validSavedIdentity,
} from "@openmapx/core/place-ids";
import {
  isSystemSavedList,
  MAX_SAVED_LISTS_PER_USER,
  MAX_SAVED_PLACES_PER_USER,
} from "@openmapx/core/saved-lists";
import { SAVED_PLACE_FIELDS } from "@openmapx/core/saved-place-contributors";
import {
  EXPORT_CONTENT_TYPE,
  EXPORT_EXTENSION,
  type ExportPlace,
  exportFilename,
  placesToGeoJson,
  placesToGpx,
  placesToKml,
} from "@openmapx/core/saved-place-export";
import { and, between, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { db } from "../db/index";
import {
  fieldContributorsColumns,
  LABELED_PLACE_LABEL_UNIQUE,
  SAVED_LIST_NAME_UNIQUE,
} from "../db/saved-schema";
import { labeledPlace, savedJourney, savedList, savedPlace, user } from "../db/schema";
import { isUniqueViolation } from "../db/unique-violation";
import {
  loadDestinationFacts,
  projectDestination,
  projectImportedPlace,
  projectJourney,
  projectSavedRow,
} from "../services/destination-projection";
import { MAX_SORT_ORDER, planSavedImport, suffixedListName } from "../services/saved-import-plan";
import { savedImportLimit } from "../utils/rate-limit";
import { getUserId, requireAuthHook } from "../utils/require-auth";
import { declareRouteAuth } from "../utils/route-auth";
import { registerSavedImportRoute, registerSavedRoute } from "./saved-contract";

/** A saved place as its owner reads it; the storage format stays internal. */
function savedPlaceColumns() {
  return {
    id: savedPlace.id,
    listId: savedPlace.listId,
    name: savedPlace.name,
    address: savedPlace.address,
    lat: savedPlace.lat,
    lng: savedPlace.lng,
    placeId: savedPlace.placeId,
    ids: savedPlace.ids,
    fieldContributors: savedPlace.fieldContributors,
    note: savedPlace.note,
    sortOrder: savedPlace.sortOrder,
    createdAt: savedPlace.createdAt,
  };
}

// Positions are not unique, and a row can be inserted at an existing one. Ties
// fall back to creation time and then the primary key, so a listing keeps one
// order from request to request. Shared lists use the place order too, so a
// share reads in the owner's order.

/**
 * A label as stored. Labels are one per spelling regardless of case, and Home
 * and Work keep the lower-case keys the clients translate.
 */
function canonicalLabel(label: string): string {
  const trimmed = label.trim();
  const lower = trimmed.toLowerCase();
  return lower === "home" || lower === "work" ? lower : trimmed;
}

/** Matches a stored label however it is spelt, as the unique index compares them. */
function labelIs(label: string) {
  return sql`lower(${labeledPlace.label}) = lower(${canonicalLabel(label)})`;
}

const LIST_ORDER = [savedList.sortOrder, savedList.createdAt, savedList.id] as const;
export const PLACE_ORDER = [savedPlace.sortOrder, savedPlace.createdAt, savedPlace.id] as const;

/** How many places a selected list holds. */
export const PLACE_COUNT = sql<number>`(SELECT COUNT(*) FROM saved_place WHERE saved_place.list_id = saved_list.id)::int`;

const DEFAULT_LISTS: { name: string; icon: string }[] = [
  { name: "$favorites", icon: "heart" },
  { name: "$wantToGo", icon: "flag" },
  { name: "$starredPlaces", icon: "star" },
];

type SavedTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Save and check must agree. Only file import uses the extra proximity
// heuristic for records without identifiers.
async function savedMembership(
  connection: typeof db | SavedTransaction,
  userId: string,
  placeId: string,
  ids?: CreateSavedPlaceInput["ids"],
  listId?: string,
) {
  const position = coordinateIdPosition(placeId);
  return position
    ? (
        await connection
          .select({ listId: savedPlace.listId, lat: savedPlace.lat, lng: savedPlace.lng })
          .from(savedPlace)
          .innerJoin(savedList, eq(savedPlace.listId, savedList.id))
          .where(
            and(
              eq(savedList.userId, userId),
              listId ? eq(savedPlace.listId, listId) : undefined,
              isNull(savedPlace.placeId),
              between(savedPlace.lat, position.lat - 1e-6, position.lat + 1e-6),
              between(savedPlace.lng, position.lng - 1e-6, position.lng + 1e-6),
            ),
          )
      ).filter((row) => savedRowKey({ placeId: null, lat: row.lat, lng: row.lng }) === placeId)
    : await connection
        .select({ listId: savedPlace.listId })
        .from(savedPlace)
        .innerJoin(savedList, eq(savedPlace.listId, savedList.id))
        .where(
          and(
            eq(savedList.userId, userId),
            listId ? eq(savedPlace.listId, listId) : undefined,
            or(
              ...savedMatchKeys(placeId, ids).map((key) => {
                const parsed = parseId(key);
                const primary = eq(savedPlace.placeId, key);
                return parsed && isPlaceAlias(parsed.scheme)
                  ? or(
                      primary,
                      sql`${savedPlace.ids} @> ${JSON.stringify({ [parsed.scheme]: parsed.value })}::jsonb`,
                    )
                  : primary;
              }),
            ),
          ),
        );
}

const CONFLICT_ERRORS: Record<SavedConflictCode, string> = {
  SAVED_LIST_LIMIT: `Accounts can have at most ${MAX_SAVED_LISTS_PER_USER} saved lists`,
  SAVED_PLACE_LIMIT: `Accounts can save at most ${MAX_SAVED_PLACES_PER_USER} places`,
  SAVED_PLACE_DUPLICATE: "This place is already in the list",
  SAVED_LIST_NAME_TAKEN: "A list with this name already exists",
  SAVED_PLACE_CHANGED: "This place has moved to another list or has another note",
};

/** Thrown inside a transaction so nothing it already wrote is kept. */
class SavedLimitError extends Error {
  constructor(readonly code: SavedConflictCode) {
    super(CONFLICT_ERRORS[code]);
  }
}

function conflictBody(code: SavedConflictCode) {
  return { error: CONFLICT_ERRORS[code], code };
}

/** A failed write has already rolled back; only a repeated list name becomes a 409. */
function rethrowUnlessNameTaken(error: unknown): "name-taken" {
  if (isUniqueViolation(error, SAVED_LIST_NAME_UNIQUE)) return "name-taken";
  throw error;
}

/**
 * Serializes every write that adds lists or places for one account, so two
 * concurrent requests cannot both pass a count check. NO KEY UPDATE conflicts
 * with itself but not with the key-share locks that foreign-key checks take,
 * so ordinary inserts referencing the account are not blocked.
 */
async function lockSavedQuota(tx: SavedTransaction, userId: string): Promise<void> {
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("no key update");
}

async function countSavedLists(tx: SavedTransaction, userId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(savedList)
    .where(eq(savedList.userId, userId));
  return row?.count ?? 0;
}

async function countSavedPlaces(tx: SavedTransaction, userId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(savedPlace)
    .innerJoin(savedList, eq(savedPlace.listId, savedList.id))
    .where(eq(savedList.userId, userId));
  return row?.count ?? 0;
}

// The position after an account's last list or a list's last place. Hold
// lockSavedQuota, or two inserts can get the same one. A client may set any
// position, so after the highest one the column holds, rows share it and
// follow each other by creation time. `index` counts the rows of one insert.
function nextPosition(index = 0) {
  return sql`LEAST(COALESCE(MAX(sort_order), -1), ${MAX_SORT_ORDER - 1 - index}) + ${1 + index}`;
}

function nextListPosition(userId: string, index?: number) {
  return sql`(SELECT ${nextPosition(index)} FROM saved_list WHERE user_id = ${userId})`;
}

function nextPlacePosition(listId: string) {
  return sql`(SELECT ${nextPosition()} FROM saved_place WHERE list_id = ${listId})`;
}

type TripRow = Omit<typeof savedJourney.$inferSelect, "userId">;

function readTrip(row: TripRow) {
  const parsed = savedJourneysResponseSchema.shape.journeys.element.safeParse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
  if (parsed.success) return { state: "readable" as const, journey: parsed.data };
  const version = row.intent?.version;
  const state: UnavailableJourney["state"] =
    Number.isSafeInteger(version) && version > 0 && version !== 2 ? "unsupported" : "unreadable";
  return { state };
}

function tripColumns() {
  return {
    id: savedJourney.id,
    name: savedJourney.name,
    intent: savedJourney.intent,
    createdAt: savedJourney.createdAt,
    updatedAt: savedJourney.updatedAt,
  };
}

async function editTrip(
  userId: string,
  id: string,
  expected: "readable" | UnavailableJourney["state"],
  name?: string,
) {
  const owned = and(eq(savedJourney.id, id), eq(savedJourney.userId, userId));
  return db.transaction(async (tx) => {
    const [row] = await tx.select(tripColumns()).from(savedJourney).where(owned).for("update");
    if (!row) return "missing";
    if (readTrip(row).state !== expected) return "changed";
    if (name !== undefined) await tx.update(savedJourney).set({ name }).where(owned);
    else await tx.delete(savedJourney).where(owned);
    return "ok";
  });
}

export const savedRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "session");

  // Every /saved route is per-user; authenticate once here so no handler can
  // forget the check (which would silently expose another user's data).
  fastify.addHook("onRequest", requireAuthHook);
  // Saved places are personal location data, so no shared cache may hold a
  // response. Set on the hook rather than per handler so a new route or an
  // error response cannot miss it.
  fastify.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  registerSavedRoute(fastify, "listSavedJourneys", async (req) => {
    const rows = await db
      .select(tripColumns())
      .from(savedJourney)
      .where(eq(savedJourney.userId, getUserId(req)))
      .orderBy(desc(savedJourney.updatedAt), desc(savedJourney.id));
    const journeys = [];
    const unavailable: UnavailableJourney[] = [];
    for (const row of rows) {
      const result = readTrip(row);
      if (result.state === "readable") journeys.push(result.journey);
      else unavailable.push({ id: row.id, state: result.state });
    }
    const facts = await loadDestinationFacts(journeys.map(({ intent }) => intent));
    return {
      journeys: journeys.map((trip) => ({
        ...trip,
        intent: projectJourney(trip.intent, facts, "private"),
      })),
      unavailable,
      totalCount: rows.length,
    };
  });

  registerSavedRoute(fastify, "createSavedJourney", async (req, reply) => {
    const userId = getUserId(req);
    const created = await db.transaction(async (tx) => {
      await lockSavedQuota(tx, userId);
      if ((await tx.$count(savedJourney, eq(savedJourney.userId, userId))) >= 500) return false;
      const facts = await loadDestinationFacts([req.body.intent]);
      if (facts.local === null) return "unavailable";
      const intent = projectJourney(req.body.intent, facts, "private");
      const projected = savedCreateJourneySchema.safeParse({ name: req.body.name, intent });
      if (!projected.success) return "invalid";
      await tx.insert(savedJourney).values({ ...projected.data, userId });
      return true;
    });
    if (created === "unavailable")
      return reply.status(503).send({
        error: "Could not verify the trip stops. Please try saving again.",
        code: "SAVED_DESTINATION_UNAVAILABLE",
      });
    if (created === "invalid") return reply.status(400).send({ error: "Invalid saved trip" });
    if (!created)
      return reply
        .status(409)
        .send({ error: "Accounts can save at most 500 trips", code: "SAVED_JOURNEY_LIMIT" });
    return { ok: true };
  });

  const editResponse = (result: string, reply: FastifyReply) => {
    if (result === "missing") return reply.status(404).send({ error: "Trip not found" });
    if (result === "changed")
      return reply.status(409).send({
        error: "Trip availability changed. Refresh your trips and try again.",
        code: "SAVED_JOURNEY_STATE_CHANGED",
      });
    return { ok: true };
  };
  registerSavedRoute(fastify, "renameSavedJourney", async (req, reply) =>
    editResponse(await editTrip(getUserId(req), req.params.id, "readable", req.body.name), reply),
  );
  registerSavedRoute(fastify, "deleteSavedJourney", async (req, reply) =>
    editResponse(await editTrip(getUserId(req), req.params.id, "readable"), reply),
  );
  registerSavedRoute(fastify, "deleteUnavailableSavedJourney", async (req, reply) =>
    editResponse(await editTrip(getUserId(req), req.params.id, req.params.state), reply),
  );

  registerSavedRoute(fastify, "listSavedLists", async (req, _reply) => {
    const userId = getUserId(req);

    const readLists = () =>
      db
        .select({
          id: savedList.id,
          name: savedList.name,
          icon: savedList.icon,
          isPrivate: savedList.isPrivate,
          sortOrder: savedList.sortOrder,
          createdAt: savedList.createdAt,
          updatedAt: savedList.updatedAt,
          placeCount: PLACE_COUNT,
        })
        .from(savedList)
        .where(eq(savedList.userId, userId))
        .orderBy(...LIST_ORDER);

    let lists = await readLists();

    if (lists.length === 0) {
      await db.transaction(async (tx) => {
        await lockSavedQuota(tx, userId);
        // Another request may have added a list since the read above. Position
        // and time are taken under the lock, so the built-in lists follow it.
        const now = new Date();
        await tx
          .insert(savedList)
          .values(
            DEFAULT_LISTS.map((list, index) => ({
              ...list,
              userId,
              sortOrder: nextListPosition(userId, index),
              createdAt: now,
              updatedAt: now,
            })),
          )
          .onConflictDoNothing();
      });
      // A concurrent request may have inserted these names with different IDs.
      // Return the persisted rows, including any places already saved to them.
      lists = await readLists();
    }

    return { lists };
  });

  registerSavedRoute(fastify, "createSavedList", async (req, reply) => {
    const userId = getUserId(req);

    const body = req.body;
    if (body.name.startsWith("$")) {
      return reply.status(400).send({ error: "List names cannot start with $" });
    }

    const now = new Date();
    const created = await db
      .transaction(async (tx) => {
        await lockSavedQuota(tx, userId);
        if ((await countSavedLists(tx, userId)) >= MAX_SAVED_LISTS_PER_USER) return false;
        const [row] = await tx
          .insert(savedList)
          .values({
            userId,
            name: body.name,
            icon: body.icon ?? null,
            isPrivate: body.isPrivate ?? true,
            sortOrder: nextListPosition(userId),
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: savedList.id });
        if (!row) throw new Error("Saved list was not created");
        return row;
      })
      .catch(rethrowUnlessNameTaken);
    if (created === "name-taken")
      return reply.status(409).send(conflictBody("SAVED_LIST_NAME_TAKEN"));
    if (!created) return reply.status(409).send(conflictBody("SAVED_LIST_LIMIT"));

    return {
      id: created.id,
      name: body.name,
      icon: body.icon ?? null,
      isPrivate: body.isPrivate ?? true,
    };
  });

  registerSavedImportRoute(
    fastify,
    "importSavedPlaces",
    async (req, reply) => {
      const userId = getUserId(req);
      const { target, places } = req.body;
      const targetId = "listId" in target ? target.listId : undefined;
      const targetName = "name" in target ? target.name : undefined;
      if (targetName !== undefined && (!targetName.trim() || targetName.trim().startsWith("$"))) {
        return reply
          .status(400)
          .send({ error: "Specify exactly one listId or non-reserved list name" });
      }
      if (!places.every(validSavedIdentity))
        return reply.status(400).send({ error: "Invalid saved place ids" });
      const result = await db
        .transaction(async (tx) => {
          await lockSavedQuota(tx, userId);
          let listId = targetId;
          let name = targetName?.trim() || "";
          if (listId) {
            // Serialize imports into this list before reading membership and sort order.
            const [existing] = await tx
              .select({ id: savedList.id, name: savedList.name })
              .from(savedList)
              .where(and(eq(savedList.id, listId), eq(savedList.userId, userId)))
              .for("update");
            if (!existing) return null;
            name = existing.name;
          } else {
            if ((await countSavedLists(tx, userId)) >= MAX_SAVED_LISTS_PER_USER) {
              throw new SavedLimitError("SAVED_LIST_LIMIT");
            }
            const base = name;
            for (let suffix = 1; ; suffix++) {
              name = suffixedListName(base, suffix);
              // ON CONFLICT permits concurrent imports and ordinary list creation to race safely.
              const [inserted] = await tx
                .insert(savedList)
                .values({ userId, name, sortOrder: nextListPosition(userId) })
                .onConflictDoNothing({ target: [savedList.userId, savedList.name] })
                .returning({ id: savedList.id });
              if (inserted) {
                listId = inserted.id;
                break;
              }
            }
          }
          const existing = await tx
            .select({
              name: savedPlace.name,
              lat: savedPlace.lat,
              lng: savedPlace.lng,
              placeId: savedPlace.placeId,
              ids: savedPlace.ids,
              sortOrder: savedPlace.sortOrder,
            })
            .from(savedPlace)
            .where(eq(savedPlace.listId, listId));
          const count = await countSavedPlaces(tx, userId);
          const facts = await loadDestinationFacts();
          // Keep the duplicate check bounded, without loading every saved
          // credit into memory. Existing names are comparison keys only.
          const keys = existing.map((place) => ({
            ...projectSavedRow(place, facts),
            name: place.name,
          }));
          const plan = planSavedImport(
            keys,
            places.map((place) => projectImportedPlace(place, facts)),
          );
          const rows: (typeof savedPlace.$inferInsert)[] = plan.accepted.map(
            ({ place, sortOrder }) => ({
              ...place,
              // An alias without a primary can match an existing row, but
              // keeping it on an uncredited point would hide the text on read.
              ...(!place.placeId &&
                !place.fieldContributors &&
                place.ids &&
                Object.keys(place.ids).every(isPlaceAlias) && { ids: null }),
              ...fieldContributorsColumns(place.fieldContributors),
              listId,
              placeId: place.placeId ?? null,
              sortOrder,
            }),
          );
          // All or nothing: a batch that would pass the cap is refused whole, and
          // the throw also rolls back a list created for it above.
          if (rows.length && count + rows.length > MAX_SAVED_PLACES_PER_USER) {
            throw new SavedLimitError("SAVED_PLACE_LIMIT");
          }
          if (rows.length) {
            await tx.insert(savedPlace).values(rows);
            await tx
              .update(savedList)
              .set({ updatedAt: new Date() })
              .where(eq(savedList.id, listId));
          }
          return {
            listId,
            name,
            imported: rows.length,
            skippedDuplicates: plan.skippedDuplicates,
          };
        })
        .catch((error: unknown) => {
          if (error instanceof SavedLimitError) return error;
          throw error;
        });
      if (result instanceof SavedLimitError)
        return reply.status(409).send(conflictBody(result.code));
      if (!result) return reply.status(404).send({ error: "List not found" });
      return result;
    },
    // Throttle before the batch is validated or touches the database.
    { beforeValidation: savedImportLimit.preHandler() },
  );

  registerSavedRoute(fastify, "updateSavedList", async (req, reply) => {
    const userId = getUserId(req);

    const { id } = req.params;
    const body = req.body;

    // Protect only the actual system lists, including for legacy custom names.
    const [existing] = await db
      .select({ name: savedList.name })
      .from(savedList)
      .where(and(eq(savedList.id, id), eq(savedList.userId, userId)))
      .limit(1);

    if (existing === undefined) {
      return reply.status(404).send({ error: "List not found" });
    }

    const isDefault = isSystemSavedList(existing.name);
    if (!isDefault && body.name?.startsWith("$")) {
      return reply.status(400).send({ error: "List names cannot start with $" });
    }

    const updates: Record<string, unknown> = {};
    if (body.name !== undefined && !isDefault) updates.name = body.name;
    if (body.icon !== undefined && !isDefault) updates.icon = body.icon;
    if (body.isPrivate !== undefined) updates.isPrivate = body.isPrivate;
    if (body.sortOrder !== undefined) updates.sortOrder = body.sortOrder;

    if (Object.keys(updates).length === 0) {
      return reply.status(400).send({ error: "No fields to update" });
    }

    let result: { id: string }[];
    try {
      result = await db
        .update(savedList)
        .set(updates)
        .where(and(eq(savedList.id, id), eq(savedList.userId, userId)))
        .returning({ id: savedList.id });
    } catch (error) {
      rethrowUnlessNameTaken(error);
      return reply.status(409).send(conflictBody("SAVED_LIST_NAME_TAKEN"));
    }

    if (result.length === 0) {
      return reply.status(404).send({ error: "List not found" });
    }

    return { ok: true };
  });

  registerSavedRoute(fastify, "deleteSavedList", async (req, reply) => {
    const userId = getUserId(req);

    const { id } = req.params;

    const [existing] = await db
      .select({ name: savedList.name })
      .from(savedList)
      .where(and(eq(savedList.id, id), eq(savedList.userId, userId)))
      .limit(1);

    if (existing === undefined) {
      return reply.status(404).send({ error: "List not found" });
    }

    if (isSystemSavedList(existing.name)) {
      return reply.status(400).send({ error: "Default lists cannot be deleted" });
    }

    await db.delete(savedList).where(and(eq(savedList.id, id), eq(savedList.userId, userId)));

    return { ok: true };
  });

  registerSavedRoute(fastify, "listSavedListPlaces", async (req, reply) => {
    const userId = getUserId(req);

    const { id } = req.params;

    const list = await db
      .select({ id: savedList.id })
      .from(savedList)
      .where(and(eq(savedList.id, id), eq(savedList.userId, userId)))
      .limit(1);

    if (list.length === 0) {
      return reply.status(404).send({ error: "List not found" });
    }

    const places = await db
      .select(savedPlaceColumns())
      .from(savedPlace)
      .where(eq(savedPlace.listId, id))
      .orderBy(...PLACE_ORDER);

    const facts = await loadDestinationFacts();
    return { places: places.map((place) => projectSavedRow(place, facts)) };
  });

  registerSavedRoute(fastify, "exportSavedList", async (req, reply) => {
    const userId = getUserId(req);
    const { id } = req.params;
    const format = req.query.format;

    const [list] = await db
      .select({ id: savedList.id, name: savedList.name })
      .from(savedList)
      .where(and(eq(savedList.id, id), eq(savedList.userId, userId)))
      .limit(1);

    if (list === undefined) {
      return reply.status(404).send({ error: "List not found" });
    }

    const rows = await db
      .select()
      .from(savedPlace)
      .where(eq(savedPlace.listId, id))
      .orderBy(...PLACE_ORDER);

    const facts = await loadDestinationFacts();
    const places: ExportPlace[] = rows
      .map((row) => projectSavedRow(row, facts))
      .map((p) => ({
        fieldContributors: p.fieldContributors ?? undefined,
        name: p.name,
        lat: p.lat,
        lng: p.lng,
        address: p.address,
        note: p.note,
        placeId: p.placeId,
        ids: p.ids,
      }));

    const body =
      format === "geojson"
        ? JSON.stringify(placesToGeoJson(places))
        : format === "gpx"
          ? placesToGpx(places)
          : placesToKml(places);

    const asciiName = exportFilename(list.name, format);
    const utf8Name = `${encodeURIComponent(list.name.replace(/^\$/, ""))}.${EXPORT_EXTENSION[format]}`;

    return reply
      .type(`${EXPORT_CONTENT_TYPE[format]}; charset=utf-8`)
      .header(
        "Content-Disposition",
        `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
      )
      .send(body);
  });

  registerSavedRoute(fastify, "createSavedPlace", async (req, reply) => {
    const userId = getUserId(req);

    const { id: listId } = req.params;
    const body = req.body;

    if (!body.name || body.lat === undefined || body.lng === undefined) {
      return reply.status(400).send({ error: "name, lat, and lng are required" });
    }

    if (!validSavedIdentity(body))
      return reply.status(400).send({ error: "Invalid saved place ids" });
    const outcome = await db.transaction(async (tx) => {
      await lockSavedQuota(tx, userId);
      const list = await tx
        .select({ id: savedList.id })
        .from(savedList)
        .where(and(eq(savedList.id, listId), eq(savedList.userId, userId)))
        .limit(1);
      if (list.length === 0) return "missing" as const;
      if ((await countSavedPlaces(tx, userId)) >= MAX_SAVED_PLACES_PER_USER) {
        return "limit" as const;
      }
      const projected = projectDestination(body, await loadDestinationFacts(), "private");
      if (!projected) return "invalid" as const;
      const key = savedRowKey(projected);
      const matches = await savedMembership(tx, userId, key, projected.ids, listId);
      if (matches.length) return "duplicate" as const;
      const place = projectDestination(body, await loadDestinationFacts(), "private");
      if (!place || savedRowKey(place) !== key) return "invalid" as const;
      const [created] = await tx
        .insert(savedPlace)
        .values({
          ...place,
          listId,
          ...fieldContributorsColumns(place.fieldContributors),
          note: body.note ?? null,
          sortOrder: nextPlacePosition(listId),
        })
        .returning({ id: savedPlace.id });
      if (!created) throw new Error("Saved place was not created");
      return { id: created.id, listId, ...place, note: body.note ?? null };
    });
    if (outcome === "invalid") return reply.status(400).send({ error: "Invalid saved place ids" });
    if (outcome === "missing") return reply.status(404).send({ error: "List not found" });
    if (outcome === "duplicate")
      return reply.status(409).send(conflictBody("SAVED_PLACE_DUPLICATE"));
    if (outcome === "limit") return reply.status(409).send(conflictBody("SAVED_PLACE_LIMIT"));
    return outcome;
  });

  registerSavedRoute(fastify, "updateSavedPlace", async (req, reply) => {
    const userId = getUserId(req);

    const { id } = req.params;

    const [existing] = await db
      .select({
        name: savedPlace.name,
        address: savedPlace.address,
        ids: savedPlace.ids,
        fieldContributors: savedPlace.fieldContributors,
        listUserId: savedList.userId,
      })
      .from(savedPlace)
      .innerJoin(savedList, eq(savedPlace.listId, savedList.id))
      .where(eq(savedPlace.id, id))
      .limit(1);

    if (existing === undefined || existing.listUserId !== userId) {
      return reply.status(404).send({ error: "Place not found" });
    }

    const body = req.body;

    // A note remains editable even when provider details cannot be kept.
    if (
      (body.name !== undefined || body.address !== undefined) &&
      existing.name === "" &&
      existing.address === null &&
      existing.fieldContributors?.name === undefined &&
      existing.fieldContributors?.address === undefined
    ) {
      return reply.status(400).send({ error: "This place cannot store provider details" });
    }
    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates.name = body.name;
    if (body.address !== undefined) updates.address = body.address;
    if (body.lat !== undefined) updates.lat = body.lat;
    if (body.lng !== undefined) updates.lng = body.lng;
    // Evaluate against the current row atomically: two edits cannot restore a stale receipt.
    let capture = sql`${savedPlace.fieldContributors}`;
    for (const field of SAVED_PLACE_FIELDS) {
      if (body[field] === undefined) continue;
      capture = sql`CASE WHEN ${savedPlace[field]} IS DISTINCT FROM ${body[field]} AND ${savedPlace.fieldContributors} IS NOT NULL THEN jsonb_set(${capture}, ARRAY[${field}]::text[], '[]'::jsonb) ELSE ${capture} END`;
    }
    if (SAVED_PLACE_FIELDS.some((field) => body[field] !== undefined))
      updates.fieldContributors = capture;
    if (body.note !== undefined) updates.note = body.note;
    if (body.sortOrder !== undefined) updates.sortOrder = body.sortOrder;

    const write = (connection: typeof db | SavedTransaction) =>
      connection
        .update(savedPlace)
        .set(updates)
        .where(
          and(
            eq(savedPlace.id, id),
            sql`${savedPlace.listId} IN (SELECT id FROM saved_list WHERE user_id = ${userId})`,
          ),
        );

    const { listId } = body;
    if (listId === undefined) {
      if (Object.keys(updates).length === 0) {
        return reply.status(400).send({ error: "No fields to update" });
      }
      await write(db);
      return { ok: true };
    }

    const outcome = await db.transaction(async (tx) => {
      await lockSavedQuota(tx, userId);
      const [list] = await tx
        .select({ id: savedList.id })
        .from(savedList)
        .where(and(eq(savedList.id, listId), eq(savedList.userId, userId)))
        .limit(1);
      if (!list) return "missing" as const;
      const [place] = await tx
        .select({
          listId: savedPlace.listId,
          placeId: savedPlace.placeId,
          ids: savedPlace.ids,
          lat: savedPlace.lat,
          lng: savedPlace.lng,
        })
        .from(savedPlace)
        .where(eq(savedPlace.id, id))
        .limit(1)
        // Neither an edit nor a removal of the place may come between the check and the move.
        .for("update");
      if (!place) return "missing" as const;
      if (place.listId !== listId) {
        const key = savedRowKey({
          placeId: place.placeId,
          lat: body.lat ?? place.lat,
          lng: body.lng ?? place.lng,
        });
        const matches = await savedMembership(tx, userId, key, place.ids ?? undefined, listId);
        if (matches.length) return "duplicate" as const;
        updates.listId = listId;
        updates.sortOrder ??= nextPlacePosition(listId);
      }
      if (Object.keys(updates).length > 0) await write(tx);
      return "saved" as const;
    });
    if (outcome === "missing") return reply.status(404).send({ error: "List not found" });
    if (outcome === "duplicate")
      return reply.status(409).send(conflictBody("SAVED_PLACE_DUPLICATE"));
    return { ok: true };
  });

  registerSavedRoute(fastify, "deleteSavedPlace", async (req, reply) => {
    const userId = getUserId(req);

    const { id } = req.params;

    const [existing] = await db
      .select({ placeId: savedPlace.id, listUserId: savedList.userId })
      .from(savedPlace)
      .innerJoin(savedList, eq(savedPlace.listId, savedList.id))
      .where(eq(savedPlace.id, id))
      .limit(1);

    if (existing === undefined || existing.listUserId !== userId) {
      return reply.status(404).send({ error: "Place not found" });
    }

    await db
      .delete(savedPlace)
      .where(
        and(
          eq(savedPlace.id, id),
          sql`${savedPlace.listId} IN (SELECT id FROM saved_list WHERE user_id = ${userId})`,
        ),
      );

    return { ok: true };
  });

  registerSavedRoute(fastify, "removeSavedPlace", async (req, reply) => {
    const { id } = req.params;
    const { listId, note } = req.body;
    const owned = and(
      eq(savedPlace.id, id),
      sql`${savedPlace.listId} IN (SELECT id FROM saved_list WHERE user_id = ${getUserId(req)})`,
    );

    // One statement, so neither a move nor a new note can come between check and removal.
    const [removed] = await db
      .delete(savedPlace)
      .where(
        and(
          owned,
          eq(savedPlace.listId, listId),
          note === null ? isNull(savedPlace.note) : eq(savedPlace.note, note),
        ),
      )
      .returning({ id: savedPlace.id });
    if (removed) return { ok: true };

    const [changed] = await db.select({ id: savedPlace.id }).from(savedPlace).where(owned).limit(1);
    return changed
      ? reply.status(409).send(conflictBody("SAVED_PLACE_CHANGED"))
      : reply.status(404).send({ error: "Place not found" });
  });

  registerSavedRoute(fastify, "listSavedLabels", async (req, _reply) => {
    const userId = getUserId(req);

    const labels = await db
      .select({
        id: labeledPlace.id,
        label: labeledPlace.label,
        icon: labeledPlace.icon,
        name: labeledPlace.name,
        address: labeledPlace.address,
        lat: labeledPlace.lat,
        lng: labeledPlace.lng,
        placeId: labeledPlace.placeId,
        ids: labeledPlace.ids,
        fieldContributors: labeledPlace.fieldContributors,
      })
      .from(labeledPlace)
      .where(eq(labeledPlace.userId, userId));

    const facts = await loadDestinationFacts();
    return { labels: labels.map((place) => projectSavedRow(place, facts)) };
  });

  registerSavedRoute(fastify, "writeSavedLabel", async (req, reply) => {
    const userId = getUserId(req);

    const label = canonicalLabel(req.params.label);
    if (!label) return reply.status(400).send({ error: "Label must not be blank" });
    const body = req.body;

    if (!validSavedIdentity(body))
      return reply.status(400).send({ error: "Invalid saved place ids" });

    // Renaming a place's label removes the old one in the same transaction,
    // so a failed write never leaves the place without either label. Spellings
    // are compared by the database, as its unique index compares them.
    const write = () =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: labeledPlace.id })
          .from(labeledPlace)
          .where(and(eq(labeledPlace.userId, userId), labelIs(label)))
          .limit(1);

        if (body.replaces !== undefined) {
          await tx
            .delete(labeledPlace)
            .where(
              and(
                eq(labeledPlace.userId, userId),
                labelIs(body.replaces),
                ...(existing ? [ne(labeledPlace.id, existing.id)] : []),
              ),
            );
        }

        const projected = projectDestination(body, await loadDestinationFacts(), "private");
        if (!projected) throw new Error("Invalid saved label");
        const fields = {
          ...projected,
          ids: projected.ids ?? null,
          ...fieldContributorsColumns(projected.fieldContributors),
          icon: body.icon ?? null,
        };
        if (existing) {
          // The new spelling replaces the old one: "gym" written as "Gym" reads "Gym".
          await tx
            .update(labeledPlace)
            .set({ ...fields, label })
            .where(eq(labeledPlace.id, existing.id));
          return { id: existing.id, label };
        }

        const [created] = await tx
          .insert(labeledPlace)
          .values({ userId, label, ...fields })
          .returning({ id: labeledPlace.id });
        if (!created) throw new Error("Saved label was not created");
        return { id: created.id, label };
      });
    try {
      return await write();
    } catch (error) {
      // A concurrent first write of the same label won the insert; this one
      // now finds that row and updates it.
      if (!isUniqueViolation(error, LABELED_PLACE_LABEL_UNIQUE)) throw error;
      return write();
    }
  });

  registerSavedRoute(fastify, "deleteSavedLabel", async (req, reply) => {
    const userId = getUserId(req);

    const result = await db
      .delete(labeledPlace)
      .where(and(eq(labeledPlace.userId, userId), labelIs(req.params.label)))
      .returning({ id: labeledPlace.id });

    if (result.length === 0) {
      return reply.status(404).send({ error: "Label not found" });
    }

    return { ok: true };
  });

  registerSavedRoute(fastify, "checkSavedPlace", async (req, reply) => {
    const userId = getUserId(req);

    const { placeId } = req.query;
    if (!placeId) {
      return reply.status(400).send({ error: "placeId query parameter is required" });
    }

    // A session-local place stores no id: its rows are those without one at
    // the same coordinates, compared exactly as the client's coordinate id.
    const position = coordinateIdPosition(placeId);
    let ids: CreateSavedPlaceInput["ids"];
    if (req.query.ids !== undefined) {
      try {
        if (position)
          return reply.status(400).send({ error: "Coordinates cannot include durable IDs" });
        ids = savedIdsSchema.parse(JSON.parse(req.query.ids));
        if (!validSavedIdentity({ placeId, ids }))
          return reply.status(400).send({ error: "Invalid saved place ids" });
      } catch {
        return reply.status(400).send({ error: "Invalid saved place ids" });
      }
    }
    const rows = await savedMembership(db, userId, placeId, ids);
    return { listIds: [...new Set(rows.map((r) => r.listId))] };
  });
};
