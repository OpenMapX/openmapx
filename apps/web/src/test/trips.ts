import { type Route, type TripSnapshot, useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";

/** The session id of the trips shown here, unless a test names another. */
export const TEST_TRIP = "trip-1";

const fingerprints = new WeakMap<object, string>();
let followed = 0;

/** One for each route or itinerary object, so another object is another route. */
function fingerprintOf(target: object): string {
  const known = fingerprints.get(target);
  if (known) return known;
  followed += 1;
  const fingerprint = `route-${followed}`;
  fingerprints.set(target, fingerprint);
  return fingerprint;
}

function show(target: object, trip: Partial<TripSnapshot> & Pick<TripSnapshot, "kind">) {
  const store = useNavigationStore.getState();
  store.applyTripSnapshot({
    sessionId: TEST_TRIP,
    revision: (store.tripRevision ?? 0) + 1,
    fingerprint: fingerprintOf(target),
    status: "navigating",
    ...trip,
  });
}

/** Shows a trip along `route`, as its session would; a further call shows its next state. */
export function showGroundTrip(route: Route, trip: Partial<TripSnapshot> = {}): void {
  show(route, { kind: "ground", route, routes: [route], mode: route.mode, ...trip });
}

/** Shows a public transport trip, as its session would. */
export function showTransitTrip(itinerary: TripItinerary, trip: Partial<TripSnapshot> = {}): void {
  show(itinerary, { kind: "transit", itinerary, ...trip });
}
