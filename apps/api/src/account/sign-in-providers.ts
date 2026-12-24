import { envString } from "@openmapx/core/server-env";

/** The environment variables that hold each provider's OAuth client. */
const PROVIDER_CLIENTS = {
  openstreetmap: ["OSM_CLIENT_ID", "OSM_CLIENT_SECRET"],
  mapillary: ["MAPILLARY_CLIENT_ID", "MAPILLARY_CLIENT_SECRET"],
} as const;

/** Providers people can sign in with or connect: both client credentials are set. */
export function configuredSignInProviders(): string[] {
  return Object.entries(PROVIDER_CLIENTS)
    .filter(([, names]) => names.every((name) => envString(name, "") !== ""))
    .map(([providerId]) => providerId);
}
