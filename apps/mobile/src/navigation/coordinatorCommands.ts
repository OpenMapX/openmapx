import {
  type GroundNavigationStartPackage,
  isMobileSessionExpired,
  MOBILE_PROTOCOL_MAX,
  type MobileNavigationSession,
  type NativeSnapshot,
  type WebToNativeMessage,
} from "@openmapx/core/navigation";
import { type ReplyTarget, replyTo } from "../bridge/channel";
import { withCarReplacement } from "../car/publishCarState";
import type { CommitResult } from "../storage/SessionRepository";
import { referenceRequestEffects } from "./ground/groundReferences";
import {
  type CommandResponse,
  type CoordinatorDeps,
  type CoordinatorSessionOps,
  NATIVE_CHANNEL,
  sendResponse,
} from "./navigationCoordinatorTypes";
import { applySettingsPatch } from "./sessionSettings";
import { groundFullSnapshot } from "./snapshots/groundSnapshot";
import { alightAvailability, transitFullSnapshot } from "./snapshots/transitSnapshot";
import { allowsNavigationStart, type NavigationStartContext } from "./startContext";

/** Commands whose response must survive a replay unchanged. */
const MUTATING = new Set<WebToNativeMessage["type"]>([
  "session.prepare",
  "session.start",
  "session.replace",
  "transit.action",
  "transit.walk-route",
  "settings.update",
  "session.stop",
  "session.complete",
]);

/** A refusal; the bridge adds the id of the command it answers. */
function errorResponse(code: string): CommandResponse {
  return { type: "native.error", payload: { code } };
}

/**
 * Bind cached and fresh replies to the requesting document. Only commands
 * issued by native itself are answered to whichever page is open.
 */
function replyToCommand(
  deps: CoordinatorDeps,
  response: CommandResponse,
  command: ReplyTarget,
): void {
  const stamp =
    command.channelNonce === NATIVE_CHANNEL
      ? { forMessageId: command.messageId }
      : replyTo(command);
  const outcome = sendResponse(
    (type, payload, options) => deps.bridge.send(type, payload, options),
    response,
    stamp,
  );
  // A reply that fails its schema never leaves; the page would otherwise wait
  // out its deadline for an answer that was refused here.
  if (outcome === "invalid" && response.type !== "native.error") {
    deps.bridge.send("native.error", { code: "internal-error" }, stamp);
  }
}

function matchesCommand(command: WebToNativeMessage, session: MobileNavigationSession): boolean {
  if (command.sessionId !== undefined && command.sessionId !== session.sessionId) return false;
  if (command.revision !== undefined && command.revision !== session.revision) return false;
  return true;
}

function isTerminalSession(session: MobileNavigationSession): boolean {
  return ["arrived", "stopped", "expired", "error"].includes(session.status);
}

/**
 * The one projection every response uses.
 *
 * It delegates to the mode-specific snapshot builders rather than reshaping
 * the session here. An earlier version blanked `payload.refreshToken` and
 * looked correct — but the transit token also lives *inside* the itinerary the
 * server shaped, so the reply still carried it. Anything leaving native goes
 * through the builders, which strip by key at every depth.
 */
async function snapshotForSession(
  deps: CoordinatorDeps,
  session: MobileNavigationSession,
): Promise<NativeSnapshot> {
  return session.kind === "ground"
    ? groundFullSnapshot(session)
    : transitFullSnapshot(
        session,
        await alightAvailability(session, deps.repository, deps.clock()),
      );
}

