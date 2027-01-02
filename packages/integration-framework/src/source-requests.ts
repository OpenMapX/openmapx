import type { IntegrationDataSource } from "@openmapx/extension-contracts";

type Requests = Pick<IntegrationDataSource, "requests" | "endUserExposure">;

/**
 * Whether the server asks this source's provider while the integration runs.
 * A `direct` source is a page or file the visitor's browser opens itself, and
 * a `build-time` one shipped with the release.
 */
export function asksProvider(source: Requests): boolean {
  return (
    source.requests !== "none" &&
    source.endUserExposure !== "direct" &&
    source.endUserExposure !== "build-time"
  );
}

function isSet(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "" && value !== "off";
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && value !== false;
}

/** Whether every setting this source cannot do without has a value. */
export function sourceConfigured(
  source: Pick<IntegrationDataSource, "requiredConfigKeys">,
  config: Readonly<Record<string, unknown>>,
): boolean {
  return (source.requiredConfigKeys ?? []).every((key) => isSet(config[key]));
}
