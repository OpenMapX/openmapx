import {
  type MobileNavigationSession,
  parseMobileSession,
  parseMobileSessionState,
  type SessionParseResult,
} from "@openmapx/core/navigation";

/** A stored session: its state, and the start package it refers to by ID. */
export interface StoredSession {
  session_json: string;
  start_package_id: number | null;
  /** Null when the read left out a package that the caller already has. */
  package_json: string | null;
}

export interface KnownStartPackage {
  id: number;
  startPackage: MobileNavigationSession["payload"]["startPackage"];
}

/**
 * Remembers the validated form of the last stored session that parsed.
 *
 * Navigation reads the active row several times per location fix. The start
 * package it refers to holds the whole route and is written once, so it is
 * validated once per ID and then shared, frozen, by every session returned.
 *
 * The rest of the session changes with each fix, but most reads see exactly the
 * text the previous one saw. That text is the second key, so a session written
 * by any context, or a different session, always misses; this relies on parsing
 * being a pure function of its input. What is remembered is JSON text, and a
 * hit decodes it again: every caller gets its own state to mutate, exactly as
 * from a fresh parse. A validated session is plain JSON data, so the round trip
 * loses nothing. Failed parses are never remembered.
 */
export class SessionParseMemo {
  private known: KnownStartPackage | null = null;
  private state: { packageId: number; text: string; validated: string } | null = null;

  /**
   * The package a read may leave out. The same value goes to `parse` with the
   * row, because another read can replace the remembered one in between.
   */
  get startPackage(): KnownStartPackage | null {
    return this.known;
  }

  parse(row: StoredSession, known: KnownStartPackage | null): SessionParseResult {
    const text = row.session_json;
    const packageId = row.start_package_id;
    const startPackage = known?.id === packageId ? known?.startPackage : undefined;
    if (startPackage && this.state?.packageId === packageId && this.state.text === text) {
      const session = JSON.parse(this.state.validated) as MobileNavigationSession;
      session.payload.startPackage = startPackage;
      return { ok: true, session };
    }

    const parsed = startPackage
      ? parseMobileSessionState(text, startPackage)
      : parseMobileSession(joinStoredSession(row));
    if (!parsed.ok || packageId === null) {
      this.clear();
      return parsed;
    }
    if (known) keepLine(parsed.session.payload.startPackage, known.startPackage);
    this.known = { id: packageId, startPackage: deepFreeze(parsed.session.payload.startPackage) };
    this.state = { packageId, text, validated: encodeSessionState(parsed.session) };
    return parsed;
  }

  clear(): void {
    this.known = null;
    this.state = null;
  }
}

type StartPackage = KnownStartPackage["startPackage"];

/**
 * A package is also written anew when the session learns something about its
 * route, such as the hazards ahead. The line is then still the same, and with
 * its array everything is kept that navigation has derived from it.
 */
function keepLine(startPackage: StartPackage, known: StartPackage): void {
  if (!("routeId" in startPackage && "routeId" in known)) return;
  if (startPackage.routeId === known.routeId) startPackage.route.geometry = known.route.geometry;
}

/** The part of a session that is stored with every commit. */
export function encodeSessionState(session: MobileNavigationSession): string {
  return JSON.stringify({ ...session, payload: { ...session.payload, startPackage: undefined } });
}

function joinStoredSession({ session_json, package_json }: StoredSession): unknown {
  try {
    const state = JSON.parse(session_json);
    const startPackage = package_json === null ? undefined : JSON.parse(package_json);
    return { ...state, payload: { ...state.payload, startPackage } };
  } catch {
    return undefined;
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
