import {
  type Route,
  type TripProgress,
  type TripSnapshot,
  useNavigationStore,
} from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";

/** The session id of the trips shown here, unless a test names another. */
export const TEST_TRIP = "trip-1";

const planIds = new WeakMap<object, string>();
let followed = 0;

/** One for each route or itinerary object, so another object is another route. */
function planIdOf(target: object): string {
  const known = planIds.get(target);
  if (known) return known;
  followed += 1;
  const planId = `plan-${followed}`;
  planIds.set(target, planId);
  return planId;
}

function show(target: object, trip: Partial<TripSnapshot> & Pick<TripSnapshot, "kind">) {
  const store = useNavigationStore.getState();
  store.applyTripSnapshot({
    sessionId: TEST_TRIP,
    revision: (store.tripRevision ?? 0) + 1,
    planId: planIdOf(target),
    status: "navigating",
    ...trip,
  });
}

/** Shows a trip along `route`, as its session would; a further call shows its next state. */
export function showGroundTrip(route: Route, trip: Partial<TripSnapshot> = {}): void {
  const stopCount = route.legs?.length || Math.max(1, (trip.journey?.waypoints.length ?? 0) - 1);
  show(route, { kind: "ground", route, routes: [route], mode: route.mode, stopCount, ...trip });
}

/** Shows where the trip under way has got to, as its session would. */
export function moveTrip(position: Omit<TripProgress, "sessionId" | "revision" | "planId">) {
  const store = useNavigationStore.getState();
  store.applyTripProgress({
    sessionId: store.tripSessionId ?? TEST_TRIP,
    revision: (store.tripRevision ?? 0) + 1,
    planId: store.tripPlanId ?? "",
    ...position,
  });
}

/** Shows a public transport trip, as its session would. */
export function showTransitTrip(itinerary: TripItinerary, trip: Partial<TripSnapshot> = {}): void {
  show(itinerary, { kind: "transit", itinerary, ...trip });
}

/** The commands the page sent to its own trip session, while `mockPageTripChannel` stands in for it. */
export const sentToPageTrip: { type: string; payload: unknown }[] = [];

const REPLIES: Record<string, string> = {
  "session.prepare": "session.prepared",
  "session.start": "session.started",
  "session.replace": "session.replaced",
};

/** For `vi.mock` of `lib/navigation/trip/pageTripChannel`: accepts every command and shows no trip. */
export function mockPageTripChannel() {
  return {
    PageTripChannel: class {
      load = async () => {};
      belongsTo = async () => {};
      resume = async () => {};
      locate = async () => {};
      request = async (type: string, payload: unknown) => {
        sentToPageTrip.push({ type, payload });
        return {
          type: REPLIES[type] ?? "session.updated",
          payload: { sessionId: TEST_TRIP, revision: 1 },
        };
      };
    },
  };
}
