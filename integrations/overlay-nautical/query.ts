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

export function buildHarborFacilitiesQuery(lat: number, lng: number): string {
  return `[out:json][timeout:15];
(
  node["seamark:type"="small_craft_facility"](around:500,${lat},${lng});
  node["seamark:type"="berth"](around:500,${lat},${lng});
  node["seamark:type"="mooring"](around:500,${lat},${lng});
  node["seamark:type"="bunker_station"](around:500,${lat},${lng});
  node["amenity"="fuel"]["seamark:type"](around:500,${lat},${lng});
);
out body;`;
}
