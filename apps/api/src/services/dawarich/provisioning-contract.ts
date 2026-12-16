import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export const MANAGED_REFERENCE_ID = "openmapx-managed-services";
export const DAWARICH_SOFTWARE_ID = "openmapx-managed-dawarich";
export const DAWARICH_APP_SERVICE_ID = "dawarich-app";
export const DAWARICH_WORKER_SERVICE_ID = "dawarich-sidekiq";
export const DAWARICH_POSTGIS_SERVICE_ID = "dawarich-postgis";
export const DAWARICH_REDIS_SERVICE_ID = "dawarich-redis";
/** Where the Dawarich containers reach their database and Redis: each one's project-unique name. */
export const DAWARICH_DATABASE_HOST = `openmapx-${DAWARICH_POSTGIS_SERVICE_ID}`;
export const DAWARICH_REDIS_URL = `redis://openmapx-${DAWARICH_REDIS_SERVICE_ID}:6379`;
const DAWARICH_VERSION = "1.19.0";

const CALLBACK_PATH = "/users/auth/openid_connect/callback";
const OIDC_SCOPES = "openid profile email";

export interface ManagedOAuthClient {
  client_id: string;
  client_name?: string;
  client_uri?: string;
  software_id?: string;
  software_version?: string;
  reference_id?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
  grant_types?: string[];
  response_types?: string[];
  scope?: string;
  require_pkce?: boolean;
  skip_consent?: boolean;
  enable_end_session?: boolean;
  disabled?: boolean;
  application_type?: "web" | "native";
  client_secret_expires_at?: number | string;
}

export function validatePublicHostname(value: string): string {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length === 0 ||
    !/^[a-zA-Z0-9.-]+$/.test(value)
  ) {
    throw new Error("Invalid Dawarich hostname");
  }
  const withoutTrailingDot = value.endsWith(".") ? value.slice(0, -1) : value;
  const ascii = domainToASCII(withoutTrailingDot).toLowerCase();
  const labels = ascii.split(".");
  if (
    !ascii ||
    ascii.length > 253 ||
    labels.length < 2 ||
    isIP(ascii) !== 0 ||
    labels.some(
      (label) =>
        label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    throw new Error("Invalid Dawarich hostname");
  }
  return ascii;
}

function sameArray(left: string[] | undefined, right: string[]): boolean {
  return (
    Array.isArray(left) &&
    left.length === right.length &&
    left.every((value, i) => value === right[i])
  );
}

/** Compare public client metadata only. Omitted flags use Better Auth's defaults. */
export function managedOAuthClientMatchesExpected(
  client: ManagedOAuthClient,
  publicOrigin: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(publicOrigin);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.origin !== publicOrigin ||
    validatePublicHostname(parsed.hostname) !== parsed.hostname ||
    client.software_id !== DAWARICH_SOFTWARE_ID
  ) {
    return false;
  }
  return (
    client.reference_id === MANAGED_REFERENCE_ID &&
    client.client_name === "OpenMapX Managed Dawarich" &&
    client.client_uri === publicOrigin &&
    client.software_version === DAWARICH_VERSION &&
    client.token_endpoint_auth_method === "client_secret_basic" &&
    client.application_type === "web" &&
    client.scope === OIDC_SCOPES &&
    sameArray(client.redirect_uris, [publicOrigin + CALLBACK_PATH]) &&
    sameArray(client.grant_types, ["authorization_code"]) &&
    sameArray(client.response_types, ["code"]) &&
    client.require_pkce !== false &&
    client.skip_consent !== true &&
    client.enable_end_session !== true &&
    client.disabled !== true &&
    (client.client_secret_expires_at == null ||
      client.client_secret_expires_at === 0 ||
      client.client_secret_expires_at === "0")
  );
}
