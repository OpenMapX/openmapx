import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";

type TripSource = Pick<TripItinerary, "source" | "instance">;

/**
 * MOTIS folds unknown GTFS trip accessibility and bike rules into a "no".
 * Neither hosted Transitous nor self-hosted MOTIS proves a restriction, so its
 * "no" is shown as unconfirmed. The flag itself stays as it is for routing
 * requirements.
 */
function unknownMeansNo(leg: TripLeg, itinerary?: TripSource): boolean {
  const motisSources = ["mo", "ms", "transitous", "transit-motis-local"];
  return (
    motisSources.includes(itinerary?.instance ?? "") ||
    motisSources.includes(itinerary?.source ?? "") ||
    /^(mo|ms):/.test(leg.tripId ?? "")
  );
}

export function getWheelchairStatus(
  leg: TripLeg,
  itinerary?: TripSource,
): "accessible" | "unconfirmed" | "inaccessible" | undefined {
  if (leg.wheelchairAccessible === true) return "accessible";
  if (leg.wheelchairAccessible !== false) return undefined;
  return unknownMeansNo(leg, itinerary) ? "unconfirmed" : "inaccessible";
}

export function getBikeStatus(
  leg: TripLeg,
  itinerary?: TripSource,
): "allowed" | "unconfirmed" | "refused" | undefined {
  if (leg.bikesAllowed === true) return "allowed";
  if (leg.bikesAllowed !== false) return undefined;
  return unknownMeansNo(leg, itinerary) ? "unconfirmed" : "refused";
}

/** The rides a traveller who takes a bike aboard has to ask the operator about. */
export function unconfirmedBikeRides(itinerary: TripItinerary): number {
  if (!itinerary.invalidRequirements?.includes("bikeTransport")) return 0;
  return itinerary.legs.filter(
    (leg) => leg.route && getBikeStatus(leg, itinerary) === "unconfirmed",
  ).length;
}

/** The required options a trip is known to break, without those only unconfirmed. */
export function brokenRequirements(itinerary: TripItinerary): string[] {
  const { invalidRequirements = [], legs } = itinerary;
  return invalidRequirements.filter((requirement) => {
    if (requirement === "wheelchairRequired")
      return legs.some((leg) => getWheelchairStatus(leg, itinerary) === "inaccessible");
    if (requirement === "bikeTransport")
      return legs.some((leg) => leg.route && getBikeStatus(leg, itinerary) === "refused");
    return true;
  });
}
