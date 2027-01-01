import {
  isMobileSessionExpired,
  type MobileNavigationSession,
  type NavigationStartPackage,
} from "@openmapx/core/navigation";
import { takeOffer } from "./coordinatorRemoteResults";
import { referenceRequestEffects } from "./ground/groundReferences";
import { endOffer } from "./ground/groundRouteCheck";
import type {
  CarTripStart,
  CoordinatorDeps,
  CoordinatorSessionOps,
  TripCommand,
  TripCommandType,
  TripReply,
} from "./navigationCoordinatorTypes";
import { type NavigationProcessors, type ProcessorPreparation, withProcessor } from "./processor";
import { applySettingsPatch } from "./sessionSettings";
import {
  type CommitResult,
  type SessionEffect,
  type SessionMutation,
  TERMINAL_SESSION_STATUSES,
} from "./sessionStore";
import { fullSnapshot } from "./snapshots/createSnapshotPublisher";
import { sharingChanged } from "./tripSharing";

type Command<T extends TripCommandType> = Extract<TripCommand, { type: T }>;

function refusal(code: string): TripReply {
  return { type: "native.error", payload: { code } };
}

/** What a command came to. The page hears what changed from the snapshot that follows a commit. */
function reply(
  type: "session.prepared" | "session.started" | "session.replaced" | "session.updated",
  { sessionId, revision }: MobileNavigationSession,
): TripReply {
  return { type, payload: { sessionId, revision } };
}

function isAbout(
  session: MobileNavigationSession,
  command: Pick<TripCommand, "sessionId">,
): boolean {
  return command.sessionId === undefined || command.sessionId === session.sessionId;
}

/** What a page calls the route or itinerary that the trip follows. */
function planId(session: MobileNavigationSession): string {
  return session.kind === "ground"
    ? session.payload.startPackage.routeId
    : session.payload.startPackage.itineraryFingerprint;
}

function isTerminalSession(session: MobileNavigationSession): boolean {
  return TERMINAL_SESSION_STATUSES.has(session.status);
}

export async function handleCoordinatorCommand(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: TripCommand,
): Promise<TripReply> {
  try {
    return await routeCommand(deps, ops, command, deps.clock());
  } catch {
    deps.diagnostics.record("typed.error", { scope: "command", type: command.type });
    return refusal("internal-error");
  }
}

export async function executeCarTripStart(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  {
    startPackage,
    allowed,
    valid,
    replaceSessionId,
    canStartLocation,
    commit,
    prepareLocation,
  }: CarTripStart,
): Promise<TripReply> {
  const mayStart = async () => (await deps.permissions?.state()) === "background" && allowed();
  if (!valid()) return refusal("invalid-state");
  const now = deps.clock();
  if (!(await mayStart())) return refusal("app-not-visible");
  const current = await deps.repository.loadActive(now);
  if (
    replaceSessionId !== undefined &&
    (!current || current.sessionId !== replaceSessionId || isTerminalSession(current))
  )
    return refusal("invalid-state");
  const replacing = current && !isTerminalSession(current);
  if (replacing && current.status !== "preparing" && current.sessionId !== replaceSessionId)
    return refusal("session-active");
  const prepared = deps.processors.ground.prepare(startPackage, {
    sessionId: deps.newSessionId(),
    nowMs: now,
    permissionMode: "background",
  });
  if (!prepared.ok) return refusal(prepared.code);
  // Only an in-memory preparation exists during the final permission read.
  const startable = await mayStart();
  if (!valid()) return refusal("invalid-state");
  if (!startable) return refusal("app-not-visible");
  const active: MobileNavigationSession = {
    ...prepared.session,
    status: "active",
    revision: prepared.session.revision + 1,
  };
  if (!(await commit(current, active, valid, now))) return refusal("invalid-state");
  // Asked only now, because the phone can be locked while the start waits its turn.
  if (replacing) await ops.finishCarReplacement(current, !(await canStartLocation()), now);
  return finishStart(
    deps,
    ops,
    active,
    [
      { kind: "start-location", permissionMode: "background" },
      { kind: "publish-snapshot", immediate: true },
      ...referenceRequestEffects(active),
    ],
    now,
    prepareLocation,
  );
}

