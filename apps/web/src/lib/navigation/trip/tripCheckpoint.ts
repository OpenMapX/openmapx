import { STORAGE_KEYS } from "@openmapx/core";
import {
  isMobileSessionExpired,
  type MobileNavigationSession,
  parseMobileSession,
} from "@openmapx/core/navigation";
import { idbDelete, idbGet, idbSet } from "../../idbStore";

/** A trip as this browser keeps it, so that it can go on after a reload. */
export interface SavedTrip {
  /** The account that started it, or null for a visitor without one. */
  ownerId: string | null;
  session: MobileNavigationSession;
}

const KEY = STORAGE_KEYS.navigationSession.key;

/** The saved trip, unless it is unreadable or too old, in which case it is removed. */
export async function readSavedTrip(nowMs = Date.now()): Promise<SavedTrip | null> {
  const raw = await idbGet<{ ownerId?: unknown; session?: unknown }>(KEY);
  if (raw === undefined) return null;
  const { ownerId, session } = raw ?? {};
  const parsed = parseMobileSession(session);
  if (
    !parsed.ok ||
    isMobileSessionExpired(parsed.session, nowMs) ||
    (ownerId !== null && typeof ownerId !== "string")
  ) {
    await clearSavedTrip();
    return null;
  }
  return { ownerId, session: parsed.session };
}

export function clearSavedTrip(): Promise<void> {
  return idbDelete(KEY);
}

/** How much of a trip may be lost with the page. */
const CHECKPOINT_MS = 15_000;

/** An arrival is worth keeping only while the walk from the car park is still to come. */
function worthKeeping(session: MobileNavigationSession): boolean {
  if (session.status !== "arrived" || session.kind !== "ground") return session.status === "active";
  const { parkingLeg, journey } = session.payload.startPackage;
  return parkingLeg === true && journey !== undefined;
}

/**
 * Keeps the trip under way in this browser. It is written when what it follows
 * or its state changes, and otherwise at most every few seconds: a route is
 * large, and a position is soon replaced by the next one.
 */
export class TripCheckpoint {
  private saved: { session: MobileNavigationSession; atMs: number } | null = null;

  /** The account the trip belongs to; undefined while that is not known, and then nothing is kept. */
  ownerId: string | null | undefined;

  save(session: MobileNavigationSession, nowMs = Date.now()): void {
    if (!worthKeeping(session)) {
      this.clear();
      return;
    }
    const { ownerId, saved } = this;
    if (ownerId === undefined) return;
    if (
      saved?.session.sessionId === session.sessionId &&
      saved.session.status === session.status &&
      saved.session.payload.startPackage === session.payload.startPackage &&
      nowMs - saved.atMs < CHECKPOINT_MS
    ) {
      return;
    }
    this.saved = { session, atMs: nowMs };
    void idbSet(KEY, { ownerId, session } satisfies SavedTrip);
  }

  clear(): void {
    this.saved = null;
    void clearSavedTrip();
  }
}
