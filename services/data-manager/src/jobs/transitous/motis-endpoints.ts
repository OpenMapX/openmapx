/**
 * MOTIS HTTP API endpoint builders, centralised so a server version bump is a
 * single edit rather than a hunt across motis-health, promote, and the live
 * canary test. Paths are for MOTIS 2.x:
 *   - `/api/v1/health`      — liveness gate
 *   - `/api/v1/map/initial` — bounded initial map view (NOT `/api/v1/initial`)
 *   - `/api/v1/map/stops`   — stops in a bbox (NOT `/api/v1/stops`)
 *   - `/api/v1/stoptimes`   — departures around a point
 *   - `/api/v1/plan`        — routing between two places
 */

export interface BboxQuery {
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
}

/** A journey between two places as MOTIS names them: a stop id or `latitude,longitude`. */
export interface JourneyQuery {
  from: string;
  to: string;
  /** When to leave; now without it. */
  time?: string;
}

export interface DeparturesQuery {
  lat: number;
  lng: number;
  radiusMeters: number;
  count: number;
}

export interface RentalPlanQuery {
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  providerGroups?: string[];
  providers?: string[];
  formFactors?: string[];
}

export function healthUrl(base: string): string {
  return `${base}/api/v1/health`;
}

export function mapInitialUrl(base: string): string {
  return `${base}/api/v1/map/initial`;
}

export function oneToManyIntermodalUrl(base: string): string {
  return `${base}/api/experimental/one-to-many-intermodal`;
}

export function mapStopsUrl(base: string, q: BboxQuery): string {
  return `${base}/api/v1/map/stops?min=${q.minLat},${q.minLng}&max=${q.maxLat},${q.maxLng}`;
}

/** The next scheduled departures around a point, each with the stops its vehicle serves afterwards. */
export function departuresUrl(base: string, q: DeparturesQuery): string {
  const params = new URLSearchParams({
    center: `${q.lat},${q.lng}`,
    radius: String(q.radiusMeters),
    exactRadius: "true",
    n: String(q.count),
    fetchStops: "true",
    withAlerts: "false",
    realtimeMode: "OFF",
  });
  return `${base}/api/v1/stoptimes?${params}`;
}

function journeyParams({ from, to, time }: JourneyQuery, options: Record<string, string> = {}) {
  return new URLSearchParams({
    fromPlace: from,
    toPlace: to,
    ...(time !== undefined && { time }),
    ...options,
  });
}

export function planUrl(base: string, q: JourneyQuery): string {
  return `${base}/api/v1/plan?${journeyParams(q)}`;
}

/** A journey by public transport as scheduled: no walk instead of it, and no cancelled trip. */
export function scheduledPlanUrl(base: string, q: JourneyQuery): string {
  return `${base}/api/v1/plan?${journeyParams(q, { maxDirectTime: "0", realtimeMode: "OFF" })}`;
}

export function routedTransferPlanUrl(base: string, q: JourneyQuery): string {
  const params = journeyParams(q, {
    useRoutedTransfers: "true",
    detailedTransfers: "true",
    numItineraries: "1",
  });
  return `${base}/api/v1/plan?${params}`;
}

export function elevationPlanUrl(base: string, q: JourneyQuery): string {
  const params = journeyParams(q, {
    directModes: "BIKE",
    elevationCosts: "LOW",
    numItineraries: "1",
  });
  return `${base}/api/v1/plan?${params}`;
}

const WORLD: BboxQuery = { minLat: -90, minLng: -180, maxLat: 90, maxLng: 180 };

/**
 * The rental providers in a box with what they offer there, or only the
 * providers of the whole world. A box leaves out providers without any data,
 * which MOTIS lists when no box is given.
 */
export function rentalsUrl(base: string, box?: BboxQuery): string {
  const { minLat, minLng, maxLat, maxLng } = box ?? WORLD;
  const inventory = String(box !== undefined);
  const params = new URLSearchParams({
    min: `${minLat},${minLng}`,
    max: `${maxLat},${maxLng}`,
    withProviders: "true",
    withStations: inventory,
    withVehicles: inventory,
    withZones: inventory,
  });
  return `${base}/api/v1/rentals?${params}`;
}

/** Build a conservative rental canary: explicit rental scope and no unsafe return overrides. */
export function rentalPlanUrl(base: string, q: RentalPlanQuery): string {
  const params = new URLSearchParams({
    fromPlace: `${q.fromLat},${q.fromLng}`,
    toPlace: `${q.toLat},${q.toLng}`,
    directModes: "RENTAL",
    rentalIgnoreStationReturnConstraints: "false",
    rentalIgnoreVehicleReturnConstraints: "false",
  });
  for (const value of q.providerGroups ?? []) params.append("rentalProviderGroups", value);
  for (const value of q.providers ?? []) params.append("rentalProviders", value);
  for (const value of q.formFactors ?? []) params.append("rentalFormFactors", value);
  return `${base}/api/v1/plan?${params}`;
}
