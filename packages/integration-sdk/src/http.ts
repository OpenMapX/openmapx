export { DEFAULT_FETCH_JSON_MAX_BYTES, fetchJson } from "@openmapx/core/http/fetchJson";

import {
  safeFetchJson as readJson,
  safeFetchText as readText,
  safeFetchTextResponse as readTextResponse,
  type SafeFetchRequestOptions,
  type SafeTextResponse,
} from "@openmapx/core/http/safe-download";

export { USER_AGENT, USER_AGENT_CONTACT, USER_AGENT_TRANSIT } from "@openmapx/core/http/userAgent";
export { isPublicUrl } from "@openmapx/core/http/validate-url";
export { parseRetryAfterMs } from "@openmapx/core/retry-after";
export { isSafeHttpUrl } from "@openmapx/core/utils/format";
export { createLocalQuotaMeter } from "@openmapx/integration-framework/local-quota-meter";
export {
  parseProviderPayload,
  parseProviderRecords,
  raceCallerAbort,
  runWithProviderDeadline,
} from "@openmapx/integration-framework/provider-execution";
export { captureCacheWriter } from "@openmapx/mobility-core/cache-writer";

export type {
  SafeFetchJsonOptions,
  SafeFetchRequestOptions,
  SafeFetchTextOptions,
  SafeTextResponse,
};

interface SafeFetchJsonOptions extends SafeFetchRequestOptions {}

interface SafeFetchTextOptions extends SafeFetchRequestOptions {
  truncate?: boolean;
}

function pinnedOptions(opts: SafeFetchTextOptions) {
  const options = { ...opts };
  if ("fetchImplementation" in options)
    throw new TypeError("fetchImplementation is not supported by the SDK");
  return options;
}

export async function safeFetchJson<T = unknown>(
  url: string,
  opts: SafeFetchJsonOptions = {},
): Promise<T> {
  return readJson<T>(url, { ...pinnedOptions(opts), parseJson: true, truncate: false });
}

export async function safeFetchText(url: string, opts: SafeFetchTextOptions = {}): Promise<string> {
  return readText(url, pinnedOptions(opts));
}

export async function safeFetchTextResponse(
  url: string,
  opts: SafeFetchTextOptions = {},
): Promise<SafeTextResponse> {
  return readTextResponse(url, pinnedOptions(opts));
}
