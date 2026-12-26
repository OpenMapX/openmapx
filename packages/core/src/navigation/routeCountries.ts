import type { MatchResult } from "../types/routing";

/**
 * Countries along the route, for the sign palette: road signs are coloured by
 * the country they stand in, so a trip across a border has to switch palettes
 * where it crosses rather than keep the origin's all the way. The countries
 * ride the route's windowed map-match, which navigation fetches anyway — no
 * request of their own.
 */

/** A stretch of the route whose points all have the same answer. */
export interface RouteCountrySpan {
  fromMeters: number;
  toMeters: number;
  /** ISO 3166-1 alpha-2, upper case. `null` where the map-match found no country. */
  countryCode: string | null;
}

/**
 * The codes ISO 3166-1 never gives to a country, among them the "ZZ" and "XX"
 * that stand for an unknown one. "XK" is left out, because maps use it for Kosovo.
 */
const NO_COUNTRY = /^(aa|q[m-z]|x[a-jl-z]|zz)$/i;

/** What a service gave as the ISO 3166-1 alpha-2 code of a country, or null when it is none. */
export function countryCodeOf(value: unknown): string | null {
  return typeof value === "string" && /^[a-z]{2}$/i.test(value) && !NO_COUNTRY.test(value)
    ? value
    : null;
}

/**
 * The country of each matched trace point of a map-match window, aligned 1:1
 * to `match.points` like `matchSpeedLimitsByPoint`. `null` where the point
 * matched no edge or the engine exposes no country.
 */
export function matchCountriesByPoint(match: MatchResult): (string | null)[] {
  return (match.points ?? []).map((point) =>
    point.edgeIndex === undefined
      ? null
      : countryCodeOf(match.edges?.[point.edgeIndex]?.endNodeCountryCode),
  );
}

/**
 * Extend the spans with one window's per-point countries. `startIndex` is the
 * window's first `route.geometry` index and `cum` the route's cumulative
 * distances. A window that is fetched again replaces its own stretch only, and a
 * point it has no country for keeps the one known before.
 */
export function appendCountrySpans(
  spans: RouteCountrySpan[],
  cum: number[],
  startIndex: number,
  countriesByPoint: (string | null)[],
): RouteCountrySpan[] {
  const start = cum[startIndex] ?? 0;
  const end = cum[startIndex + countriesByPoint.length - 1] ?? start;
  const next = spans
    .filter((span) => span.fromMeters < start)
    .map((span) => ({ ...span, toMeters: Math.min(span.toMeters, start) }));
  const add = (span: RouteCountrySpan) => {
    const last = next.at(-1);
    if (last?.countryCode === span.countryCode) last.toMeters = span.toMeters;
    else next.push(span);
  };
  const known = (meters: number) =>
    spans.find((span) => span.countryCode && span.fromMeters <= meters && span.toMeters >= meters)
      ?.countryCode;
  countriesByPoint.forEach((answer, j) => {
    const meters = cum[startIndex + j];
    if (meters === undefined) return;
    add({
      fromMeters: meters,
      toMeters: meters,
      countryCode: answer ?? known(meters) ?? null,
    });
  });
  for (const span of spans)
    if (span.toMeters > end) add({ ...span, fromMeters: Math.max(span.fromMeters, end) });
  return next;
}

/** The last country known at `meters` along the route; undefined before the first span. */
export function countryAtMeters(spans: RouteCountrySpan[], meters: number): string | undefined {
  let found: string | undefined;
  for (const span of spans) {
    if (span.fromMeters > meters) break;
    found = span.countryCode ?? found;
  }
  return found;
}

/**
 * Every answer the map-match gave for the stretch between two distances. Where
 * two neighbouring points differ, the route between them belongs to both.
 */
export function countriesBetweenMeters(
  spans: RouteCountrySpan[],
  fromMeters: number,
  toMeters: number,
): (string | null)[] {
  return spans
    .filter((span, i) => {
      const start = spans[i - 1]?.toMeters ?? span.fromMeters;
      const end = spans[i + 1]?.fromMeters ?? span.toMeters;
      return start <= toMeters && end >= fromMeters;
    })
    .map((span) => span.countryCode);
}
