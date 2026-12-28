import {
  haversineDistance,
  type JourneyIntent,
  type LngLat,
  type TravelMode,
  travellerPosition,
  useNavigationStore,
} from "@openmapx/core";
import { create } from "zustand";
import { routeTarget } from "@/lib/directions/routeTarget";
import { useNavRecordingStore } from "../navRecordingStore";
import { useNavSimStore } from "../navSimStore";

/** The modes whose vehicle stays behind when the traveller walks on. */
export const PARKING_MODES: ReadonlySet<TravelMode> = new Set(["driving", "motorcycle"]);
/** Any nearer, there is no walk left. */
export const MIN_WALKING_HANDOFF_METERS = 20;
/** Any farther, the drive was hardly ended to park and walk on. */
const MAX_WALKING_HANDOFF_METERS = 1000;

/** The walk that is left when a drive was ended near its destination. */
export interface WalkOffer {
  from: LngLat;
  to: LngLat;
  journey: JourneyIntent | null;
  /** How the vehicle that stays behind was driven. */
  mode: TravelMode;
}

/** Holds the offer in memory while its card is open, and no longer. */
export const useWalkOffer = create<{ offer: WalkOffer | null; dismiss(): void }>((set) => ({
  offer: null,
  dismiss: () => set({ offer: null }),
}));

/** The walk to offer if the trip shown is ended now, before it has arrived. */
export function walkLeft(): WalkOffer | null {
  const { kind, status, mode, progress, journey, route } = useNavigationStore.getState();
  // The map's own `userLocation` is from before the trip.
  const from = progress && travellerPosition(progress);
  // The journey keeps both ends of the trip; a reroute gives the route a new start.
  const tripEnd = (at: 0 | -1) => {
    const stop = journey?.waypoints.at(at);
    return stop
      ? routeTarget({ coords: [stop.lng, stop.lat], place: stop.place })
      : route?.geometry.at(at);
  };
  const start = tripEnd(0);
  const to = tripEnd(-1);
  const simulated =
    useNavSimStore.getState().enabled || useNavRecordingStore.getState().replay !== null;
  if (kind !== "ground" || status === "arrived" || !PARKING_MODES.has(mode) || simulated)
    return null;
  if (!from || !start || !to) return null;
  const meters = haversineDistance(from, to);
  const near = meters >= MIN_WALKING_HANDOFF_METERS && meters <= MAX_WALKING_HANDOFF_METERS;
  // Whoever ends a trip right after its start has not parked.
  return near && meters < haversineDistance(from, start) ? { from, to, journey, mode } : null;
}
