/** Languages at which a place counts as known beyond its town, and fame there. */
const FAME_FLOOR_LANGUAGES = 8;
const FAME_AT_FLOOR = 0.3;
/** Languages of a place known everywhere: Wikipedia covers the Eiffel Tower in 191, the Colosseum in 170. */
const FAME_FULL_LANGUAGES = 300;

/**
 * How widely known a place is, 0–1, from how many languages cover it: 8 → 0.3
 * (worth opening from anywhere), 40 → 0.6, 150 → 0.87, 300 or more → 1.
 */
export function fameFromLanguages(languages: number): number {
  if (languages <= 0) return 0;
  const fame =
    FAME_AT_FLOOR +
    ((1 - FAME_AT_FLOOR) * Math.log(languages / FAME_FLOOR_LANGUAGES)) /
      Math.log(FAME_FULL_LANGUAGES / FAME_FLOOR_LANGUAGES);
  return Math.min(1, Math.max(0, fame));
}
