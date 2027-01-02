import { useState } from "react";

/**
 * What an answered search says about the typed text. `incomplete` found no place
 * while a source did not answer, so that there is none is not known.
 */
export type SearchOutcome = "found" | "none" | "incomplete" | "failed";

/** Why a search has no place to offer. */
export type SearchShortfall = Exclude<SearchOutcome, "found">;

/** A shortfall to tell the person about, and a way out of it. */
export interface SearchShortfallState {
  kind: SearchShortfall;
  /** Whether the search still runs, for the next letter or after a retry. */
  pending: boolean;
  retry: () => void;
}

/** The outcome of one search request that has settled, or undefined while it says nothing. */
export function requestOutcome(
  request: { data?: unknown; isError?: boolean; isPaused?: boolean },
  found: boolean,
): SearchOutcome | undefined {
  if (request.data !== undefined) return found ? "found" : "none";
  // A paused request waits for the connection to return.
  return request.isError || request.isPaused ? "failed" : undefined;
}

function normalized(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * The shortfall to show for `text`. While its own `outcome` is not known yet,
 * the one before it stands, so that it does not go and come back at every
 * letter: a failure until the server answers again, and "none" only for text
 * that goes on from the one without a match.
 */
export function useSearchShortfall(
  text: string,
  outcome: SearchOutcome | undefined,
): SearchShortfall | null {
  const [last, setLast] = useState<{ text: string; outcome: SearchOutcome } | null>(null);
  const searched = normalized(text);
  if (searched.length < 2) {
    if (last) setLast(null);
    return null;
  }
  if (outcome && (last?.outcome !== outcome || last.text !== searched))
    setLast({ text: searched, outcome });
  const standing = last?.outcome === "none" && !searched.startsWith(last.text) ? null : last;
  const shown = outcome ?? standing?.outcome;
  return shown && shown !== "found" ? shown : null;
}
