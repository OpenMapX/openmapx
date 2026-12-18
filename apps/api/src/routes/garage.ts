import { MAX_VEHICLES_PER_USER, normalizeVehicleDraft } from "@openmapx/core";
import { and, asc, desc, eq, getTableColumns, ne, sql } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { db } from "../db/index";
import { personalVehicle, user } from "../db/schema";
import { isUniqueViolation } from "../db/unique-violation";
import { evSpecColumns, PERSONAL_VEHICLE_NAME_UNIQUE } from "../db/vehicle-schema";
import { getUserId, requireAuthHook } from "../utils/require-auth";
import { declareRouteAuth } from "../utils/route-auth";
import { registerGarageRoute } from "./garage-contract";

const {
  userId: _vehicleOwner,
  evVersion: _evFormat,
  ...vehicleColumns
} = getTableColumns(personalVehicle);

type GarageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const VEHICLE_NAME_TAKEN = {
  error: "A vehicle with this name already exists",
  code: "VEHICLE_NAME_TAKEN",
} as const;

/** The transaction has already rolled back; only a repeated name becomes a 409. */
function rethrowUnlessNameTaken(error: unknown): typeof VEHICLE_NAME_TAKEN {
  if (isUniqueViolation(error, PERSONAL_VEHICLE_NAME_UNIQUE)) return VEHICLE_NAME_TAKEN;
  throw error;
}

/** Empty garages have no vehicle row to lock; serialize on their owning account. */
async function lockGarage(tx: GarageTransaction, userId: string): Promise<void> {
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
}

export const garageRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "session");

  // Every route here is per-user; authenticate once so no handler can forget
  // the check and serve another user's garage.
  fastify.addHook("onRequest", requireAuthHook);
  // Keep account data out of shared caches.
  fastify.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  registerGarageRoute(fastify, "listGarageVehicles", async (req, reply) => {
    const userId = getUserId(req);
    const vehicles = await db
      .select(vehicleColumns)
      .from(personalVehicle)
      .where(eq(personalVehicle.userId, userId))
      .orderBy(desc(personalVehicle.isDefault), asc(personalVehicle.name));
    return reply.send({ vehicles });
  });

  registerGarageRoute(fastify, "createGarageVehicle", async (req, reply) => {
    const userId = getUserId(req);
    const draft = normalizeVehicleDraft(req.body);
    if (!draft.ok) return reply.status(400).send({ error: draft.reason });

    const created = await db
      .transaction(async (tx) => {
        await lockGarage(tx, userId);
        const counted = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(personalVehicle)
          .where(eq(personalVehicle.userId, userId));
        const existing = counted[0]?.count ?? 0;
        if (existing >= MAX_VEHICLES_PER_USER) return null;
        const isDefault = draft.value.isDefault || existing === 0;
        if (isDefault) {
          await tx
            .update(personalVehicle)
            .set({ isDefault: false })
            .where(eq(personalVehicle.userId, userId));
        }
        const [row] = await tx
          .insert(personalVehicle)
          .values({ userId, ...draft.value, ...evSpecColumns(draft.value.ev), isDefault })
          .returning({ id: personalVehicle.id });
        if (!row) throw new Error("Vehicle was not created");
        return { id: row.id, ...draft.value, isDefault };
      })
      .catch(rethrowUnlessNameTaken);
    if (!created)
      return reply.status(409).send({ error: "vehicle limit reached", code: "VEHICLE_LIMIT" });
    if ("code" in created) return reply.status(409).send(created);
    return reply.send(created);
  });

  registerGarageRoute(fastify, "updateGarageVehicle", async (req, reply) => {
    const userId = getUserId(req);
    const { id } = req.params;

    const error = await db
      .transaction(async (tx) => {
        await lockGarage(tx, userId);
        const existing = await tx
          .select()
          .from(personalVehicle)
          .where(and(eq(personalVehicle.id, id), eq(personalVehicle.userId, userId)))
          .limit(1);
        if (existing.length === 0) return { status: 404, error: "Vehicle not found" };
        const draft = normalizeVehicleDraft({
          ...existing[0],
          ...req.body,
        });
        if (!draft.ok) return { status: 400, error: draft.reason };
        if (draft.value.isDefault) {
          await tx
            .update(personalVehicle)
            .set({ isDefault: false })
            .where(and(eq(personalVehicle.userId, userId), ne(personalVehicle.id, id)));
        }
        await tx
          .update(personalVehicle)
          .set({ ...draft.value, ...evSpecColumns(draft.value.ev) })
          .where(and(eq(personalVehicle.id, id), eq(personalVehicle.userId, userId)));
        return null;
      })
      .catch(rethrowUnlessNameTaken);
    if (error && "code" in error) return reply.status(409).send(error);
    if (error) return reply.status(error.status).send({ error: error.error });
    return reply.send({ ok: true });
  });

  registerGarageRoute(fastify, "deleteGarageVehicle", async (req, reply) => {
    const userId = getUserId(req);
    const { id } = req.params;

    const deleted = await db.transaction(async (tx) => {
      await lockGarage(tx, userId);
      const [existing] = await tx
        .select({ id: personalVehicle.id, isDefault: personalVehicle.isDefault })
        .from(personalVehicle)
        .where(and(eq(personalVehicle.id, id), eq(personalVehicle.userId, userId)))
        .limit(1);
      if (existing === undefined) return false;
      await tx
        .delete(personalVehicle)
        .where(and(eq(personalVehicle.id, id), eq(personalVehicle.userId, userId)));
      if (existing.isDefault) {
        const [next] = await tx
          .select({ id: personalVehicle.id })
          .from(personalVehicle)
          .where(eq(personalVehicle.userId, userId))
          .orderBy(asc(personalVehicle.createdAt), asc(personalVehicle.id))
          .limit(1);
        if (next)
          await tx
            .update(personalVehicle)
            .set({ isDefault: true })
            .where(and(eq(personalVehicle.id, next.id), eq(personalVehicle.userId, userId)));
      }
      return true;
    });
    if (!deleted) return reply.status(404).send({ error: "Vehicle not found" });
    return reply.send({ ok: true });
  });
};