async function routeCommand(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: TripCommand,
  now: number,
): Promise<TripReply> {
  switch (command.type) {
    case "session.prepare":
      return prepareSession(deps, ops, command, now);
    case "session.start":
      return startSession(deps, ops, command, now);
    case "session.replace":
      return replaceSession(deps, ops, command, now);
    case "transit.walk-route":
      return repairTransitWalk(deps, ops, command, now);
    case "transit.action":
      return handleTransitAction(deps, ops, command, now);
    case "route.offer":
      return answerRouteOffer(deps, ops, command, now);
    case "settings.update":
      return updateSessionSettings(deps, ops, command, now);
    case "sharing.update":
      return updateSharing(deps, ops, command, now);
    case "snapshot.request":
      return requestSnapshot(deps, now);
    case "session.stop":
      return terminateSession(deps, ops, command, "stopped", now);
    case "session.complete":
      return terminateSession(deps, ops, command, "arrived", now);
  }
}

async function prepareSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"session.prepare">,
  now: number,
): Promise<TripReply> {
  const { repository, processors, newSessionId } = deps;
  const existing = await repository.loadActive(now);
  if (existing && !isTerminalSession(existing) && !isMobileSessionExpired(existing, now)) {
    if (existing.status !== "preparing") return refusal("session-active");
    // A preparation that was never started holds no location, alerts or
    // guidance, and the page that made it may have reloaded and lost it. The
    // latest intent wins: it ends here, and a late start for it is refused.
    await ops.endSession(existing, "stopped", now, "command");
  }

  const prepared = prepareTrip(processors, command.payload.startPackage, {
    sessionId: newSessionId(),
    nowMs: now,
    // Upgraded to `background` only once the user has actually granted it.
    permissionMode: "foreground-only",
  });
  if (!prepared.ok) return refusal(prepared.code);

  const created = await repository.createPreparing(prepared.session);
  if (!created.ok) return refusal(created.code);
  return reply("session.prepared", prepared.session);
}

function prepareTrip(
  { ground, transit }: NavigationProcessors,
  startPackage: NavigationStartPackage,
  context: Parameters<typeof ground.prepare>[1],
): ProcessorPreparation {
  return startPackage.kind === "ground"
    ? ground.prepare(startPackage, context)
    : transit.prepare(startPackage, context);
}

/**
 * Turns a prepared session into a running one.
 *
 * The order matters: consent, then commit, then start the driver. Starting
 * first would mean a crash between the two left the operating system tracking
 * a session no record mentions: precisely the state a user cannot discover
 * or stop.
 */
async function startSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"session.start">,
  now: number,
): Promise<TripReply> {
  const { repository, permissions } = deps;
  const current = await repository.loadActive(now);
  if (!current) return refusal("no-session");
  if (command.sessionId !== current.sessionId) return refusal("revision-conflict");
  if (current.status !== "preparing") return refusal("invalid-state");

  let permissionMode: MobileNavigationSession["permissionMode"] = "foreground-only";
  if (permissions) {
    // Android refuses to start a location foreground service from the
    // background, and asking for permission while invisible is a prompt the user
    // cannot connect to anything they did.
    if (!deps.isVisible()) return refusal("app-not-visible");
    const decision = await permissions.requestForStart();
    if (decision === "denied") {
      await ops.endSession(current, "error", now, "command");
      return refusal("permission-denied");
    }
    permissionMode = decision;
  }

  const committed = await repository.compareAndSwap(
    current.sessionId,
    current.revision,
    (session) => ({
      session: {
        ...session,
        revision: session.revision + 1,
        status: "active",
        updatedAtMs: now,
        permissionMode,
      },
      effects: [
        { kind: "start-location", permissionMode },
        { kind: "publish-snapshot", immediate: true },
        ...referenceRequestEffects(session),
      ],
    }),
  );
  if (!committed.ok) return refusal(committed.code);

  return finishStart(deps, ops, committed.session, committed.effects, now);
}

async function finishStart(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  session: MobileNavigationSession,
  effects: SessionEffect[],
  now: number,
  prepareLocation?: CarTripStart["prepareLocation"],
): Promise<TripReply> {
  const startsLocation = ({ kind }: SessionEffect) => kind === "start-location";
  const startLocation = async () => {
    await prepareLocation?.(session.sessionId);
    return (await deps.effects.run(effects.filter(startsLocation))).failed === 0;
  };
  if (!(await startLocation().catch(() => false))) {
    // Without positions there is no trip, and nobody has heard of this one yet.
    await ops.endSession(session, "error", now, "command");
    return refusal("driver-start-failed");
  }
  // From here the trip is under way, and whatever else fails does not end it.
  await deps.effects.run(effects.filter((effect) => !startsLocation(effect)));
  return reply("session.started", session);
}