export async function handleCoordinatorCommand(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: WebToNativeMessage,
): Promise<CommandResponse | null> {
  const { repository, clock } = deps;
  const now = clock();

  if (MUTATING.has(command.type)) {
    // A page that retried after a timeout must get the same answer, not a
    // second execution. The durable table is what makes that survive a
    // restart; the channel's in-memory set only covers one document.
    const cached = await repository.lookupCommand(command.messageId, now);
    if (cached) {
      const response = cached as CommandResponse;
      if (response.type === "session.stopped" && response.sessionId) {
        // A cached acknowledgement survives a failed post-commit cancellation.
        // Retry only cleanup, never the command or its other effects.
        await ops.recoverTerminalAck(response.sessionId).catch(() => undefined);
      }
      replyToCommand(deps, response, command);
      return response;
    }
  }

  let response: CommandResponse | null;
  try {
    response = await routeCommand(deps, ops, command, now);
  } catch {
    deps.diagnostics.record("typed.error", { scope: "command", type: command.type });
    response = errorResponse("internal-error");
  }

  if (response && MUTATING.has(command.type)) {
    await repository.rememberCommand(command.messageId, response.sessionId ?? null, response, now);
  }
  if (response) replyToCommand(deps, response, command);
  return response;
}

export async function executeCarTripStart(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  startPackage: GroundNavigationStartPackage,
  context: () => NavigationStartContext,
  valid: () => boolean,
  replaceSessionId?: string,
): Promise<CommandResponse | null> {
  if (!valid()) return errorResponse("invalid-state");
  const now = deps.clock();
  if (!allowsNavigationStart(context(), await deps.permissions.state()))
    return errorResponse("app-not-visible");
  const current = await deps.repository.loadActive(now);
  const base = {
    protocolVersion: MOBILE_PROTOCOL_MAX,
    messageId: `car-start-${deps.newSessionId()}`,
    channelNonce: NATIVE_CHANNEL,
    sentAtMs: now,
  };
  if (
    replaceSessionId !== undefined &&
    (!current || current.sessionId !== replaceSessionId || isTerminalSession(current))
  )
    return errorResponse("invalid-state");
  return withCarReplacement(deps.repository.instance, replaceSessionId, async () => {
    if (current && !isTerminalSession(current)) {
      // The latest intent wins over a preparation that was never started, as
      // it does for a page's own prepare. A running trip yields only when the
      // car names it. Either way the page did not ask for this end, so it is
      // told, and a phone page still showing the preparation resets.
      if (current.status !== "preparing" && current.sessionId !== replaceSessionId)
        return errorResponse("session-active");
      // Permission and session reads may outlive the car document that authorized replacement.
      if (!valid()) return errorResponse("invalid-state");
      await ops.endSession(current, "stopped", now, "native");
    }
    if (!valid()) return errorResponse("invalid-state");
    const prepared = await prepareSession(
      deps,
      ops,
      { ...base, type: "session.prepare", payload: { startPackage } },
      now,
    );
    if (prepared.type !== "session.prepared") return prepared;
    if (!valid()) {
      const preparing = await deps.repository.loadActive(now);
      // Never shown to the page, so only the car's own answer reports it.
      if (preparing && preparing.sessionId === prepared.sessionId)
        await ops.endSession(preparing, "stopped", now, "command");
      return errorResponse("invalid-state");
    }
    const response = await startSession(
      deps,
      ops,
      {
        ...base,
        type: "session.start",
        payload: {},
        sessionId: prepared.sessionId,
        revision: prepared.revision,
      },
      now,
      context(),
      valid,
    );
    replyToCommand(deps, response, base);
    return response;
  });
}

