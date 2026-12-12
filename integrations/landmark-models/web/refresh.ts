import type { Map as MapLibreMap } from "maplibre-gl";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import { areaOfInterest } from "./area";
import type { Candidate, CandidateResult, LandmarkCatalogue } from "./loader";

const MOVE_DEBOUNCE_MS = 150;
const FOLLOW_MAX_WAIT_MS = 2_000;
const PARTIAL_RETRY_MS = 30_000;

export function viewOf(map: MapLibreMap) {
  const bounds = map.getBounds();
  const { lng, lat } = map.getCenter();
  const area = areaOfInterest({
    center: [lng, lat],
    bounds: [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
  });
  return { area, zoom: map.getZoom(), lng, lat };
}

type View = ReturnType<typeof viewOf>;

function sameView(previous: View, next: View): boolean {
  return previous.zoom === next.zoom && previous.area.every((n, i) => n === next.area[i]);
}

function covers(previous: View, next: View): boolean {
  const [west, south, east, north] = previous.area;
  return (
    Math.floor(previous.zoom) === Math.floor(next.zoom) &&
    next.lng >= west &&
    next.lng <= east &&
    next.lat >= south &&
    next.lat <= north
  );
}

/** Follow jumps can emit moveend faster than the trailing debounce indefinitely. */
export function watchLandmarks(
  map: MapLibreMap,
  catalogue: LandmarkCatalogue,
  publish: (candidates: Candidate[]) => void,
  restorePlacement: () => void,
): () => void {
  let trailing: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let current:
    | {
        view: View;
        controller: AbortController;
        loading: boolean;
        catchUp: boolean;
        retryAt: number;
      }
    | undefined;

  const stopTimers = () => {
    clearTimeout(trailing);
    clearTimeout(deadline);
    deadline = undefined;
  };

  const refresh = async () => {
    stopTimers();
    restorePlacement();
    const view = viewOf(map);
    if (current) {
      const previous = current.view;
      if (sameView(previous, view) && Date.now() < current.retryAt) return;
      if (current.loading) {
        if (covers(previous, view)) {
          current.catchUp = true;
          return;
        }
        current.controller.abort();
      }
    }

    const query = {
      view,
      controller: new AbortController(),
      loading: true,
      catchUp: false,
      retryAt: Infinity,
    };
    current = query;
    let found: CandidateResult;
    try {
      // candidates() shares the coverage lookup across queries.
      found = await catalogue.candidates(view.area, view.zoom, query.controller.signal);
    } catch {
      if (current !== query) return;
      current = undefined;
      if (query.catchUp) void refresh();
      return;
    }
    if (current !== query) return;
    query.loading = false;
    if (!found.complete) query.retryAt = Date.now() + PARTIAL_RETRY_MS;
    const latest = viewOf(map);
    // A useful overlap can supply a subset, never a complete replacement for the new view.
    if (!sameView(view, latest)) current = undefined;
    if (covers(view, latest)) publish(found.candidates);
    if (query.catchUp) void refresh();
  };

  const schedule = () => {
    clearTimeout(trailing);
    trailing = setTimeout(() => void refresh(), MOVE_DEBOUNCE_MS);
    if (useNavigationSceneStore.getState().active)
      deadline ??= setTimeout(() => void refresh(), FOLLOW_MAX_WAIT_MS);
  };

  void refresh();
  map.on("moveend", schedule);
  return () => {
    stopTimers();
    map.off("moveend", schedule);
    current?.controller.abort();
    current = undefined;
  };
}
