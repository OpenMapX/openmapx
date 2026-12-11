import type { StopAreaQuery } from "./stop-area.js";

const RAIL_MODES = new Set(["rail", "subway", "monorail", "funicular"]);
const SEARCH_RADIUS_METERS = { local: 150, rail: 300 } as const;

export const isRailMode = (mode: string): boolean => RAIL_MODES.has(mode);

/** One query: transit features near the stop, their stop places, and those places' members. */
export function buildStopAreaQuery(query: StopAreaQuery): string {
  const radius = isRailMode(query.mode) ? SEARCH_RADIUS_METERS.rail : SEARCH_RADIUS_METERS.local;
  const around = `around:${radius},${query.lat},${query.lng}`;
  return `[out:json][timeout:20];
(
  nwr(${around})["public_transport"~"^(platform|stop_position|station)$"];
  nwr(${around})["railway"~"^(platform|station|halt|tram_stop|stop)$"];
  nwr(${around})["highway"~"^(bus_stop|platform)$"];
  nwr(${around})["amenity"="bus_station"];
)->.near;
(rel(bn.near)["public_transport"="stop_area"];rel(bw.near)["public_transport"="stop_area"];rel(br.near)["public_transport"="stop_area"];)->.areas;
(node(r.areas);way(r.areas);rel(r.areas);)->.members;
.areas out body;
(.near; .members;);
out body geom;`;
}