async function routeCommand(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: WebToNativeMessage,
  now: number,
): Promise<CommandResponse | null> {
  switch (command.type) {
    case "destinations.update":
      return null;
    case "voice.probe":
    case "voice.start":
    case "voice.stop":
    case "voice.cancel":
      // Voice commands are intercepted by the shell, outside this serial queue.
      return null;
    case "web.hello":
      // Answered by the bridge during the handshake; nothing to coordinate.
      return null;
    case "intake.list":
    case "intake.read":
    case "intake.complete":
      // Intake is composed by the visible shell, never the headless navigator.
      return errorResponse("unsupported-capability");
    case "archive.list":
    case "archive.get":
    case "archive.put":
    case "archive.delete":
    case "archive.stat":
    case "archive.read":
    case "archive.append":
    case "archive.truncate":
    case "archive.finalize":
    case "archive.verify":
    case "archive.estimate":
    case "archive.glyph-read":
    case "archive.glyph-write":
    case "archive.glyph-delete":
      // Offline archive storage is composed by the visible shell, never the headless navigator.
      return errorResponse("unsupported-capability");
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
    case "settings.update":
      return updateSessionSettings(deps, command, now);
    case "snapshot.request":
      return requestSnapshot(deps, now);
    case "session.stop":
      return terminateSession(deps, ops, command, "stopped", now);
    case "session.complete":
      return terminateSession(deps, ops, command, "arrived", now);
    case "location.request":
    case "settings.open":
    case "auth.open":
      // Answered by the composition beside this queue (`isAuxiliaryCommand`):
      // a prompt or a sign-in must not hold up location batches. One that
      // reaches a coordinator with no such handler is refused, not dropped.
      return errorResponse("unsupported-capability");
  }
}

async function prepareSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Extract<WebToNativeMessage, { type: "session.prepare" }>,
  now: number,
): Promise<CommandResponse> {
  const { repository, processors, newSessionId } = deps;
  const { startPackage } = command.payload;
  if (!processors.supports(startPackage.kind)) return errorResponse("mode-unsupported");

  const existing = await repository.loadActive(now);
  if (existing && !isTerminalSession(existing) && !isMobileSessionExpired(existing, now)) {
    if (existing.status !== "preparing") return errorResponse("session-active");
    // A preparation that was never started holds no location, alerts or
    // guidance, and the page that made it may have reloaded and lost it. The
    // latest intent wins: it ends here, and a late start for it is refused.
    await ops.endSession(existing, "stopped", now, "command");
  }

  const context = {
    sessionId: newSessionId(),
    nowMs: now,
    // Upgraded to `background` only once the user has actually granted it.
    permissionMode: "foreground-only",
  } as const;
  const prepared =
    startPackage.kind === "ground"
      ? processors.get("ground")?.prepare(startPackage, context)
      : processors.get("transit")?.prepare(startPackage, context);
  if (!prepared) return errorResponse("mode-unsupported");
  if (!prepared.ok) return errorResponse(prepared.code);

  const created = await repository.createPreparing(prepared.session);
  if (!created.ok) return errorResponse(created.code);

  return {
    type: "session.prepared",
    payload: { sessionId: prepared.session.sessionId, revision: prepared.session.revision },
    sessionId: prepared.session.sessionId,
    revision: prepared.session.revision,
  };
}

/**
 * Turns a prepared session into a running one.
 *
 * The order matters: consent, then commit, then start the driver. Starting
 * first would mean a crash between the two left the operating system tracking
 * a session no record mentions — precisely the state a user cannot discover
 * or stop.
 */
async function startSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Extract<WebToNativeMessage, { type: "session.start" }>,
  now: number,
  authorizedContext?: NavigationStartContext,
  valid: () => boolean = () => true,
): Promise<CommandResponse> {
  const { repository, permissions } = deps;
  const current = await repository.loadActive(now);
  if (!current) return errorResponse("no-session");
  if (!matchesCommand(command, current)) return errorResponse("revision-conflict");
  if (current.status !== "preparing") return errorResponse("invalid-state");
  if (!deps.processors.supports(current.kind)) {
    return errorResponse("mode-unsupported");
  }
  // Android refuses to start a location foreground service from the
  // background, and asking for permission while invisible is a prompt the user
  // cannot connect to anything they did.
  const startContext = authorizedContext ??
    permissions.startContext?.() ?? {
      kind: "phone",
      activityVisible: permissions.isAppActive(),
    };
  if (!allowsNavigationStart(startContext, await permissions.state()))
    return errorResponse("app-not-visible");

  const decision = startContext.kind === "car" ? "background" : await permissions.requestForStart();
  if (decision === "denied") {
    await ops.endSession(current, "error", now, "command");
    return errorResponse("permission-denied");
  }

  if (!valid()) return errorResponse("invalid-state");
  const committed = await repository.compareAndSwap(
    current.sessionId,
    current.revision,
    (session) => ({
      session: {
        ...session,
        revision: session.revision + 1,
        status: "active",
        updatedAtMs: now,
        permissionMode: decision,
      },
      effects: [
        { kind: "start-location", permissionMode: decision },
        { kind: "publish-snapshot", immediate: true },
        ...referenceRequestEffects(session),
      ],
    }),
  );
  if (!committed.ok) return errorResponse(committed.code);

  const { failed } = await deps.effects.run(committed.effects);
  if (failed > 0) {
    // The driver could not be started, so the session must not claim it is
    // tracking. Terminalise atomically rather than leaving a phantom.
    await ops.endSession(committed.session, "error", now, "command");
    return errorResponse("driver-start-failed");
  }

  return {
    type: "session.started",
    payload: { sessionId: committed.session.sessionId, revision: committed.session.revision },
    sessionId: committed.session.sessionId,
    revision: committed.session.revision,
  };
}

