import {
  collectActiveAlerts,
  continuingRideFor,
  currentRideClockMs,
  isTransitRide,
  liveTransferFor,
  onwardConnection,
  type TransitMobileSession,
  type TransitNavigationEvent,
  type TransitTickState,
  transitAlightPrompt,
  transitRidePrompt,
  upcomingSkippedRide,
  type VoiceCue,
} from "@openmapx/core/navigation";
import {
  createTranslator,
  formatNavigationCue,
  type NavigationCueIntent,
} from "@openmapx/i18n/navigationCuesCompact";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import type { SessionEffect } from "../sessionStore";
import { MAX_CUE_ID_LENGTH, MAX_SPEECH_TEXT_LENGTH } from "../speech";

/**
 * What the engine's events become: an identifier that survives a restart, and
 * one already-localised sentence.
 *
 * The mapping is a closed switch over the engine's own event union. The
 * sentences are the catalog's; of the itinerary, which came from a feed through
 * the page, only the names of lines, stops and platforms are spoken, bounded and
 * without control characters. The text of an alert never is: it could be any
 * sentence at all, in the ear of someone on a platform.
 */

/** Long enough for a real line, destination or stop name. */
const MAX_NAME_LENGTH = 120;

export function transitCueId(
  sessionId: string,
  itineraryFingerprint: string,
  eventId: string,
): string {
  return `${sessionId}:transit:${itineraryFingerprint}:${eventId}`.slice(0, MAX_CUE_ID_LENGTH);
}

/** C0 controls, DEL, and the two Unicode line/paragraph separators. */
function isControlCodePoint(code: number): boolean {
  return code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029;
}

/**
 * Cleans a name that came from a feed.
 *
 * Control characters are removed rather than escaped: a synthesiser reading a
 * line separator produces nothing useful, and leaving them in only widens what
 * a malformed feed can do.
 */
export function boundedName(value: unknown, limit = MAX_NAME_LENGTH): string | null {
  if (typeof value !== "string") return null;

  // A codepoint filter rather than a regular expression: what counts as a
  // control character is the point of this function, and spelling it out is
  // clearer than an escape range — and keeps literal control bytes out of the
  // source file.
  let cleaned = "";
  for (const character of value) {
    cleaned += isControlCodePoint(character.codePointAt(0) ?? 0) ? " " : character;
  }
  // Collapse the runs those substitutions create, so a name with an embedded
  // newline does not gain a double space when spoken.
  cleaned = cleaned.replace(/\s+/g, " ").trim();

  if (cleaned.length === 0 || cleaned.length > limit) return null;
  return cleaned;
}

function legsOf(session: TransitMobileSession): TripLeg[] {
  return (session.payload.startPackage.itinerary as unknown as { legs?: TripLeg[] }).legs ?? [];
}

export interface TransitCueEffect {
  cueId: string;
  effect: Extract<SessionEffect, { kind: "speak" }>;
}

function cueEffect(
  session: TransitMobileSession,
  cueKey: string,
  intent: NavigationCueIntent,
  options: { wait?: true } = {},
): TransitCueEffect | null {
  const { locale, units } = session;
  const cueId = transitCueId(
    session.sessionId,
    session.payload.startPackage.itineraryFingerprint,
    cueKey,
  );
  let text: string;
  try {
    text = formatNavigationCue(intent, locale, { units });
  } catch {
    // A malformed name costs one announcement, never the committed batch.
    return null;
  }
  if (text.length === 0 || text.length > MAX_SPEECH_TEXT_LENGTH) return null;
  return { cueId, effect: { kind: "speak", cueId, text, locale, ...options } };
}

/**
 * A boarding cue while the rider waits, or news of a skipped stop before or
 * during the ride. After getting off early the rider is off the plan.
 *
 * Its identifier belongs to the leg rather than to an event, because the prompt
 * is due as soon as the ride is the current leg: after the walk to the stop,
 * after a change, or from the start of the trip. The time of that entry is part
 * of it, so the prompt is due again when an undone tap or a replaced trip leads
 * the rider to the ride anew.
 */
