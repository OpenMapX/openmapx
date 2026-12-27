/**
 * Route colours of the Waymarked Trails tiles, which follow the network a route
 * belongs to. Signposted networks without a route of their own are thin lines.
 */
export const ROUTE_COLORS = {
  international: "#b20303",
  national: "#152eec",
  regional: "#ffa304",
  local: "#7d31c6",
  pathNetwork: "#cc1f0c",
} as const;

export const SHELTER_COLORS = {
  refuge: "#D84315",
  cabane: "#795548",
  gite: "#00897B",
  abri: "#7CB342",
  pt_eau: "#0288D1",
  pt_passage: "#546E7A",
  closed: "#9E9E9E",
} as const;