async function replaceSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Extract<WebToNativeMessage, { type: "session.replace" }>,
  now: number,
): Promise<CommandResponse> {
  const current = await deps.repository.loadActive(now);
  if (!current) return errorResponse("no-session");
  if (
    !(
      current.kind === "transit" &&
      command.sessionId === current.sessionId &&
      command.payload.expectedItineraryFingerprint ===
        current.payload.startPackage.itineraryFingerprint
    ) &&
    !matchesCommand(command, current)
  )
    return errorResponse("revision-conflict");
  if (current.status !== "active") return errorResponse("invalid-state");

  if (!deps.processors.supports(current.kind)) return errorResponse("mode-unsupported");
  if (command.payload.startPackage.kind !== current.kind) {
    // Switching mode mid-session is a new session, not a replacement.
    return errorResponse("mode-mismatch");
  }

  const outcome = deps.processors.withProcessor(current, (processor, session) =>
    processor.replace(session, command.payload.startPackage, now),
  );
  if (!outcome) return errorResponse("mode-unsupported");
  if ("ok" in outcome) return errorResponse(outcome.code);

  const committed = await ops.commit(
    current,
    {
      ...outcome,
      effects: [...(outcome.effects ?? []), ...referenceRequestEffects(outcome.session)],
    },
    now,
  );
  if (!committed.ok) return errorResponse(committed.code);
  await deps.effects.run(committed.effects);

  return {
    type: "session.replaced",
    payload: { sessionId: committed.session.sessionId, revision: committed.session.revision },
    sessionId: committed.session.sessionId,
    revision: committed.session.revision,
  };
}

async function repairTransitWalk(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Extract<WebToNativeMessage, { type: "transit.walk-route" }>,
  now: number,
): Promise<CommandResponse> {
  const current = await deps.repository.loadActive(now);
  if (
    current?.kind !== "transit" ||
    current.status !== "active" ||
    current.sessionId !== command.sessionId ||
    current.payload.startPackage.itineraryFingerprint !== command.payload.itineraryFingerprint
  )
    return errorResponse("revision-conflict");
  const processor = deps.processors.get("transit");
  if (!processor?.repairTransitWalk) return errorResponse("mode-unsupported");
  const result = processor.repairTransitWalk(
    current,
    command.payload.legIndex,
    command.payload.route,
    now,
  );
  if ("ok" in result) return errorResponse(result.code);
  const committed = await ops.commit(current, result, now);
  if (!committed.ok) return errorResponse(committed.code);
  await deps.effects.run(committed.effects);
  return requestSnapshot(deps, now);
}

