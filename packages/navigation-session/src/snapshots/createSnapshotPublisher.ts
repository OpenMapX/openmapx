import type { MobileNavigationSession, NativeSnapshot } from "@openmapx/core/navigation";
import type { PagePort } from "../navigationCoordinatorTypes";
import type { NavigationSessionStore } from "../sessionStore";
import { groundFullSnapshot, groundProgressSnapshot } from "./groundSnapshot";
import { transitFullSnapshot, transitProgressSnapshot } from "./transitSnapshot";

/**
 * How often a page behind a bridge hears about progress.
 *
 * The engine can produce a new position several times a second, and each one
 * that the page hears of costs a trip over the bridge. Ordinary progress is
 * therefore limited to once a second, while anything the user must not miss
 * goes at once.
 *
 * What comes too early is dropped, never held or queued. A progress snapshot
 * carries every value a progress commit can change, so the next one says
 * everything the dropped one would have, and a position held for later would
 * only show where the user used to be.
 */
export const PROGRESS_INTERVAL_MS = 1_000;

export interface SnapshotPublisherDeps {
  repository: Pick<NavigationSessionStore, "loadActive">;
  page: Pick<PagePort, "show" | "inPage">;
  now: () => number;
  /** The least time between two progress snapshots; 0 shows each one. */
  progressIntervalMs?: number;
  reconcileSurface?: () => Promise<void>;
  /** Another screen that follows the trip, such as the car's. */
  publishElsewhere?: (nowMs: number, immediate: boolean) => Promise<void>;
}

/** Everything a page needs to show the trip. */
export function fullSnapshot(
  session: MobileNavigationSession,
  nowMs: number,
  inPage?: boolean,
): NativeSnapshot {
  return session.kind === "ground"
    ? groundFullSnapshot(session, inPage, nowMs)
    : transitFullSnapshot(session);
}

/**
 * Brings every screen in line with the trip and returns the trip.
 *
 * A snapshot is always built from the session as it is stored, never from
 * whatever the caller happened to be holding. That makes one after a reload
 * correct by construction: the page gets what was committed.
 */
export function createSnapshotPublisher(deps: SnapshotPublisherDeps) {
  const { repository, page, now, progressIntervalMs = PROGRESS_INTERVAL_MS } = deps;
  let shownAtMs = Number.NEGATIVE_INFINITY;

  return async (immediate: boolean): Promise<MobileNavigationSession | null> => {
    // Independent of the page, also when there is no trip any more.
    await deps.reconcileSurface?.().catch(() => undefined);
    // Another screen's failure must not suppress this one.
    await deps.publishElsewhere?.(now(), immediate).catch(() => undefined);
    const session = await repository.loadActive(now());
    // A page learns of a trip once it has started, by the answer to its command.
    if (!session || session.status === "preparing") return session;
    // A clock that is set back must not silence the trip until it has caught up.
    if (!immediate && Math.abs(now() - shownAtMs) < progressIntervalMs) return session;

    // A full snapshot for anything that changed what the page is rendering
    // against; a delta for ordinary movement along something it already has.
    const snapshot = immediate
      ? fullSnapshot(session, now(), page.inPage)
      : session.kind === "ground"
        ? groundProgressSnapshot(session, now())
        : transitProgressSnapshot(session);
    // Not queued when there is no page: one that opens asks for a full snapshot.
    if (page.show(snapshot)) shownAtMs = now();
    return session;
  };
}