async function replaceSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"session.replace">,
  now: number,
): Promise<TripReply> {
  const { startPackage, replaces } = command.payload;
  const current = await deps.repository.loadActive(now);
  if (!current) return refusal("no-session");
  if (command.sessionId !== current.sessionId) return refusal("revision-conflict");
  if (replaces !== planId(current)) return refusal("revision-conflict");
  if (current.status !== "active") return refusal("invalid-state");
  // Switching mode mid-session is a new session, not a replacement.
  if (startPackage.kind !== current.kind) return refusal("mode-mismatch");

  const outcome = withProcessor(deps.processors, current, (processor, session) =>
    processor.replace(session, startPackage, now),
  );
  if ("ok" in outcome) return refusal(outcome.code);

  const committed = await ops.commit(
    current,
    {
      ...outcome,
      effects: [...(outcome.effects ?? []), ...referenceRequestEffects(outcome.session)],
    },
    now,
  );
  if (!committed.ok) return refusal(committed.code);
  await deps.effects.run(committed.effects);
  return reply("session.replaced", committed.session);
}

/** An answer to an offer that no longer stands changes nothing. */
async function answerRouteOffer(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"route.offer">,
  now: number,
): Promise<TripReply> {
  const current = await deps.repository.loadActive(now);
  if (!current) return refusal("no-session");
  if (!isAbout(current, command)) return refusal("revision-conflict");
  const { offerId, answer } = command.payload;
  if (
    current.kind !== "ground" ||
    current.status !== "active" ||
    current.payload.startPackage.offer?.offerId !== offerId
  )
    return reply("session.updated", current);
  // The page takes a route by itself after a while, but not behind a hidden screen.
  if (answer === "switch" && !deps.isVisible()) return refusal("app-not-visible");

  // Taken like that, it stays the router's choice.
  const outcome =
    answer === "dismiss"
      ? endOffer(current, now, true)
      : takeOffer(deps, current, answer === "switch" ? "automatic" : "userSelected", now);
  if ("ok" in outcome) return refusal(outcome.code);
  return commitUpdate(deps, ops, current, outcome, now);
}

async function commitUpdate(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  current: MobileNavigationSession,
  mutation: SessionMutation,
  now: number,
): Promise<TripReply> {
  const committed = await ops.commit(current, mutation, now);
  if (!committed.ok) return refusal(committed.code);
  await deps.effects.run(committed.effects);
  return reply("session.updated", committed.session);
}

async function repairTransitWalk(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"transit.walk-route">,
  now: number,
): Promise<TripReply> {
  const { itineraryFingerprint, legIndex, route } = command.payload;
  const current = await deps.repository.loadActive(now);
  if (
    current?.kind !== "transit" ||
    current.status !== "active" ||
    current.sessionId !== command.sessionId ||
    current.payload.startPackage.itineraryFingerprint !== itineraryFingerprint
  )
    return refusal("revision-conflict");
  const outcome = deps.processors.transit.repairTransitWalk(current, legIndex, route, now);
  if ("ok" in outcome) return refusal(outcome.code);
  return commitUpdate(deps, ops, current, outcome, now);
}

async function handleTransitAction(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"transit.action">,
  now: number,
): Promise<TripReply> {
  const current = await deps.repository.loadActive(now);
  if (current?.kind !== "transit") return refusal("no-session");
  const action = command.payload;
  if (
    current.sessionId !== command.sessionId ||
    current.payload.startPackage.itineraryFingerprint !== action.itineraryFingerprint
  )
    return refusal("revision-conflict");
  if (current.payload.tickState.lastActionId === action.actionId)
    return reply("session.updated", current);
  // Arriving at the selected platform may race the tap; the processor still
  // validates that this board action targets the same immediately selected ride.
  const boardPhaseRace =
    action.type === "board" &&
    ["walking", "waiting-to-board"].includes(action.expectedPhase) &&
    ["walking", "waiting-to-board"].includes(current.payload.tickState.phase);
  if (
    (current.payload.tickState.phase !== action.expectedPhase && !boardPhaseRace) ||
    (current.status !== "active" && !(current.status === "arrived" && action.type === "undo"))
  )
    return refusal("invalid-state");
  const outcome = deps.processors.transit.transitAction(
    current,
    { type: action.type, legIndex: action.legIndex },
    now,
  );
  if ("ok" in outcome) return refusal(outcome.code);
  outcome.session.payload.tickState.lastActionId = action.actionId;
  return commitUpdate(deps, ops, current, outcome, now);
}