async function handleTransitAction(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: Extract<WebToNativeMessage, { type: "transit.action" }>,
  now: number,
): Promise<CommandResponse> {
  const current = await deps.repository.loadActive(now);
  if (current?.kind !== "transit") return errorResponse("no-session");
  const action = command.payload;
  if (
    current.sessionId !== command.sessionId ||
    current.payload.startPackage.itineraryFingerprint !== action.itineraryFingerprint
  )
    return errorResponse("revision-conflict");
  if (current.payload.tickState.lastActionId === action.actionId) return requestSnapshot(deps, now);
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
    return errorResponse("invalid-state");
  const processor = deps.processors.get("transit");
  if (!processor?.transitAction) return errorResponse("mode-unsupported");
  const outcome = processor.transitAction(
    current,
    { type: action.type, legIndex: action.legIndex },
    now,
  );
  if ("ok" in outcome) return errorResponse(outcome.code);
  if (outcome.session.kind === "transit")
    outcome.session.payload.tickState.lastActionId = action.actionId;
  const committed = await ops.commit(current, outcome, now);
  if (!committed.ok) return errorResponse(committed.code);
  await deps.effects.run(committed.effects);
  return {
    type: "snapshot.update",
    payload: { snapshot: await snapshotForSession(deps, committed.session) },
    sessionId: committed.session.sessionId,
    revision: committed.session.revision,
  };
}

async function updateSessionSettings(
  deps: CoordinatorDeps,
  command: Extract<WebToNativeMessage, { type: "settings.update" }>,
  now: number,
): Promise<CommandResponse> {
  // Only the trip is checked, not the revision: progress commits about once a
  // second, so the revision the page last saw is routinely behind, and every
  // field of the patch is an absolute value that is safe on top of newer state.
  let committed: CommitResult = { ok: false, code: "no-active-session" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await deps.repository.loadActive(now);
    if (!current) return errorResponse("no-session");
    if (command.sessionId !== undefined && command.sessionId !== current.sessionId)
      return errorResponse("revision-conflict");
    committed = await deps.repository.compareAndSwap(
      current.sessionId,
      current.revision,
      (session) => applySettingsPatch(session, command.payload, now),
    );
    // A writer outside this queue may have committed between the read and the
    // swap; the patch is then applied once more on top of that revision.
    if (committed.ok || committed.code !== "revision-conflict") break;
  }
  if (!committed.ok) return errorResponse(committed.code);
  await deps.effects.run(committed.effects);

  return {
    type: "snapshot.update",
    payload: { snapshot: await snapshotForSession(deps, committed.session) },
    sessionId: committed.session.sessionId,
    revision: committed.session.revision,
  };
}

async function requestSnapshot(deps: CoordinatorDeps, now: number): Promise<CommandResponse> {
  const current = await deps.repository.loadActive(now);
  if (!current) return { type: "snapshot.update", payload: { snapshot: {} } };
  return {
    type: "snapshot.update",
    payload: { snapshot: await snapshotForSession(deps, current) },
    sessionId: current.sessionId,
    revision: current.revision,
  };
}

async function terminateSession(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  command: { sessionId?: string; messageId: string },
  finalStatus: "stopped" | "arrived",
  now: number,
): Promise<CommandResponse> {
  const { repository } = deps;
  const current = await repository.loadActive(now);
  if (!current) {
    // A retry can recover only this server's durable acknowledgement.
    // Unknown and foreign trips both return no-session.
    const sessionId = command.sessionId;
    if (!sessionId) return errorResponse("no-session");
    const ack = await ops.recoverTerminalAck(sessionId);
    if (!ack) return errorResponse("no-session");
    return {
      type: "session.stopped",
      payload: {
        sessionId,
        finalStatus: ack.finalStatus,
        revision: ack.finalRevision,
      },
      sessionId,
    };
  }
  if (command.sessionId !== undefined && command.sessionId !== current.sessionId) {
    return errorResponse("revision-conflict");
  }

  // The reply to this command is the page's notice of the end.
  const ended = await ops.endSession(current, finalStatus, now, "command");
  return {
    type: "session.stopped",
    payload: {
      sessionId: current.sessionId,
      finalStatus: ended?.finalStatus ?? finalStatus,
      revision: ended?.revision ?? current.revision,
    },
    sessionId: current.sessionId,
  };
}
