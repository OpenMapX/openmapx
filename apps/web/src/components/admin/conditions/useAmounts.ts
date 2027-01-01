import { useLocale } from "next-intl";
import { useMemo } from "react";

const LENGTHS = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
  ["second", 1],
] as const;
const SIZES = [
  ["terabyte", 1e12],
  ["gigabyte", 1e9],
  ["megabyte", 1e6],
  ["kilobyte", 1e3],
  ["byte", 1],
] as const;

/** Words an amount in the largest unit it fills, such as "5 min" or "1.5 GB". */
function inUnits(locale: string, units: readonly (readonly [string, number])[]) {
  const formats = units.map(
    ([unit, size]) =>
      [
        size,
        new Intl.NumberFormat(locale, {
          style: "unit",
          unit,
          unitDisplay: "short",
          maximumFractionDigits: 1,
        }),
      ] as const,
  );
  return (amount: number) => {
    const [size, format] = formats.find(([length]) => amount >= length) ?? formats.at(-1) ?? [];
    return format && size ? format.format(amount / size) : String(amount);
  };
}

/**
 * Intervals and sizes as the service means them. It counts a gigabyte as a
 * thousand million bytes, as its limits are entered here, while the rest of
 * the administration shows binary sizes.
 */
export function useAmounts() {
  const locale = useLocale();
  return useMemo(
    () => ({ interval: inUnits(locale, LENGTHS), bytes: inUnits(locale, SIZES) }),
    [locale],
  );
}
