export { parseElapsedDurationSeconds } from "@openmapx/mobility-formats/elapsed-duration";

/** Use a leg's own pair of times. The gap between rides can include waiting. */
export function elapsedSecondsBetween(
  start: string | null | undefined,
  end: string | null | undefined,
): number | undefined {
  if (!start || !end) return undefined;
  const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}
