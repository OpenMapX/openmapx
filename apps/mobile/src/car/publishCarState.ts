import { MOBILE_PROTOCOL_MAX, routeFingerprint } from "@openmapx/core/navigation";
import { groundFullSnapshot, groundProgressSnapshot } from "../navigation/snapshots/groundSnapshot";
import type { SessionRepository } from "../storage/SessionRepository";
import { buildCarTripProjection } from "./CarTripProjection";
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
interface Replacement {
  sessionId: string;
  stopped?: () => Promise<void>;
}
const replacements = new Map<string, Replacement>();

/**
 * The serial coordinator first ends the confirmed trip and then commits its
 * replacement. Showing the intervening empty map would revoke the renderer
 * decision for this very command. Coalesce only that trip's stop, flushing
 * it if no replacement snapshot was delivered. Phone updates are independent.
 */
export async function withCarReplacement<T>(
  instance: string,
  sessionId: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (sessionId === undefined) return work();
  const replacement: Replacement = { sessionId };
  replacements.set(instance, replacement);
  try {
    return await work();
  } finally {
    replacements.delete(instance);
    await replacement.stopped?.().catch(() => {});
  }
}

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
  const replacement = replacements.get(repository.instance);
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
    if (replacement && replacement.sessionId === previous?.id && ack?.finalStatus === "stopped") {
      replacement.stopped = async () => {
        last = null;
        await native.publish(terminal);
      };
      return;
    }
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
  const ownership = JSON.stringify(
    [session.payload.startPackage.route, ...session.payload.startPackage.alternatives].map(
      ({ contributors, fieldContributors, geometryContributors }) => [
        contributors,
        fieldContributors,
        geometryContributors,
      ],
    ),
  );
  const fullNeeded =
    forceFull ||
    immediate ||
    last?.id !== session.sessionId ||
    last.fingerprint !== fingerprint ||
    last.ownership !== ownership;
  const snapshot = fullNeeded ? groundFullSnapshot(session) : groundProgressSnapshot(session);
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
  if (replacement) replacement.stopped = undefined;
  last = next;
}
