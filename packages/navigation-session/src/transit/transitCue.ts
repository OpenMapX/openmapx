import {
  collectActiveAlerts,
  continuingRideFor,
  nextTransferFor,
  type TransitMobileSession,
  type TransitNavigationEvent,
  type TransitTickState,
  transitAlightPrompt,
  transitBoardPrompt,
  type VoiceCue,
} from "@openmapx/core/navigation";
import {
  createTranslator,
  formatNavigationCue,
  type NavigationCueIntent,
} from "@openmapx/i18n/navigationCuesCompact";
import type { TripLeg } from "@openmapx/mobility-core/transit";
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
 * The cue to board the current ride, for while the rider waits for it; nothing in
 * any other phase, or off the plan after getting off early, when the rider is not
 * at the ride's stop.
 *
 * Its identifier belongs to the leg rather than to an event, because the prompt
 * is due as soon as the ride is the current leg: after the walk to the stop,
 * after a change, or from the start of the trip. The time of that entry is part
 * of it, so the prompt is due again when an undone tap or a replaced trip leads
 * the rider to the ride anew.
 */
export function transitBoardCueEffect(
  session: TransitMobileSession,
  {
    currentLegIndex: legIndex,
    legEnteredAtMs,
    phase,
    offPlan,
  }: Pick<TransitTickState, "currentLegIndex" | "legEnteredAtMs" | "phase" | "offPlan">,
): TransitCueEffect | null {
  if (phase !== "waiting-to-board" || offPlan) return null;
  const leg = legsOf(session)[legIndex];
  const prompt = leg && transitBoardPrompt(leg, legIndex, session.payload.startPackage.captures);
  const line = boundedName(prompt?.line);
  const destination = boundedName(prompt?.destination);
  if (!line || !destination) return null;
  const platform = boundedName(prompt?.platform, 64);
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
      const prompt =
        leg &&
        transitAlightPrompt(
          leg,
          nextTransferFor(legs, event.legIndex),
          continuingRideFor(legs, event.legIndex),
        );
      const stop = boundedName(prompt?.stop);
      if (!stop) return null;
      const line = prompt && "line" in prompt ? boundedName(prompt.line) : null;
      if (prompt?.kind === "stay")
        return line ? cueEffect(session, cueKey, { kind: "stay", stop, line }) : null;
      // Getting off is the one thing a rider cannot recover from missing.
      return cueEffect(
        session,
        cueKey,
        line ? { kind: "transfer", stop, line } : { kind: "alight", stop },
      );
    }

    case "missed-connection":
      return cueEffect(session, cueKey, { kind: "schedule-fallback" });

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

/** The alerts that change what the rider does, and are therefore spoken. */
const SPOKEN_SEVERITIES: ReadonlySet<string> = new Set(["critical", "severe"]);

/**
 * The news about the rest of the trip, once: a ride that is cancelled, else the
 * line with the most severe alert, whose text is on the screen. Whatever is being
 * spoken finishes first, because the news matters longer than the prompt to get
 * off does.
 */
export function transitAlertCueEffect(
  session: TransitMobileSession,
  currentLegIndex: number,
): TransitCueEffect | null {
  const { sessionId, locale } = session;
  const legs = legsOf(session);
  const ahead = legs.slice(currentLegIndex).filter(({ route }) => route);
  const cancelled = ahead.find((leg) => leg.cancelled);
  const alert = cancelled ? undefined : collectActiveAlerts(legs, currentLegIndex)[0];
  if (alert && !SPOKEN_SEVERITIES.has(alert.severity)) return null;
  const about =
    cancelled ?? (alert && ahead.find(({ alerts }) => alerts?.some(({ id }) => id === alert.id)));
  const line = boundedName(about?.route?.shortName || about?.route?.longName);
  if (!about || !line) return null;
  const text = createTranslator(locale, "navigation")(
    cancelled ? "legCancelled" : "lineDisrupted",
    { line },
  );
  const subject = alert ? alert.id : `cancel:${about.tripId ?? line}`;
  // The same news about a replaced itinerary is no news.
  const cueId = `${sessionId}:transit:alert:${subject}`.slice(0, MAX_CUE_ID_LENGTH);
  return { cueId, effect: { kind: "speak", cueId, text, locale, wait: true } };
}
