import { MOBILE_PROTOCOL_MAX, routeFingerprint } from "@openmapx/core/navigation";
import { groundFullSnapshot, groundProgressSnapshot } from "@openmapx/navigation-session";
import type { SessionRepository } from "../storage/SessionRepository";
import { buildCarTripProjection } from "./CarTripProjection";
import { activeLimitCredit } from "./carRowCredit";
import { nativeCar } from "./nativeCar";

let sequence = 0;
let pending: ReturnType<typeof setTimeout> | null = null;
let queue = Promise.resolve();
let last: {
  instance: string;
  id: string;
  revision: number;
  at: number;
  fingerprint?: string;
  ownership?: string;
} | null = null;
/** Read committed state independently of whether the phone document accepted its message. */
export function publishCarState(
  repository: SessionRepository,
  now: number,
  immediate = false,
  forceFull = false,
): Promise<void> {
  const work = queue.then(() => publish(repository, now, immediate, forceFull));
  queue = work.catch(() => {});
  return work;
}
async function publish(
  repository: SessionRepository,
  now: number,
  immediate: boolean,
  forceFull: boolean,
): Promise<void> {
  const native = nativeCar();
  if (!native) return;
  const session = await repository.loadActive(now);
  if (!session && !(await repository.ownsDeviceWork())) return;
  if (last && last.instance !== repository.instance) last = null;
  if (session?.kind !== "ground" || session.status !== "active") {
    if (pending) clearTimeout(pending);
    pending = null;
    const terminalSession =
      session?.kind === "ground" &&
      ["arrived", "stopped", "expired", "error"].includes(session.status)
        ? session
        : null;
    const previous =
      last ??
      (terminalSession
        ? { id: terminalSession.sessionId, revision: terminalSession.revision, at: now }
        : null);
    const ack = previous ? await repository.readTerminalAck(previous.id) : null;
    const terminal = JSON.stringify({
      origin: repository.instance,
      projection: null,
      message: previous
        ? {
            protocolVersion: MOBILE_PROTOCOL_MAX,
            type: "session.stopped",
            messageId: `car-${++sequence}`,
            channelNonce: "car-native",
            sentAtMs: now,
            payload: {
              sessionId: previous.id,
              revision: ack?.finalRevision ?? terminalSession?.revision ?? previous.revision,
              finalStatus: ack?.finalStatus ?? terminalSession?.status ?? "stopped",
            },
          }
        : null,
    });
    last = null;
    await native.publish(terminal);
    return;
  }
  if (last?.id === session.sessionId) {
    if (session.revision < last.revision) return;
    if (!immediate && now - last.at < 1000) {
      if (!pending)
        pending = setTimeout(
          () => {
            pending = null;
            void publishCarState(repository, Date.now(), false).catch(() => {});
          },
          1000 - (now - last.at),
        );
      return;
    }
  }
  if (pending) clearTimeout(pending);
  pending = null;
  const fingerprint = routeFingerprint(session.payload.startPackage.route.geometry);
  // A geometry fingerprint alone misses replacement receipts on the same road.
  const badge = activeLimitCredit(
    session.payload.startPackage,
    session.payload.progress,
    session.payload.currentSpeedLimit,
  );
  const ownership = JSON.stringify([
    badge,
    [session.payload.startPackage.route, ...session.payload.startPackage.alternatives].map(
      ({ contributors, fieldContributors, geometryContributors }) => [
        contributors,
        fieldContributors,
        geometryContributors,
      ],
    ),
  ]);
  const fullNeeded =
    forceFull ||
    immediate ||
    last?.id !== session.sessionId ||
    last.fingerprint !== fingerprint ||
    last.ownership !== ownership;
  const snapshot = fullNeeded ? groundFullSnapshot(session) : groundProgressSnapshot(session);
  // The route is the stored trip's own, which every reader shares, so the credit goes on a copy.
  if (snapshot.type === "full")
    snapshot.route = { ...snapshot.route, carSpeedLimitContributors: badge };
  const next = {
    instance: repository.instance,
    id: session.sessionId,
    revision: session.revision,
    at: now,
    fingerprint,
    ownership,
  };
  await native.publish(
    JSON.stringify({
      origin: repository.instance,
      projection: buildCarTripProjection(
        {
          ...snapshot,
          route: session.payload.startPackage.route,
          locale: session.locale,
          units: session.units,
        },
        now,
      ),
      message: {
        protocolVersion: MOBILE_PROTOCOL_MAX,
        type: "snapshot.update",
        messageId: `car-${++sequence}`,
        channelNonce: "car-native",
        sentAtMs: now,
        payload: { snapshot },
        sessionId: session.sessionId,
        revision: session.revision,
      },
    }),
  );
  last = next;
}
