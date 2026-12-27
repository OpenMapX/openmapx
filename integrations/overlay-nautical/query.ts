import type { BoundingBox } from "@openmapx/core";

/** What the map shows as a harbour, a marina or an anchorage. */
const HARBORS = [
  '["leisure"="marina"]',
  '["harbour"="yes"]',
  '["industrial"="port"]',
  '["seamark:type"~"^(harbour|anchorage)$"]',
];

const eachWithin = (filters: readonly string[], area: string) =>
  filters.map((filter) => `  nwr${filter}${area};`).join("\n");

/** Harbours, marinas and anchorages of an area. */
export function buildHarborsQuery({ south, west, north, east }: BoundingBox): string {
  return `[out:json][timeout:15];
(
${eachWithin(HARBORS, `(${south},${west},${north},${east})`)}
);
out center;`;
}

export const HARBOR_FACILITIES_RADIUS_METRES = 500;

/** What boats need around a harbour, beside what the harbour itself says it has. */
const FACILITIES = [
  '["seamark:type"~"^(small_craft_facility|bunker_station)$"]',
  '["leisure"="slipway"]',
  '["mooring"="guest"]',
  '["waterway"~"^(fuel|boatyard|sanitary_dump_station)$"]',
  '["shop"~"boat|ship_chandler"]',
  '["craft"~"boatbuilder|sailmaker"]',
];

/** What `harborFacilities` reads: the harbour itself and what is around it. */
export function buildHarborFacilitiesQuery(lat: number, lng: number): string {
  return `[out:json][timeout:15];
(
${eachWithin([...HARBORS, ...FACILITIES], `(around:${HARBOR_FACILITIES_RADIUS_METRES},${lat},${lng})`)}
);
out center tags;`;
}
