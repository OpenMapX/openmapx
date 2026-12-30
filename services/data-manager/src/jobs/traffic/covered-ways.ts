import {
  readConditionsDocument,
  readProfiles,
  readSpeedCsv,
  readSpeedWays,
} from "./road-conditions-documents.js";

const COVERED_WAYS_FETCH_TIMEOUT_MS = 30_000;

/**
 * Parses the set of OSM way ids from an OpenConditions `/segments/speed.csv`
 * body. The first column holds the way ID. Both directions use the same ID. The way→edge
 * map `refreshWaysToEdges` builds is keyed by way id, and `valhalla_ways_to_edges`
 * emits every directed edge for a way regardless of the sensor's direction.
 */
export function parseCoveredWayIds(csv: string): Set<number> {
  const ids = new Set<number>();
  const lines = csv.split("\n");
  // Skip the header row; a trailing newline yields an empty final entry.
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    const field = comma === -1 ? line : line.slice(0, comma);
    // Number("") is 0, so an empty way_id column would slip through Number.isInteger.
    if (field === "") continue;
    const wayId = Number(field);
    if (Number.isInteger(wayId)) ids.add(wayId);
  }
  return ids;
}

/**
 * Parses the set of OSM way ids from an OpenConditions
 * `/segments/profiles.json` body. `way_id` arrives as a string because it is a
 * bigint on the wire.
 *
 * Never throws: this feed is one of two inputs to the way→edge key set, and a
 * malformed profiles response must not take down the live-speed writer that
 * shares it. A parse failure degrades to "no profile ways", which is exactly
 * the pre-existing behaviour.
 */
export function parseProfileWayIds(json: string): Set<number> {
  const ids = new Set<number>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return ids;
  }
  if (!Array.isArray(parsed)) return ids;
  for (const entry of parsed) {
    const raw = (entry as { way_id?: unknown })?.way_id;
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    if (typeof raw === "string" && raw.trim() === "") continue;
    const wayId = Number(raw);
    if (Number.isInteger(wayId)) ids.add(wayId);
  }
  return ids;
}

/**
 * The set of OSM way ids an OpenConditions `/segments/conditions.json`
 * document, as `readConditionsDocument` parsed it, binds its road conditions
 * to. Every span of every condition counts: the map has to contain a way
 * before a closure on it can reach an edge.
 *
 * Never throws, for the same reason {@link parseProfileWayIds} doesn't: this
 * feed is one of three inputs to the way→edge key set and the live-speed
 * writer that shares it must survive a malformed row.
 */
export function parseConditionsWayIds(document: { conditions?: unknown } | null): Set<number> {
  const ids = new Set<number>();
  if (!Array.isArray(document?.conditions)) return ids;
  for (const condition of document.conditions as unknown[]) {
    const segments = (condition as { segments?: unknown } | null)?.segments;
    if (!Array.isArray(segments)) continue;
    for (const segment of segments as unknown[]) {
      const raw = (segment as { way_id?: unknown } | null)?.way_id;
      if (typeof raw !== "string" && typeof raw !== "number") continue;
      if (typeof raw === "string" && raw.trim() === "") continue;
      const wayId = Number(raw);
      if (Number.isInteger(wayId)) ids.add(wayId);
    }
  }
  return ids;
}

/**
 * Include quiet links on each rebuild, even for the predicted bake. A
 * binding prepares an edge lookup only. The live writer still needs a
 * current speed. Keep the live set if any companion read fails.
 */
export async function fetchCoveredWayIds(
  roadConditionsFeedUrl: string,
  roadConditionsFeedToken: string | undefined,
  warn: (message: string) => void,
  options?: { skipProfiles?: boolean },
): Promise<Set<number>> {
  const read = {
    url: roadConditionsFeedUrl,
    token: roadConditionsFeedToken,
    timeoutMs: COVERED_WAYS_FETCH_TIMEOUT_MS,
  };
  const ids = parseCoveredWayIds(await readSpeedCsv(read));

  // The predicted bake adds its own measured coverage snapshot directly.
  if (!options?.skipProfiles) {
    try {
      for (const profile of await readProfiles(read)) {
        const wayId = Number(profile.way_id);
        if (Number.isInteger(wayId)) ids.add(wayId);
      }
    } catch (error) {
      // Best-effort: the live-speed half above is what the frequent writer needs.
      warn(`covered-ways: leaving out profile ways; ${(error as Error).message}`);
    }
  }

  try {
    for (const id of parseConditionsWayIds(await readConditionsDocument(read))) ids.add(id);
  } catch (error) {
    // Best-effort: the live-speed half above is what the frequent writer needs.
    warn(`covered-ways: leaving out condition ways; ${(error as Error).message}`);
  }

  try {
    for (const id of await readSpeedWays(read)) ids.add(id);
  } catch (error) {
    warn(`covered-ways: leaving out quiet links; ${(error as Error).message}`);
  }

  return ids;
}
