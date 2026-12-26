/**
 * The position cadence a trip asks for. What each one means to the operating
 * system is the platform's: the app maps them to its location drivers, the
 * browser has one stream for all.
 */
export const LOCATION_PROFILE_KINDS = [
  "driving",
  "motorcycle",
  "cycling",
  "walking",
  "transit-cruise",
  "transit-near-event",
] as const;

export type LocationProfileKind = (typeof LOCATION_PROFILE_KINDS)[number];

/**
 * The profile a session starts with: its travel mode for ground guidance, the
 * cruising cadence for transit (whose batch logic tightens it near an event).
 */
export function initialProfileFor(
  session:
    | { kind: "ground"; payload: { startPackage: { mode: string } } }
    | { kind: "transit" }
    | null,
): LocationProfileKind {
  if (!session || session.kind === "transit") return session ? "transit-cruise" : "driving";
  const mode = session.payload.startPackage.mode;
  return mode === "walking" || mode === "cycling" || mode === "motorcycle" ? mode : "driving";
}
