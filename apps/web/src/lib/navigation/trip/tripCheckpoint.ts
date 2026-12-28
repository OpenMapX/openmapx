import { type NavProgress, type Route, STORAGE_KEYS } from "@openmapx/core";
import {
  isMobileSessionExpired,
  type MobileNavigationSession,
  parseMobileSession,
  travellerPosition,
} from "@openmapx/core/navigation";
import { apiClient, endSharedTrip } from "@openmapx/core/navigation/api";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { idbDelete, idbGet, idbSet } from "../../idbStore";
import type { RoutePosition } from "../useOfflineRouteCoverage";

/** A trip as this browser keeps it, so that it can go on after a reload. */
export interface SavedTrip {
  /** The account that started it, or null for a visitor without one. */
  ownerId: string | null;
  session: MobileNavigationSession;
}

/** One state of a kept trip; another tab may have gone on with it since. */
export interface SavedTripState {
  sessionId: string;
  revision: number;
}

/** What the page needs to offer a kept trip. The trip itself stays where it is kept. */
export interface TripOffer extends SavedTripState {
  ownerId: string | null;
  /** The drive is done, and the walk from the car park is still to come. */
  arrivedAtParking: boolean;
  /** Whether other people follow the trip once it goes on. */
  shared: boolean;
  /** Where the trip leads, or by which road. */
  title?: string;
  /** The route of a road trip. */
  route: (RoutePosition & { distance: number }) | null;
}

const KEY = STORAGE_KEYS.navigationSession.key;

/**
 * The kept trip belongs to one tab at a time, which holds this lock for as long
 * as it guides along it. A second tab would otherwise overwrite the trip of the
 * first, or offer to go on with it while it is under way. Without Web Locks the
 * tabs do not know of each other.
 */
const LOCK = KEY;

/** Claims the kept trip until the returned function is called; null while another tab has it. */
function claimSavedTrip(): Promise<(() => void) | null> {
  const { locks } = navigator;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    locks
      .request(LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) resolve(null);
        else await new Promise<void>((release) => resolve(release));
      })
      .catch(() => resolve(null));
  });
}

/** Runs `task` as soon as no tab guides along the kept trip. */
function onceUnclaimed<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  const { locks } = navigator;
  return locks ? locks.request(LOCK, { signal }, task) : task();
}

/** The session schema leaves an itinerary open; without a place it leads to there is no trip to go on with. */
function hasTrip({ kind, payload }: MobileNavigationSession): boolean {
  if (kind === "ground") return true;
  const { legs } = payload.startPackage.itinerary;
  return Array.isArray(legs) && !!legs.at(-1)?.to;
}

/** The saved trip, unless it is unreadable or too old, in which case it is removed. */
export async function readSavedTrip(nowMs = Date.now()): Promise<SavedTrip | null> {
  const raw = await idbGet<{ ownerId?: unknown; session?: unknown }>(KEY);
  if (raw === undefined) return null;
  const { ownerId, session } = raw ?? {};
  const parsed = parseMobileSession(session);
  if (
    !parsed.ok ||
    !hasTrip(parsed.session) ||
    isMobileSessionExpired(parsed.session, nowMs) ||
    (ownerId !== null && typeof ownerId !== "string")
  ) {
    await clearSavedTrip();
    return null;
  }
  return { ownerId, session: parsed.session };
}

/** People who know that a trip arrived hear nothing more of it. */
function isShared({ sharing, status }: MobileNavigationSession): boolean {
  return sharing !== undefined && status === "active";
}

export function offerOf({ ownerId, session }: SavedTrip): TripOffer {
  const { sessionId, revision, status, kind, payload } = session;
  const arrivedAtParking = status === "arrived";
  const shared = isShared(session);
  const offer = { ownerId, sessionId, revision, arrivedAtParking, shared };
  if (kind === "transit") {
    const { legs } = payload.startPackage.itinerary as unknown as TripItinerary;
    return { ...offer, title: legs.at(-1)?.to.name, route: null };
  }
  const { journey } = payload.startPackage;
  const { distance, geometry, summary } = payload.startPackage.route as unknown as Route;
  const progress = payload.progress as unknown as NavProgress | null;
  const position = progress ? travellerPosition(progress) : undefined;
  return {
    ...offer,
    title: arrivedAtParking ? journey?.waypoints.at(-1)?.label : summary,
    route: { distance, geometry, position },
  };
}

/**
 * The trip to offer to `ownerId`, as soon as no other tab guides along it. The
 * trip of another account is removed.
 */
export function savedTripOf(
  ownerId: string | null,
  signal: AbortSignal,
): Promise<TripOffer | null> {
  return onceUnclaimed(signal, async () => {
    const saved = await readOwnTrip();
    if (!saved) return null;
    if (saved.ownerId === ownerId) return offerOf(saved);
    await discard(saved);
    return null;
  });
}

