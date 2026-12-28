/** Same actual resource snapshot used by production registry policy. */
import { createHash } from "node:crypto";

const REGION_ID = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const COUNTRY_ID = /^[A-Z]{2,3}$/;

export interface ConfiguredResourceAuthority {
  revisionId: string;
  regions: ReadonlySet<string>;
  countries: ReadonlySet<string>;
}

function exactConfiguredIds(
  setting: string,
  raw: string,
  pattern: RegExp,
  maximumLength: number,
): string[] {
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (
    values.length > 64 ||
    values.some((value) => value.length > maximumLength || !pattern.test(value)) ||
    new Set(values).size !== values.length
  ) {
    throw new Error(`${setting} is not a valid list`);
  }
  return values.sort();
}

/** Tells an administrator which setting keeps `values` out of their requests. */
export function notAllowedInAdmin(setting: string, values: readonly string[]): string {
  return `${setting} does not allow ${values.join(", ")} in Admin. Change it in infra/docker/.env on the host and apply the configuration.`;
}

/**
 * What Admin may request. An unset region list allows the region the operator
 * chose for the instance; an empty list allows nothing. The Data Manager
 * manifest gives its container the same defaults.
 */
export function loadConfiguredResourceAuthority(
  env: NodeJS.ProcessEnv = process.env,
): ConfiguredResourceAuthority {
  const regions = exactConfiguredIds(
    "OPENMAPX_ALLOWED_REGIONS",
    env.OPENMAPX_ALLOWED_REGIONS ?? (env.OPENMAPX_REGION?.trim() || "europe/germany"),
    REGION_ID,
    128,
  );
  const countries = exactConfiguredIds(
    "OPENMAPX_ALLOWED_COUNTRIES",
    env.OPENMAPX_ALLOWED_COUNTRIES ?? "DE",
    COUNTRY_ID,
    3,
  );
  const digest = createHash("sha256")
    .update("openmapx-resource-authority-v1\0")
    .update(JSON.stringify({ regions, countries }))
    .digest("hex");
  return {
    revisionId: `resources-${digest}`,
    regions: new Set(regions),
    countries: new Set(countries),
  };
}
