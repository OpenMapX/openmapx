import {
  appendCountrySpans,
  approachWayIdsFromWindow,
  cumulativeDistances,
  fetchRouteMatchWindow,
  type LngLat,
  maneuverStartMeters,
  positionAt,
  type Route,
  type RouteMatchWindow,
  signalAlongDistances,
  signalCoordKey,
  useNavigationStore,
  windowGeometry,
} from "@openmapx/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** Max points per /match request, below the gateway and Valhalla trace caps. */
const MAX_TRACE_POINTS = 4500;
/** Stay below Valhalla's 200 km trace limit even on sparse motorway geometry. */
const MAX_TRACE_METERS = 100_000;
/** Fetch the next window once the driver is within this far of its end (m). */
const PREFETCH_METERS = 2000;

/** Write a window's per-point speed limits into the route-indexed array at `start`. */
function writeLimits(arr: (number | null)[], start: number, perPoint: (number | null)[]): void {
  perPoint.forEach((limit, j) => {
    const idx = start + j;
    if (idx < arr.length && limit !== null) arr[idx] = limit;
  });
}

/** The maneuvers whose along-route position lies inside `[fromM, toM]`, with their points. */
function maneuversInWindow(
  route: Route,
  cum: number[],
  fromM: number,
  toM: number,
): { stepIndex: number; point: LngLat }[] {
  const out: { stepIndex: number; point: LngLat }[] = [];
  for (let stepIndex = 1; stepIndex < route.steps.length; stepIndex++) {
    const along = maneuverStartMeters(route, stepIndex);
    if (along < fromM || along > toM) continue;
    out.push({ stepIndex, point: positionAt(route.geometry, cum, along).point });
  }
  return out;
}

/**
 * Road attributes along the active route, fetched up front from the route's
 * windowed map-match. Returns the traffic-signal coordinates (the icon layer's
 * only input) and, as a side effect, publishes the posted speed limit per
 * `route.geometry` index into the navigation store (`liveSpeedLimits`) so the
 * engine can read the live limit for the segment the user is on without polling
 * per fix — both ride a single /match request per window.
 *
 * The first window is fetched when the route is set (or replaced on reroute) and
 * later windows are prefetched as the driver nears each window's end. On a route
 * longer than one window (>4500 pts or 100 km), a position in a not-yet-fetched window
 * (e.g. after a large forward GPS jump) reports an unknown limit until the window
 * is prefetched — an accepted trade-off for dropping the per-fix map-match poll.
 */