function isAt({ session }: SavedTrip, { sessionId, revision }: SavedTripState): boolean {
  return session.sessionId === sessionId && session.revision === revision;
}

/** Removes the saved trip that was `offered`, unless another tab went on with it. */
export async function forgetSavedTrip(offered: SavedTripState): Promise<void> {
  await onceUnclaimed(AbortSignal.timeout(5_000), async () => {
    const saved = await readSavedTrip();
    if (saved && isAt(saved, offered)) await discard(saved);
  }).catch(() => undefined);
}

function clearSavedTrip(): Promise<void> {
  return idbDelete(KEY);
}

/** Removes a trip that nobody goes on with. */
async function discard({ session }: SavedTrip): Promise<void> {
  await clearSavedTrip();
  if (isShared(session)) endShareOf(session);
}

/**
 * The people who follow the trip are told that it is over if the server can be
 * reached now; otherwise its share runs out there by itself.
 */
function endShareOf({ sharing }: MobileNavigationSession): void {
  if (sharing) void endSharedTrip(sharing.publishKey, apiClient).catch(() => undefined);
}

/**
 * The saved trip as its account may go on with it: a share that somebody else
 * made of it while signed in here ends, so the trip never tells their followers more.
 * Also after the arrival, of which they may not have heard.
 */
async function readOwnTrip(): Promise<SavedTrip | null> {
  const saved = await readSavedTrip();
  if (!saved?.session.sharing || saved.session.sharing.ownerId === saved.ownerId) return saved;
  const { sharing: _foreign, ...session } = saved.session;
  const own = { ...saved, session } as SavedTrip;
  await idbSet(KEY, own);
  endShareOf(saved.session);
  return own;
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
 * Whether the trip follows something else since, or has come to another part of the
 * way. The way to set off is said and shown at the start only, so not after a reload.
 */
function hasTurned(before: MobileNavigationSession, now: MobileNavigationSession): boolean {
  // A kept trip that is behind what the people who follow it were told, or whose
  // share has ended since, could tell them nothing more.
  if (before.sharing !== now.sharing) return true;
  if (
    before.sessionId !== now.sessionId ||
    before.status !== now.status ||
    before.payload.startPackage !== now.payload.startPackage
  )
    return true;
  if (before.kind === "ground" && now.kind === "ground")
    return before.payload.tickState.atStart !== now.payload.tickState.atStart;
  if (before.kind !== "transit" || now.kind !== "transit") return false;
  const [was, is] = [before.payload.tickState, now.payload.tickState];
  return (
    was.currentLegIndex !== is.currentLegIndex ||
    was.phase !== is.phase ||
    was.lastActionId !== is.lastActionId
  );
}

/**
 * Keeps the trip under way in this browser. It is written when what it follows
 * or its state changes, and otherwise at most every few seconds: a route is
 * large, and a position is soon replaced by the next one.
 */
export class TripCheckpoint {
  private saved: { session: MobileNavigationSession; atMs: number } | null = null;
  private claimed: Promise<(() => void) | null> | null = null;

  /** The account the trip belongs to; undefined while that is not known, and then nothing is kept. */
  ownerId: string | null | undefined;

  save(session: MobileNavigationSession, nowMs = Date.now()): void {
    if (!worthKeeping(session)) {
      this.clear();
      return;
    }
    const { ownerId, saved: before } = this;
    if (ownerId === undefined) return;
    if (before && !hasTurned(before.session, session) && nowMs - before.atMs < CHECKPOINT_MS) {
      return;
    }
    const saved = { session, atMs: nowMs };
    this.saved = saved;
    void this.claim().then((claimed) => {
      if (this.saved !== saved) return;
      if (claimed) void idbSet(KEY, { ownerId, session } satisfies SavedTrip);
      // The browser keeps the trip of another tab. That may have ended by the next position.
      else this.saved = null;
    });
  }

  clear(): void {
    this.saved = null;
    this.release(clearSavedTrip);
  }

  /**
   * The kept trip that was `offered`, for this page to go on with. Null when
   * another tab has done so, when it is not there any more, or when `wanted`
   * does not say so now that it has been read.
   */
  async take(offered: SavedTripState, wanted: () => boolean): Promise<SavedTrip | null> {
    if (!(await this.claim())) return null;
    const saved = await readOwnTrip();
    if (saved && isAt(saved, offered) && wanted()) return saved;
    if (!this.saved) this.release();
    return null;
  }

  private async claim(): Promise<boolean> {
    this.claimed ??= claimSavedTrip();
    const { claimed } = this;
    if (await claimed) return true;
    if (this.claimed === claimed) this.claimed = null;
    return false;
  }

  /** Leaves the kept trip to other tabs, after `last` if this one had it. */
  private release(last: () => Promise<void> = async () => {}): void {
    const { claimed } = this;
    this.claimed = null;
    void claimed?.then(async (release) => {
      if (!release) return;
      await last();
      release();
    });
  }
}
