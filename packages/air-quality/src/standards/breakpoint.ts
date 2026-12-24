export interface BreakpointBand {
  concentrationLow: number;
  concentrationHigh: number;
  indexLow: number;
  indexHigh: number;
}

/**
 * The value without the last digits that binary arithmetic gets wrong. An
 * average of 9.1 can come out as 9.099999999999998, and a rule that truncates or
 * rounds up at that point would act on the error. No measurement has 12
 * significant digits, so none of its own digits is touched.
 */
export function withoutFloatError(value: number): number {
  return Number(value.toPrecision(12));
}

export function truncateTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) throw new TypeError("Concentration must be finite");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new RangeError("Decimals must be an integer from 0 through 12");
  }
  const factor = 10 ** decimals;
  return Math.trunc(withoutFloatError(value * factor)) / factor;
}

export function interpolateBreakpoint(
  value: number,
  bands: readonly BreakpointBand[],
): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  const band = bands.find(
    ({ concentrationLow, concentrationHigh }) =>
      value >= concentrationLow && value <= concentrationHigh,
  );
  if (!band) return null;
  const span = band.concentrationHigh - band.concentrationLow;
  if (span === 0) return band.indexHigh;
  const index =
    ((band.indexHigh - band.indexLow) / span) * (value - band.concentrationLow) + band.indexLow;
  return Math.round(index);
}
