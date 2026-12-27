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

export function buildHarborFacilitiesQuery(lat: number, lng: number): string {
  const around = `(around:${HARBOR_FACILITIES_RADIUS_METRES},${lat},${lng})`;
  return `[out:json][timeout:15];
(
  node["seamark:type"="small_craft_facility"]${around};
  node["seamark:type"="berth"]${around};
  node["seamark:type"="mooring"]${around};
  node["seamark:type"="bunker_station"]${around};
  node["amenity"="fuel"]["seamark:type"]${around};
);
out body;`;
}