export function transitRideCueEffect(
  session: TransitMobileSession,
  {
    currentLegIndex: legIndex,
    legEnteredAtMs,
    lastAction,
    phase,
    offPlan,
  }: Pick<
    TransitTickState,
    "currentLegIndex" | "legEnteredAtMs" | "lastAction" | "phase" | "offPlan"
  >,
): TransitCueEffect | null {
  if ((phase !== "waiting-to-board" && phase !== "riding") || offPlan) return null;
  const { itinerary, captures } = session.payload.startPackage;
  const prompt = transitRidePrompt(
    itinerary as unknown as TripItinerary,
    legIndex,
    captures,
    phase,
  );
  const line = boundedName(prompt?.line);
  if (!prompt || !line) return null;
  if (prompt.kind === "skipped") {
    const stop = boundedName(prompt.stop);
    if (!stop) return null;
    // Confirming boarding starts a new phase, but the same warning may have
    // already been spoken while waiting for this ride.
    const entered =
      lastAction?.type === "board" && lastAction.previous.currentLegIndex === legIndex
        ? (lastAction.previous.legEnteredAtMs ?? legEnteredAtMs)
        : legEnteredAtMs;
    return cueEffect(session, `skipped:${prompt.event}:${legIndex}:${entered}`, {
      kind: "skipped",
      line,
      stop,
    });
  }
  const destination = boundedName(prompt.destination);
  if (!destination) return null;
  const platform = boundedName(prompt.platform, 64);
  return cueEffect(session, `boarding:${legIndex}:${legEnteredAtMs}`, {
    kind: "board",
    line,
    destination,
    ...(platform ? { platform } : {}),
  });
}

/**
 * Maps one engine event to a spoken cue, or to nothing.
 *
 * Returning nothing is a normal outcome: an event whose names the feed did not
 * supply is still a real event worth persisting and publishing, it simply has no
 * sentence. Silence is better than "board the".
 *
 * As for the boarding prompt, the entry into the leg is part of the identifier:
 * the same trip chosen again has the same events, and the speech module says
 * each identifier only once.
 */
export function transitCueEffect(
  session: TransitMobileSession,
  event: TransitNavigationEvent,
): TransitCueEffect | null {
  const cueKey = `${event.id}:${session.payload.tickState.legEnteredAtMs}`;
  switch (event.type) {
    // The rider's own confirmations, and the change of leg that follows one or
    // ends a walk. Telling them to do what they have just done helps nobody.
    case "board":
    case "alight":
    case "transfer":
      return null;

    case "platform-change": {
      const platform = boundedName(event.platform, 64);
      if (!platform) return null;
      // The prompt that sent the rider to the stop finishes first.
      return cueEffect(session, cueKey, { kind: "platform-change", platform }, { wait: true });
    }

    case "approaching-alight": {
      const legs = legsOf(session);
      const leg = legs[event.legIndex];
      const { itinerary, captures } = session.payload.startPackage;
      const prompt =
        leg &&
        transitAlightPrompt(
          leg,
          liveTransferFor(itinerary as unknown as TripItinerary, captures, event.legIndex),
          continuingRideFor(legs, event.legIndex),
        );
      const stop = boundedName(prompt?.stop);
      if (!stop) return null;
      const line = prompt && "line" in prompt ? boundedName(prompt.line) : null;
      if (prompt?.kind === "stay")
        return line ? cueEffect(session, cueKey, { ...prompt, stop, line }) : null;
      // Getting off is the one thing a rider cannot recover from missing.
      return cueEffect(
        session,
        cueKey,
        line
          ? { kind: "transfer", stop, line }
          : { kind: "alight", stop, next: event.stopsRemaining !== undefined },
      );
    }

    case "arrival":
      return cueEffect(session, cueKey, { kind: "arrival" });
  }
}

/**
 * The cue for a walking instruction inside a walking leg.
 *
 * Separate from the event mapping because walking guidance is continuous rather
 * than event-driven; the engine reports which step, and the shared walk mapper
 * turns it into a sentence.
 */
export function transitWalkCueEffect(
  session: TransitMobileSession,
  cueKey: string,
  action: string,
  { tier, distance }: Pick<VoiceCue, "tier" | "distance">,
): TransitCueEffect | null {
  const instruction = boundedName(action);
  if (!instruction) return null;
  return cueEffect(session, cueKey, {
    kind: "ground-maneuver",
    tier,
    instruction,
    ...(tier === "now" ? {} : { distanceMeters: distance }),
  });
}

