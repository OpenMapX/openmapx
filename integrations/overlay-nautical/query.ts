import type { BoundingBox } from "@openmapx/core";

/** Harbours, marinas and anchorages of an area. */
export function buildHarborsQuery({ south, west, north, east }: BoundingBox): string {
  const bbox = `(${south},${west},${north},${east})`;
  return `[out:json][timeout:15];
(
  nwr["leisure"="marina"]${bbox};
  nwr["harbour"="yes"]${bbox};
  nwr["industrial"="port"]${bbox};
  nwr["seamark:type"~"^(harbour|anchorage)$"]${bbox};
);
out center;`;
}

export const HARBOR_FACILITIES_RADIUS_METRES = 500;

/** What `harborFacilities` reads: the harbour itself and what boats need around it. */
export function buildHarborFacilitiesQuery(lat: number, lng: number): string {
  const around = `(around:${HARBOR_FACILITIES_RADIUS_METRES},${lat},${lng})`;
  return `[out:json][timeout:15];
(
  nwr["seamark:type"~"^(harbour|small_craft_facility|bunker_station)$"]${around};
  nwr["leisure"~"^(marina|slipway)$"]${around};
  nwr["mooring"="guest"]${around};
  nwr["waterway"~"^(fuel|boatyard|sanitary_dump_station)$"]${around};
  nwr["shop"~"boat|ship_chandler"]${around};
  nwr["craft"~"boatbuilder|sailmaker"]${around};
);
out center tags;`;
}
