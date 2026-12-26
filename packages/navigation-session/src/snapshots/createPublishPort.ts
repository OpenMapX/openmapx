import type { PublishPort } from "../effects";
import type { PagePort } from "../navigationCoordinatorTypes";
import type { NavigationSessionStore } from "../sessionStore";
import { groundFullSnapshot, groundProgressSnapshot } from "./groundSnapshot";
import { SnapshotPublisher } from "./SnapshotPublisher";
import { transitFullSnapshot, transitProgressSnapshot } from "./transitSnapshot";

/**
 * The publish side of the effect runner.
 *
 * Snapshots are always built from the *authoritative* session read back out of
 * storage, never from whatever the caller happened to be holding. That is what
 * makes a snapshot after a reload correct by construction: the page gets what
 * was committed, not a memory of what someone intended to commit.
 */

export interface PublishPortDeps {
  repository: NavigationSessionStore;
  show: PagePort["show"];
  now: () => number;
  progressIntervalMs?: number;
  reconcileSurface?: () => Promise<void>;
  /** Another screen that follows the trip, such as the car's. */
  publishElsewhere?: (nowMs: number, immediate: boolean) => Promise<void>;
}

export interface PublishPortHandle {
  port: PublishPort;
  publisher: SnapshotPublisher;
}

export function createPublishPort(deps: PublishPortDeps): PublishPortHandle {
  const publisher = new SnapshotPublisher({
    deliver: (snapshot) => deps.show(snapshot),
    now: deps.now,
    progressIntervalMs: deps.progressIntervalMs,
  });

  const port: PublishPort = {
    snapshot: async (immediate) => {
      // Independent of bridge availability, including a terminal/no-row state.
      await deps.reconcileSurface?.().catch(() => undefined);
      try {
        await deps.publishElsewhere?.(deps.now(), immediate);
      } catch {
        // Another screen's failure must not suppress this one.
      }
      const session = await deps.repository.loadActive(deps.now());
      // A page learns of a trip once it has started, by the answer to its command.
      if (!session || session.status === "preparing") return;

      // A full snapshot for anything that changed what the page is rendering
      // against; a delta for ordinary movement along something it already has.
      const snapshot =
        session.kind === "ground"
          ? immediate
            ? groundFullSnapshot(session)
            : groundProgressSnapshot(session)
          : immediate
            ? transitFullSnapshot(session)
            : transitProgressSnapshot(session);
      publisher.offer(snapshot, { immediate });
    },
  };

  return { port, publisher };
}
