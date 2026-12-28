import { createHash } from "node:crypto";
import {
  MAX_TRIP_OWNER_NAME,
  type PublicTrip,
  type TripProgressUpdate,
} from "@openmapx/core/api-contracts";
import { and, eq, gt } from "drizzle-orm";
import { db } from "../db/index";
import { session } from "../db/schema";
import { generateShareToken, hashShareToken } from "./share-links";

/**
 * The trips people share while they travel. They live only in the memory of
 * this process and are written nowhere: a restart ends them all, and another
 * API process does not know them.
 */
const shares = new Map<string, TripShare>();

interface TripShare {
  userId: string;
  /** The sign-in that made it, which it does not outlive. */
  sessionId: string;
  /** The trip's own count at its last update. */
  revision: number;
  /** Exactly what the people with the link get. */
  shown: PublicTrip;
  endsAt: number;
  /** When it goes away unless something newer comes in. */
  goneAt: number;
  removal?: NodeJS.Timeout;
}

/*
 * A share goes away by itself, so that a device that falls silent never leaves
 * a position behind for long. A trip lasts a day at most.
 */
const FIRST_UPDATE_MS = 15 * 60_000;
const LAST_UPDATE_MS = 60 * 60_000;
const LONGEST_TRIP_MS = 24 * 60 * 60_000;
export const MAX_TRIP_SHARES = 10_000;

/** Whoever has the link cannot work out the key that writes. */
function tokenOf(publishKey: string): string {
  return createHash("sha256")
    .update(`openmapx-trip-share:${publishKey}`, "utf8")
    .digest("base64url");
}

function show(id: string, share: TripShare, shown: PublicTrip, forMs: number): void {
  const now = Date.now();
  share.shown = shown;
  share.goneAt = Math.min(now + forMs, share.endsAt);
  clearTimeout(share.removal);
  share.removal = setTimeout(() => shares.delete(id), share.goneAt - now).unref();
}

function end(id: string, share: TripShare): void {
  show(id, share, { type: "trip", status: "ended" }, LAST_UPDATE_MS);
}

function remove(id: string, share: TripShare): void {
  clearTimeout(share.removal);
  shares.delete(id);
}

/** The database knows it, whichever way and in whichever process a sign-in ended. */
async function isSignedIn(sessionId: string): Promise<boolean> {
  const signIns = await db
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.id, sessionId), gt(session.expiresAt, new Date())))
    .limit(1);
  return signIns.length > 0;
}

/**
 * The share, if there still is one and the sign-in that made it. The deadline is
 * compared here too, because timers of a machine that slept are late.
 */
async function existing(id: string): Promise<TripShare | null> {
  const share = shares.get(id);
  if (!share) return null;
  if ((await isSignedIn(share.sessionId)) && Date.now() < share.goneAt) return share;
  remove(id, share);
  return null;
}

/** Starts the account's share, which ends the one before. A refusal changes nothing. */
export async function startTripShare(owner: {
  userId: string;
  sessionId: string;
  name: string;
}): Promise<{ publishKey: string; token: string } | "full" | "signed-out"> {
  if (!(await isSignedIn(owner.sessionId))) return "signed-out";
  const before = [...shares].filter(([, { userId }]) => userId === owner.userId);
  const isOver = ([, { shown }]: (typeof before)[number]) => shown.status === "ended";
  if (shares.size - before.filter(isOver).length >= MAX_TRIP_SHARES) return "full";
  for (const entry of before) (isOver(entry) ? remove : end)(...entry);
  const publishKey = generateShareToken();
  const token = tokenOf(publishKey);
  const id = hashShareToken(token);
  const now = Date.now();
  const share: TripShare = {
    userId: owner.userId,
    sessionId: owner.sessionId,
    revision: -1,
    shown: {
      type: "trip",
      status: "waiting",
      ownerName: owner.name.slice(0, MAX_TRIP_OWNER_NAME),
    },
    endsAt: now + LONGEST_TRIP_MS,
    goneAt: now,
  };
  shares.set(id, share);
  show(id, share, share.shown, FIRST_UPDATE_MS);
  return { publishKey, token };
}

/**
 * False when the share is unknown or over. An update that is not newer changes
 * nothing, but whoever has the key can end the share at any time.
 */
export async function recordTripProgress(update: TripProgressUpdate): Promise<boolean> {
  const { publishKey, revision, progress } = update;
  const id = hashShareToken(tokenOf(publishKey));
  const share = await existing(id);
  if (!share || share.shown.status === "ended") return false;
  if (progress.status === "ended") {
    end(id, share);
  } else if (revision > share.revision) {
    share.revision = revision;
    const { ownerName } = share.shown;
    show(id, share, { type: "trip", ownerName, ...progress }, LAST_UPDATE_MS);
  }
  return true;
}

export async function sharedTrip(token: string): Promise<PublicTrip | null> {
  return (await existing(hashShareToken(token)))?.shown ?? null;
}

/** False unless the link shows a trip this account shares right now. */
export async function endTripShare(userId: string, token: string): Promise<boolean> {
  const id = hashShareToken(token);
  const share = await existing(id);
  if (share?.userId !== userId || share.shown.status === "ended") return false;
  end(id, share);
  return true;
}

/** Test hook. */
export function resetTripSharesForTests(): void {
  for (const [id, share] of shares) remove(id, share);
}