/**
 * News about the trip, which is told once. Whatever is being spoken finishes
 * first, because the news matters longer than the prompt to get off does. The
 * same news about a replaced itinerary is no news.
 */
function newsEffect(
  { sessionId, locale }: TransitMobileSession,
  subject: string,
  key: "lineDisrupted" | "legCancelled" | "connectionMissedAnnounce",
  line: string,
): TransitCueEffect {
  const text = createTranslator(locale, "navigation")(key, { line });
  const cueId = `${sessionId}:transit:${subject}`.slice(0, MAX_CUE_ID_LENGTH);
  return { cueId, effect: { kind: "speak", cueId, text, locale, wait: true } };
}

/** The alerts that change what the rider does, and are therefore spoken. */
const SPOKEN_SEVERITIES: ReadonlySet<string> = new Set(["critical", "severe"]);

/** Give advance warning without interrupting the instruction for the current leg. */
export function transitUpcomingSkipCueEffect(
  session: TransitMobileSession,
  currentLegIndex: number,
) {
  const { itinerary, captures } = session.payload.startPackage;
  const skipped = upcomingSkippedRide(
    itinerary as unknown as TripItinerary,
    captures,
    currentLegIndex,
  );
  const line = boundedName(skipped?.line);
  const stop = boundedName(skipped?.stop);
  if (!skipped || !line || !stop) return null;
  return cueEffect(
    session,
    `upcoming-skip:${skipped.legIndex}:${skipped.event}`,
    { kind: "skipped", line, stop },
    { wait: true },
  );
}

/** A cancellation, a skipped stop ahead, or the most severe alert on the screen. */
export function transitAlertCueEffect(
  session: TransitMobileSession,
  currentLegIndex: number,
): TransitCueEffect | null {
  const legs = legsOf(session);
  const cancelled = legs.slice(currentLegIndex).find((leg) => leg.route && leg.cancelled);
  const skipped = !cancelled && transitUpcomingSkipCueEffect(session, currentLegIndex);
  if (skipped && !session.cueLedger.spoken.includes(skipped.cueId)) return skipped;
  const disrupted = cancelled
    ? undefined
    : collectActiveAlerts(legs, currentLegIndex).find(
        ({ alert, leg }) => leg.route && SPOKEN_SEVERITIES.has(alert.severity),
      );
  const about = cancelled ?? disrupted?.leg;
  const line = boundedName(about?.route?.shortName || about?.route?.longName);
  if (!about || !line) return null;
  return disrupted
    ? newsEffect(session, `alert:${disrupted.alert.id}`, "lineDisrupted", line)
    : newsEffect(session, `alert:cancel:${about.tripId ?? line}`, "legCancelled", line);
}

/**
 * The news that the current ride arrives too late for the next one, by the same
 * reckoning as the warning on the screen. A cancelled ride is news of its own,
 * and who got off early is not on the current ride.
 */
export function transitConnectionCueEffect(
  session: TransitMobileSession,
  {
    currentLegIndex: legIndex,
    offPlan,
    phase,
    progressConfidence,
    lastAcceptedFix,
    reachedAlightAtMs,
  }: Pick<
    TransitTickState,
    | "currentLegIndex"
    | "offPlan"
    | "phase"
    | "progressConfidence"
    | "lastAcceptedFix"
    | "reachedAlightAtMs"
  >,
  nowMs = session.updatedAtMs,
): TransitCueEffect | null {
  const { itinerary, captures } = session.payload.startPackage;
  const ride = legsOf(session)[legIndex];
  if (offPlan || !isTransitRide(ride)) return null;
  const connection = onwardConnection(
    itinerary as unknown as TripItinerary,
    captures,
    legIndex,
    phase === "riding"
      ? currentRideClockMs(
          nowMs,
          progressConfidence,
          (lastAcceptedFix ?? session.lastAcceptedFix)?.timestampMs,
        )
      : undefined,
    reachedAlightAtMs,
  );
  if (connection?.risk.level !== "missed") return null;
  const { route, tripId, scheduledStartTime } = connection.nextLeg;
  const line = boundedName(route?.shortName || route?.longName);
  if (!line) return null;
  // Not the expected departure, which changes while the news stays the same.
  const next = tripId ?? `${line}:${scheduledStartTime ?? ""}`;
  return newsEffect(session, `connection:${next}`, "connectionMissedAnnounce", line);
}