/**
 * The commit after a start asks for the first update at once if the trip has a
 * position. The one after an end holds no key any more, so whether the server
 * hears of it or not, this trip tells it nothing further.
 */
function updateSharing(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"sharing.update">,
  now: number,
): Promise<TripReply> {
  const change = command.payload;
  return commitPatch(deps, ops, command, now, (current) => {
    const shown: SessionEffect = { kind: "publish-snapshot", immediate: true };
    if (change.action === "start") {
      if (current.status !== "active" || deps.simulated?.(current))
        return { ok: false, code: "invalid-state" };
      return { session: sharingChanged(current, change.sharing, now), effects: [shown] };
    }
    const { sharing } = current;
    // Its share is another one or none, so what the page asks for is already so.
    if (sharing?.token !== change.token) return null;
    return {
      session: sharingChanged(current, undefined, now),
      effects: [{ kind: "end-share", publishKey: sharing.publishKey }, shown],
    };
  });
}

function updateSessionSettings(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Command<"settings.update">,
  now: number,
): Promise<TripReply> {
  return commitPatch(deps, ops, command, now, (current) =>
    applySettingsPatch(current, command.payload, now),
  );
}

async function commitPatch(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Pick<TripCommand, "sessionId">,
  now: number,
  /** Null when the trip already is as asked. */
  patch: (current: MobileNavigationSession) => SessionMutation | { ok: false; code: string } | null,
): Promise<TripReply> {
  // Only the trip is checked, not the revision: progress commits about once a
  // second, so the revision the page last saw is routinely behind, and every
  // field of the patch is an absolute value that is safe on top of newer state.
  let committed: CommitResult = { ok: false, code: "no-active-session" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await deps.repository.loadActive(now);
    if (!current) return refusal("no-session");
    if (!isAbout(current, command)) return refusal("revision-conflict");
    const mutation = patch(current);
    if (!mutation) return reply("session.updated", current);
    if ("ok" in mutation) return refusal(mutation.code);
    committed = await ops.commit(current, mutation, now);
    // A writer outside this queue may have committed between the read and the
    // swap; the patch is then applied once more on top of that revision.
    if (committed.ok || committed.code !== "revision-conflict") break;
  }
  if (!committed.ok) return refusal(committed.code);
  await deps.effects.run(committed.effects);
  return reply("session.updated", committed.session);
}

/** The trip as a page shows it, or nothing while there is none or it has not started. */
async function requestSnapshot(deps: CoordinatorDeps, now: number): Promise<TripReply> {
  const current = await deps.repository.loadActive(now);
  const snapshot =
    !current || current.status === "preparing" ? {} : fullSnapshot(current, now, deps.page.inPage);
  return { type: "snapshot.update", payload: { snapshot } };
}

async function terminateSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Pick<TripCommand, "sessionId">,
  finalStatus: "stopped" | "arrived",
  now: number,
): Promise<TripReply> {
  const current = await deps.repository.loadActive(now);
  if (!current) {
    // A retry can recover only this server's durable acknowledgement.
    // Unknown and foreign trips both return no-session.
    const { sessionId } = command;
    const ack = sessionId ? await ops.recoverTerminalAck(sessionId) : null;
    if (!ack) return refusal("no-session");
    return {
      type: "session.stopped",
      payload: {
        sessionId: ack.sessionId,
        finalStatus: ack.finalStatus,
        revision: ack.finalRevision,
      },
    };
  }
  // One that arrives again must not end the trip after the one it was meant for.
  if (command.sessionId !== current.sessionId) return refusal("revision-conflict");

  // The reply to this command is the page's notice of the end.
  const { sessionId, revision } = current;
  const ended = await ops.endSession(current, finalStatus, now, "command");
  return {
    type: "session.stopped",
    payload: ended ?? { sessionId, finalStatus, revision },
  };
}
