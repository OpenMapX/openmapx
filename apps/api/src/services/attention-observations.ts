import type { AttentionInput } from "@openmapx/core/api-contracts";
import { and, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import { db } from "../db";
import { attentionItem, attentionNotification, attentionObservation } from "../db/schema";
import { listAttentionKeysUnder } from "./attention";
import { SCHEDULE_OBSERVATION } from "./backup-schedule-observation";

/** When a key's item is raised and cleared, in consecutive readings. */
export interface KeyRule {
  raiseAfter: number;
  clearAfter: number;
  /** The bad streak must also have lasted this long before the item is raised. */
  raiseAfterMs?: number;
  escalate?: { afterBad: number; severity: "critical" };
}

/**
 * What a probe found for one key in one run. A `data` reading stores probe
 * data, keeps both counts and raises and resolves nothing.
 */
export type Reading =
  | { key: string; kind: "bad"; rule: KeyRule; item: AttentionInput; data?: unknown }
  | { key: string; kind: "good"; rule: KeyRule; data?: unknown }
  | { key: string; kind: "data"; data: unknown };

export interface StoredObservation {
  key: string;
  badCount: number;
  goodCount: number;
  /** Start of the current streak. */
  since: Date;
  data: unknown;
}

export interface ObservationStep {
  write: StoredObservation | "delete" | "none";
  attention: { raise: AttentionInput } | { resolve: string } | null;
}

const ACKNOWLEDGED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OBSERVATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const NOTIFICATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const carriesData = (data: unknown) => data !== undefined && data !== null;

/**
 * The next stored state of one key and what to do with its item. A streak
 * starts when the previous row's count of the reading's kind is zero, so a
 * row reset to zero counts, or one written only for its data, starts a fresh
 * streak at `now`.
 */
export function stepObservation(
  previous: StoredObservation | null,
  reading: Reading,
  itemExists: boolean,
  now: Date,
): ObservationStep {
  if (reading.kind === "data") {
    if (previous) return { write: { ...previous, data: reading.data ?? null }, attention: null };
    if (!carriesData(reading.data)) return { write: "none", attention: null };
    return {
      write: { key: reading.key, badCount: 0, goodCount: 0, since: now, data: reading.data },
      attention: null,
    };
  }
  const data = reading.data !== undefined ? reading.data : (previous?.data ?? null);
  if (reading.kind === "bad") {
    const continues = previous !== null && previous.goodCount === 0 && previous.badCount > 0;
    const since = continues ? previous.since : now;
    const badCount = continues ? previous.badCount + 1 : 1;
    const write: StoredObservation = { key: reading.key, badCount, goodCount: 0, since, data };
    const { rule } = reading;
    const due =
      badCount >= rule.raiseAfter &&
      (rule.raiseAfterMs === undefined || now.getTime() - since.getTime() >= rule.raiseAfterMs);
    if (!itemExists && !due) return { write, attention: null };
    const { escalate } = rule;
    const raise =
      escalate && badCount >= escalate.afterBad
        ? { ...reading.item, severity: escalate.severity }
        : reading.item;
    return { write, attention: { raise } };
  }
  const continues = previous !== null && previous.badCount === 0 && previous.goodCount > 0;
  const since = continues ? previous.since : now;
  const goodCount = continues ? previous.goodCount + 1 : 1;
  const cleared = goodCount >= reading.rule.clearAfter;
  const attention = cleared && itemExists ? { resolve: reading.key } : null;
  const itemAfter = itemExists && !attention;
  const withData = carriesData(reading.data) || carriesData(previous?.data);
  if (cleared && !itemAfter && !withData) return { write: "delete", attention };
  if (!previous && !itemExists && !withData) return { write: "none", attention };
  return { write: { key: reading.key, badCount: 0, goodCount, since, data }, attention };
}

/** Where the sweep keeps its observations and finds the stored items of its prefixes. */
export interface ObservationStore {
  read(prefixes: readonly string[]): Promise<Map<string, StoredObservation>>;
  itemKeys(prefixes: readonly string[]): Promise<Set<string>>;
  write(observation: StoredObservation): Promise<void>;
  remove(key: string): Promise<void>;
}

export function createDatabaseObservationStore(database: typeof db = db): ObservationStore {
  return {
    async read(prefixes) {
      if (prefixes.length === 0) return new Map();
      const rows = await database
        .select()
        .from(attentionObservation)
        .where(
          or(...prefixes.map((prefix) => sql`starts_with(${attentionObservation.key}, ${prefix})`)),
        );
      return new Map(
        rows.map((row) => [
          row.key,
          {
            key: row.key,
            badCount: row.badCount,
            goodCount: row.goodCount,
            since: row.since,
            data: row.data ?? null,
          },
        ]),
      );
    },
    async itemKeys(prefixes) {
      return new Set(await listAttentionKeysUnder(prefixes, database));
    },
    async write(observation) {
      const values = {
        badCount: observation.badCount,
        goodCount: observation.goodCount,
        since: observation.since,
        data: carriesData(observation.data) ? (observation.data as Record<string, unknown>) : null,
        updatedAt: sql`now()`,
      };
      await database
        .insert(attentionObservation)
        .values({ key: observation.key, ...values })
        .onConflictDoUpdate({ target: attentionObservation.key, set: values });
    },
    async remove(key) {
      await database.delete(attentionObservation).where(eq(attentionObservation.key, key));
    },
  };
}

/**
 * Deletes acknowledged `acknowledge` items and observations after 7 days, and
 * settled notifications after 30.
 */
export async function pruneAttentionState(
  now: Date,
  database: typeof db = db,
): Promise<{ observations: number; acknowledged: number; notifications: number }> {
  const acknowledgedBefore = new Date(now.getTime() - ACKNOWLEDGED_RETENTION_MS);
  const observedBefore = new Date(now.getTime() - OBSERVATION_RETENTION_MS);
  const settledBefore = new Date(now.getTime() - NOTIFICATION_RETENTION_MS);
  const acknowledged = await database
    .delete(attentionItem)
    .where(
      and(
        eq(attentionItem.clearance, "acknowledge"),
        lt(attentionItem.acknowledgedAt, acknowledgedBefore),
      ),
    )
    .returning({ key: attentionItem.key });
  const observations = await database
    .delete(attentionObservation)
    // This single on/off marker changes only when the host changes the schedule.
    // The next transition can come after months of downtime.
    .where(
      and(
        ne(attentionObservation.key, SCHEDULE_OBSERVATION),
        lt(attentionObservation.updatedAt, observedBefore),
      ),
    )
    .returning({ key: attentionObservation.key });
  const notifications = await database
    .delete(attentionNotification)
    .where(
      and(
        inArray(attentionNotification.status, ["sent", "failed", "canceled"]),
        lt(attentionNotification.updatedAt, settledBefore),
      ),
    )
    .returning({ id: attentionNotification.id });
  return {
    observations: observations.length,
    acknowledged: acknowledged.length,
    notifications: notifications.length,
  };
}