export function useNavTrafficSignals(): LngLat[] {
  const route = useNavigationStore((s) => s.route);
  const alongMeters = useNavigationStore((s) => s.progress?.alongMeters ?? 0);
  const mode = useNavigationStore((s) => s.mode);
  const connectivity = useNavigationStore((s) => s.connectivity);
  const setLiveSpeedLimits = useNavigationStore((s) => s.setLiveSpeedLimits);
  const setRouteCountries = useNavigationStore((s) => s.setRouteCountries);
  const setLiveDataUnavailable = useNavigationStore((s) => s.setLiveDataUnavailable);
  const reportLiveDataSource = useNavigationStore((s) => s.reportLiveDataSource);
  const setApproachWayIds = useNavigationStore((s) => s.setApproachWayIds);
  const setSignalEvidence = useNavigationStore((s) => s.setSignalEvidence);
  // The approach way of every maneuver matched so far (step index → OSM way id).
  const approachRef = useRef<Record<number, number>>({});
  // Signal along-distances and matched spans, accumulated across windows.
  const signalEvidenceRef = useRef<{
    signalsAlong: number[] | null;
    signalSpans: { from: number; to: number }[];
  }>({ signalsAlong: null, signalSpans: [] });

  const [signals, setSignals] = useState<LngLat[]>([]);
  const windowRef = useRef({ nextStart: 0, endMeters: 0, done: true });
  const fetchingRef = useRef(false);
  const requestControllerRef = useRef<AbortController | null>(null);
  // Speed limits accumulated across windows, indexed by route.geometry point.
  const limitsRef = useRef<(number | null)[]>([]);
  // Bumped on every route change so a fetch still in flight from the previous
  // route can't apply its (now stale) attributes to the new one.
  const genRef = useRef(0);

  // Cumulative distances along the route, computed once per route and reused by
  // every window advance so we never re-walk the full geometry per fix.
  const cum = useMemo(() => (route ? cumulativeDistances(route.geometry) : []), [route]);

  // Record one window's countries, also where it has none: whoever waits for the
  // countries of a stretch can then tell that no further answer will come. A
  // failed request after a reconnect keeps the countries known before.
  const publishCountries = useCallback(
    (answer: RouteMatchWindow, startIndex: number, points: number) => {
      const known = useNavigationStore.getState().routeCountries ?? [];
      const end = cum[startIndex + points - 1] ?? 0;
      if (answer.failed && (known.at(-1)?.toMeters ?? -1) >= end) return;
      const byPoint = Array.from({ length: points }, (_, j) => answer.countriesByPoint[j] ?? null);
      setRouteCountries(appendCountrySpans(known, cum, startIndex, byPoint));
    },
    [cum, setRouteCountries],
  );

  // Merge one window's approach ways into the route's. A failed window adds
  // nothing, so its maneuvers get no lane highlight.
  const publishApproachWays = useCallback(
    (answer: RouteMatchWindow, forRoute: Route, fromMeters: number, toMeters: number) => {
      if (answer.failed || answer.edges.length === 0) return;
      const found = approachWayIdsFromWindow(
        maneuversInWindow(forRoute, cum, fromMeters, toMeters),
        answer,
      );
      if (Object.keys(found).length === 0) return;
      approachRef.current = { ...approachRef.current, ...found };
      setApproachWayIds({ ...approachRef.current });
    },
    [cum, setApproachWayIds],
  );

  // Merge one window's signals, as along-route distances, and record its span
  // as matched. A failed window adds neither: voice prompts must not count
  // traffic lights across a stretch nobody looked at.
  const publishSignalEvidence = useCallback(
    (answer: RouteMatchWindow, forRoute: Route, fromIndex: number, toIndex: number) => {
      if (answer.failed) return;
      const found = signalAlongDistances(
        answer.signals,
        forRoute.geometry,
        cum,
        fromIndex,
        toIndex,
      );
      const previous = signalEvidenceRef.current;
      const merged = [...(previous.signalsAlong ?? [])];
      for (const along of found) {
        // Overlapping windows report the shared node twice.
        if (!merged.some((known) => Math.abs(known - along) < 1)) merged.push(along);
      }
      signalEvidenceRef.current = {
        signalsAlong: merged.sort((a, b) => a - b),
        signalSpans: [
          ...previous.signalSpans,
          { from: cum[fromIndex] ?? 0, to: cum[Math.min(toIndex, cum.length - 1)] ?? 0 },
        ],
      };
      setSignalEvidence(signalEvidenceRef.current);
    },
    [cum, setSignalEvidence],
  );

  // Reset + fetch the first window whenever the active route changes (fresh
  // start or applied reroute). Clears when there is no usable route.
  useEffect(() => {
    genRef.current += 1;
    fetchingRef.current = false;
    requestControllerRef.current = null;
    approachRef.current = {};
    signalEvidenceRef.current = { signalsAlong: null, signalSpans: [] };
    setSignalEvidence(signalEvidenceRef.current);
    if (connectivity === "offline" || !route || route.geometry.length < 2) {
      setSignals([]);
      setLiveSpeedLimits(null);
      setApproachWayIds(null);
      // Countries describe the route, not live conditions: going offline keeps
      // them, and a new route clears them with the rest of its derived state.
      if (!route) setRouteCountries(null);
      if (connectivity === "offline") setLiveDataUnavailable(true);
      limitsRef.current = [];
      windowRef.current = { nextStart: 0, endMeters: 0, done: true };
      return;
    }
    const gen = genRef.current;
    const controller = new AbortController();
    requestControllerRef.current = controller;
    limitsRef.current = new Array(route.geometry.length).fill(null);
    setLiveSpeedLimits(null);
    setApproachWayIds(null);
    const w = windowGeometry(route.geometry, 0, MAX_TRACE_POINTS, cum, MAX_TRACE_METERS);
    windowRef.current = { nextStart: w.nextStart, endMeters: w.endMeters, done: w.done };
    fetchingRef.current = true;
    fetchRouteMatchWindow(w.trace, mode, { signal: controller.signal })
      .then((answer) => {
        if (genRef.current !== gen) return;
        const { signals: found, speedLimitsByPoint } = answer;
        setSignals(found);
        writeLimits(limitsRef.current, 0, speedLimitsByPoint);
        setLiveSpeedLimits([...limitsRef.current]);
        publishCountries(answer, 0, w.trace.length);
        // The lookup reports a failure in its answer rather than by throwing.
        reportLiveDataSource("routeAttributes", !answer.failed);
        publishApproachWays(answer, route, 0, w.endMeters);
        publishSignalEvidence(answer, route, 0, w.trace.length - 1);
      })
      .catch(() => {
        if (genRef.current === gen) reportLiveDataSource("routeAttributes", false);
      })
      .finally(() => {
        // Only release the lock if this is still the active generation; a stale
        // previous-route fetch must not clear the new route's in-flight flag.
        if (genRef.current === gen) fetchingRef.current = false;
      });
    return () => {
      controller.abort();
      // Invalidate late results on unmount as well as on route/connectivity changes.
      if (genRef.current === gen) genRef.current += 1;
    };
  }, [
    route,
    mode,
    cum,
    connectivity,
    setLiveDataUnavailable,
    reportLiveDataSource,
    setLiveSpeedLimits,
    setRouteCountries,
    setApproachWayIds,
    setSignalEvidence,
    publishCountries,
    publishApproachWays,
    publishSignalEvidence,
  ]);

  // Advance the window as the driver nears its far edge (long routes only).
  useEffect(() => {
    if (connectivity === "offline" || !route || windowRef.current.done || fetchingRef.current)
      return;
    const controller = requestControllerRef.current;
    if (!controller || controller.signal.aborted) return;
    if (alongMeters < windowRef.current.endMeters - PREFETCH_METERS) return;
    fetchingRef.current = true;
    const gen = genRef.current;
    const startIndex = windowRef.current.nextStart;
    // Advance the window ref BEFORE the async fetch so a segment with no signals
    // still moves us forward (or to done) and can't re-trigger this effect on
    // every fix. The fetch holds the lock through retries of this same window.
    const w = windowGeometry(route.geometry, startIndex, MAX_TRACE_POINTS, cum, MAX_TRACE_METERS);
    windowRef.current = { nextStart: w.nextStart, endMeters: w.endMeters, done: w.done };
    const windowStartMeters = cum[startIndex] ?? 0;
    fetchRouteMatchWindow(w.trace, mode, { signal: controller.signal })
      .then((answer) => {
        if (genRef.current !== gen) return;
        const { signals: found, speedLimitsByPoint } = answer;
        publishCountries(answer, startIndex, w.trace.length);
        if (speedLimitsByPoint.length > 0) {
          writeLimits(limitsRef.current, startIndex, speedLimitsByPoint);
          setLiveSpeedLimits([...limitsRef.current]);
        }
        reportLiveDataSource("routeAttributes", !answer.failed);
        publishApproachWays(answer, route, windowStartMeters, w.endMeters);
        publishSignalEvidence(answer, route, startIndex, startIndex + w.trace.length - 1);
        if (found.length === 0) return;
        setSignals((prev) => {
          const seen = new Set(prev.map(signalCoordKey));
          const merged = [...prev];
          for (const c of found) {
            const key = signalCoordKey(c);
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(c);
            }
          }
          return merged;
        });
      })
      .catch(() => {
        if (genRef.current === gen) reportLiveDataSource("routeAttributes", false);
      })
      .finally(() => {
        if (genRef.current === gen) fetchingRef.current = false;
      });
  }, [
    alongMeters,
    route,
    mode,
    cum,
    connectivity,
    reportLiveDataSource,
    setLiveSpeedLimits,
    publishCountries,
    publishApproachWays,
    publishSignalEvidence,
  ]);

  return signals;
}
