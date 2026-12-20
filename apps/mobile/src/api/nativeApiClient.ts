import { MOBILE_PROTOCOL_HEADER, MOBILE_PROTOCOL_MAX } from "@openmapx/core/navigation";
import { type ApiClient, createApiClient, isApiClientError } from "@openmapx/core/navigation/api";

const PROTOCOL_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  [MOBILE_PROTOCOL_HEADER]: String(MOBILE_PROTOCOL_MAX),
});

/**
 * The client every native API request goes through: the selected API origin,
 * no cookies, and the mobile protocol this build speaks.
 *
 * No WebView cookie, token or session travels with these requests. The car
 * and the headless navigation task need a road network and a timetable, not
 * an identity. The protocol header lets the server refuse a build it no longer
 * serves instead of answering in a shape the build cannot read.
 */
export function createNativeApiClient(apiOrigin: string): ApiClient {
  return createApiClient({
    baseUrl: apiOrigin,
    credentials: "omit",
    redirect: "error",
    headerInterceptor: () => PROTOCOL_HEADERS,
  });
}

/**
 * A 426 alone does not say whether the app or server needs an update.
 */
export function isUpdateRequired(error: unknown): boolean {
  return isApiClientError(error) && error.status === 426;
}

/** Only a reachability and protocol check. The document must still negotiate web.hello. */
export async function probeInstance(origin: string, signal: AbortSignal) {
  const url = `${origin}/health`;
  const response = await fetch(url, {
    method: "GET",
    credentials: "omit",
    headers: PROTOCOL_HEADERS,
    redirect: "error",
    signal,
  });
  if (response.redirected || (response.url && response.url !== url)) return "unreachable";
  if (response.status === 426) return "updateRequired";
  if (response.status !== 200) return "unreachable";
  const body: unknown = await response.json();
  return body &&
    typeof body === "object" &&
    "status" in body &&
    body.status === "ok" &&
    "mobileProtocol" in body &&
    body.mobileProtocol === MOBILE_PROTOCOL_MAX
    ? "ok"
    : "unreachable";
}
