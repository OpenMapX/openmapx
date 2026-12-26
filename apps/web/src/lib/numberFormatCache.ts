const MAX_CACHE_ENTRIES = 64;

function createNumberFormatCache(
  options: Intl.NumberFormatOptions,
): (locale: string) => Intl.NumberFormat {
  const cache = new Map<string, Intl.NumberFormat>();
  return (locale: string) => {
    const existing = cache.get(locale);
    if (existing) return existing;
    const formatter = new Intl.NumberFormat(locale, options);
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(locale, formatter);
    return formatter;
  };
}

/** Shared bounded-cache formatter for ratings and distances with at most one decimal place. */
export const getOneDecimalNumberFormat = createNumberFormatCache({
  maximumFractionDigits: 1,
});

/** Shared bounded-cache formatter for compact minute counts (e.g. "12 min"). */
export const getShortMinutesFormat = createNumberFormatCache({
  style: "unit",
  unit: "minute",
  unitDisplay: "short",
  maximumFractionDigits: 0,
});
