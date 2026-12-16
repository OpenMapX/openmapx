/** Targets for data jobs, including the consumers whose files link and cleanup can change. */
export const DATA_MANAGER_CONTROL_SERVICE_IDS = [
  "data-manager",
  "motis",
  "motis-feed-proxy",
  "motis-staging",
  "valhalla",
  "osrm",
  "otp",
  "tileserver",
  "overpass",
  "nominatim",
  "regol-server",
  "pelias",
  "pelias-pip",
  "pelias-placeholder",
] as const;
